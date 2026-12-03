# Browser tests

For developers. What the browser tests are, how to run them, and how to write
one. The reasons behind the design are in
[decision 0022](../decisions/0022-browser-tests-run-the-real-app-against-fakes.md).

The browser tests open the real web app in a real browser (Chromium, driven
by [Playwright](https://playwright.dev)) and use it the way an agent does:
click, type, press Tab. Everything the page talks to is a fake that the test
controls, so **no API, call controller, database, Redis or Twilio account is
involved**, and the rule in [Testing](testing.md) that nothing talks to a live
service holds here too.

They cover what a unit test cannot see: where the keyboard focus is, which
window is on top of which, whether a button can be reached at all, and whether
the page recovers by itself after something fails.

## Running them

```bash
pnpm --filter @repo/web exec playwright install chromium   # once per machine
pnpm test:e2e                                               # the whole suite
```

From `apps/web`, once the shared packages are built:

```bash
pnpm exec playwright test e2e/incoming-call.e2e.ts   # one file
pnpm exec playwright test -g "dialer"                # the tests whose name matches
pnpm exec playwright test --headed                   # watch the browser
pnpm exec playwright show-trace e2e/.results/<test>/trace.zip   # replay a failure
```

The run starts its own copy of the web app on port 3210 and stops it at the
end; `pnpm dev` can stay up on 3000 next to it. A second run at the same time,
from another checkout, needs its own ports: `E2E_PORT_BASE=3310 pnpm test:e2e`. A failed test leaves a trace
(every step, the page at each one, the network) under `apps/web/e2e/.results/`.

`pnpm check` does not run them: they need a browser and take most of a minute.
Run `pnpm test:e2e` before finishing a change to anything under `apps/web`.

## How a test is put together

```
apps/web/
├── playwright.config.ts     where the tests are, and the web app they start
├── src/lib/e2e-build.ts     the rule that swaps Twilio's SDK for the fake
└── e2e/
    ├── app.ts               the stage: a signed-in agent, the fixtures
    ├── addresses.ts         the ports of the run
    ├── fakes/api.ts              the API and the controller's HTTP routes
    ├── fakes/call-controller.ts  the controller's socket
    ├── fakes/voice-sdk.ts        Twilio's Voice SDK, inside the page
    └── *.e2e.ts             the tests
```

A test imports `test` and `expect` from `./app`, never from
`@playwright/test`. That gives it an agent who is already signed in, with one
department, an empty inbox and a softphone that registers, plus three things
to steer:

| Fixture | Stands in for | A test uses it to |
| --- | --- | --- |
| `api` | The API, and the call controller's HTTP routes | Say what a route answers: `api.answer('GET /api/user/departments', failure(503, '…'))`. Several answers are given in order and the last one repeats. `refusal(409, 'target-busy', '…')` answers as the controller does when it turns a call control down, with its `code`. `api.timesAsked(route)` counts the requests, and `api.bodiesSent(route)` gives the JSON bodies the page sent to it. |
| `callController` | The call controller's socket | Say what the controller would: `await callController.send('incoming_call', {…})`, which waits for the page's socket first. `callController.received` is what the softphone sent back, such as `call_reject`. `await callController.dropConnections()` cuts the page's socket as a network drop would and waits for it to reconnect by itself; `disconnectAsTokensRunOut()` disconnects it as the controller does when its token runs out, which the page must recover from on its own. `timesReceived('auth:refresh')` counts what the softphone sent. |
| `softphone` | Twilio | Have Twilio connect a call the softphone placed (`placedCallConnects`), a dial or the call that joins one it answered, refuse the token, never finish a registration, or hang up the other side; and read the softphone's status and what it placed its latest call with (`placedCall`). These fail when there is no device or call to act on, so wait for the softphone to be online first. |

Nothing rings the device: the softphone answers every call it is offered,
from outside or from a teammate's transfer, ask or add, by asking the
controller for it and placing its own call into it. `answerRoute(conversation)`
is the route that asks, and `answerGranted` the controller's yes.

A test of the admin console calls `signInAsAdmin(api)` before it opens a
page, which makes the person signed in the administrator instead of the
agent; `remove-a-number.e2e.ts` shows it in use.

```ts
import {
  answerGranted,
  answerRoute,
  department,
  expect,
  test,
} from './app';

test('an incoming call can be answered while the dialer is open', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(answerRoute('CA-incoming-1'), answerGranted);
  await page.goto('/app/inbox');
  // The softphone cannot place the call that answers before it is up.
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Make a call' }).click();

  // The call rings by its offer: no device is rung for it.
  await callController.send('incoming_call', {
    conversationUuid: 'CA-incoming-1',
    from: '+15550100123',
    to: department.line,
  });
  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Answer' }).click();
  // The card goes as the softphone places its call into the one offered.
  await expect(card).toBeHidden();
  await softphone.placedCallConnects('CA-leg-1');

  await expect(softphone.hold).toBeEnabled();
});
```

A transfer, an ask and an add are answered the same way, with
`transferredBy` or `addedBy` on the offer; `call-bar.e2e.ts`,
`transfer-ask-first.e2e.ts` and `add-a-party.e2e.ts` do it in their own
`answerCall`, `onACall` and `answerTheAsk`.

## Rules for a test

- **Find things the way a person does**: by role and name
  (`getByRole('button', { name: 'Answer' })`), by label, by the text on the
  screen. If a control cannot be found that way, it has no accessible name;
  give it one in the component instead of reaching for a CSS selector or a
  test id.
- **Every answer is checked against its schema.** `ok(Schema, body)` parses
  the body with the `@repo/dto` schema the web app validates the real answer
  with, so a fixture cannot drift from what the API sends.
- **A picture is answered with bytes.** `picture('image/jpeg', bytes)`
  answers a media URL with the file and the headers the API's media route
  sends for a picture; `message-attachments.e2e.ts` shows it in use.
- **A request nobody answered fails the test.** The fake API answers 501 and
  the test fails at the end with the list. When a view starts asking for
  something new, add the answer to `answerAsSignedInAgent` in `e2e/app.ts` if
  every page needs it, or to the test if only it does.
- **The fake API sends the headers the real one sends, and no more.** A
  browser hides a response header from a page on another origin unless the
  server exposes it, so a test must not pass on a header the real server
  does not expose. The API exposes `Retry-After`; the call controller exposes
  nothing. If `apps/api/src/infra/cors.ts` changes, change `fakes/api.ts`
  with it.
- **Do not wait for real time when the wait is long.** `page.clock` moves the
  page's clock; the 45-second registration bound is tested in two seconds
  that way. A short wait that proves something did *not* happen says in a
  comment what it is longer than.
- **The tests take turns.** One fake call controller serves the run on one
  port, so the suite runs on one worker.
- Fictional data only, as everywhere: 555-01xx numbers, `example.com`.

## What they do not cover

No audio, no real Twilio signalling, no real API, database or Redis: a
browser test proves what the page does with an answer, not that the services
give that answer. The route tests of each service cover that side, and a call
through a real Twilio account is still a manual check.

## The fake Twilio SDK

The softphone's logic takes its device as a parameter and is unit-tested with
a fake one, but the page creates the real thing with
`new Device(...)` from `@twilio/voice-sdk`. For a browser test run, and only
then, the bundler resolves that import to `e2e/fakes/voice-sdk.ts`:
`playwright.config.ts` starts `next dev` with `E2E_FAKE_VOICE_SDK=on`, and
`next.config.ts` asks `src/lib/e2e-build.ts` what that means. The same rule
refuses the flag anywhere but under `next dev`, whatever `NODE_ENV` says, and
refuses any value but `on`: `next build` and `next start` stop with an error,
so the fake cannot end up in something that is deployed. The run builds into `.next-e2e`,
never into `.next`, so it cannot hand a later `pnpm dev` a cache with the fake
in it.

Signing in needs no back door either: the app's route guard only checks that
a session cookie is present, the test sets one, and the fake API answers "who
am I".

## Related

- [Testing](testing.md)
- [Conventions and commands](conventions.md)
- [Decision 0022](../decisions/0022-browser-tests-run-the-real-app-against-fakes.md)
