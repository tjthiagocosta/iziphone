# 0050. A session lasts six months from its last use

Date: 2026-12-03 · Status: Accepted

## Context

A session lasted seven days from its last renewal, and a session used a day
or more after its last renewal was renewed. A browser tab left closed for a
week came back to the sign-in page, which cost a password and nothing more.

A phone app is coming, and a phone is different: it has to be signed in to be
rung. A phone nobody opened for a week, because its owner was away or simply
had no calls, would have lost its session, and the next call would not have
reached it. Nobody would notice until a call was missed.

There is one session system
([0046](0046-one-session-in-a-cookie-or-a-header.md)): a browser carries the
session in a cookie and any other client in a header, and the auth library
takes one lifetime for both. That lifetime sets a new session's expiry, the
expiry a renewal writes, and the cookie's `Max-Age`.

## Decision

- **A session lasts 180 days from its last use.** Renewal is unchanged: a
  session used a day or more after its last renewal gets an expiry 180 days
  from then. A session in use never expires; one not used for 180 days does,
  and is refused like any other expired session.
- **The same lifetime for every client.** The browser's cookie and a phone's
  header carry the same session, so the browser's cookie is kept for 180 days
  as well.
- **Nothing else about sessions changes.** There is no absolute limit on a
  session's life, no new sign-in asked before an admin action, no lifetime
  per kind of client, and no setting for the lifetime. We add no "remember
  me" choice, and the web app never sends one; the auth library's own
  `rememberMe: false` on sign-in still exists and can only shorten a session
  (it starts with one day to live, and in a browser its cookie ends with the
  browser). Separately, the library's `freshAge` is left at its default.
  The realtime token (ten minutes,
  [0047](0047-the-realtime-token-is-short-and-its-expiry-is-enforced.md)),
  the Twilio token and the invite and reset links keep their lifetimes.

## Consequences

- A phone, or a browser, that is used at least once every six months stays
  signed in.
- An idle browser session is good for six months too, so the clock no longer
  ends an unwanted session soon. What ends one is revocation, and it takes
  effect at once because every request reads the session from the database:
  a sign-out, revoking it (or every other one) from `/api/sessions`, a
  password set through an access link, and deleting the user. A lost device
  is signed out that way, not by waiting.
- Access that is taken away still reaches the call controller within ten
  minutes, through the realtime token; the session's length does not change
  that bound.
- A client that stops coming back leaves a session that is still live for up
  to 180 days instead of seven. Once expired, its row stays in the database
  until its token is presented again (the auth library then deletes it), it
  is revoked, or its user is removed: nothing sweeps expired sessions, as was
  already the case with seven days. `GET /api/sessions` does not filter on
  the expiry, so an expired row still shows in the user's list.

## Alternatives considered

- **Keep seven days.** Rejected: a phone not opened for a week would stop
  ringing, and its user would find out by missing a call.
- **A longer life for phones only.** Rejected: the auth library has one
  lifetime, so it would need a second kind of session beside the one
  [0046](0046-one-session-in-a-cookie-or-a-header.md) settled on, with its
  own revocation and its own bugs.
- **An absolute limit of thirty days**, whatever the use, as published
  guidance for sessions signed in with a password suggests. Rejected: it
  would sign every phone out once a month, and a phone signed out cannot be
  rung until somebody notices and signs it back in. Revocation, read on every
  request, is what bounds a session here.
