# 0035. An inbound call rings by its offer

Date: 2026-12-03 · Status: Accepted

Changes how [0009](0009-declining-a-call-stops-your-ring-only.md) is carried
out, and what it took a decline from: what a decline means stands. Follows
the shape of [0004](0004-outbound-calls-carry-a-per-call-grant.md) for the
grant, and [0029](0029-a-calls-state-and-the-events-that-report-it-are-one-write.md)
for where a ring's end is decided.

## Context

To ring a softphone, the controller asked Twilio to place a call to it, one
request per member, and sent the offer the card is drawn from over the socket
beside it. Two things followed from the ring being a Twilio call.

Twilio places the calls an account asks for through its API at a limited
rate, one a second by default, and queues the rest. A department set to ring
everybody at once therefore rang its third member seconds after its first, on
any account that had not paid for a higher rate (issue #28). The same budget
is shared with every other call placed in that second.

And the card depended on a call that might not have reached the device. An
Answer pressed before the ring arrived could only be remembered for when it
did, and the card of a member whose ring was still queued when a colleague
answered had nothing to take it away: no ring ever stopped on that device
(issue #29). Who was ringing, who had declined and when a ring was over were
read off the status callbacks of those calls, so a lost callback left a ring
that never ended.

The softphone already holds a socket to the controller, and the offer already
travels on it.

## Decision

- **The offer is the ring.** For a call from outside the controller places
  no call to a softphone. The call's state names the users it rings and when
  each ring runs out, and each is sent `incoming_call` with `ring: 'offer'`.
  The softphone shows the card and plays the ring itself. Everybody rung at
  once is rung in the same instant, on any account.
- **Answer asks for the call, then joins it.** The softphone asks the
  controller (`POST /api/voice/offers/:conversationUuid/answer`). The first
  to ask is given a single-use grant, good for ten seconds, and places a
  call through Twilio that carries nothing else; the voice webhook takes the
  grant back and puts that leg into the call's conference. Which call is
  answered, and by whom, are read from the grant, never from what the
  browser sent, as for a call dialed out.
- **Joining answers the call; pressing first only keeps it.** The call is
  kept for whoever pressed first for six seconds. Anybody who presses
  meanwhile is told who is answering, and their card stays. If the join
  comes, the call is theirs and every other card closes; if it does not (no
  microphone, no network), the six seconds run out and the call is there to
  answer again, still ringing. The first leg to join the conference has the
  call, as it always did, so two softphones can never both be told they
  answered.
- **A ring ends by the controller's rule, in the write that changes the
  call.** Answered, declined, out of time, or the call over: one write ends
  the ring and decides what follows (keep ringing the others, ring the next
  in the order, voicemail). A timer ends a ring at its deadline; the round
  that renews the call claims every thirty seconds ends any ring whose
  deadline was missed, by a restart or by another instance having started
  it. A ring is kept going for as long as the call is kept for an answer
  under way.
- **A card goes when its ring does.** Every softphone whose ring ended is
  told `call_offer_withdrawn`. A softphone asks which calls ring its user
  when its socket connects (`GET /api/voice/offers`), so a withdrawal or an
  offer sent while it was away is made up for, and a page opened in the
  middle of a ring shows it.
- **A decline is said once.** For these calls the softphone sends
  `call_reject` and nothing else. The controller honours it from a user the
  call rings, ends that ring in its own write, and moves the call on at
  once; it no longer hangs up a leg and waits for Twilio to report it.
- **The softphone's words.** The card says "Connecting..." while its answer
  is under way, "{name} is answering" when a teammate pressed first, and
  "You are answering in another window" when the user did, elsewhere. Ending
  the call from the bar before the join has happened is a decline.
- **The ring is a generated tone.** Two tones, two seconds on and four off,
  made in the page, so there is no sound file to ship. A browser does not
  let a page make sound before the user has clicked or typed in it; the
  card is then silent.
- **A teammate is still rung by a Twilio call.** A transfer, an ask and an
  added teammate ring one softphone, where the rate does not bite, and each
  has rules of its own tied to that leg. Their offers carry no `ring`, and
  the softphone answers them on the device as before. They are to move to
  the same ring later.

## Consequences

- Ringing everybody at once no longer depends on the account's call rate,
  and a department's ring costs no call until somebody answers. The rate
  still governs the calls the controller does place: the outside leg of a
  call dialed out, a forward to an outside number, and the ring of a
  transfer, an ask or an add. See [Twilio](../operate/twilio.md).
- Answering has one request more than accepting a call that was already
  ringing the device: Twilio asks the controller what to do with the
  softphone's call. The answer is a lookup in Redis.
- A member an inbound call rang and who did not answer leaves no entry on
  the call's timeline: there is no leg whose progress could be reported.
  The call still reads as missed, and names whoever answered.
- There are two kinds of ring until the teammate rings move over, and the
  softphone tells them apart by the offer's `ring`. The answer remembered
  for a ring that has not reached the device stays for the second kind only.
- A softphone with no socket is not rung. It was not offered the call
  before either: who is online has always been who holds a socket.
- A ring's deadline is exact to the timer on the instance that started it,
  and to within a renewal round, thirty seconds, when that instance is gone.
- What is left open: an Answer or a decline pressed in the instant between
  the offer being sent and the ring being recorded is answered as if the
  call were gone, and the card closes; a softphone that was granted the call
  and could not place its own keeps the call from the others for the rest of
  the six seconds; a call turned away at the webhook (its grant ran out) is
  heard as a spoken sentence on a call that looks connected for a moment.

## Alternatives considered

- **Raise the account's call rate.** Rejected as the fix: it is a paid
  setting on each customer's own Twilio account, with no API to read or set
  it, and it leaves the card tied to a call that may not have arrived.
- **Have Twilio ring every member from one instruction on the caller's
  leg.** Twilio does not rate-limit that, and connects the first to accept.
  Rejected: it caps a ring at ten members, takes the caller out of the
  conference every call here is built on, and leaves who is ringing, who
  declined and whose turn is next in Twilio's hands, where a fixed order
  and a decline that moves the call on could not be told apart.
- **Keep the Twilio ring and only add the withdrawal.** It would fix the
  card that stays, not the late ring.
- **Give the call to whoever pressed first, with no join.** Rejected: a
  softphone that pressed and then could not place its call would have taken
  the call from colleagues who could.
- **A ring sound file.** Rejected for now: a file to choose, license and
  serve, where a generated tone does the job until ring sounds are a
  setting.
