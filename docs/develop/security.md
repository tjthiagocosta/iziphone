# Security

For developers, and for anyone who has found a vulnerability. Covers how the
API decides who a request is from, the rule that keeps other sites from
changing things through a signed-in browser, where form bodies are accepted,
the three credentials a signed-in client holds and how long each lasts, how
the device push tokens the API keeps are handled, the push key that rings
them, and where to report a problem.

## Reporting a security issue

**Do not open a public issue, discussion, or pull request for a security
problem.** Report it privately through GitHub's private vulnerability
reporting: the **Security** tab of the repository, then **Report a
vulnerability**.

The full policy — what to include, what response times to expect, the
disclosure window, and what is in scope — is in
[SECURITY.md](../../SECURITY.md) at the repository root.

## How a request is authenticated

There is one session system. A sign-in (`POST /api/auth/sign-in/email`)
opens a session, a row the API keeps with its expiry; using it renews it, and
a sign-out or a revocation from `/api/sessions` ends it. A client carries the
session one of two ways, and the API reads either as the same session:

- **A browser carries it in the session cookie**, which the API sets on
  sign-in. Its name is `iziphone.session_token`, or
  `__Secure-iziphone.session_token` in production; anything that looks for it
  by name handles both.
- **Any other client carries it in a header**, `Authorization: Bearer
  <token>`, where the token is the signed value the sign-in answered in its
  `set-auth-token` header. Only the signed value opens a session: the raw
  token stored on the session row, or a value whose signature does not check
  out, is treated as no session at all. How such a client signs in and out is
  in [A client that is not the web app](clients.md).

`requireAuth` and `requireRole` (`apps/api/src/auth/plugin.ts`) ask the auth
library for the session behind the request's headers, so every route they
guard takes either form with the same rights. A request with neither, or with
one that opens nothing, gets 401 on a guarded route.

The token is handed out in `set-auth-token` only to a request that carried
neither a cookie nor an `Origin` header, which is how a client that is not a
browser signs in. A browser always sends one or the other, so the web app
never receives the token where its scripts could read it, and the CORS answer
never lets a page read that header. The cookie stays HttpOnly in effect as
well as in name.

The realtime socket and the call controller use a separate short-lived token
from `/api/auth/jwt-token`; that route is guarded like any other, so either
form of the session can ask for one. The call controller's calls to
`/internal` carry `INTERNAL_API_TOKEN` and no session.

## Changes made with a cookie must come from the app

A browser attaches the session cookie to every request to the API, whichever
page made it. Without a check, a page on another site could make a signed-in
agent's browser post a change, and the API would take it as theirs.

So one rule runs before any route, guard or handler
(`apps/api/src/auth/session-transport.ts`, applied by a hook in
`auth/plugin.ts`):

- A request whose method is `GET`, `HEAD` or `OPTIONS` is never refused by
  it. These change nothing.
- A request that does not carry the session cookie is not held to it. That
  covers a client using the header, Twilio's webhooks and the `/internal`
  routes. A browser never adds an `Authorization` header by itself, and a page
  that sets one has to ask the browser first, which the CORS list answers.
- Any other request carries the session cookie and wants to change something.
  Its `Origin` header must be exactly the API's own origin or one of the
  `CORS_ORIGIN` entries, the same list the auth library trusts. Otherwise the
  API answers **403** with `{ "error": "Forbidden", "message": … }`. A missing
  `Origin` and `Origin: null` are refused.

Browsers send `Origin` on every such request, so the web app needs nothing
extra. A script or tool that posts with a copied session cookie has to send
the web app's origin too; one that uses the header does not. The auth
library runs its own origin check on its routes as well; this rule is the
one that covers the API's.

See [0046. One session, in a cookie or in a header](../decisions/0046-one-session-in-a-cookie-or-a-header.md).

## Form bodies only on Twilio's webhooks

A page on any site can post a form-encoded body to the API without the
browser asking the API first, so the API accepts that kind of body only where
it has to: on the routes Twilio posts to, the messaging webhooks
(`apps/api/src/messaging/webhook.routes.ts`) and the voice fallback
(`apps/api/src/calls/voice-fallback.routes.ts`). Each of those plugins
registers the form parser for itself, and the Twilio signature check reads the
parsed fields. Every other route answers a form body with **415**. A new
webhook route Twilio posts to registers the parser in its own plugin, beside
the signature check.

## The three credentials

A signed-in client holds three credentials. Only the first is checked
against the database; the call controller never reads sessions, so the other
two are what it trusts, and their lifetimes bound how long access taken away
in the API still works there.

