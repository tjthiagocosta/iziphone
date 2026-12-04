# Architecture

For developers. Explains the two backend services, what Redis carries between
them, and the two rules the design depends on. Ends with the tech stack as a
reference table.

```
                     ┌──────────────────────────┐
                     │        apps/web           │
                     │  Next.js + Twilio Voice   │
                     └──────┬─────────────┬──────┘
               HTTP (cookie)│             │ Socket.IO (JWT)
                            ▼             ▼
                 ┌────────────────┐   ┌─────────────────────┐
                 │   apps/api     │   │ apps/call-controller│◄──── Twilio voice
                 │  Fastify 5     │   │     Fastify 5       │      webhooks
                 │  Prisma 7      │   │  no database access │
                 └───┬────────┬───┘   └──────────┬──────────┘
      Twilio         │        │                  │
      messaging ─────┘        │  call event      │
      webhooks,               │  stream, pub/sub │
      voice fallback          │  + routing cache │
                              ▼                  ▼
                     ┌────────────────┐  ┌───────────────┐
                     │  PostgreSQL 18 │  │    Redis 8    │ 
                     └────────────────┘  └───────────────┘
```

**Three services, one database.** The web app talks to the API over HTTP with a
session cookie. The API owns the database and all business logic. The call
controller handles everything time-sensitive on a live call and never touches
the database.

**Twilio calls the controller for calls and the API for texts.** Every voice
webhook a number carries points at the call controller, except its voice
fallback, which Twilio asks for when a request to the controller failed. The
API serves that one (`/webhooks/twilio/fallback/voice`): it says the line
cannot take the call and hangs up, using nothing but the API process. An
operator can point it at an address of their own with
`TWILIO_VOICE_FALLBACK_URL`. The messaging webhooks, and the media Twilio
fetches, are the API's. See
[0028. The voice fallback is served by the API](../decisions/0028-the-voice-fallback-is-served-by-the-api.md).

**A closed system with links as the way in.** There is no self-registration:
the API refuses sign-up, an admin creates users, and a user chooses their own
password through a single-use link. Email delivers links but is not the
mechanism. See [Users and invites](../admin/users-and-invites.md) for what that
looks like in use, and
[0007. A closed system with invite links](../decisions/0007-closed-system-with-invite-links.md)
for why.

**Media lives in an S3-compatible bucket.** MMS attachments, voicemail
greetings and call recordings are written to and read from object storage by
the API alone (`apps/api/src/media-store`), and served to browsers and to
Twilio through the API's own routes, so the bucket stays private. Twilio makes
the recordings; as soon as it reports one complete, the API copies the file
into the bucket, records it on the call and deletes it at Twilio, so playback
and retention depend on your bucket, not on Twilio's storage. While a copy is
still owed (Twilio not ready yet, the bucket down), playback fetches from
Twilio and completes the copy on the way. Any provider that speaks the S3 API
works; see [Object storage](../operate/object-storage.md).

**Media from a text is served inert.** The routes under `/media/messaging/`
answer on the API's own origin, where the session cookie lives, and the type
stored with a received file is whatever the sender declared. So that type
never decides how the file is shown: JPEG, PNG, GIF and WebP are served as
themselves, inline; a PDF keeps its type, as a download, because Twilio reads
it off the same answer when it sends an agent's upload; anything else is a
download of type `application/octet-stream`. Every answer carries
`X-Content-Type-Options: nosniff` and a `Content-Security-Policy` that
sandboxes it and allows nothing, and a message's file is cached for an hour
in the agent's own browser only. The rule is
`apps/api/src/messaging/media-headers.ts`; the web app draws the pictures
straight from these URLs. See
[0024. Received media is served inert and shown by its type](../decisions/0024-received-media-is-served-inert-and-shown-by-its-type.md).

**The call controller reads routing from Redis.** When an admin changes a
department, a phone number, or a user, the API writes a routing snapshot to
Redis (keys under `routing:phone:*`). Inbound webhooks resolve the destination
from that cache. If a key is missing, the controller falls back to an HTTP call
to the API's internal routes.

