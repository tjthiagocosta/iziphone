# 0043. A member can be left out of a department's ring

Date: 2026-12-03 · Status: Accepted

## Context

Membership of a department does two jobs. It decides who a call to the
department's numbers rings, and it decides who belongs to the department:
who sees its conversations and calls, who may call and text from its numbers
([0011](0011-a-lines-history-stays-with-the-owner-it-was-written-under.md)),
and who has a place in its member order.

The two do not always go together. Somebody who covers a department now and
then, a supervisor who reads a team's threads, or an agent who has moved to
another team for a few weeks needs to be part of the department without its
calls ringing them. Until now the only way to stop the ring was to remove them
from the department, which also took away the threads, the numbers and their
place in the order, and putting them back meant setting the order again.

Do not disturb ([0012](0012-call-availability-belongs-to-the-controller.md))
does not cover this. It is the agent's own switch, it holds back every call
to them from every department and their own number, and it is meant for an
afternoon, not for "this team's calls are not mine".

## Decision

Each membership of a department carries an **active** flag, on when the member
joins. An administrator sets it, per member per department, from the
department's member list; each change is audited and refreshes the
department's routing cache entry.

An inactive member is not rung by the department's calls, whatever its ring
order: they are left out of a ring of everyone and skipped in the
one-at-a-time orders. Nothing else about the membership changes. They still
see the department's conversations, texts and calls, may still place calls
and send texts from its numbers, and keep their place in the member list and
the member order.

The routing cache carries the members a call rings (`ringUserIds`) next to the
members of the department (`userIds`), rather than taking inactive members out
of `userIds`, because `userIds` also says who may call out from a number. The
call controller's inbound plan rings only members on both lists. An entry
written before the field existed rings every member. A department whose
members are all inactive, or all inactive but those who cannot take the call,
goes where a department with no available member goes: its fallback, at once.

Do not disturb stays as it is and above it: activity can only leave a member
out of a ring, never put somebody in do not disturb back into one.

## Consequences

- An administrator can take somebody off a department's calls without taking
  them out of the department, and put them back where they were in the order.
- Being active is per department. Somebody in two departments can take one's
  calls and not the other's, which do not disturb cannot express.
- Calls to a user's own number and transfers or adds to them are not
  department calls, so their activity does not touch those.
- The member list grows one switch per member; the API grows one route,
  `PATCH /api/admin/departments/:id/agents/:userId`, and one audit action,
  `department.agent_updated`.

## Alternatives considered

- **Remove the member.** Already possible, but it costs them the threads, the
  numbers and their place in the order, which is what this is meant to keep.
- **A second, admin-set do not disturb on the user.** One switch for every
  department at once; it cannot say "ring me for Support, not for Sales", and
  two kinds of do not disturb on one person would read as one.
- **Leave inactive members out of `userIds`.** One list fewer in the cache,
  but an inactive member would then lose the right to call out from the
  department's numbers, which they are meant to keep.
