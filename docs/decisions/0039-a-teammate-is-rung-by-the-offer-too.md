# 0039. A teammate is rung by the offer too

Date: 2026-12-03 · Status: Accepted

Finishes what [0035](0035-an-inbound-call-rings-by-its-offer.md) left for
later: its last decision, that a teammate is still rung by a Twilio call, is
replaced by this record. The rules of a transfer, an ask and an add
([0031](0031-the-agent-on-a-call-can-add-one-more-person.md),
[0033](0033-a-transfer-can-ask-the-teammate-first.md)) stand; only how the
teammate is rung changes.

## Context

After 0035 a call from outside rang every softphone by its offer, and a
teammate brought into a call that was already answered was still rung by a
call the controller asked Twilio to place to their softphone. That left two
kinds of ring, which the softphone told apart by the offer's `ring`, with
two ways to answer, to decline and to take a card away. The teammate's ring
also still spent the account's call rate, which a transfer made in the same
second as a department's ring or a dial out could be queued behind, and its
end was read off the status callbacks of that call, so a lost callback left
the transfer or the add waiting.

## Decision

- **Every softphone ring is the offer.** A blind transfer, an ask and an
  added teammate ring the teammate the way 0035 rings a member: the write
  that takes the transfer or the add records the ring and its deadline (the
  department's ring time, thirty seconds where there is none), the offer is
  sent with `ring: 'offer'` and what it carried before, and no call is
  placed. The controller no longer asks Twilio to call a softphone.
- **Answering is the same Answer.** The teammate asks for a grant, their
  softphone places its own call, and the voice webhook puts that leg into
  the conference. What the leg becomes (the agent the call was handed to,
  the teammate the agent is asking, the added person) is decided when it
  joins, by the same rules as before. An Answer under way keeps the ring for
  six seconds.
- **A ring ends in the write that changes the call, and its card goes with
  it.** A decline, the deadline, the agent calling the transfer or the add
  off, the customer leaving, the host leaving and the call ending each end
  the ring in their own write, and the teammate is sent
  `call_offer_withdrawn`. A ring that ends while the teammate's call is on
  its way hangs that call up. A ring that runs out ends the transfer or the
  add as unanswered, as Twilio giving up on the ring did; a teammate's call
  that ends before it joins fails it by its status, as their leg ending did.
- **A missed offer is read back.** `GET /api/voice/offers` returns the
  transfer, ask and add rings as well, with the same offer.
- **A teammate with no socket is not rung.** The transfer or the add is
  refused as offline at once, as it was before, without holding anybody.
- **A queued call is reported.** When Twilio answers a call the controller
  places with a wait (`queue_time`), the controller logs a warning with the
  conversation and the wait, never the number, so an account short of call
  rate is seen in the logs.

## Consequences

- There is one kind of ring. The softphone's path for an offer the device
  is rung for is no longer used by anything the controller sends; the
  offer's `ring` stays optional in the schema so that path can be retired
  on its own.
- The account's call rate now governs only the controller's calls to the
  outside world: the outside leg of a call dialed out, a forward to an
  outside number, and an outside number being added. The call a softphone
  places to answer is its own, not one asked for through the API. See
  [Twilio](../operate/twilio.md).
- A teammate who was rung and did not answer leaves no entry for their ring
  on the call's timeline; the transfer's or the add's outcome is reported as
  before. The progress of the teammate's dialed leg (initiated, ringing,
  answered, completed) is gone with that leg.
- A teammate being rung has no leg on the call, so a request only a party
  on the call may make (cancel a transfer, read the roster) is refused as
  coming from nobody on it.
- The offer is sent before the other party is held, as before. Since the
  offer is now the ring, a teammate who answers at once can join before the
  hold lands; a blind transfer then takes the customer off hold again.
- A ring's deadline is exact to the timer on the instance that started it,
  and to within a renewal round when that instance is gone, as for 0035.

## Alternatives considered

- **Keep the Twilio ring for a single teammate.** It does not hit the rate
  the way a department does, but it kept two kinds of ring, two ways to
  answer and decline, and an end read off status callbacks.
- **Hold the other party before ringing.** It would rule out a teammate
  joining before the hold, but the offline refusal would then come after
  the customer had been held and taken off hold again.
