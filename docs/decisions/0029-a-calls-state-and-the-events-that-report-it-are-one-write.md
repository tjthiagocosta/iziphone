# 0029. A call's state and the events that report it are one write

Date: 2026-12-01 · Status: Accepted. Closes the gap
[0025](0025-call-events-are-a-stream-the-api-reads-from-where-it-left-off.md)
left before the append, and makes the publish of `call:ended` it describes
best effort.

## Context

The call controller keeps each live call's state in Redis and reports what
happens to the call by appending events to the call event stream, which the
API reads into call history (0025). A change was two commands: the state was
written first, then the event was appended. When the second command failed,
for example because the connection to Redis dropped between them, the report
was lost for good. The state already said the change had happened, so every
later report of it from Twilio, and every reconciliation, found nothing left
to do and sent nothing. A call could stay "ringing" or "in progress" in
history for good, with no length.

0025 made an event that reached the stream safe. This is the gap before it:
an event that never got there.

## Decision

**A change to a call and the events that report it are decided together and
written by one script.** A decision (`CallStateChange`) says how the state
changes and which events report that change. `WRITE_CALL_STATE_SCRIPT` checks
that the state is still at the version the decision was made on. Only then
does it append the events and write the state, or remove it, in the same run.
The script either answers that it wrote, with both done, or that it did not,
with neither done.

**A decision that lost its check appends nothing.** When another write landed
first, the script writes nothing and appends nothing. The decision is made
again on the state as it now is, with the events that state calls for, and
only the attempt that takes is appended. Events are stamped with the time and
checked against their schemas when each attempt is encoded. A payload that
does not match its schema throws in the controller before the script is
called, as `appendEvent` always did.

**A decision that leaves the state as it was can still report something.**
A join that Twilio reports twice changes nothing the second time, but each
report of a join has always been sent to the timeline. Such a decision runs
the same script, which checks the version and appends without rewriting the
state. Its events are appended only if the state is still the one they were
decided on. A decision that changes nothing and reports nothing sends
nothing.

**The start of a call is the same script's first write.** It stores the new
state, adds the call to the set of live calls, and appends `call:incoming`.
It does not check a version, because there is nothing to check yet.

**The stream's layout stays defined in one place.** `encodeCallEvent` in
`packages/events` checks an event and returns the arguments `XADD` takes
after the stream's key: the trim of what is past the retention, the id, and
the two fields. `appendEvent` sends exactly those arguments. The controller
passes the same arguments to the script, one argument per event, together
with the stream's key. The script repeats none of the layout itself.

**Events that change no state of a call are appended on their own:**

- a leg's progress (`call:participant-status` for "initiated", "ringing" and
  "answered" from Twilio's call status callback);
- `call:recording-ready` and `call:transcription-ready`.

Each of these reports something Twilio did that changes nothing the
controller keeps, so there is no write for it to join. Losing one costs a
timeline line, never the call's status.

**The softphones' notice of the end is best effort.** `call:ended` is still
published on pub/sub after the write that appended it, with the payload as it
was appended, because the controller's call-ended broadcast listens there. A
publish that fails is logged at warn and does not fail the webhook. The end
is already in the stream, which is what history is built from. The browsers
lose only the early notice: an offer still goes away when its ring stops, and
history catches up on its next refresh. Failing the webhook would bring
nothing back: Twilio's next report of the same end finds the call gone and
publishes nothing.

## Consequences

- A failure between a change and its report cannot happen, because there is
  nothing between them. When the script fails, neither happened. The next
  report of the same thing from Twilio, or the next reconciliation, finds the
  change still to be made and reports it then.
- An event reaches the stream before the work the change leads to, where it
  used to come after it. The end is appended before the other legs are hung
  up, and a completed transfer before the other party is taken off hold, so
  `call:transferred` now precedes that `call:resumed` in the stream where it
  used to follow it. The API takes events in either order (0025).
- An event that does not match its schema now stops the change it reports as
  well, where the state used to be written and only the event lost. That is
  a defect in the controller either way; this way the call's state and its
  history cannot disagree about it, and the error is thrown on every report
  of the same thing until it is fixed.
- A join whose call is gone by the time its write is attempted no longer
  reports the join, since there is no write left for it to ride on.
- What can still fail inside the script is ordered so that it fails before
  anything is written. The script decodes its arguments first, then appends,
  then writes the state, and touches the set of live calls last. An append
  refused because the stream's key holds another type of value, or because
  Redis is out of memory, fails the script with nothing written. Redis checks
  a script without flags for memory only at its first write. After the
  appends, writing or deleting the state cannot fail. If the key of the set
  of live calls held another type of value, the state and the events would
  stand without the set being updated. The repair at startup puts back a
  call missing from the set, and the claim renewal drops a call whose state
  is gone.
- The script touches three keys, so it needs them on one Redis instance, as
  everything else here does. A Redis Cluster would refuse it.

## Alternatives considered

- **Keep two commands and append again on a retry.** A report that failed
  would be sent by the next report of the same thing. But that next report
  finds the change already made and cannot tell whether its event went out.
  It would have to append either way, and every event the first attempt did
  append would then be appended twice.
- **`MULTI` and `EXEC` around the write and the append.** A transaction
  cannot check the version and decide inside itself. `WATCH` could do the
  check, but it adds a round trip, and the existing write already checks
  inside a script.
- **A second script for the start of a call.** It would repeat the append
  and the set of live calls for one case. One script with a `create` action
  that skips the version check is smaller.
- **Skip the write for a decision that changes nothing, and append its
  events directly.** This would bring back the two commands this record
  removes, and an event could be appended for a state that had already
  moved on.
