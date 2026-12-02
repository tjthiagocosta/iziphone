# 0027. A hangup ends the call only for the agent talking on it

Date: 2026-12-01 · Status: Accepted

## Context

A call is a conference with one outside party and the agent talking to them.
Other people have a leg around it without talking on it: the members a
department call is ringing, the teammate a transfer is ringing, and the agent
who handed a call over, until their leg has dropped.

A hangup reached the controller two ways, and they did not agree on who may
end a call:

- The softphone asks on the controller's voice route, by the leg it is on.
  The route checked the leg against the live call, and around a transfer a
  hangup released only the leg of the agent who sent it. Before anybody had
  answered, though, a hangup from a member the call was ringing ended it for
  the caller and for every other member still ringing.
- The API's `POST /api/calls/:conversationUuid/hangup` publishes a command.
  The API checked only that the user can see the call, and the controller
  ended the call for everybody. A user sees every call of their departments,
  and since decision 0026 every call they handled, so a colleague who was
  never on a call could end it, and so could the agent who had transferred it
  away, on the teammate who was talking.

## Decision

One rule, in the controller, for both ways in (`planHangup` and
`CallFlow.hangUp`): a hangup is about the leg of the user who sent it.

- **The agent talking to the other party ends the call for everybody.**
  Nobody else is on it, and the other party is not left on a line alone.
- **Anybody else with a leg on the call takes only themselves off**, and
  whoever is on the call stays connected:
  - the agent handing a call over, while the transfer rings, leaves; the
    other party stays on hold and the teammate keeps ringing;
  - the teammate a transfer is ringing turns it down, and the call goes back
    to the agent who started it;
  - the agent who handed a call over, once the teammate has answered, drops
    the leg they still have;
  - a member a call is ringing, before anybody answered, declines it as
    decision 0009 says: their ring stops and the call goes on.
- **A user with no leg on the call changes nothing.** The voice route answers
  403. The command is ignored and the controller logs a warning with the call
  and the user.

The softphone names its own leg. The command names only the call, so the
controller uses the leg the call tracks for that user: the one they talk on,
else a ring of theirs or the leg they handed the call over from.

The API route keeps its check and its answer. It cannot tell who is on a live
call, which only the controller knows, so it says the command was sent, not
that a call ended.

## Consequences

- Nobody on our side ends an inbound call that has not been answered. The
  caller gives up, somebody answers, or it reaches voicemail.
- An administrator or a supervisor cannot end a call they are not on. No
  screen offered that, and it would be a permission of its own.
- A caller of the API route is not told that their hangup did nothing; the
  controller's log is where that shows.
- No call has two agents talking to the other party, so "the agent talking"
  is always one person. When adding a participant is built, this is the rule
  to extend: a call ends when the last agent on it leaves, not the first.

## Alternatives considered

- **Check in the API that the user is one of the call's participants.**
  Rejected: a participant row says who was on a call, not who still is
  (decision 0026 keeps no time of leaving), so it would let through exactly
  the agent who transferred the call away.
- **Remove the API route, as hold and transfer were removed.** Not done: a
  hangup needs no answer about what happened to be useful, and with the rule
  in the controller the command is as safe as the softphone's request.
- **Let the command end any call for administrators.** Rejected for now: it
  is a new permission nobody asked for.
