# 0033. A transfer can ask the teammate first

Date: 2026-12-02 · Status: Accepted

Extends the transfer of [0027](0027-a-hangup-ends-the-call-only-for-the-agent-talking-on-it.md)
and the roster of [0031](0031-the-agent-on-a-call-can-add-one-more-person.md)
and [0032](0032-the-screen-shows-who-is-on-a-call-from-what-the-controller-says.md).
Its state and events are written as [0029](0029-a-calls-state-and-the-events-that-report-it-are-one-write.md)
says.

## Context

A transfer was blind: the agent picked a teammate, the other party was put on
hold, the teammate's softphone rang, and whoever answered had the call. The
agent could not tell the teammate who was waiting or why before handing them
the call, and a teammate who answered and could not help had to transfer it
back. Agents asked to talk to the teammate first, with the other party
waiting, and to decide after that conversation whether to hand the call over.

## Decision

**A transfer can ask the teammate first.** The same request starts it, with
`askFirst: true`; without it a transfer is blind and nothing about it
changes.

- **Asking is refused exactly as a blind transfer is**, and starts the same
  way: the other party is held before the teammate rings (a call already on
  hold stays on hold), and the teammate is offered the call with
  `transferredBy: { userId, askFirst: true }`. The offer's `from` is still the
  other party, so the teammate sees who is waiting.
- **A teammate who answers talks to the agent alone.** The other party stays
  on hold and hears neither of them. The call stays the agent's: nothing
  reports a transfer, the agent's leg stays, and the agent's controls stay
  theirs. Hold, resume, another transfer and an add are refused until the ask
  is settled, as they are while a blind transfer rings. The teammate is busy
  for other calls from the moment they ring until their leg is gone.
- **The agent completes it, or takes the call back.** Completing
  (`POST /api/voice/calls/:legUuid/transfer/complete`) makes the teammate the
  call's agent in the write that reports `call:transferred`, the same event a
  blind transfer reports when its teammate answers. Then the other party comes
  off hold, the agent is told the transfer `completed`, and only then is their
  leg released. It is refused (`transfer-ringing`) until the teammate has
  answered, and to anybody but the agent who asked. When Twilio refuses the
  resume, the call stays marked as on hold, so the teammate's own Resume
  brings the other party back.
- **One rule for a transfer that is off, the blind one.** However it ends
  without a handover, the other party comes back to the agent who asked, off
  hold, the teammate's leg is hung up, and both softphones are told why: a
  cancel is `cancelled` whether the teammate was ringing or talking, a ring
  that ends keeps the blind reasons (`declined`, `no-answer`, `unavailable`),
  and a teammate who answered and then hangs up, or whose leg drops, is a new
  reason, `left`. If the agent who asked has left by then, the blind rule
  applies too: a caller goes to voicemail, and a number we dialed is hung up.
- **What the agent's hangup means depends on where the ask is.** While the
  teammate rings, it is today's rule for a blind transfer: the agent leaves
  alone, the other party waits on hold, and a teammate who then answers has
  the call outright, with nobody left to ask them anything. While the two
  talk, the agent leaving hands the call over: the transfer completes in the
  write that takes the agent's leg off, with the same `call:transferred`. The
  teammate's hangup while they talk takes only their own leg off, and calls
  the transfer off as `left`.
- **The other party leaving ends the call for everybody**, at any point of
  the ask.
- **The softphones are told who is on the call.** While the ask goes on, the
  `call_parties` roster reaches the agent, and the teammate once they
  answered. The parties are still the other party and the agent as host; the
  ask sits beside them as `ask: { askedBy, userId, status }`, `ringing` or
  `on-call`, and `held` says whether the other party is on hold. When the ask
  is settled, the next roster has no `ask`: after a handover it names the
  teammate as host and goes to them, after the ask is off it goes to the
  agent (and to a teammate who had answered). Both are sent after the resume,
  so their `held` is what Twilio did. A softphone that missed one reads the
  same roster, at the same revision, from
  `GET /api/voice/calls/:legUuid/parties`; the host, an added teammate who
  joined, and a teammate an ask is talking to may read it, and nobody else.

The controller keeps the ask in the call's state as a flag beside the pending
transfer (`transferAsksFirst`), set and cleared with it. The teammate's leg,
once it answers, is an agent leg of the call that is neither ringing nor the
agent's, so every rule about legs, claims and hangups already counts it.

## Consequences

- **The two agents' conversation is on the call's recording.** The call is
  recorded as one conference, and holding the other party does not stop it;
  whatever the agents say to each other while the other party waits is in
  the recording, as the hold music is.
- The call's history reads as before. An ask that is called off adds nobody
  to the call's participants and leaves its talk time alone; the teammate's
  answer and hangup are on the timeline only. A completed ask reads exactly
  as an answered blind transfer.
- A roster now reaches the host of an ordinary two-party call while it asks
  somebody first. A softphone that does not ask first never receives one, so
  0032's "an ordinary call never gets a roster" still holds for it.
- A roster carries `held: true` whenever the call is on hold, the rosters of
  an add included; it is left out otherwise, so a softphone that ignores it
  reads them as before.

## Left for later

- Sending the other party to voicemail from the ask.
- Bringing the other party into the conversation, making it a call of three.
- Asking an outside number first.
- Any transfer, asked or blind, while somebody is added to the call; it stays
  refused.
- Handing the call to a teammate who was added to it.

## Alternatives considered

- **Show the teammate being asked as a party of the roster, with a new
  role.** Rejected: the softphone names every role it knows and would not
  build against a role it does not, and the teammate is not on the call the
  other party is on. The ask sits beside the parties instead.
- **Report the ask's start and end as call events.** Not done: nothing the
  API keeps changes until the call changes hands, and the handover is already
  `call:transferred`. The teammate's legs are on the timeline through their
  participant status.
- **Treat the teammate's hangup while talking as a decline.** Rejected: they
  did answer, and "declined" would tell the agent they never picked up. The
  teammate's own "turn it down" (a reject from their softphone) is still a
  decline.
- **Let the agent's hangup while the two talk call the transfer off.**
  Rejected: the other party would be left with nobody, or sent to voicemail,
  while a teammate who knows the call is on the line. Handing over is what
  the agent leaving the two of them means.