**A phone is rung by a push the API sends.** A phone with the app signed in
is woken for a call by a push through Apple's push service, sent with the
company's own push key (`APNS_*`). Only the API holds the key and the
devices' push tokens: the controller asks it to ring a user's phones
(`POST /internal/phones/ring`), and reads which users have a phone that can be
rung from a Redis set the API rewrites every 15 seconds (`phones:ringable`).
See [Devices](devices.md#how-a-phone-is-rung) and
[0051](../decisions/0051-a-stack-rings-its-own-phones-with-its-companys-push-key.md).

**Call events flow through a Redis stream.** The call controller appends every
call lifecycle event to one stream, `telephony:call-events`, with its channel
and its payload, and trims what is older than seven days as it appends. The
API reads the stream from a cursor kept in Postgres (`call_event_cursors`) and
applies each entry once, in one transaction that first moves the cursor past
the entry and then writes what it changes, so an API that restarts or runs as
several instances neither loses nor repeats an entry. The copy of a recording
starts after that transaction commits. An entry that cannot be read, or whose
writes fail five times for a reason of their own, is passed over and logged at
error with its id; a database that fails (unreachable, a lost connection, a
deadlock, a timeout, a failover) holds the stream instead, however long it
lasts. An event that reports a change to a call is appended by the write of
that change: one script (`WRITE_CALL_STATE_SCRIPT` in
`apps/call-controller/src/calls/telephony.service.ts`) checks the call's state
is still the one the change was decided on, appends the events and writes or
removes the state, so both happen or neither does, and a change decided again
after losing that check appends only once. Only a leg's progress, a
recording and a transcript, which change no state, are appended on their own.
`call:ended` is also published on pub/sub after its write, for the
controller's broadcast to the browsers; that notice is best effort, logged at
warn when it fails. The command and the notification below are pub/sub only.
The stream logic is `packages/events/src/stream.ts` (the entry's layout, which
the script receives rather than repeats) and
`apps/api/src/calls/call-event-consumer.ts`. See
[0025](../decisions/0025-call-events-are-a-stream-the-api-reads-from-where-it-left-off.md)
and [0029](../decisions/0029-a-calls-state-and-the-events-that-report-it-are-one-write.md).
Channel names live in `packages/events`:

| Channel | Sent by | Meaning |
|---|---|---|
| `call:incoming` | call-controller | Inbound call received |
| `call:started` | call-controller | Call answered: by the agent it names, or, for an inbound call forwarded to an outside number, by that number, and then it names no agent. The call becomes `in-progress`; an answer at the forwarded number leaves the call's `userId` as it was and adds no participant |
| `call:ended` | call-controller | Call finished. Its duration is talk time from the first answer, on the controller's clock; 0 when nobody answered |
| `call:missed` | call-controller | Nobody answered: the caller was sent to voicemail, or hung up while it rang. Stays missed whatever `call:ended` says |
| `call:transferred` | call-controller | Transfer completed. The teammate is added to the call's participants; the call's `userId` stays as it was ([0026](../decisions/0026-a-call-names-every-agent-who-handled-it.md)) |
| `call:party-added` | call-controller | A teammate or an outside number the host added joined the call. Either is added to the call's participants as `ADDED`, a teammate by user, a number by the number with no user ([0038](../decisions/0038-a-call-names-an-outside-number-that-was-added-to-it.md)); both kinds go on the timeline; the call's `userId` and agent leg stay the host's ([0031](../decisions/0031-the-agent-on-a-call-can-add-one-more-person.md)) |
| `call:sent-to-voicemail` | call-controller | The agent on the call sent the other party to a teammate's voicemail, directly or from an ask; nobody was rung. The teammate is added to the call's participants as `VOICEMAIL`, with no leg and once however often the event arrives, and the timeline gets `VOICEMAIL_STARTED`; the call's `userId` stays as it was and the call is not missed ([0044](../decisions/0044-a-call-can-be-sent-to-a-teammates-voicemail.md)) |
| `call:held`, `call:resumed` | call-controller | The other party was put on hold, or taken off it (with an added party on the call, both are) |
| `call:participant-status` | call-controller | Participant joined, left, muted, held. A ring that is the offer itself has no leg, so it reports nothing here: a member an inbound call rang, or a teammate a transfer, an ask or an add rang, and who did not answer leaves no entry |
| `call:recording-ready` | call-controller | Recording available |
| `call:transcription-ready` | call-controller | Transcript available |
| `call:conversation-migrated` | call-controller | Call SID changed mid-call |
| `call:hangup` | api | A user asks to hang up a call they can see. The controller acts on it only for a user with a leg on the live call, as it does for their softphone: the agent talking ends the call, anyone else takes only themselves off |
| `message:activity` | api | Notification relayed to the browsers |

**A notification is neither an event nor a command.** `message:activity` is the
third group of channels: the API publishes it, and the call controller relays it
to browsers without acting on it. When an inbound message is stored, or a
delivery status changes, the API resolves who may see that conversation — the
user whose line it is, plus the members of the department whose line it is — and
publishes the conversation id, what happened (`received` or `status`), and those
user ids. The controller turns the ids into socket ids through presence and
emits `message_activity` with the conversation id and the kind; the browser then
fetches the conversation and its messages from the API as it always has.

The payload carries ids and nothing else — no body, no phone number, no message
id. That is what keeps the controller out of messaging: it cannot read anything
about a message, it stores nothing, and the rule about who may open a
conversation stays in the API, on the fetch the browser makes anyway. A publish
that fails is logged and dropped, because the message is stored and the
browser's poll still finds it. See
[decision 0010](../decisions/0010-the-controller-relays-a-notification-it-does-not-understand.md).

**Incoming texts arrive by webhook and are read back when it misses.** Twilio
posts each incoming text once to the API's messaging webhook, and drops it if
the API does not answer. Every five minutes, and ten seconds after boot, a job
in the API (`apps/api/src/messaging/inbound-catch-up.service.ts`) lists each
line's incoming texts at Twilio and stores the missing ones through the
webhook's own store path, so the duplicate key, the quarantine, the media
download and the `message:activity` notice are the same for both. Where a
line's last complete read ended is a row in `inbound_message_checkpoints`, in
Postgres, so a Redis flush cannot lose it; the run itself holds a Redis lock
(`messaging:inbound:catch-up`, declared in `@repo/events`) so that one API
instance does it at a time. A caught-up text keeps the time Twilio received
it, never moves its thread's last activity backwards, and changes a
suppression only when its STOP or START is the newest word from that contact
on that line. The decisions (the window, when a checkpoint may move, the
order of lines) are pure functions in `inbound-catch-up.ts`. See
[decision 0019](../decisions/0019-missed-incoming-texts-are-read-back-from-twilio.md).

**An outgoing text's status comes by callback and is asked for when it does
not.** Twilio posts each status change of a text we sent to the API's status
webhook. The transport reads Twilio's status into five: `submitted` (queued,
accepted, sending, or a status not known here, stored `ACCEPTED`), `sent` (the
carrier took it), `delivered`, `undeliverable` (Twilio's `undelivered`: the
carrier did not deliver it, stored `FAILED`) and `rejected` (Twilio's `failed`
or `canceled`: Twilio did not send it, stored `REJECTED`). A failure keeps its
error code and reason, and `failedAt`. `Message.sentAt` is when a report said
the carrier took the text: a `sent` report sets it on a text still on its way
and leaves the status `ACCEPTED`, and a delivery sets it when no `sent` came
first. Twilio taking the send request does not set it.

