# 0042. Do not disturb for a while

Date: 2026-12-03 · Status: Accepted

Changes one rule of [0012](0012-call-availability-belongs-to-the-controller.md):
do not disturb no longer has to last until the user switches it off. Everything
else 0012 says about it stands.

## Context

Do not disturb was one switch: on until the user turned it off. People turn it
on for a meeting, a lunch, a focused afternoon, and then forget it, and every
call that should have reached them goes to voicemail until somebody notices.
They need to be able to say how long they mean, and have it end by itself.

## Decision

### What the user gets

1. The status menu turns do not disturb on for **30 minutes, 1 hour, 2 hours,
   4 hours, 24 hours or 1 week**, or **until you turn it off** as before.
   Choosing one turns it on on all the user's softphones, exactly as the
   switch did.
2. While it is on, nothing changes from 0012: every call offered to the user
   is held back (`dnd`), on every device, and they can still place calls. The
   menu, the dot's label and its tooltip say until when, in the user's local
   time ("until 3:45 PM", "until Thu 3:45 PM", the date as well a week off), or
   "until you turn it off".
3. Choosing another duration while it is on replaces the end, counted from
   now. Turning it off ends it at once. Both are the same request as before,
   with or without a duration.
4. When the end comes, do not disturb is off.
5. Teammates see what they saw: the state `dnd` in the transfer and add
   pickers. The end is told only to the user.

### The durations are fixed by the server

The list lives in `@repo/dto` (`DoNotDisturbDurationSchema`,
`DO_NOT_DISTURB_DURATION_MS`). The request names one of them
(`{ doNotDisturb: true, duration: '1h' }`); anything else is refused with 400.
It never carries a number of minutes or a time chosen by the browser, so no
softphone's clock, and no length nobody offered, gets into the controller. The
old bodies, `{ doNotDisturb: true }` and `{ doNotDisturb: false }`, still mean
"until you turn it off" and off.

### The end is on Redis's clock

The controller works out the end inside the script that turns do not disturb
on, as the moment Redis reads from `TIME` plus the duration, the clock the
claims already use. The end is kept in the user's hash (`dndUntil`) and in one
sorted set of ends, `availability:dnd-ends`, scored by it.

### An ended do not disturb never holds a call back

Whether a stored do not disturb holds at a given moment is one pure function,
`doNotDisturbInForce`: one with no end holds, one with an end holds until that
moment and not from it on. The availability read returns Redis's time with the
stored facts, and applies the function to them. So every rule that reads do
not disturb (a ring, an offer, the pickers' lookup, the user's own read) takes
an ended one for off from the moment it ends, even if nothing has written the
change yet. Turning it off at the end is only the notice.

### The notice comes within 30 seconds

Every controller process sweeps the ends at start and every 10 seconds
(`DO_NOT_DISTURB_SWEEP_INTERVAL_MS`). A sweep reads the ends that have come,
with Redis's time, applies the same function, and turns each one off with a
script that does so only if the stored end is still the one it read. That
script moves the revision on, so the user's softphones are sent
`user_availability` with the new revision. Of two sweeps that find the same
end, from two processes or two rounds, only the first turns it off, and only
it tells the user. An end the user replaced or turned off meanwhile is left
alone. Because the ends are in Redis, an end that came while the controller
was down is noticed by the sweep at start.

`user_availability` now carries `doNotDisturbUntil` (null while it is off or
has no end), and so does the own-availability answer. A softphone that was
away reads it on reconnect, as before. The teammates' lookup keeps the shape
it had.

### Still not a saved preference

Flushing Redis turns everybody's do not disturb off and forgets when it would
have ended, exactly as 0012 says of do not disturb and of every live call.

## Consequences

- A forgotten do not disturb costs at most the length the user chose.
- Each controller runs one more Redis script every 10 seconds, reading only
  the ends that have come. A sweep turns at most 500 off; more ending in the
  same 10 seconds wait for the next sweep. No call is held back meanwhile.
- A sweep whose notice fails after it turned do not disturb off (Redis lost
  between the two) sends nothing, as for every other change in 0012: the
  softphone shows do not disturb until its next change or reconnect. Calls
  reach the user from the end on either way.
- The dot can show do not disturb for up to about 10 seconds after its end
  (up to 30 if two sweeps fail); calls are not held back in that time.
- Turning off a do not disturb whose end passed but was not swept yet moves
  the revision on and tells the user, though the state they see does not
  change. That is harmless, and it keeps the script free of any decision
  about time.
- The user's own event and answer grew a field; the teammates' did not.

## Alternatives considered

- **A timer per process for each end.** Prompt to the millisecond, but lost
  on a restart and held by one process only: an end set through one
  controller would never be noticed if that one went away, and a timer in
  every process would need the same compare-and-clear anyway. Rejected as
  the only mechanism; the sweep gives the same guarantee to every process.
- **Only a field in the user's hash, scanned by the sweep.** No second key,
  but finding the ends that came means scanning every user's hash each
  round. The sorted set reads only the ends that have come.
- **A Redis key with a TTL for the end, and keyspace notifications.** Redis
  would say when it lapsed, but notifications are off by default, are not
  delivered to a process that is down at the moment, and are sent to every
  subscriber, so two processes would both announce. Rejected for needing
  server configuration and still not covering a restart.
- **Turning it off only when someone reads it.** No sweep at all, and the
  rule would still hold, but a softphone left open would show do not
  disturb until something else changed. The notice within 30 seconds needs
  someone to look.
- **A free length or a time chosen by the browser.** Rejected: the browser's
  clock is not the controller's, and a fixed list is what the menu offers
  anyway.
