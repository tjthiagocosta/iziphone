# Security

For developers, and for anyone who has found a vulnerability. Covers how the
API decides who a request is from, the rule that keeps other sites from
changing things through a signed-in browser, where form bodies are accepted,
how the device push tokens the API keeps are handled, and where to report a
problem.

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

## Device push tokens

The API keeps a push token for each phone the app is signed in on (see
[Devices](devices.md)). A token is enough to wake the phone it belongs to, so
it is handled like a credential: our code never logs one, a route never
returns one and an error never quotes one (the database client's query log,
on only in development, prints what it is given), and the record holding it
is deleted by the database with the session that registered it. A report
of a token leaking through a log, an answer or an error is a security issue.

## Related

- [A client that is not the web app](clients.md)
- [Contributing](contributing.md)
- [Devices](devices.md)
- [Deploying](../operate/deploy.md) — the settings a deployment is expected to get right
- [Environment variables](../operate/environment.md) — `CORS_ORIGIN`
