# 0041. Ring orders, and ringing before the hold music

Date: 2026-12-03 · Status: Accepted

## Context

An administrator can choose four ring orders for a department's open hours:
everybody at once, a fixed order, round robin and longest idle. The call
controller rang only the first two as their names say. Round robin and
longest idle rang every member at once, so a department that chose them got
the ring of everyone under another name.

Both orders need something the call's own state does not hold. Round robin
needs to know where the previous call started, across calls and across
controller instances. Longest idle needs to know when each member last
finished a call. Decision
[0012](0012-call-availability-belongs-to-the-controller.md) kept each user's
`availableSince`, the moment they last became free to be offered a call, for
a future longest-idle order; it is not used yet.

Separately, a caller waiting for an agent waited in the call's conference to
the hold music from the first second. A caller who has just dialed expects
to hear the line ring; music at once reads as being put in a queue before
anybody was asked.

## Decision

**Round robin.** A department's calls take turns over its member order: the
first call after the order is set starts with the first member, each call
after starts one member further on, and the turn wraps round after the last.
The turn runs over the whole member order, inactive members included, so the
turns stay where they are when a member is switched active or inactive. A
member who cannot be rung when their turn comes is passed over to the next
one down, and the turn is still used up. Adding, removing or reordering
members starts the turns again from the first member. The turn is taken
once, when the call arrives, with a compare-and-set in Redis, so two calls
that arrive together take different turns.

**Longest idle.** When the call arrives, the members it may ring are ordered
by the end of the last call each of them talked on, oldest first, on Redis's
clock. A call counts when the member talked on it: answered, placed and
answered at the other end, or joined by a transfer, an ask or an add. A ring
they let run out or declined, a call they placed that nobody answered, and
time spent offline or in do not disturb, do not move it. A member with
no call on record counts as idle the longest. Ties keep the member order.

**Both** are rung like a fixed order, over the queue decided when the call
arrived: one member at a time, each at most once per call, for the ring
duration. A decline, a ring that runs out and a member who cannot be rung
move the call on to the next member. When nobody is left, the caller goes
where a fixed order sends them, with the same words.

The turn of each department and the last call end of each user are kept by
the call controller in Redis, under prefixes in `@repo/events`, with no
expiry. Like do not disturb, they are lost when Redis is flushed: the turns
start again from the first member, and longest idle rings in the member
order until members finish calls again.

**Ringing first.** An inbound call that rings softphones (any department
order, or a user's own number) waits in its conference on a wait route of
the call controller instead of the hold music. The route is a Twilio webhook
and checks the signature like every other. It answers with one `<Play>` and
a `<Redirect>` back to itself, so Twilio asks again after every play, and
chooses the sound from the call as it stands: a ringback tone while the
first ring is on, the hold music once that ring ended unanswered and the
call moved on, and the hold music for a call that is no longer waiting for
an agent. The tone (440 Hz and 480 Hz together, two seconds on and four
off) is a WAV the controller generates in memory and serves on a public
route. Every other wait keeps its sound: hold, transfer, ask, add, a forward
to an external number and voicemail.

## Consequences

- A department that chose round robin or longest idle now gets what the
  console says.
- The controller keeps two new kinds of Redis key with no expiry: one per
  department that has rung by round robin, one per user who has talked on a
  call. Both are small and bounded by the number of departments and users.
- A round-robin turn is taken whenever a call reaches the department's open
  hours ring, even if nobody can be rung, so the turns follow the calls
  rather than the answers.
- `availableSince` stays unused.
- The caller hears ringing, then music. The switch happens at the end of a
  ringback play, so the music starts up to one cadence (six seconds) after
  the first ring ends.
- Twilio fetches the wait route again after every play for as long as the
  caller waits; each fetch reads the call's state once. The hold music for a
  caller waiting for an agent is now a `<Play>` and a `<Redirect>` per pass
  of the track, not Twilio's own loop, so each pass costs one webhook round
  trip.
- What a caller hears now depends on the call controller answering the wait
  route. When it cannot read the call, it answers with the hold music and
  the same `<Redirect>` rather than an error, because a wait URL that fails
  leaves the conference not fully set up. A controller that does not answer
  at all leaves the caller with what Twilio plays then, which a live call
  has to show.
- When the turn or the last call ends cannot be read from Redis, the call
  rings the member order from the first member, as a fixed order does,
  rather than failing the webhook and sending the caller to the voice
  fallback.

## Alternatives considered

- **A rotation that follows who answered last.** Starting each call after
  whoever answered the previous one spreads answered calls rather than first
  rings. It would leave the turn stuck on a member who never answers, ties
  the order to outcomes the call learns only later, and reads less plainly
  in the console than "each call starts one further on".
- **Idle measured from becoming available.** `availableSince` from 0012
  moves whenever a member goes offline and back, or switches do not disturb
  off, so somebody who just reconnected would look freshly busy, and somebody
  who went offline for an hour would lose their place. The end of the last
  call they talked on is what "idle the longest" means to the people being
  rung.
- **A ring tone on the `<Dial>`.** Twilio's `<Dial ringTone>` plays to the
  caller while a dialed number rings, but here the caller is in a conference
  and nobody is dialed: softphones are rung by the offer
  ([0035](0035-an-inbound-call-rings-by-its-offer.md)). It cannot say when
  the first ring ended.
- **A hosted ringback file.** A file in the bucket or on a third-party host
  would need uploading on every stack and would be one more thing to be
  missing. The tone is a few lines of arithmetic, so the controller makes it
  and nothing has to be provisioned.
