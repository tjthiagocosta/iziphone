# 0026. A call names every agent who handled it

Date: 2026-12-01 · Status: Accepted

## Context

A call's row in the database names one agent, `Call.userId`. A transfer used
to overwrite it with the teammate who took the call over. Two things followed.
Nothing on any screen said who had answered first: that was only in the
call's timeline, as user ids, and the web app shows no part of the timeline.
And the agent who answered lost the call: an agent sees their own calls and
their departments' calls, so on a line a person owns rather than a
department, the call left their history and their inbox the moment they
handed it over.

A call can be transferred more than once, and back to someone who already
had it, so one more column on the call would not hold who handled it.

## Decision

**A call keeps a row per agent who was on it,** in `call_participants`: the
call, the user, the agent's leg, how they joined (`ANSWERED`, `TRANSFERRED`
or `PLACED`) and when, which is the time on the event that reported it. The
rows are written by the call event subscriber in the same transaction as the
event they come from (0025).

**Who is a participant:**

- the agent who places an outbound call, from the moment it is dialled
  (`call:incoming`), so a call nobody picked up still says who placed it;
- the agent who answers an inbound call (`call:started`);
- each teammate a call is transferred to (`call:transferred`), whenever that
  event is applied, after the call's end included, since the stream keeps
  the order events were appended in rather than the order they happened.

A teammate who was rung and never answered is not one, and nor is the owner
of a line a call rang on. A call transferred from Alex to Jordan and back to
Alex has three rows. An event the controller appends twice names the same
leg and adds nothing the second time; one that names no leg has nothing to
be matched by, and would add a second row.

**`Call.userId` no longer follows a transfer.** It stays what it was before:
the owner of the line the call came in on, or the agent who answered or
placed it. The participants say who came after. The call's agent leg still
follows the transfer, because hanging up and recording go through whoever is
on the call now.

**A participant sees the call.** An agent's call scope covers the calls they
were on as well as their own and their departments', in the history, the
inbox and every lookup that goes through the scope. Supervisors and admins
see every call, as before. Seeing a call does not change what can be heard
of it: recordings follow the rules they had, a voicemail for anyone who can
see the call and the recording of the conversation for `recordings:listen`.

**The call record lists the participants in the order they joined,** each by
name, or by email for a user with no name; a deleted user is still named. The
call's card says "Answered by Alex, transferred to Jordan", and a transferred
call's inbox row adds "Alex → Jordan" to its preview.

**There is no time an agent left.** Events can be applied out of order, an
end before a transfer, and the time someone left is the one value such an
order would get wrong. Nothing on screen needs it.

## Consequences

- After a transfer, both agents find the call in their history and inbox,
  and it says who handled it, in order.
- Nothing about a call's visibility depends on `Call.userId` alone any more,
  but the column still decides it for a call no agent was on.
- A participant row names a user, so a user id that has no row would fail
  the event it came from. Every id the controller reports is a signed-in
  user's, and users are never removed, only marked deleted.
- An agent who was on a call they could not otherwise see keeps seeing it,
  their departments changing or not.

## Alternatives considered

- **Two columns on the call,** the first agent and the last. Simpler, but a
  call transferred twice loses the middle agent, and a call that comes back
  to the first one reads wrong.
- **Read who handled a call from its timeline.** The timeline holds the
  answers and transfers already, but as free-form entries meant for a log;
  the scope would have to search its metadata to decide who sees a call.
- **Keep `Call.userId` following the transfer** and add only the earlier
  agents as participants. The column would then mean "the last agent" on one
  call and "the line's owner" on another, and the first agent would depend on
  a row while the last did not.
- **A "left at" time per participant,** for a per-agent talk time. Out of
  scope, and the one field the stream's order could corrupt.
