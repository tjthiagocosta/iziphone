# A client that is not the web app

For developers writing a client of the API that is not a browser, such as a
phone app or a script. Covers signing in, carrying the session and signing
out. The rules behind it are in [Security](security.md) and
[0046. One session, in a cookie or in a header](../decisions/0046-one-session-in-a-cookie-or-a-header.md).

Such a client uses the same accounts, the same sign-in and the same sessions
as the web app. Only the way it carries the session differs: in a header, not
a cookie.

## The session in a header

### Signing in

```http
POST /api/auth/sign-in/email
Content-Type: application/json

{ "email": "agent@example.com", "password": "…" }
```

Send no `Cookie` and no `Origin` header, and leave out `rememberMe`: the auth
library takes `false` there to start the session with one day to live, not
180. A successful sign-in answers `200`
with the user in the body and the session token in a response header:

```http
HTTP/1.1 200 OK
Content-Type: application/json
set-auth-token: <signed session token>
```

Keep the value of `set-auth-token` exactly as received, somewhere only the
client can read it (the platform's secure storage on a phone). The body also
holds a `token` field: that is the bare token, without its signature, and the
API refuses it. A wrong email or password answers `401`; too many attempts
answer `429` with `Retry-After`.

There is no other way in: no sign-up, no API keys. A person gets an account
from an admin's invite, and chooses their password through the link in it
(see [Users and invites](../admin/users-and-invites.md)). That single-use
link is opened in a browser and hands out no token, so a client signs in as
above once the password is set.

### Carrying the token

Send it on every request:

```http
GET /api/auth/me
Authorization: Bearer <signed session token>
```

It is the same session the web app would have: the same user, the same role,
the same rights on every route, `/api/auth/me` and `/api/auth/jwt-token`
included. It lasts as a browser session does: 180 days from its last use, to
within a day, because a session used a day or more after its last renewal is
renewed for another 180 days. The session shows in the user's list at
`/api/sessions`, where they can revoke it like any other.

A `401` means there is no session behind the header: it expired, it was
revoked (from the session list, by a password reset, or by an admin deleting
the user), or the value was not a signed token. Drop the token and sign in
again.

### Signing out

```http
POST /api/auth/sign-out
Authorization: Bearer <signed session token>
```

It answers `200` and ends the session. The token is refused everywhere from
then on; drop it.

### Three things not to do

- **Do not send cookies.** If the client keeps whatever `Set-Cookie` the API
  answers and sends it back, every write carrying the session cookie is held
  to the browser rule and refused with `403` unless it comes from the web
  app's origin. Ignore `Set-Cookie`.
- **Do not send an `Origin` header.** A request with one is taken for a
  browser's: a sign-in is not handed the token, and the auth library checks
  that origin against the trusted list.
- **Do not send `Referer` or the `Sec-Fetch-*` headers.** They mark a request
  as a browser's too, and a sign-in that carries one with no trusted `Origin`
  is refused with `403`. A phone's own networking sends none of them; a
  script built on a browser-style `fetch` (Node's, for one) sends
  `Sec-Fetch-Mode` by itself, so use a plain HTTP client there.

## Being rung for a call

A phone app registers its device with `PUT /api/user/devices/current` at
every launch. On a stack that lists `call-push` in its
[server info](server-info.md) `features`, the stack then rings the phone for
every call offered to its user, with a VoIP push carrying the offer, even
when the app is closed. The payload, what the app must do with it, and why a
ring is never cancelled by push are in
[Devices](devices.md#how-a-phone-is-rung).
