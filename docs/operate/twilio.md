# Twilio configuration

For whoever connects a stack to a Twilio account. Covers the API key, the TwiML
application, the per-number webhooks, exposing the services over HTTPS during
development, and the account-level settings the system expects.

## Steps

1. Create an **API key and secret** in the Twilio console. The call controller uses them to mint browser voice tokens.
2. Create a **TwiML application** and copy its SID into `TWILIO_TWIML_APP_SID`. Set its Voice request URL to the call controller's voice webhook (`${WEBHOOK_BASE_URL}/webhooks/twilio/voice/inbound`) with the HTTP POST method; the route accepts nothing else. The application is for the softphone's outgoing calls only: do not attach it to a phone number, whose own webhooks below must take its calls. Before the softphone dials, it asks the call controller for a grant to call that number from the line the user chose, and starts the call with the grant as its only parameter besides the `outbound-pstn` type. The webhook reads who is calling, whom and from where from the grant, because Twilio lets the browser set every other parameter of the call, `From` included. There is no deployment-wide caller ID: a call leaves from one of the caller's own lines (their number, or a number of a department they belong to) and is refused when it names no line they may use.
3. For each **phone number** you add through the admin console, point its Voice webhook at the call controller, and its voice fallback and Messaging webhooks at the API:
   - Voice: `${WEBHOOK_BASE_URL}/webhooks/twilio/voice/inbound`
   - Voice fallback: `<api url>/webhooks/twilio/fallback/voice`, or `TWILIO_VOICE_FALLBACK_URL` when it is set (see [When the call controller is down](#when-the-call-controller-is-down)).
   - Status callback: `${WEBHOOK_BASE_URL}/webhooks/twilio/voice/status`. A number has one status callback, and Twilio sends it for the calls to the number; the API asks for each text's status when it sends the text, at `<api url>/webhooks/twilio/messages/status`, so nothing points the number there.
   - Messaging: `<api url>/webhooks/twilio/messages/inbound`

   A number bought in **Admin → Phone Numbers**, or added there with **Add a number you own** because the account already holds it, gets its webhooks at once, and **Reconnect** on its page writes them again (see [Phone numbers](../admin/phone-numbers.md)); there is no need to set them by hand. All three also detach a TwiML App, an SMS application or a SIP trunk attached to the number, because Twilio sends the number's calls or texts to those instead of its webhooks, and the audit log records what the number had before. Reconnect never changes a messaging service. Buy and Add put a local number in the messaging service the admin chose, or the default set in **Settings → Texting**, unless it is a sender of one already, and the number's page moves it between services; nothing here changes a service's own settings or creates a campaign ([0018](../decisions/0018-an-admin-chooses-the-campaign-a-number-texts-through.md)). Register the brand and at least one campaign in the Twilio Console first: a service with no approved or in-review campaign cannot be chosen.

   `GET /health/twilio` (admin only) checks the numbers in the list, not every number on the account; the others are only counted, so numbers the account keeps for other systems do not turn it red. It reports as an issue every listed number that needs Reconnect, with the reason: a webhook pointing elsewhere (including a status callback that earlier versions left on the API's messaging status route) or set to GET, since every webhook route takes POST only and a trailing slash is a different route, or an attached TwiML App, SMS application or SIP trunk. While one does, `GET /health/all` reports Twilio as disconnected. It also warns, without changing the status, about a listed number the account does not hold, and about texting:

   - A number that is a sender of a **messaging service** whose incoming messages go to the service's own address rather than "Defer to sender's webhook" (`useInboundWebhookOnNumber=false`), unless that address is exactly the API's messaging webhook and is called with POST: its texts go there and never reach the API. The warning names the service. Change the service's integration setting in the Twilio Console, or take the number out of it; Reconnect does not.
   - A local number in **no messaging service**: it can call, but US carriers block its texts until it joins the service of an approved A2P 10DLC campaign.
   - A local number in a service with **no campaign**, a campaign **in review**, or one **not approved**: its texts are blocked until the campaign is approved, or until the number moves to a service whose campaign is. The warning names the service.

   Twilio names no service on the number itself, so the check lists the account's messaging services once and each service's senders: one request plus one per service, whatever the number of numbers, plus one campaign read for each service that holds a listed local number. An account with more than 20 services is not checked for texting, and the report says so.
4. Expose the call controller and API over HTTPS. One Nouva.sh session carries both, and each `-R` names the alias it answers on (up to five per session):

   ```bash
   ssh -R izi-calls:80:localhost:3002 \
       -R izi-api:80:localhost:3001 \
       tunnel@ssh.nouva.cloud
   ```

   That serves `https://izi-calls.nouva.cloud` and `https://izi-api.nouva.cloud` while the terminal stays open. Set `WEBHOOK_BASE_URL` to the calls alias; voice-only work needs only that first `-R`.

   Messaging and MMS need the API public as well, because Twilio fetches media from it. Point `BETTER_AUTH_URL` and `NEXT_PUBLIC_API_URL` at the API alias — the session cookie is issued for the API's own origin, so they must agree. Add a third `-R` for the web app on 3000 and set `CORS_ORIGIN` to it: keeping every origin under `nouva.cloud` keeps the cookie same-site, so the browser sends it, but only a web app origin listed in `CORS_ORIGIN` may change anything with it, and every other write carrying the cookie is refused with 403.
5. Optionally set `TWILIO_HOLD_AUDIO_URL` to a public MP3 or WAV for hold music. A Twilio-hosted classical track is used when it is empty. A caller waiting for an agent hears a ringing tone first, which the call controller makes itself and serves without a signature at `${WEBHOOK_BASE_URL}/audio/ringback.wav`; it needs no setting, and the hold music takes over once the first ring ends unanswered. The same music plays to a caller whose call an agent set aside to answer a second one (call waiting); the agent's own participant on that call is muted rather than held, so no hold music plays into the agent's ear and nothing they say on the other call is heard or recorded on this one ([0040](../decisions/0040-a-second-call-waits-behind-the-first.md)). The hold and the mute are conference participant updates through the REST API, with no TwiML fetched, so they need nothing more from the account.
6. Turn on **Enforce HTTP Auth on Media URLs** in the console's Voice settings, as Twilio recommends. The API fetches every recording with the account's credentials, keeps its own copy and serves the audio to the softphone itself, so nothing here relies on recording URLs being public; while the setting is off, anyone who holds a recording's URL can download it from Twilio without signing in, until the API has deleted it there.

## Numbers and caller ID

Every line must be a voice-capable number on this Twilio account, because
Twilio accepts only the account's own (or verified) numbers as caller ID. For
US calls to be signed with full STIR/SHAKEN attestation, the account also needs
an approved Business Profile and a SHAKEN/STIR trust product in Trust Hub with
the numbers assigned to it.

## Webhook signatures

Twilio signs every webhook, and both services refuse one without a valid
signature with a 403 (a 500 while the Twilio credentials are not set), in
every environment unless `TWILIO_SIGNATURE_CHECK` is `off` (below). Twilio signs the exact public URL it
called, so the check works behind a proxy or a tunnel only when
`BETTER_AUTH_URL` (texts and the voice fallback) and `WEBHOOK_BASE_URL`
(calls) are the addresses Twilio was given, scheme and host included.

`TWILIO_SIGNATURE_CHECK=off` turns the check off, so a developer can post a
webhook by hand with `curl`. It is for a development stack only: unless
`NODE_ENV=development`, the services refuse to start with it off, and they log
a warning at boot when it is. Never leave it off on a stack Twilio, or anybody
else, can reach. See
[0015](../decisions/0015-twilio-signatures-are-checked-unless-a-development-stack-says-otherwise.md).

## When the call controller is down

Twilio asks a number's voice URL, on the call controller, what to do with
each call. When that request fails (the controller is stopped, restarting or
unreachable, answers with an error, or takes too long), Twilio asks the
number's voice fallback once instead. The fallback is the API's
`/webhooks/twilio/fallback/voice`, a different process that needs neither
Postgres, Redis nor the bucket to answer. The caller hears "We cannot take
your call right now. Please try again in a few minutes." and the call ends.
There is no voicemail on this path: nothing is recorded, and the call does
not appear in call history.

The API logs each one as a warning, `Twilio asked for the voice fallback: a
voice webhook failed`, with the call's sid, Twilio's error code (such as
`11200`, Twilio's code for a webhook it could not fetch) and the URL that
failed. A run of them is the sign of an outage worth looking into. The route
checks Twilio's signature like every other webhook.

It does not help when the API goes down with the controller: a failed
reverse proxy, TLS certificate or DNS record, or the machine both run on. To
cover that, set `TWILIO_VOICE_FALLBACK_URL` to an `https` address hosted
somewhere else, such as a TwiML Bin in the Twilio Console that says your
message with `<Say>` and ends with `<Hangup/>`, and restart the API. Every
number then carries that address instead of the API's: Buy, Add and
Reconnect write it, and `GET /health/twilio` reports a number with any other
fallback as needing Reconnect, so after a change it names each number still
to be reconnected. See
[0028](../decisions/0028-the-voice-fallback-is-served-by-the-api.md).

## The account's call rate

Twilio places the calls an account asks for through its API at a limited
rate: one a second on a new account. A request over the rate is not refused;
Twilio queues the call and places it later. The setting is "Calls per second"
under Voice, Settings, General in the Console. Twilio lets an account with an
approved Business Profile raise it there, and charges for the higher rate;
there is no API that reads or sets it.

Ringing a softphone does not use that budget. A call from outside, a
transfer, an ask and a teammate being added all ring over iziphone's own
connection, everybody at the same moment, and whoever answers joins with a
call their own browser places, which is not a call asked for through the
API. See [0035](../decisions/0035-an-inbound-call-rings-by-its-offer.md) and
[0039](../decisions/0039-a-teammate-is-rung-by-the-offer-too.md).

What the rate still governs are the calls the call controller places to the
outside world: the leg to the number an agent dials, a call forwarded to an
outside number, and an outside number being added to a call. At one a
second, two of those asked for in the same second are placed a second
apart. When Twilio reports that it held one of them back, the call
controller logs a warning, "Twilio queued a call the controller placed; the
account call rate held it back", with the conversation and the wait in
milliseconds (`queueTimeMs`), never the number. A stack that logs it often,
or whose agents' outside calls start late, should raise the setting.

## Texts the webhook missed

Twilio posts each incoming text to the API once. If the API cannot answer at
that moment, during a restart, a deploy or a crash, Twilio logs error 11200 in
the Console's debugger and does not send that text again. The API reads such
texts back: ten seconds after it starts, and then every five minutes, it asks
Twilio for the incoming texts of every number that can text, and stores the
ones it does not have, with their media, in their threads. A text missed
during a restart therefore appears within about six minutes, sorted at the
time it was sent, and a STOP or START missed the same way is applied if
nothing newer from that contact on that line has been seen since.

What it reads, per line, is the account's message log for texts sent to the
number, from ten minutes before the point the previous run finished up to one
minute ago, and the media list of each picture message it stores. It reads no
further back than seven days, nor before the number was added here, and never
changes anything at Twilio. With several API instances, one of them does it
per run. A deployment without Twilio credentials skips it.

The API's log shows what it did. A warning, `Stored an incoming text the
webhook missed, read back from Twilio`, names each text it stored by message
id and line id; a run of them is the sign of an outage worth looking into.
Each run ends with an `Inbound text catch-up ran` summary. A text it cannot
read, or cannot store, is logged as an error and tried again on every run; the
line is read again from the same point until it goes through or is more than
seven days old.

A text delivered by a messaging service to its own address rather than to the
API is stored the same way, about five minutes late; the readiness warning
above is still the thing to fix. See
[0019](../decisions/0019-missed-incoming-texts-are-read-back-from-twilio.md).

## Related

- [Environment variables](environment.md) — every `TWILIO_*` and `WEBHOOK_BASE_URL` setting
- [0004. Outbound calls carry a per-call grant](../decisions/0004-outbound-calls-carry-a-per-call-grant.md)
- [0028. The voice fallback is served by the API](../decisions/0028-the-voice-fallback-is-served-by-the-api.md)
- [0019. Missed incoming texts are read back from Twilio](../decisions/0019-missed-incoming-texts-are-read-back-from-twilio.md)
- [Costs](../develop/costs.md) — what Twilio charges for