Two rules in `webhook.service.ts` decide whether a report may change what is
stored: `shouldApplyStatusTransition` for a status (delivered is never
replaced, a failure gives way only to a late delivery) and
`SENT_REPORT_APPLIES_TO` for a `sent` report (only a text with no `sentAt`
that is still on its way). Every path writes through them with a guarded
update: `applyStatusEvent` updates the row only where
its status is still one the report may replace, so two callbacks racing in
separate transactions cannot let an older one overwrite a newer one; a write
that matches no row was superseded and notifies nobody.

A callback that arrives before the send has stored Twilio's message id is kept
as an orphan in `message_provider_events`. The send commits the id and
`ACCEPTED` first, then, in a transaction of its own, replays every orphan for
that id in the order they arrived (`applyOrphanedStatusEvents`); the guarded
write decides which may replace which, and each is filed as processed. An
orphan without a time of its own is dated by when it arrived. A replay that
fails is logged and does not fail the send: the id is stored, so the sweep
can ask about the text.

A callback that never comes is covered by a sweep
(`apps/api/src/messaging/outbound-status-sweep.ts`): every five minutes, and
thirty seconds after boot, one API instance, holding a Redis lock
(`messaging:outbound:status-sweep`, declared in `@repo/events`), asks Twilio
about up to 50 outgoing texts that have been pending or accepted (sending or
sent) for ten minutes or more and are under seven days old, least recently
asked first. It fetches each message resource through `TwilioMessagesService`,
which reads its status the way the callback is read, and applies the answer
through the same guarded write, then sends the same `message:activity` notice
a callback would. A text Twilio has nothing new about is marked asked, so a
carrier that never reports does not keep the newer ones waiting. A text still
pending with no Twilio id is left alone: it was never handed over, and the
sweep has nothing to ask about. Its logs carry counts and message ids only.

