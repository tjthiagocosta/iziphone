# 0048. A stack describes itself

Date: 2026-12-03 · Status: Accepted

## Context

The web app is built for one stack. It learns the API's and the call
controller's addresses from build-time variables (`NEXT_PUBLIC_API_URL`,
`NEXT_PUBLIC_CALL_CONTROLLER_URL`) and is deployed with the services it calls,
so it always speaks the version of the API next to it.

A phone app is not built for one stack. One app in a store talks to whichever
customer's stack its user signs in to, and each customer runs their own. That
stack may be older or newer than the app on the phone, and the person using it
knows one address: the one they open in the browser, which is the web app's.
The app has to find the API from that address, find the call controller from
the API, and know before it does anything else whether it can follow what this
stack speaks.

## Decision

1. **The web app points at the API.** `GET /.well-known/iziphone` on the web
   app answers `{ "apiUrl": … }`, the address the web app itself calls the
   API on, as JSON, with no session and no redirect to the sign-in page.
2. **The API describes the stack.** `GET /api/server-info` answers, with no
   session and under the ordinary rate limit,
   `{ "product": "iziphone", "apiVersion": 1, "features": [], "callControllerUrl": … }`.
   `callControllerUrl` is the call controller's public address the API is
   already configured with, or `null`. It says nothing else: no software
   version, no build, no other host, nothing about the account. No new
   setting feeds either answer.
3. **One version number, which moves only on a breaking change.** `apiVersion`
   is a whole number, 1 today. It goes up by one only with a change a client
   already in people's hands could not survive: a route or a field removed or
   given another meaning, or a new step a client must take. Anything additive
   leaves it alone.
4. **Feature names for additions.** `features` names what was added since
   version 1 that a client may look for before using it. It is empty today. A
   client ignores names it does not know.
5. **A client refuses a version above what it knows.** It reads the web
   app's answer, then the API's, and stops with a message to update the app
   when `apiVersion` is higher than any it knows. It uses `callControllerUrl`
   for the socket and the voice routes.

Both shapes are schemas in `@repo/dto` (`ServerInfoSchema`,
`ApiLocationSchema`). The number and its rule live in
`apps/api/src/server-info/`.

## Consequences

- A phone app needs one address from the person, the one they already know,
  and finds everything else.
- Most changes to the API cost a client nothing: an addition leaves the
  version alone, and a client that wants it looks for its name. A breaking
  change is rare and visible, because it has to move the number, and an old
  app says so instead of failing in some later request.
- A stack that serves phones must have the call controller's public address
  (`WEBHOOK_BASE_URL`) set on the API; without it the answer is `null` and a
  phone cannot place or take calls.
- The web app's well-known answer is fixed when the web app is built, like
  every other address the web app uses.
- The web app does not read either answer; it stays built for its stack.

## Alternatives considered

- **Versioned paths** (`/v1/…`, `/v2/…`). A breaking change would live beside
  the old routes, and every route would have to be served twice for as long
  as old apps are in use. With one stack per customer and a small API, the
  cost of keeping two surfaces outweighs telling an old app to update.
- **A lowest-and-highest pair** of supported versions. It only helps when a
  stack serves more than one version at once, which follows from versioned
  paths and is rejected with them. One number says the same thing for a
  stack that speaks one version.
- **Telling the client every address by hand.** The person would have to
  type, or an administrator hand out, the API's and the call controller's
  addresses, which they do not know and which differ from stack to stack. A
  mistyped one fails in ways the person cannot diagnose, and nothing would
  say which version the stack speaks.
