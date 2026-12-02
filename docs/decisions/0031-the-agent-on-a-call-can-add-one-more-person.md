# 0031. The agent on a call can add one more person

Date: 2026-12-02 · Status: Accepted

Extends [0027](0027-a-hangup-ends-the-call-only-for-the-agent-talking-on-it.md).

## Context

A call had two sides: the other party (a caller, or the number an agent
dialed) and the one agent talking to them. A transfer swapped that agent for
another, but nobody could bring in a teammate to listen and help, or dial an
outside number into the conversation. Every rule in the controller assumed
one agent talking (decision 0027 says so, and names this feature as where its
rule would be extended).

## Decision

**The agent talking on a call, the host, can add one more person to it**:
a teammate, by user id, or an outside number. One party at a time, and only
on a connected call that is not on hold and has no transfer ringing.

- **Nobody is held while the added party rings.** The host and the other
  party talk on.
- **A teammate is offered the call the way a transfer offers it**: the offer
  carries `addedBy`, and a teammate who is offline, busy or on do not disturb
  is refused before anything rings. Turning the offer down fails that add
  and nothing else.
- **A number is dialed from the line the call is on.** The other party's own
  number and the line itself are refused. Being the host of a call on a line
  is what lets an agent dial from that line for that call; whether they are
  one of the line's people is not asked again. A call can be transferred to a
  teammate who is not, and they can still add a number to it.
- **A failed add leaves the call as it was**: refused, declined, unanswered
  or not dialable, the host and the other party talk on, and the host's
  softphone is told why.
- **The added party is not the host.** They cannot hold, transfer, add or
  remove anybody. Their hangup takes only them off the call; the host keeps
  it.
- **The host's hangup ends the call for everybody.** The host is still "the
  agent talking" of decision 0027, and nobody else is left in charge of the
  call. The host can also take the added party off without ending the call.
- **The other party leaving does not end a call the added party is on**: the
  host and the added party talk on until one of them leaves. While the added
  party is still ringing, it does end the call, and their ring with it.
- **Hold holds everybody the host would be talking to**: the other party and
  an added party on the call. A hold that reaches only some of them is taken
  back and answered as no hold; a resume that brought anybody back is a
  resume, and holding and resuming again brings the rest. Hold and transfer
  are refused while an added party is ringing, and transfer is refused while
  one is on the call. A hold decided while an add was being taken is taken
  back: everybody is resumed and the hold is refused, so nobody is left
  hearing the host while the call says it is on hold.

The controller keeps the add in the call's state (`addition`: dialing,
ringing, joined), taken and settled in the same versioned write as everything
else. Who is on the call reaches the softphones of the host and of an added
teammate as the `call_parties` socket event, with the reason when an add did
not go through. The write that records the join appends `call:party-added`;
the API adds an added teammate to the call's participants as `ADDED`, so the
call is in their history, and puts both kinds of party on the timeline. An
added number is on the timeline only.

## Consequences

- A call can have two agents with a leg on it at once. "The agent talking" of
  decision 0027 is still one person, the host; the added teammate is a
  participant, never the call's agent, and the call's `userId` and agent leg
  stay the host's.
- An added teammate sees the call in their history and in the call's card,
  which reads "Answered by Alex, joined by Jordan". The inbox's chain of who
  handled a call leaves an added teammate out: they handled it beside the
  host, not after them.
- There is no three-way hold or transfer: the host cannot hand the call over
  while somebody they added is on it. They take the party off first.
- The added number's leg is never taken for the other party, whatever order
  Twilio reports joins in, and a number that answers after its add was
  called off is hung up.
- Dialing out from a call is not checked against who may place calls from
  its line. Whoever hosts the call may add a number from it, including a
  teammate the call was transferred to who could not place a call from that
  line themselves.

## Left for later

- The screen: the Add button and the list of who is on the call. The
  controller and the `call_parties` event are ready for it.
- Asking the added teammate first and then handing them the call.
- Handing the call to the added teammate when the host leaves.
- More than three people on a call.
- Holding or muting one person rather than everybody.
- An added number on the call's record; today it is on the timeline only.

## Alternatives considered

- **End the call when the last agent leaves, as 0027 suggested.** Not done:
  it would leave an added teammate holding a call they did not take, with no
  host to hold, transfer or end it. The host leaving ends it, and the host
  who wants to hand over uses a transfer.
- **Hold the other party while the added party rings, as a transfer does.**
  Rejected: an add is about bringing somebody into the conversation, not
  away from it, and the agent would hear silence for as long as it rang.
- **Report an added number only through participant status.** Rejected: that
  status says a leg joined, not who added it, so `call:party-added` is sent
  for both kinds of party.
- **Several added parties at once.** Left out; one is what was asked for, and
  every rule above would need saying again for more.
