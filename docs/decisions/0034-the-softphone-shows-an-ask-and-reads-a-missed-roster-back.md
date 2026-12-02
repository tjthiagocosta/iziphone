# 0034. The softphone shows an ask, and reads a missed roster back

Date: 2026-12-02 · Status: Accepted

Builds the screen for [0033](0033-a-transfer-can-ask-the-teammate-first.md).
Supersedes one point of
[0032](0032-the-screen-shows-who-is-on-a-call-from-what-the-controller-says.md):
"A missed roster is not read back." The rest of 0032 stands.

## Context

Decision 0033 let a transfer ask the teammate first, and gave the controller a
route that reads back who is on a call. Nothing on screen used either. Two
agents now share a call for a while without either of them being able to hear
the person it is with, and the teammate being asked is on a call that is not
theirs yet. Both need to read what is going on from their own bar.

An ask also makes a missed roster matter more than an add did. The roster is
what tells the agent who asked that the teammate answered, and what tells the
teammate the call is now theirs. A roster sent while the socket was down is
lost, and so is one sent while the teammate's softphone still showed the call
ringing: it only takes a roster in for a call it shows as connecting or on.
The second is ordinary, not rare: when the agent who asked hangs up while the
teammate still rings, the roster that names the teammate host goes out as
their leg joins.

## Decision

- **Both agents' bars name the customer, and say who they are talking to.**
  While the two talk, the status line reads "On hold · talking to {name}" on
  both bars, the teammate's name on the agent's and the agent's on the
  teammate's. A hold is what the line has always explained first, and here it
  is the thing each of them must not forget: the customer cannot hear them.
  Before the teammate answers, the agent's line reads "Asking {name}...".
- **The picker asks how, and the blind way stays one key away.** Picking a
  teammate offers "Transfer now" and "Ask first". "Transfer now" comes first
  and has the focus, so a blind transfer from the keyboard is one more Enter.
- **The agent's controls follow the ask.** While it rings, the ask is a
  transfer like any other: Cancel, and nothing else of the host's. Once a
  roster says the teammate is on the line, "Complete" takes Transfer's place.
  A complete in flight reads "Transferring to {name}..." and leaves nothing to
  press. A complete refused as already settled clears the ask with nothing
  said, as a cancel does; any other refusal says why and leaves the ask; one
  with no answer says the transfer could not be confirmed and leaves both
  Complete and Cancel. The controller's answer to a complete marks the call
  handed over as the `completed` outcome does, whichever comes first.
- **The teammate has no control they cannot use until a roster names them
  host.** Before any roster, the offer says the call is an ask, and their bar
  has Mute, Keypad and End, as an added teammate's does. The roster that
  names them host gives them the host's controls and says "{name} transferred
  the call to you", and no other notice: the agent who asked dropping off the
  roster is the handover, not somebody leaving.
- **A roster is read back at two moments, and applied as an event is.** Each
  time the socket connects while a call is connecting or on, and when a call
  that rang in from an add or an ask connects. What comes back goes through
  the same function as the `call_parties` event: the same check of which call
  it is for and the same revision rule, so a read older than the roster shown
  changes nothing. A read that is refused, or gets no answer, changes and
  shows nothing: the controller refuses a teammate whose join it has not
  recorded yet, and sends the roster as an event once it has. There is no
  timer and no polling.
- **`held` on a roster is believed in exactly two cases**: the roster makes
  the user the host, who had no hold of their own until then, or it settles
  an ask whose outcome was missed. Otherwise the softphone's own hold stands,
  so a roster that crossed the user's own hold or resume on its way never
  undoes it.
- **A missed outcome is settled by the roster.** A roster with no ask, newer
  than one that named this ask, ends it on the agent's bar with nothing said,
  holding as the roster says. A roster with no ask seen before any with it
  settles nothing: it can be a read asked before the ask began.
- **A new ask starts clean.** Starting a transfer drops whatever the shown
  roster still said about an earlier ask, whose ending roster was missed, so
  asking the same teammate again reads as ringing until a roster about this
  ask says otherwise.
- **Only a roster about an add takes over from the request.** A read can now
  reach a host whose Add is still being asked for, and it names nobody
  added. The add stands until a roster lists the party, says why an add
  ended, or no longer has a party that rang or joined.
- **Everything about an ask is forgotten when the call ends.**

## Consequences

- An ordinary call looks as it did. Its host may now be read a roster after a
  reconnect; it names the customer and them, and changes nothing on screen.
- A missed roster costs at most the time until the next reconnect or the next
  roster, instead of until the user presses Cancel or Remove. 0032's
  recoveries by Cancel and Remove still work.
- What a read cannot fix stays: an agent who ended the call while the two
  talked, and then missed the `completed` outcome, reads "Call ended" instead
  of "Call transferred" (a Complete is marked by its own answer); a missed
  failed outcome on the agent's side is settled by the roster that follows
  it, which says nothing about why.
- The teammate's bar trusts the offer until a roster comes. If the roster that
  hands them the call is lost and no reconnect follows, they keep Mute,
  Keypad and End only; the call works, and the next roster or reconnect gives
  them the rest.

## Alternatives considered

- **Show the teammate the host's controls, disabled, during the ask.**
  Rejected for the reason 0032 gave for an added teammate: they read as
  broken rather than as not theirs yet.
- **Poll the roster during an ask.** Rejected: the two moments above are when
  a roster can have been lost, and polling would hide a controller that stops
  sending them.
- **Read the roster back on every call that connects.** Rejected: an
  ordinary call's host has nothing to learn from it, and the read would be
  one more request on every call.
- **Believe every roster's `held`.** Rejected: a roster built just before the
  user's own hold or resume would arrive after it and undo it on screen.