| Credential | Issued by | Lasts | Alone, it can |
| --- | --- | --- | --- |
| **Session** (the cookie, or the header) | The API, at sign-in | 180 days from its last use: used a day or more after its last renewal, it is renewed for another 180 days (`apps/api/src/auth/better-auth.ts`) | Everything the user may do in the API, including asking for the next credential |
| **Realtime token** (`GET /api/auth/jwt-token`) | The API, from a session | 10 minutes | Open a socket to the call controller and use its voice routes as that user: read and answer the calls ringing them, ask for a grant to place a call, control a call they are on, read and set availability, and ask for a Twilio token |
| **Twilio access token** (`GET /api/voice/jwt` on the controller) | The controller, from a realtime token | 1 hour | Register the browser's Voice device and place a call into the controller's TwiML app. It receives no calls, and a call it places does nothing without a single-use grant, which only a live realtime token can get |

The session is long so that a phone nobody opened for weeks is still signed
in, and so can still be rung; a session in use never expires, and the cookie's
`Max-Age` is the same 180 days. The clock is therefore not what ends a session
that is no longer wanted. These do, at once, because every request reads the
session from the database: a sign-out, revoking it from `/api/sessions`
(one session, or every one but the current), a password set through an access
link (which ends every session of that user), and removing the user. See
[0050. A session lasts six months from its last use](../decisions/0050-a-session-lasts-six-months-from-its-last-use.md).

The realtime token is an HS256 JWT signed with a key derived from
`BETTER_AUTH_SECRET` (HKDF-SHA256 with a fixed label), not with the secret
itself, and names the API as its issuer and the controller as its audience;
`@repo/events` signs and verifies it for both services, and refuses one that
is expired, names anybody else, or was signed any other way. The API answers
it with `expiresInSeconds`, a duration rather than an instant, so a browser
whose clock is wrong still renews it in time.

**When access is withdrawn** (a sign-out, a revoked session, a deleted user):

- The API refuses the session at once, so no new realtime token is issued.
  The browser that signed out or lost its session is signed out of the app
  at its next request.
- A socket already open lasts until its token runs out, ten minutes at most:
  the controller drops a socket at its token's expiry, and only a fresh token
  for the same user moves that moment (`auth:refresh`; a token for anybody
  else is refused). The softphone renews halfway through the token's life,
  and every 30 seconds after a renewal that failed.
- A voice route refuses the token from its expiry on, so no new grant, and so
  no new call, can be had after ten minutes.
- `/api/voice/jwt` answers 403 for a user the API says does not exist (its
  `/internal/users/:id/telephony` answers 404), so a deleted user gets no
  Twilio token even within those ten minutes. Only the API's own answer
  counts: a 404 without its `User not found` body, such as one from a wrong
  URL or a proxy, is taken for a failure to ask. If the API cannot be asked
  (down, slow, a 5xx), the token is issued anyway: the softphone must not go
  dark because the API blinked.
- A call already in progress is not cut: it is carried by Twilio, not by the
  socket or either token.

The reasons, and what was considered instead, are in
[decision 0047](../decisions/0047-the-realtime-token-is-short-and-its-expiry-is-enforced.md).

## Device push tokens

The API keeps a push token for each phone the app is signed in on (see
[Devices](devices.md)). A token is enough to wake the phone it belongs to, so
it is handled like a credential: our code never logs one, a route never
returns one and an error never quotes one (the database client's query log,
on only in development, prints what it is given), and the record holding it
is deleted by the database with the session that registered it. A report
of a token leaking through a log, an answer or an error is a security issue.
Ringing a phone does not change that: the ring route answers counts, and its
logs name devices, users and the push service's reason, never a token.

## The push key

A stack that rings phones holds its company's push key (`APNS_KEY`, with
`APNS_KEY_ID` and `APNS_TEAM_ID`; see [Call push](../operate/call-push.md)).
It is a secret of the stack, kept with the others and never in the
repository. With the key, anyone can send a push to any installed copy of
any of the company's apps whose device token they also hold: wake it, and
put a call of their choosing on its screen. Without a token it reaches no
phone, and it reads nothing anywhere. So the key and the tokens are kept
apart from everything else: only the API holds either, the call controller
asks the API to ring and never sees them, and a configuration error about
the key never prints it. A key that leaked is revoked in the company's
developer account and replaced.

A call push carries the offer, the caller's number included, through the
push service to the phone, over TLS. It carries nothing else: no session, no
token of ours, and not the offer's `metadata`.

## Related

- [A client that is not the web app](clients.md)
- [Contributing](contributing.md)
- [Devices](devices.md)
- [Call push](../operate/call-push.md) — the push key
- [Deploying](../operate/deploy.md) — the settings a deployment is expected to get right
- [Architecture](architecture.md)
- [Environment variables](../operate/environment.md) — `CORS_ORIGIN`
