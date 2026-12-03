# 0044. A call can be sent to a teammate's voicemail

Date: 2026-12-03 · Status: Accepted

## Context

An agent on a call can hand it to a teammate, at once or after asking them
first ([0033](0033-a-transfer-can-ask-the-teammate-first.md)). Both ways ring
the teammate and need them to answer. Often the caller only wants to leave a
particular colleague a message: the colleague is on another call, away, or in
do not disturb, or the agent has just asked them and they cannot take it now.
Until now the agent's only way out was to take the call back, write down the
message and pass it on themselves.

Voicemail already exists for a call nobody answers: the caller is redirected
out of the conference to TwiML that speaks a greeting and records, and the
recording comes back with a context that the API files as a voicemail. A call
sent there is reported missed, which is right for a call nobody took and wrong
for one an agent answered and then chose to send on.

## Decision

**A transfer has a third way: to a teammate's voicemail.** The request names a
teammate, as a blind transfer does, with `toVoicemail: true` on
`POST /api/voice/calls/:legUuid/transfer`; a request with `askFirst` as well is
refused. Nobody is rung. It is refused as a blind transfer is (the agent must
be the one talking on a connected call; not while a transfer or an add is
under way; not to themselves; not to a teammate already on the call), except
that the teammate's availability does not count: a teammate on a call, in do
not disturb or offline can be left a message, which is the point.

**Only a teammate.** Since nobody is rung, nothing else would prove the
teammate is somebody. Before anything is written or redirected, the
controller asks the API, at `GET /internal/users/:userId/transfer-target`,
whether the user is one the transfer picker lists: a user who exists and has
not been deactivated. Anyone else is refused with `target-unknown` (409).
While the API cannot be asked (down, slow, behind its open circuit breaker,
or answering something that does not parse) the transfer is refused with
`provider-error` (502), the refusal the softphone already words as a request
the other side would not take; the call is unchanged and the agent can try
again. The call's own rules are checked before the question, so a transfer
they refuse costs no request.

**The other party gets the existing voicemail.** Their leg (the caller of an
inbound call, the number dialed on an outbound one) is redirected out of the
conference to the same voicemail TwiML, with the same recording callback, and
the reason `teammate-voicemail`, whose words are "Please leave a message after
the tone." No line's greeting is played, since the message is not for the
line, and there is no greeting of a user's own.

**The agent leaves.** The call is marked as in voicemail with no agent on
it, neither a leg nor an agent talking, so the agent's End afterwards changes
nothing; the agent is told `completed` as `call_transfer_outcome` once the
redirect took, and their leg is then released, as after a completed blind
transfer. Their claim on the call goes with it, so their next call can reach
them. The call stays answered: it is not missed
([0013](0013-a-call-nobody-answered-stays-missed.md)).

**Its length counts the message.** Record
[0014](0014-a-calls-length-is-its-talk-time.md) already says, among its
consequences, that "an answered call that later goes to voicemail, because a
transfer did not go through, counts the time in voicemail as well". A
voicemail an agent sends the call to is counted the same way: the length runs
from the first answer to the end of the call, which comes with the first of
the recording's callback or the other party's leg ending.

**From an ask, once the teammate answered.** The agent who asked, and only
they, can send the other party to the asked teammate's voicemail with
`POST /api/voice/calls/:legUuid/transfer/voicemail`, beside Complete. It is
refused with `transfer-ringing` while the ask still rings (cancel first) or
while a blind transfer is pending, with `not-on-call` for anyone but the agent
who asked (the asked teammate included), and with `no-transfer-pending` when
nothing is pending. The API is not asked about the teammate: they answered
the offer on a softphone signed in as them. Both agents leave: the teammate is
told the ask is over (`failed`, reason `left`) and their leg is released, then
the agent's.

**Both directions.** An outbound call works the same way, with the number
dialed sent to voicemail. A blind transfer that does not land still follows
its own rule (a number dialed is hung up); that is unchanged.

**One write, one event.** The write that takes the step appends
`call:sent-to-voicemail` (conversation, the agent who sent it, the teammate,
and the other party's leg), and `call:resumed` after it when the other party
was on hold, since leaving the conference ends the hold
([0029](0029-a-calls-state-and-the-events-that-report-it-are-one-write.md)).
The redirect and the releases follow it.

**The call names the teammate.** The API records a `call_participants` row
for the teammate with a new way of joining, `VOICEMAIL`, and no leg, and puts
`VOICEMAIL_STARTED` on the timeline. The row has no leg for the unique key to
catch a second delivery, so the subscriber looks for a `VOICEMAIL` row of the
same teammate on the call first; entries are applied one at a time, so the
look and the write cannot race. With the row the call is in the teammate's
history ([0026](0026-a-call-names-every-agent-who-handled-it.md)) and its
voicemail is theirs to play, as any agent may play the voicemail of a call
they can see. The call's `userId` stays the agent's. A teammate id that names
no user by the time the entry is applied (deleted since the controller asked)
writes no row, since a row that fails its key would hold the stream; the
timeline entry is still written.

**A redirect Twilio refuses ends the call** as the other party hanging up
would: the request is refused with `provider-error`, the agent is not told
`completed`, their leg (and an asked teammate's) is released, the call is
marked as ending and its last leg hung up, and `call:ended` reports it, not
missed. The event was written with the decision, so the history keeps it: the
teammate sees the call in their history, sent to their voicemail, with no
message on it.

## Consequences

- An agent can take a message for a colleague without anybody being rung or
  the agent writing it down.
- The agent's softphone sees what it sees after a blind transfer: the bar says
  "Call transferred" and its side ends. When the redirect fails its request
  is refused and it sees its leg end ("Call ended"). An asked teammate sees
  their leg end ("Call ended").
- A teammate's history shows calls left for them, with the message, whether
  or not they were online.
- Sentence and chain wording for a `VOICEMAIL` participant in the call list is
  the screen's to choose; until it does, a list that starts at one opens with
  "Voicemail for".
- The voicemail reasons now include `teammate-voicemail`; it is shorter than
  the longest one, so the bound on a line greeting's URL is unchanged.

## Alternatives considered

- **Stop the talk time at the handover.** The length would be the time the
  agent talked, and the message would count only as the recording's own
  length. It is rejected because it would make two answered calls that end in
  a recording count differently: one whose transfer did not go through
  (0014 counts its voicemail) and one an agent sent there on purpose.
- **Take the teammate's id on trust.** The controller would write the step,
  and the API would name nobody when the id is no user's. The caller would
  then leave a message nobody owns; asking first costs one internal request
  on a step that rings nobody.

- **Ring the teammate first and fall back to their voicemail.** That is a
  blind transfer that may end in voicemail. It keeps the caller waiting for a
  ring the agent already knows will not be taken, and it would need the
  failure rules of a transfer to change. The agent chooses which they want.
- **A greeting per user.** Each teammate would record what their callers hear.
  It needs upload, storage and a settings page, and a spoken sentence does the
  job; it can come later without changing the representation.
- **Voicemail only for inbound calls.** The voicemail road already takes any
  leg, and a number the agent dialed can leave a message as well as a caller
  can; refusing it would be a rule with no reason behind it.
- **A column on the call instead of a participant row.** A "voicemail for"
  column would need its own scope rule and its own place in the record, and a
  call could only name one. A participant row reuses the scope, the record
  and the ordering the other ways of joining already have.