The browser reads a status off the stored row with pure functions in
`apps/web/src/lib/conversation/message-status.ts` (Sending…, Sent, Delivered,
Message failed, Undelivered, Status unknown) and turns a stored error code into
a type and a sentence in `apps/web/src/lib/messaging/failure-reason.ts`. A text
is "Message failed" when it was never sent: `REJECTED`, or `FAILED` with one of
the codes the API stores for a text that failed before Twilio took it:
`recipient_suppressed` and `provider_transport_error` when the API refused it
before Twilio had it, and `provider_temporary_error` when Twilio answered the
send itself with a temporary error (HTTP 429 or a 5xx). That last one is
stored under the API's code because Twilio's own would not tell it apart from
a carrier's; Twilio's HTTP status, its code and its answer stay in the
message's `providerPayload`. Any other `FAILED` is "Undelivered": the carrier
reported it. The inbox reads the same rule off the conversation's
`lastMessageStatus` and `lastMessageFailureCode`. "Status unknown" is a
reading, not a stored status: the web app shows it once a text still sending
is ten minutes old, and the API sweeps from the same age. Each side keeps its
own `STATUS_UNKNOWN_AFTER_MS` because they deploy separately. See
[decision 0023](../decisions/0023-a-text-that-did-not-arrive-says-so.md).

Hold, transfer and adding a party are not commands. The softphone asks the
call controller for them directly (`POST /api/voice/calls/:legUuid/hold`,
`/resume`, `/transfer`, `/transfer/cancel`, `/transfer/complete`,
`/transfer/voicemail`, `/party` and `/party/remove`, with the realtime JWT),
because only the controller can
check the request against the live call and answer with what happened. How a
transfer ended reaches the softphones as the `call_transfer_outcome` socket
event. Who is on a call the host added somebody to reaches the host's and an
added teammate's softphones as the `call_parties` socket event: the other
party, the host and the added party with whether they ring or are on the
call, a `revision` that grows with every change, `held` while the other
party is on hold, and the reason when an add did not go through. A teammate
being added is offered the call as `incoming_call` with `addedBy`. See
[decision 0031](../decisions/0031-the-agent-on-a-call-can-add-one-more-person.md).

A transfer is blind unless its body says `askFirst: true`. Asking first, the
other party is held, the teammate is offered the call with
`transferredBy.askFirst` and, once they answer, talks to the host while the
call stays the host's. `/transfer/complete` hands it over, in the write that
reports `call:transferred`; `/transfer/cancel`, or the teammate leaving
(reason `left`), gives the other party back to the host. While the ask goes
on, `call_parties` reaches the host, and the teammate once they answered,
with an `ask` beside the parties (who asked, whom, `ringing` or `on-call`).
`GET /api/voice/calls/:legUuid/parties` reads the same roster back, at the
same revision, for the host, an added teammate who joined, and a teammate
an ask is talking to. See
[decision 0033](../decisions/0033-a-transfer-can-ask-the-teammate-first.md).

