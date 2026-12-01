# 0025. Call events are a stream the API reads from where it left off

Date: 2026-12-01 · Status: Accepted. Supersedes the "pub/sub for call
lifecycle events" part of the decision and the "can disagree if an event is
lost" consequence of
[0001](0001-two-services-one-database.md), and the paragraph of
[0013](0013-a-call-nobody-answered-stays-missed.md)'s context that describes
call events as at most once and handled concurrently, with its "repeating one
adds a second timeline entry" consequence.

## Context

Call history is written by the API from events the call controller sends
(0001). Until now those events crossed Redis pub/sub, which hands a message to
whoever is subscribed at that moment and keeps nothing. Every event sent while
the API was restarting, being deployed, or reconnecting to Redis was gone: a
call that rang and ended in that window was never stored, and one that started
before it and ended inside it stayed "in progress" for good. Nothing reported
the loss.

The API also handled each message as it arrived, concurrently, so two events of
one call could be written in either order, and an event handled twice wrote
its timeline entry twice.

## Decision

**The controller appends every call event to one Redis stream,
`telephony:call-events`,** with its channel and its payload as two fields. The
append trims entries older than seven days in the same command (`MINID ~`), so
the stream is bounded by time rather than by count. `call:ended` is also
published on its pub/sub channel after it is appended, with the same payload,
because the controller's own call-ended broadcast to the browsers listens
there. No other event is published. The command (`call:hangup`) and the
notification (`message:activity`) stay on pub/sub: both are only useful the
moment they are sent.

**The API reads the stream from a cursor it keeps in Postgres.** The cursor is
one row, `call_event_cursors`, holding the id of the last entry applied. On the
first start it is created at the beginning of the stream, so whatever the
stream holds is applied; the API never starts from "now".

**Each entry is applied exactly once, in one transaction.** Its first
statement moves the cursor from the entry before to this one, and only where
the cursor still names the entry before. The entry's own writes follow in the
same transaction. So the cursor and the writes commit together or not at all,
and an entry read again, after a restart or by a second API instance, finds the
cursor already past it and changes nothing. When that first statement finds
the cursor moved, another instance got there first: this one reads the cursor
again and carries on from it. This rests on two things: Postgres takes the
cursor row's lock on that first statement and holds it to the commit, so two
instances apply entries one after the other, never side by side; and stream ids
only grow, so the cursor names a place in the stream exactly.

**Work an entry needs beyond the database waits for the commit.** Copying a
recording out of Twilio takes seconds and talks to the network, so it does not
run inside the transaction: the entry registers the recording, and the copy
starts once that has committed, one copy at a time, without holding up the
entries after it. A copy that fails, or that never ran because the API stopped,
is owed, and the retention sweep tries owed copies again.

**An entry that cannot be applied is passed over, loudly.** An entry that is
not an event the API knows, is not JSON, or does not match its channel's schema
moves the cursor on its own at once. An entry whose writes fail for a reason
of their own (a value or a constraint the database refuses, a query Prisma
rejects, a bug in a handler) is tried again with a growing pause, and after
five such attempts the cursor moves on alone. Either way the API logs it at
error with the entry's id and the reason or the channel, never the payload.

A failure of the database itself is never the entry's fault and never counts
as an attempt, at whatever point of the transaction it comes: a database that
cannot be reached, a connection lost or closed, a deadlock or write conflict,
a lock or a transaction that ran out of time, too many connections, a server
shutting sessions down in a failover, a write refused because the server is
read-only, or any Postgres error whose SQLSTATE is about the server rather
than the statement (classes `08`, `40`, `53`, `57` and `58`, and the states
`55P03`, `25006` and `25P03`). Such an entry is tried again, with the same growing pause,
for as long as it takes, logged at warn: the stream waits for the database
rather than skipping what it could not write. The rule is
`apps/api/src/calls/call-event-failure.ts`.

**The stored time of a call is the time of its event.** An entry may be
applied seconds or hours after it was appended, so the call's `createdAt`, each
timeline entry's time and a recording's `createdAt` are the time on the event,
not the time the API wrote them.

## Consequences

- An API restart, a deploy or a dropped Redis connection no longer loses call
  history: the API applies what it missed when it comes back, in the order it
  was appended.
- Stream order is the order the controller's webhooks appended the events, and
  two webhooks of one call can run side by side, so a call's `call:started`
  can still land after its `call:ended`, and `call:missed` after either. The
  guards that make the result independent of order stay: the end never
  overwrites `missed` (0013), and a start moves a call to "in progress" only
  from "ringing".
- An event the controller appends twice is two entries and still writes two
  timeline entries. What no longer happens is one entry being applied twice.
- An API down for more than seven days loses the entries trimmed in the
  meantime, without a warning: on its return it reads on from the oldest entry
  left. Seven days is far longer than any restart or deploy.
- The stream now holds what the events carry for those seven days, including
  callers' phone numbers and voicemail transcripts, where pub/sub kept nothing.
  Whoever can read the stack's Redis can read them.
- Redis is now where events wait, so it must keep its data across a restart:
  persistence on, and an eviction policy that cannot remove the stream (not
  `allkeys-*`). See [Deploying](../operate/deploy.md).
- A failed append still fails the webhook that sent it, as a failed publish
  did.
- With several API instances, all read the stream and one applies each entry;
  the others find the cursor moved and follow it.

## Alternatives considered

- **Keep pub/sub and make the handlers tolerate repeats.** It does nothing for
  the events sent while nobody is listening, which is the loss that matters.
- **A Redis consumer group** (`XREADGROUP` and `XACK`). Redis would keep the
  position, but the acknowledgement is a second write outside the Postgres
  transaction: an API that stops between its commit and its acknowledgement
  gets the entry again, so every handler would have to be safe to repeat,
  and entries left pending by a stopped instance need claiming. A cursor that
  commits with the writes needs neither.
- **The controller writes call history over HTTP to the API.** The API would
  apply each event as it came, but a webhook would then wait on the API and
  on Postgres, which 0001 exists to prevent, and an API that is down would
  still lose what it was sent.
- **The controller writes an outbox in Postgres.** The controller has no
  database access, by 0001's design.
