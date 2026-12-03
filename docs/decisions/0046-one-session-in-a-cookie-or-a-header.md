# 0046. One session, in a cookie or in a header

Date: 2026-12-03 · Status: Accepted

## Context

The web app signs in with an email and a password and carries its session in
a cookie the API sets. A phone app is coming, and it has to sign in too. A
client that is not a browser has no cookie jar it can be trusted to manage
the way a browser does, and nothing in the API read a session from anywhere
but the cookie.

The cookie has a cost of its own. A browser attaches it to every request to
the API, whichever page made the request. The auth library checks where a
request came from only on its own routes, and only when it carries a cookie;
the API's own routes (users, departments, messages, calls) checked nothing.
Form-encoded bodies were accepted on every route, and a page on any site can
post one without asking the browser's permission first. So a page elsewhere
could make a signed-in agent's browser change things in their name.

## Decision

**There is one session system.** A session is a row the API keeps, opened by
a sign-in, renewed while it is used, ended by a sign-out or a revocation. How
a client carries it is the only difference:

- A browser carries it in the session cookie, as before.
- Any other client signs in with the same request and reads the signed
  session token from the `set-auth-token` header of the answer. It sends
  `Authorization: Bearer <token>` on every later request. That header opens
  the very session the cookie would: same user, same rights, same expiry,
  same renewal, and a sign-out or a revocation ends it for the header as for
  the cookie.
- Only the signed token is accepted. The raw token stored on a session row,
  or any value whose signature does not check out, is no session at all: a
  guarded route answers 401.
- The token is handed out only to a request that carried neither a cookie nor
  an `Origin` header, which is what a client that is not a browser sends. A
  browser always sends one of them when it can be given a session, so the web
  app's token stays where its scripts cannot read it, as an HttpOnly cookie
  keeps it.

**A write that carries the session cookie must come from a trusted origin.**
One rule, applied before any route runs: a request whose method is not
`GET`, `HEAD` or `OPTIONS` and that carries the session cookie (under either
of its names) is refused with 403 unless its `Origin` header is exactly the
API's own origin or one of the `CORS_ORIGIN` entries, the same list the auth
library trusts. A missing `Origin` and `Origin: null` are refused. A request
without the session cookie is not held to it: a browser never adds an
`Authorization` header on its own, and a page that adds one has to ask first,
which the CORS list answers.

**Form bodies only where Twilio sends them.** The API parses
`application/x-www-form-urlencoded` only on the Twilio webhook routes (the
messaging webhooks and the voice fallback). Every other route answers a form
body with 415.

## Consequences

- The phone app needs no second login, no second kind of credential, and no
  change to how sessions are revoked, listed or renewed. `/api/sessions` lists
  a phone's session beside the browser's.
- A client that is not a browser must not send cookies and must not send an
  `Origin`. With a cookie it is held to the origin rule; with an `Origin` it
  is not handed the token, and the auth library checks that origin.
- A tool that posts to the API with a copied session cookie has to send the
  web app's origin with it. A client of the header needs nothing extra.
- `CORS_ORIGIN` now decides which pages may change things with a cookie, not
  only which pages may read answers.
- A new Twilio webhook route in the API registers the form-body parser in its
  own plugin.

## Alternatives considered

- **A separate login for the phone app**, issuing its own long-lived token or
  key. Rejected: a second kind of credential with its own lifetime, storage
  and revocation, and two places to get each of them right. Sessions already
  do all of it.
- **Cookies in the app.** A phone app can keep a cookie jar, but then every
  request it makes carries the cookie, it is held to the origin rule like a
  browser and has to fake a browser's origin to pass it. The header says
  what the client is.
- **CSRF tokens**, a value the page reads and echoes on every write. It works,
  but it is state the web app has to fetch, keep and send, for a protection
  the `Origin` header already gives on every browser the app supports. The
  origin check costs nothing on the client.