A transfer whose body says `toVoicemail: true` rings nobody: the other party
(the caller, or the number dialed) is redirected to the voicemail TwiML with
the reason `teammate-voicemail` and no line greeting, and the agent's leg is
released after `call_transfer_outcome` says `completed`. It is refused as a
blind transfer is, but the teammate's availability is not asked. Nobody is
rung, so before anything is written the controller asks the API's
`GET /internal/users/:userId/transfer-target` whether the user is one the
transfer picker lists (it exists and was not deactivated): anyone else is
`target-unknown` (409), and an API it cannot ask is `provider-error` (502).
`askFirst` and `toVoicemail` together are a 400. From an ask the teammate answered,
`/transfer/voicemail` does the same for the teammate asked, whose leg is
released too (told `failed`, reason `left`). The write that takes the step
appends `call:sent-to-voicemail`; a redirect Twilio refuses ends the call as
the other party hanging up would, and the request answers `provider-error`. See
[decision 0044](../decisions/0044-a-call-can-be-sent-to-a-teammates-voicemail.md).

An outbound call starts the same way: the softphone asks
`POST /api/voice/outbound-grants` for a grant to call a number from one of the
user's lines, and dials through Twilio with the grant alone. The controller
checks the line against the routing cache (the people a number rings are the
people who may call from it), keeps the grant in Redis for a minute
(`voice:outbound-grant:*`), and consumes it when Twilio's webhook brings it
back, so the webhook needs nothing the browser could forge.

**Conference-first calling.** Inbound and outbound calls are placed into a
Twilio conference from the start. The controller keeps per-call state in Redis
(`telephony:call:*`, `telephony:leg:*`, `call:participants:*`) with TTLs of one
to four hours so abandoned state cleans itself up. Hold, transfer and
supervisor features all work by adding, removing or updating conference
participants instead of re-dialing.

**An inbound call rings by its offer.** The controller places no call to a
softphone to ring it for a call from outside. The call's state names the users
it rings and when each ring runs out (`rings`), and each of them is sent the
offer over the socket as `incoming_call`; the softphone shows the card and
plays a ring it generates itself
(`apps/web/src/lib/telephony/ringtone.ts`). Ringing everybody at once and a
user's own line are one ring for everyone; fixed order, round robin and
longest idle are the same ring, one member a turn, over a queue fixed when
the call arrives (`routingQueue`). A member who presses Answer asks the
controller for the call (`POST /api/voice/offers/:conversationUuid/answer`,
always a 200): the first to ask gets a single-use grant, kept in Redis for
ten seconds (`voice:answer-grant:*`), and the call is kept for them for six;
anybody else
is told `being-answered` and by whom, or `gone` when the call no longer rings
them. The softphone then places a call through Twilio carrying the grant
alone, as it does to dial out, and the voice webhook takes the grant back and
joins that leg to the call's conference, or says why not and hangs up. The
join is what answers the call, as it always was: keeping the call for whoever
pressed first is a courtesy between softphones, and a softphone that never
joins gives it back when the six seconds are up.

A ring ends by the controller's own rule, in the one write that changes the
call's state: answered by somebody, declined (`call_reject` on the socket,
or `POST /api/voice/offers/:conversationUuid/decline` from a client with no
socket, which makes the same call into the flow and answers 204 whether or
not the call still rang the user; the client sends no content type, or a
JSON body `{}`), out of time, or the call over. A decline ends the user's
ring on all of their devices and nobody else's. A timer set when the ring starts ends it at its deadline, and
each claim renewal round ends any whose deadline a restart or another
instance let pass. Every softphone whose ring ended is told
`call_offer_withdrawn`, so its card goes when the ring does, and
`GET /api/voice/offers` reads back the calls ringing a user for a softphone
that connects in the middle of one or missed a withdrawal while its socket
was down. The decisions are pure functions in
`apps/call-controller/src/calls/ring.ts`. See
[0035](../decisions/0035-an-inbound-call-rings-by-its-offer.md).

