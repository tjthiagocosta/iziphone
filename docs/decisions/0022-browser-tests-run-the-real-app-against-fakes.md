# 0022. Browser tests run the real app against fakes

Date: 2026-12-01 · Status: Accepted

## Context

Every rule the web app follows is a pure module with unit tests, and the
views are thin over them. That left one kind of defect with no test at all:
the kind that only exists once the page is assembled. An incoming call whose
Answer button sat underneath the open dialer, a softphone that stayed dead
after the computer slept, a department list that showed "none assigned" when
its request had failed. Each was found by a person using the product against
a real Twilio account, and each fix could only be confirmed the same way.
That made a person the last step of every change to the softphone.

A test through the whole stack was not the answer. It would need Postgres,
Redis, both services and a Twilio account, which the suite is forbidden to
touch, and it could not produce the failures that matter here on demand: a
token Twilio refuses, a registration that never finishes, a 429.

## Decision

A second suite, `apps/web/e2e`, drives the real web app in Chromium with
Playwright. Everything outside the page is a fake the test controls.

- **The API** is answered inside the browser, request by request, with what
  the test queued. Every 200 is parsed with the `@repo/dto` schema the web app
  validates it with. A request nothing was queued for fails the test. The fake
  sends the cross-origin headers the real API sends and no others, so a test
  cannot pass on a response header a real browser would not be allowed to
  read.
- **The call controller** is a real Socket.IO server in the test process. It
  says what the test tells it to and records what the softphone sends.
- **Twilio's Voice SDK** is replaced at build time. With
  `E2E_FAKE_VOICE_SDK=on`, `next.config.ts` resolves `@twilio/voice-sdk` to
  `e2e/fakes/voice-sdk.ts`, which implements the session's own `VoiceDevice`
  and `VoiceCall` interfaces and takes orders from the test through
  `window.fakeVoice`. The rule is a pure function, `src/lib/e2e-build.ts`: it
  throws in a production build and on any value but `on`, and it moves the
  build to `.next-e2e` so a test run and `pnpm dev` never share a cache.
- **Signing in** uses no bypass. The route guard checks only that a session
  cookie is present; the test sets one and the fake API answers `/auth/me`.
- **Not part of `pnpm check`.** The suite needs a browser binary and takes
  most of a minute. It runs with `pnpm test:e2e`.

The first tests are the three defects above: the incoming call over the
dialer (0020), the replaced softphone device (0021), and the first loads that
are tried again. Run against the code before those fixes, nine of the ten
fail.

## Consequences

- A change to the softphone or to a view can be checked in a browser by
  whoever makes it, person or coding assistant, without a Twilio account and
  without anyone watching.
- Tests find controls by role and name, so a control without an accessible
  name cannot be tested until it has one. The dialer button got its name
  that way.
- The fakes are a second description of the API's cross-origin headers and
  of the slice of Twilio's SDK the app uses. The schemas and the
  `VoiceDevice` interface keep the shapes honest; the CORS headers in
  `fakes/api.ts` are kept in step by hand.
- These tests prove what the page does with an answer, not that the services
  give it. Audio and real signalling stay a manual check.
- Two development dependencies in `apps/web`: `@playwright/test` and
  `socket.io` (the server half; the app already ships the client). Next.js
  names `@playwright/test` as an optional peer and now resolves it, but the
  production image is built from the standalone output, which carries only
  the files the server loads, so it does not reach the image.
- A test run rewrites the ignored `next-env.d.ts` to point at `.next-e2e`;
  the next `pnpm dev` points it back.

## Alternatives considered

- **Drive a real stack from a browser extension or by hand.** That is what
  found these defects, and it is slow, needs the real account, and cannot
  make Twilio refuse a token when asked.
- **Component tests in jsdom.** There is no layout and no real focus there,
  which is exactly what the dialer defect was about.
- **Give the app a runtime switch for a fake device** (a query parameter, a
  global the provider reads). Rejected: it would be code in the shipped
  bundle whose purpose is to turn the phone off, one mistake away from being
  reachable in production. The build-time alias leaves the shipped code
  unchanged.
- **Intercept Twilio's WebSocket and speak its signalling protocol.** The
  real SDK would run, but the protocol is private, and a fake of it would
  break on any SDK update.
- **Run the real API against a test database.** More of the system, but none
  of the failures these tests exist for can be produced on demand that way.
