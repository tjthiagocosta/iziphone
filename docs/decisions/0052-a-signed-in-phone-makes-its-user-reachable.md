# 0052. A signed-in phone makes its user reachable

Date: 2026-12-03 · Status: Accepted

## Context

A phone app is coming. Until now the call controller counted a user as
reachable only while a softphone of theirs held a socket to it
([0012](0012-call-availability-belongs-to-the-controller.md)). A user with no
socket was `offline`: no call was offered to them, and a call to their own
number went to voicemail. A phone whose app is closed has no socket, and it is
closed nearly all the time, so by that rule a phone would never ring.

The offer is the only ring
([0035](0035-an-inbound-call-rings-by-its-offer.md),
[0039](0039-a-teammate-is-rung-by-the-offer-too.md)): nothing places a call
to ring anybody. A phone with a closed app can be woken by a push, and the API
keeps each session's device and its push token
([0049](0049-a-device-belongs-to-the-session-that-registered-it.md)).

## Decision

1. **A user is offline only when they have neither a connected softphone nor
   a phone the stack can ring.** The rule's facts stay three kinds kept apart:
   what can ring the user (sockets and a phone, always given together), do not
   disturb, and claims. Do not disturb, then busy, are checked as before, and
   every reader of availability uses the same rule: the offer, the transfer
   picker, the user's own status and the notice that follows a change.
2. **The API says who has a phone.** It keeps a set of the users with at
   least one phone it can ring (`phones:ringable`), rewrites it whole every
   15 seconds and whenever a device is registered or removed, and lets it run
   out after 60. The controller only reads it. A set that is not there means
   nobody has one.
3. **An offer rings the phone through the API.** When an offer reaches users
   with a phone, the controller sends the API one request per offer naming
   all of them, split into several only past the number of users one request
   may name, to ring their phones with the offer
   (`POST /internal/phones/ring`). It does
   not wait for the answer: a slow or failing API never delays or fails the
   ring on a softphone, and a failure is logged. The controller never sees a
   device or a push token.
4. **A browser and a phone of one user ring together.** A user with both gets
   the offer on every socket and the push. Whichever answers first has the
   call, through the same grant a softphone answers with. A decline on one
   device ends the user's ring on all of their devices: every connected
   socket of theirs is sent `call_offer_withdrawn`, and a phone with no
   socket learns it as point 5 says. Nobody else's ring is touched, as [0009](0009-declining-a-call-stops-your-ring-only.md)
   says. There is one do not disturb per user, and it holds back the phone
   as well.
5. **Nothing is sent to a phone when an offer is withdrawn.** A push cannot
   quietly end a ring on a phone. A phone that woke learns that the ring is
   over from the controller: `call_offer_withdrawn` on the socket it opens, or
   `GET /api/voice/offers`. A user offered a call is remembered among its
   participants whether or not a socket was addressed, so a phone that
   connects later still hears that the call ended.
6. **A client with no socket reads, answers and declines its rings over
   HTTP.** `GET /api/voice/offers` reads them, `POST
   /api/voice/offers/:conversationUuid/answer` answers one, and `POST
   /api/voice/offers/:conversationUuid/decline` declines one. The decline
   route makes the same call into the call flow as the socket's
   `call_reject`, so a decline still stops only the decliner's ring
   ([0009](0009-declining-a-call-stops-your-ring-only.md)); it answers 204
   whether or not the call still rang them, and takes no content type or a
   JSON body `{}`. The browser keeps the socket event.

## Consequences

- A phone that is switched off or out of coverage still counts. The call
  rings it for the full ring duration before it moves to the next member or
  to voicemail, as it would for a softphone left open on an empty desk.
- The phone fact can be up to a refresh old. A phone signed out seconds ago
  can still be offered a call, which rings nothing and runs out; one
  registered seconds ago is not offered one until the next rewrite. The set
  does not move a user's availability revision, and no lock or cache closes
  that gap.
- While the API is down the set runs out, and no phone counts. That is right:
  a phone cannot answer without the API either.
- Some notices still reach only a connected socket: how a transfer ended
  (`call_transfer_outcome`), who is on a call (`call_parties`) and that a
  ring is over (`call_offer_withdrawn`). A client with no socket reads the
  rings and the roster back over HTTP, or learns the rest by connecting.
- A change in the set tells nobody. A user's status and the time since they
  were last free follow it at their next change of availability.

## Alternatives considered

- **A phone counts only while its app is connected.** No change to the rule.
  Rejected: the app is closed when a call matters, so the phone would never
  ring.
- **The controller asks the API on every decision.** Always current.
  Rejected: every offer, every picker refresh and every status read would
  wait on the API, and an API that is slow would hold up every ring.
- **Ring the phone only when no browser is connected.** Fewer pushes.
  Rejected: a browser left open on another computer would keep the phone in
  the user's pocket from ringing, and the user cannot tell which one will.
- **A do not disturb per device.** Rejected for now: one switch per user is
  what the user sets today, and a second would make "can this user be
  reached" depend on which device a call happens to try.