**The ring orders and what the caller hears.** The queue of a one-at-a-time
ring is decided once, before the call's state is written, by pure functions
in `apps/call-controller/src/routing/ring-order.ts`, over two kinds of Redis
key kept by `routing/ring-order-store.ts` (prefixes in `@repo/events`, no
TTL). Round robin takes the department's turn from
`ring-order:rotation:<departmentId>`, which holds where the next call starts
and a fingerprint of the member order it counts over; a different order
starts again from the first member, and the turn is taken with a
compare-and-set, so two calls arriving together take different turns.
Longest idle reads `ring-order:last-call-end:<userId>` for each member it may
ring; `CallFlow.changeCall` writes it, on Redis's clock, for every user a
change takes off an answered call they were talking on
(`usersWhoStoppedTalking` in `call-state.ts`). When either cannot be read,
the call rings the member order from the first member. An inbound call that
rings softphones waits in its
conference on the controller's own wait route
(`POST /webhooks/twilio/voice/wait`, signed like every webhook) instead of
the hold music. Its TwiML is one `<Play>` and a `<Redirect>` back to itself,
so Twilio asks again after each play: the ringback tone while the first ring
is on, the hold music once it ended unanswered (`firstRingEnded`;
`waitingSoundOf` in `ring.ts`), and the hold music when the call cannot be
read. The switch to music waits for the end of a ringback play, at most one
six-second cadence, and each pass of the hold track is one round trip to the
route. The tone is a WAV the controller makes once
and serves at `GET /audio/ringback.wav`, public and outside the signature
check, like any file a `<Play>` fetches (it is the same for everyone and
says nothing about a call). See
[0041](../decisions/0041-ring-orders-and-ringing-before-the-hold-music.md).

**A teammate is rung by the offer too.** A blind transfer, an ask and an
added teammate ring the teammate the same way, on a call that is already
answered: the write that takes the transfer or the add records the ring in
`rings`, with the department's ring time or thirty seconds, and the offer
goes out with `transferredBy` or `addedBy`. The
teammate answers with the same grant and their own call, and what that leg
becomes is decided as it joins the conference, by the rules of
[0031](../decisions/0031-the-agent-on-a-call-can-add-one-more-person.md)
and [0033](../decisions/0033-a-transfer-can-ask-the-teammate-first.md). A
decline, the deadline, a cancel, the customer or the host leaving and the
call ending each end the ring in their own write and withdraw the offer; a
ring that runs out is a transfer or add with no answer. `ring.ts` says what
a ring on a call is for (`ringPurposeOf`). The controller never asks Twilio
to call a softphone, and the voice token it issues lets a softphone place
calls but receive none, so a call to `client:` would ring nobody. Every offer
is of one kind, and the softphone has one way to answer: it asks for the
grant and places its own call. See
[0039](../decisions/0039-a-teammate-is-rung-by-the-offer-too.md).

**A second call waits behind the first.** With call waiting on (a user's own
for their number, a department's for ringing everyone at once;
`allowsCallWaiting` in `routing/inbound-plan.ts`), a call that rang nobody
free rings, as a second call, those on exactly one call they could set aside.
The flow finds them from the live calls' state (`waitingBehindFor` in
`calls/call-waiting.ts`) and passes `waitingBehind` to the offer, whose claim
then lets that one call stand (`decideAvailability`). The second call is
answered with a call of its own, as any offer is, so every call keeps its own
Twilio call and conference. The softphone answers it with a second,
unregistered `Device`, since the Voice SDK carries one call per device:
`TelephonySession` places a call on the registered device when that one is
free and otherwise on a device of its own, which goes with its call, and
keeps the call set aside as `heldCall` with Resume and End
(`lib/telephony/call-waiting.ts` holds the web's rules). Answering it names
the agent's own leg on the first (`setAside` in the answer's body), and before the grant the
controller holds everybody the agent talks to there and mutes the agent's leg
there (`muteHost`), recording `hostAside` on the call's state; the answer is
`refused` with a reason when it cannot. `POST /api/voice/calls/:legUuid/resume`
brings a call set aside back, setting the other aside first when the window
names it, and taking that back when the call cannot return. See
[0040](../decisions/0040-a-second-call-waits-behind-the-first.md).

