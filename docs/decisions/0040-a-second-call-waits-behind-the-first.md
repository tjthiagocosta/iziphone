# 0040. A second call waits behind the first

Date: 2026-12-03 · Status: Accepted

Changes item 5 of [0012](0012-call-availability-belongs-to-the-controller.md)
and the rule's signature, and adds a step before the grant of
[0035](0035-an-inbound-call-rings-by-its-offer.md).

## Context

[0012](0012-call-availability-belongs-to-the-controller.md) left call waiting
out: a user on a call was never offered another, because the softphone could
hold only one. The call settings then brought the switches for it: a
department's **Call waiting** (with ring everyone at once only) and a user's
own, for calls to their own number. Both are off by default, and were stored
and cached with nothing acting on them.

Two things stood in the way. The Twilio Voice SDK carries one call per
`Device`: `connect()` refuses a second while one is active, and accepting an
incoming call disconnects the active one. And the agent's microphone feeds
every call they have a leg on, so a call that only holds its other party
would still hear, and record, the agent talking on the second.

## Decision

**Who is rung.** A call to a user's own number with their call waiting on,
or to a department that rings everyone at once with its call waiting on,
first rings as before: only people who are free. When that rings nobody,
it rings, as a second call, those of the same people who are on exactly one
call they could set aside: they are the agent talking on it, it is
connected, and no transfer or ask is going on and nobody being added is
dialing or ringing (a party already added is held with the call). Do not
disturb, offline and inactive members are left out as before, a member on
two calls is never rung, and a department never rings a busy member while
anyone was free when the call came in. A one-at-a-time order never rings
anybody busy.

The availability rule takes the call a second call may wait behind:
`decideAvailability(facts, forCall, waitingBehind)`. Its claim, and the
offered call's, do not make the user busy; any other does. The claim is
taken at the revision the rule read, as every claim is, so no third call
slips in. Which call a user may wait behind is decided by the call
controller's flow from the live calls' state, since only the calls know
who can set theirs aside.

**Setting a call aside.** The softphone answers a second call with a second
`Device` of its own, unregistered, so each call keeps its own Twilio call,
leg and conference, and every rule of 0027 and 0029 to 0035 applies to each
unchanged. Before the second answer is granted, the controller sets the
first call aside: everybody the agent talks to there is put on hold, as the
Hold button does, then the agent's own leg there is muted, so it only
listens, and the call's state records `hostAside`. The hold and resume reach
the call's history as `call:held` and `call:resumed`. If either step fails,
or the call's state cannot record it, what was applied is taken back and the
answer is refused `provider-error`; the ring goes on. The answer grant is
stamped once the call is aside, so setting it aside does not shorten the
grant's 10 seconds; the 6 seconds the call is kept for the agent are counted
from the press, as in 0035.

A call set aside for an answer that is never used (the second `Device`
fails, the grant expires, the caller hangs up first) stays aside until the
agent presses Resume on it: nothing takes it back on its own. The softphone
therefore offers Resume on a call set aside even when no second call is
showing.

**One window.** The answer names the agent's own leg on the call to set
aside (`setAside`). A window that does not carry that call cannot name it
and is refused `on-call-elsewhere`, so both calls are always in one window.
An answer is also refused `cannot-hold` while the other call cannot be set
aside, and `two-calls` for a user who already has two. A refusal is an
answer the softphone words, with the call left to answer again.

**Resume.** `POST /api/voice/calls/:legUuid/resume` brings back a call set
aside. The call the agent is talking on, which the same window names, is set
aside first, so Resume is the swap; then the agent's leg is unmuted and
everybody resumed. A Resume that cannot bring the call back leaves the agent
where they were: the call stays aside with their leg muted again (or is gone,
when its caller left), and the call the swap set aside is taken back, its
party resumed, the agent unmuted and the mark cleared. Nobody hears the agent
on a call they did not choose. If the call comes back but its state cannot
record it, it still reads as aside, and a second Resume, which finds nothing
left to unmute or resume, clears it. When the call the agent talks on ends, the other stays aside
until they press Resume. A call set aside refuses every other control with
`call-set-aside`; hanging up ends it as any host's hangup does.

A declined second call is a decline as in
[0009](0009-declining-a-call-stops-your-ring-only.md): when it was the last
ring, the caller goes to voicemail as for any unanswered ring.

## Consequences

- A busy agent can take a second call and switch between the two, with two
  at most. The first call's history shows its hold and resume.
- The call set aside records nothing of the agent's other call, and its
  other party hears hold music, which is never recorded.
- Each answer behind a call and each Resume is two participant updates on
  Twilio before the agent talks; a failure is a refusal, and what it applied
  is taken back. Taking back is tried step by step, and a step Twilio
  refuses there is only logged: the agent has been refused already, and the
  call is left as close to how it was as Twilio allows.
- Every answer and resume reads the state of every live call once, as
  reading back the rings already does.
- A member who becomes free while a call rings the busy members is not rung
  for it: the rule binds the moment of the offer.
- Dialing out while on two calls is not limited here; dialing out stays
  unconditional, as 0012 has it.

## Alternatives considered

- **One leg, moved between the two conferences.** One Twilio call for the
  softphone, redirected into the second call's conference and back. It
  makes one leg belong to two calls, so every route keyed by a leg becomes
  ambiguous, a hangup in one conference is never seen by the other call,
  and every path that ends a call would have to park the leg instead of
  hanging it up, against 0027 and 0029.
- **One Device, two calls.** The SDK does not allow it.
- **Holding the agent's own leg instead of muting it.** It would play hold
  music into the agent's ear over the second call.
- **Setting the first call aside when the second joins.** A hold that then
  failed would leave the first call's party hearing the second.
- **A separate Swap.** Resume on the call set aside does the same.
- **A socket event for a call set aside.** Both calls live in one window,
  which learns everything from its own requests.
