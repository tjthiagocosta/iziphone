# 0038. A call names an outside number that was added to it

Date: 2026-12-03 · Status: Accepted

Changes [0026](0026-a-call-names-every-agent-who-handled-it.md) and
[0031](0031-the-agent-on-a-call-can-add-one-more-person.md) on one point:
a call's participants are no longer users only.

## Context

Since 0031 the agent on a call can add a teammate or an outside number to
it. An added teammate becomes one of the call's participants (0026), so the
call's card reads "Answered by Alex, joined by Jordan". An added number was
put on the call's timeline only, which no screen shows: the card said
nothing of it, and a call that had three people on it read as if it had two.
0031 left this for later on purpose, because `call_participants` held users
only.

The controller already reports what is needed. `call:party-added` is
appended by the write that records the party joining, and carries the
party's leg and, for an outside number, the number. A number that rang and
never answered sends no such event.

## Decision

**A participant is an agent or an outside number, never both and never
neither.** `call_participants` gains a nullable `phone_number`, and its
`user_id` becomes nullable. An agent's row names a user and no number, as
before; an added number's row names the number and no user, and joined as
`ADDED`, since being added is its only way onto a call. The one writer, the
call event subscriber, takes a type that cannot hold both or neither. The
call record publishes a participant with a `kind`, `agent` or `number`, and
the boundary schema refuses one that is not exactly one of the two. A row
that named neither, which the writer cannot produce, is left out of the
published call rather than failing the list it is in.

**An added number is stored when it joins,** from `call:party-added`, in
the same transaction as the event, like an added teammate. It is
deduplicated the same way, by its leg: an event delivered twice adds no
second row. A number added, gone and added again has two legs and two rows.

**The card names it in the same chain, in the order everybody joined,** by
the number as the card formats any number: "Answered by Alex, joined by
(555) 010-0142". It is named once however often it was added, as a teammate
is.

**Who may see a call does not change.** The call scope's "calls this agent
was on" matches a participant by user id; a row with no user gives nobody
access to anything.

**The inbox row's chain of who handled a call names agents only.** An added
number was on the call beside the agent, as an added teammate is, and the
chain already leaves an added teammate out.

## Consequences

- A call that had an outside number added says so on its card, for anyone
  who can see the call.
- `call_participants.user_id` is nullable, so a query that joins
  participants to users must expect a row without one. Today the call scope
  and the call record are the only readers.
- "Both or neither" is kept out by the writer's type and refused at the API
  boundary, not by a database constraint: the schema is pushed without
  migrations, and Prisma's schema language has no check constraint to
  declare it with. The relation to the user keeps deletes restricted, as it
  was while it was required, so deleting a user cannot leave an agent's row
  naming neither.
- The number is stored as the controller dialed it. It is not looked up in
  the contacts, so the card shows the number, not a contact's name.

## Alternatives considered

- **A separate table for added numbers.** Two tables would each hold one
  kind of "somebody who was on the call", and the card's order, which is the
  order everybody joined in, would have to be merged back from both.
- **Read added numbers from the timeline.** The timeline is free-form log
  entries; the call record would have to search their metadata, which is the
  reason 0026 gave for not reading agents from it either.
- **Name the number by the contact it belongs to.** Left out: it is a
  second contact lookup per call for a party most calls do not have, and the
  number says who it was without one.