**Realtime to the browser.** The call controller runs Socket.IO with the Redis
adapter, so it can scale horizontally. Users authenticate to the socket with a
realtime token, a JWT the API issues from the session that lasts ten minutes.
Socket.IO checks it once, at the handshake, so the controller also drops the
socket when the token runs out (`realtime/socket-auth.ts`), through the same
disconnect as any other; a fresh token for the same user over `auth:refresh`
moves that moment, and one for anybody else is refused. The softphone renews
halfway through the token's life and every 30 s after a failed renewal
(`lib/telephony/token-refresh.ts`), and connects again on a fresh token when
the controller drops it. That is how a sign-out or a deleted user in the API
reaches an open socket; see [Security](security.md#the-credentials-a-browser-holds)
and [0047](../decisions/0047-the-realtime-token-is-short-and-its-expiry-is-enforced.md).
Each user's sockets are tracked in Redis
(`presence:sockets:*`) so an inbound call can ring every tab and device that
user has open, and so a message arriving on a line reaches everybody who works
it.

**Availability.** A socket says a browser is reachable, not that its user can
take a call. The controller also keeps each user's do not disturb and the calls
that claim them (`availability:user:*`, `availability:claims:*`), and one pure
rule turns the three into available, busy, do not disturb or offline. What
can ring a user is a connected socket or a signed-in phone, so a user with no
socket is offline only when they have no phone either. The phone fact comes
from the API: `phones:ringable` (`RINGABLE_PHONES`) is the set of users with a
phone the stack can ring, which the API rewrites whole every 15 seconds and
whenever a device is registered or removed, and lets run out after 60. The
controller only reads it, for a batch of users in one trip, so the fact can
be a refresh old, and while the API is down no phone counts. An offer that
reaches a user with a phone also asks the API to ring their phones
(`POST /internal/phones/ring`, with the offer as the socket gets it), without
waiting for the answer; a browser and a phone of one user ring together and
whoever answers first has the call. The controller never holds a device or
a push token, and nothing is sent to a phone when an offer is withdrawn: a
phone that woke learns that from its socket or `GET /api/voice/offers`.
A client with no socket reads its rings, answers and declines over HTTP;
transfer outcomes, rosters and withdrawals still reach only a connected
socket, and such a client reads them back or connects
([0052](../decisions/0052-a-signed-in-phone-makes-its-user-reachable.md)).
An offer
claims each user before ringing them, so two calls cannot ring the same free
person; claims are renewed at start and every 30 seconds for every call still going
(`telephony:calls`), claimed again if they ran out while the call went on, and
lapse after 90 seconds unrenewed. The round at start also adds to that set any
call whose state is missing from it, such as one already going when the
controller was upgraded. At start and about every five minutes the renewal
also starts a reconciliation, which it does not wait for, so a slow Twilio
never holds a renewal up: it asks Twilio about every leg of those calls, four
calls at a time and for at most five seconds a leg, and handles a leg that is
over as its lost status callback would have been, so a call whose end was
never reported does not keep its people busy. With several controller
instances, a Redis lock (`telephony:reconcile`) has one of them do it per
period. A do not disturb turned on for a while keeps its end, on Redis's
clock, in the user's hash and in `availability:dnd-ends`; every rule reads it
as off from that end on, and every controller sweeps the ends at start and
every 10 seconds to turn it off and tell the user
([0042](../decisions/0042-do-not-disturb-for-a-while.md)). A user's softphones hear
`user_availability` when theirs changes, including when one of them connects
or goes away, with when their do not disturb ends. Every change to a call's state is a conditional write on its
`version`. The call-state keys (`telephony:call:*`, `telephony:calls`,
`telephony:leg:*`, `telephony:reconcile`) are declared in `@repo/events` with
the other Redis keys.
See [0012](../decisions/0012-call-availability-belongs-to-the-controller.md).

**The browser asks again after a failure that can pass.** No answer, a 408, a
429 and a 5xx can pass; any other refusal, and an answer the app cannot read,
cannot (`apps/web/src/lib/api/retry.ts`). Everyone behind one office address
shares the API's rate limit, so loading the signed-in user when a page opens
follows this rule: it asks again, waiting from 1 s doubling to 30 s, and the
session reads as loading meanwhile, not failed. It stops once the API answers,
a newer load or a sign-out overtakes it, or the page goes away. The reload a
sign-in page makes asks once, because that page reports the failure itself and
the visitor can try again. The softphone's start follows the same rule, below.
So do the other loads a page cannot work without: the user's department list,
an open thread's first load (`MessageThreadSession`, which also waits while
the page is hidden) and the first page of its call history. A view whose load
failed says so instead of showing its empty state; the sidebar never says "No
departments assigned" for a list it could not load. When a failure carries a
`Retry-After`, the wait is at least that long, up to two minutes. A browser
reads that header on a response from another origin only when the server
lists it in `Access-Control-Expose-Headers`, so the API does
(`apps/api/src/infra/cors.ts`), and the rate limiter's own 429 carries it.

