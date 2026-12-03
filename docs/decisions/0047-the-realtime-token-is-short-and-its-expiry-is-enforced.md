# 0047. The realtime token is short and its expiry is enforced

Date: 2026-12-03 · Status: Accepted

## Context

The call controller never reads a user's session: it trusts the realtime
token, a JWT the API issues from the session, on the socket handshake and on
its voice routes. So whatever the API takes away (a sign-out, a revoked
session, a deleted user) reaches the controller only through that token.

The token lasted an hour, named no issuer or audience, and was signed with
the auth secret's own bytes, the secret that also signs sessions. Socket.IO
checks a socket once, at the handshake, and the controller never looked at
the token again: an open socket outlived its token for as long as it stayed
connected, and `auth:refresh` with a token for somebody else quietly changed
whose socket it was. `/api/voice/jwt` issued a Twilio token whatever the API
said about the user.

The Twilio access token lasts an hour too, but it cannot place a call alone:
every call a softphone places, to dial out or to answer an offer, must carry
a single-use grant, and only a live realtime token can get one
([0004](0004-outbound-calls-carry-a-per-call-grant.md),
[0035](0035-an-inbound-call-rings-by-its-offer.md)).

## Decision

- **The realtime token lasts ten minutes.** It names the API as its issuer
  and the controller as its audience, and is signed with a key derived from
  the shared secret for this one use (HKDF-SHA256, a fixed label). One
  function in `@repo/events` signs and verifies it for both services, and
  refuses a token without the issuer and audience, with others, or signed
  any other way.
- **The API says how long it is good for.** `GET /api/auth/jwt-token` answers
  `{ token, expiresInSeconds }`, a duration, so that a browser whose clock is
  wrong still renews in time.
- **The controller enforces the expiry on a live socket.** It remembers when
  the socket's token runs out and disconnects the socket then, through the
  same path as any disconnect. A refresh with a valid token for the same user
  moves that moment to the new token's expiry. A refresh with a token for
  another user, or one that does not verify, is refused and changes nothing.
  No timer outlives its socket.
- **The softphone renews halfway through the token's life**, and every 30
  seconds after a renewal that failed, until one succeeds or the socket is
  gone. A socket the controller dropped connects again on a fresh token, as
  after any other drop.
- **`/api/voice/jwt` refuses a user the API says does not exist** (403 when
  the API's `/internal/users/:id/telephony` answers 404). Any other failure
  of that call still issues the token.
- **The Twilio token stays at an hour.** A call needs a grant, and a grant
  needs a live realtime token, so the Twilio token by itself places no call
  after the realtime token is gone.

## Consequences

- Access withdrawn in the API ends at the controller within ten minutes, by
  itself: the open socket is dropped and cannot come back, no voice route
  answers, and so no new call can be placed or answered.
- A call already in progress is not cut when its socket drops: Twilio
  carries it. The softphone reads back the calls ringing it and the roster of
  its call when the socket returns.
- The browser asks the API for a token about every five minutes per open
  softphone, rather than every 45.
- A deleted user is refused a Twilio token at once, not ten minutes later.
  An API that cannot be asked does not turn a softphone off.
- Changing the shared secret, or the derivation's label, invalidates every
  realtime token at once; softphones reconnect on fresh ones.

## Alternatives considered

- **A revocation channel**: the API publishes a sign-out or a deletion, and
  the controller cuts the socket at once. Rejected for now: it is a second
  path to keep correct beside the token, and ten minutes is the chosen
  bound.
- **A session id in the token, checked per request against the API.**
  Rejected: every voice route and socket event would wait on the API, which
  the controller is built not to depend on for a call.
- **A shorter Twilio token.** Rejected as unnecessary: it places no call
  without a grant, and a shorter one only means more renewals of the Voice
  device.
