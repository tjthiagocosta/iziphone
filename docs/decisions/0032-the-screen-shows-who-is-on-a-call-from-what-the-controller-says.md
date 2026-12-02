# 0032. The screen shows who is on a call from what the controller says

Date: 2026-12-02 · Status: Accepted

Extends [0031](0031-the-agent-on-a-call-can-add-one-more-person.md) and the
call bar of [0030](0030-the-softphones-status-follows-its-registration.md).

## Context

Decision 0031 let the agent on a call, the host, add one more person: a
teammate or an outside number. It built the controller side and left the
screen for later. The call bar had lost its placeholder add button when it
was docked along the bottom of the app (the change that came with 0030), and
had no way to say that a call had more than two people on it.

The controller says who is on such a call in a roster, the `call_parties`
socket event: the whole list every time, with a `revision` that grows with
each change and the reason when an add did not go through. It sends one only
for a call an added party is or was on. The softphone's own request to add
somebody is answered before, or after, the roster about the same ring,
depending on timing, and a request that got no answer may have gone through
all the same.

## Decision

- **The bar shows who is on a call from the latest roster for that call, and
  never from its own request.** A roster for another call, or one not newer
  than the one shown, changes nothing. The request only covers the moment
  before the first roster about it: it shows "Adding {name}..." and nobody
  joined. The first roster to arrive takes over from it, whatever the
  request's answer says or later says.
- **A request the controller did not answer stays where it can be called
  off.** No answer, or a server error, may mean the person is ringing, so the
  bar keeps "Adding {name}..." with Cancel and says the add could not be
  confirmed. A refusal the controller did answer (a client error, or a refusal
  code) clears it and says why, naming the teammate for the refusals that are
  about them, with the same words as a transfer.
- **Removing somebody who is already gone is not a failure.** The controller
  answers `no-party`, and the bar clears what it was showing: the add, and
  an added party a missed roster left on screen. A removal the controller
  did not answer is settled, like an unconfirmed add, by the roster without
  the party.
- **The bar says what happened on the call, not what the host did.** A ring
  that was declined, unanswered or not reachable is said with the person's
  name; an added party or the other party hanging up is "{name} left the
  call". A cancel, and the roster after the host's own Remove, say nothing.
- **An added teammate's bar has no control they cannot use.** Hold,
  Transfer and Add are not shown to them, and the list of people has no
  Remove. Before the first roster reaches them, the offer they answered
  already says whose call it is and who added them, and the bar uses that.
  Who is the host is read from the roster each time, not fixed when the call
  starts.
- **A missed roster is not read back.** The softphone does not ask the
  controller who is on the call; it waits for the next roster.
- **An ordinary call looks as it did.** It never receives a roster, and the
  bar adds nothing to it but the Add control.
- **Everything about the people on a call is forgotten when the call leaves
  the screen.**

## Consequences

- A roster that is lost leaves the bar behind until the next one arrives. A
  missed ringing or joined roster leaves "Adding {name}..." on screen and
  Hold, Transfer and Add disabled; Cancel then asks the controller, and a
  `no-party` answer clears it. A missed roster saying somebody left leaves
  them in the list and Add and Transfer disabled; Remove asks the
  controller, which answers `no-party`, and the bar then drops them from the
  roster it shows (keeping its revision, so the next roster still wins),
  without a word.
- The add request and the roster can arrive in either order without the bar
  flickering back to an earlier state.
- The host's role can move to the added teammate later (handing the call
  over when the host leaves, listed as later work in 0031) without the
  softphone deciding anything new: the roster will say who the host is.

## Alternatives considered

- **Show the request's result as the state of the call.** Rejected: the
  answer and the roster race, and an unanswered request would have to guess.
- **Read the roster back from the controller after a gap.** Not built: there
  is no route for it, and a missed socket event during a live call is rare
  enough that Cancel or Remove recovers the controls.
- **Show the added teammate the host's controls, disabled.** Rejected: they
  would read as broken rather than as not theirs.