**Browser softphone behavior.** The web app registers a Twilio Voice device on
sign-in and refreshes its token before it expires. Microphone access is
requested before the device registers. A registration that fails in a way
that can pass (no answer, a 408, 429 or 5xx for the voice token, or a
registration that ends unregistered) is tried again on a new device, waiting
from 1 s doubling to 30 s as the realtime socket does after a refused
handshake, and the device reads as connecting meanwhile. A microphone that
was refused or cannot be used, any other refusal of the token (a 401
included), a token answer the app cannot read and a browser that cannot
create the device are reported once and not retried. A device that registered
and then fails is replaced the same way, on a new token: when Twilio refuses
its access token (a 20101 to 20199 error, such as 20104 for an expired one),
or when it has gone 45 s without being registered, which leaves the Voice
SDK one full try at reconnecting its signalling by itself. A device with a
call on it, ringing, or dialing is never replaced; it is replaced once that
call ends. The waits run on from the failures before, unless the device had
stayed registered for a minute, so a device that fails as soon as it
registers is not replaced every second. See
[0021](../decisions/0021-a-failed-softphone-device-is-replaced-between-calls.md).

## The two rules

- The call controller never touches Postgres. It reads routing from the Redis cache the API writes, with an HTTP fallback to the API's `/internal` routes.
- Only the API talks to object storage. The call controller has no bucket credentials.

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | [Node.js](https://nodejs.org) 24 LTS |
| Package manager | [pnpm](https://pnpm.io) 12 |
| Monorepo | [Turborepo](https://turbo.build) 2, pnpm workspaces |
| Web app | [Next.js](https://nextjs.org) 16 (App Router), React 19, Tailwind CSS 4, [shadcn/ui](https://ui.shadcn.com) |
| Browser telephony | [@twilio/voice-sdk](https://www.twilio.com/docs/voice/sdks/javascript) 2 |
| API and call controller | [Fastify](https://fastify.dev) 5 |
| Authentication | [Better Auth](https://www.better-auth.com) 1.7 (sessions in a cookie or a bearer header, HS256 JWT for the call controller) |
| Database | PostgreSQL 18 via [Prisma](https://www.prisma.io) 7 |
| Cache, call event stream, pub/sub, routing state | Redis 8 via ioredis 6 |
| Media storage | Any S3-compatible bucket via `@aws-sdk/client-s3` 3 (Silo, a MinIO fork, in development) |
| Realtime | [Socket.IO](https://socket.io) 4 with the Redis adapter |
| Telephony backend | [Twilio](https://www.twilio.com) Programmable Voice and Messaging (Node SDK 6) |
| Validation | [Zod](https://zod.dev) 4 |
| Lint and format | [Biome](https://biomejs.dev) 2 |
| Tests | [Vitest](https://vitest.dev) 5 |
| Browser tests | [Playwright](https://playwright.dev), against fakes ([Browser tests](browser-tests.md)) |
| Language | TypeScript 7, strict, ESM |

## Related

- [Project structure](project-structure.md)
- [0001. Two services, one database](../decisions/0001-two-services-one-database.md)
- [0002. Object storage behind one interface](../decisions/0002-object-storage-behind-one-interface.md)
