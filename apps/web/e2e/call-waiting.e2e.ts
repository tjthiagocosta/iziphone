import type { Page, Route } from '@playwright/test';
import {
  AnswerOfferResponseSchema,
  VoiceHangupResponseSchema,
  VoiceHoldResponseSchema,
  VoiceResumeResponseSchema,
} from '@repo/dto';
import {
  answerGranted,
  answerRoute,
  department,
  expect,
  ok,
  refusal,
  type Softphone,
  test,
} from './app';
import type { FakeApi } from './fakes/api';

/*
 * A second call while the agent is on one: the offer shows over the call,
 * answering it puts that call on hold in a row of its own, and Resume swaps
 * the two.
 */

const FIRST_CALLER = '+15550100123';
const SECOND_CALLER = '+15550100145';
const FIRST_LEG = 'CA-leg-1';
const SECOND_LEG = 'CA-leg-2';

const firstOffer = {
  conversationUuid: 'CA-incoming-1',
  from: FIRST_CALLER,
  to: department.line,
} as const;

const secondOffer = {
  conversationUuid: 'CA-incoming-2',
  from: SECOND_CALLER,
  to: department.line,
} as const;

function callBar(page: Page) {
  return page.getByRole('region', { name: 'Current call' });
}

function heldRow(page: Page) {
  return page.getByRole('region', { name: 'Call on hold' });
}

function resumeRoute(legSid: string): string {
  return `POST /api/voice/calls/${legSid}/resume`;
}

function resumed(conversationUuid: string) {
  return ok(VoiceResumeResponseSchema, { success: true, conversationUuid });
}

interface Stage {
  page: Page;
  api: FakeApi;
  softphone: Softphone;
  callController: {
    send(
      event: 'incoming_call',
      data: typeof firstOffer | typeof secondOffer,
    ): Promise<void>;
  };
}

/** The agent answers the first call, and the second rings behind it. */
async function onACallWhenAnotherRings({
  page,
  api,
  softphone,
  callController,
}: Stage) {
  api.answer(answerRoute(firstOffer.conversationUuid), answerGranted);
  api.answer(answerRoute(secondOffer.conversationUuid), answerGranted);
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();

  await callController.send('incoming_call', firstOffer);
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Answer' })
    .click();
  await joinPlaced(page, softphone, 1, '(555) 010-0123', FIRST_LEG);
  await expect(
    callBar(page).getByRole('button', { name: 'Hold' }),
  ).toBeEnabled();

  await callController.send('incoming_call', secondOffer);
}

/** Both calls: the first on hold, the agent talking on the second. */
async function onTwoCalls(stage: Stage) {
  await onACallWhenAnotherRings(stage);
  await stage.page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Hold and answer' })
    .click();
  await expect(stage.page.getByRole('alertdialog')).toBeHidden();
  await joinPlaced(
    stage.page,
    stage.softphone,
    2,
    '(555) 010-0145',
    SECOND_LEG,
  );
  await expect(callBar(stage.page)).toContainText('(555) 010-0145');
}

/**
 * Twilio connects the call the softphone placed to answer an offer, once
 * the bar shows it joining under the caller's number: the `calls`-th call
 * the softphone placed. A connect that came sooner would reach a call not
 * placed yet, or a screen that never showed the call joining.
 */
async function joinPlaced(
  page: Page,
  softphone: Softphone,
  calls: number,
  caller: string,
  legSid: string,
) {
  await expect.poll(() => softphone.callsPlaced()).toBe(calls);
  await expect(callBar(page)).toContainText(caller);
  await expect(callBar(page)).toContainText('Connecting...');
  await softphone.placedCallConnects(legSid);
}

test('a call offered during a call shows over it, to hold the call and answer', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  await onACallWhenAnotherRings({ page, api, softphone, callController });

  const card = page.getByRole('alertdialog');
  await expect(card).toContainText('(555) 010-0145');
  await expect(card.getByRole('button', { name: 'Decline' })).toBeVisible();
  await card.getByRole('button', { name: 'Hold and answer' }).click();
  await expect(card).toBeHidden();

  // The answer names the agent's leg on the call to set aside.
  expect(api.bodiesSent(answerRoute(secondOffer.conversationUuid))).toEqual([
    { setAside: FIRST_LEG },
  ]);
  // The first call keeps its device; the second has one of its own.
  await expect.poll(() => softphone.devicesInUse()).toBe(2);

  await joinPlaced(page, softphone, 2, '(555) 010-0145', SECOND_LEG);
  await expect(callBar(page)).toContainText('(555) 010-0145');
  await expect(heldRow(page)).toContainText('(555) 010-0123 · On hold');
});

test('Resume swaps the two calls, and the controls act on the call on the phone', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  api.answer(resumeRoute(FIRST_LEG), resumed(firstOffer.conversationUuid));
  api.answer(resumeRoute(SECOND_LEG), resumed(secondOffer.conversationUuid));
  api.answer(
    `POST /api/voice/calls/${FIRST_LEG}/hold`,
    ok(VoiceHoldResponseSchema, {
      success: true,
      conversationUuid: firstOffer.conversationUuid,
      held: true,
    }),
  );
  await onTwoCalls({ page, api, softphone, callController });

  await heldRow(page).getByRole('button', { name: 'Resume' }).click();

  await expect(heldRow(page)).toContainText('(555) 010-0145 · On hold');
  await expect(callBar(page)).toContainText('(555) 010-0123');
  // The call on the phone is set aside in its place.
  expect(api.bodiesSent(resumeRoute(FIRST_LEG))).toEqual([
    { setAside: SECOND_LEG },
  ]);

  await callBar(page).getByRole('button', { name: 'Hold' }).click();
  await expect
    .poll(() => api.timesAsked(`POST /api/voice/calls/${FIRST_LEG}/hold`))
    .toBe(1);

  // And back.
  await heldRow(page).getByRole('button', { name: 'Resume' }).click();
  await expect(heldRow(page)).toContainText('(555) 010-0123 · On hold');
  await expect(callBar(page)).toContainText('(555) 010-0145');
  expect(api.bodiesSent(resumeRoute(SECOND_LEG))).toEqual([
    { setAside: FIRST_LEG },
  ]);
});

test('when the call on the phone ends, the other waits on hold until Resume', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  api.answer(resumeRoute(FIRST_LEG), resumed(firstOffer.conversationUuid));
  await onTwoCalls({ page, api, softphone, callController });

  await softphone.hangUpFromTheOtherSide(SECOND_LEG);

  await expect(callBar(page)).toBeHidden();
  await expect(heldRow(page)).toContainText('(555) 010-0123 · On hold');
  // Its device went with the call.
  await expect.poll(() => softphone.devicesInUse()).toBe(1);

  await heldRow(page).getByRole('button', { name: 'Resume' }).click();

  await expect(heldRow(page)).toBeHidden();
  await expect(callBar(page)).toContainText('(555) 010-0123');
  await expect(
    callBar(page).getByRole('button', { name: 'Hold' }),
  ).toBeEnabled();
  // Nothing was on the phone to set aside.
  expect(api.bodiesSent(resumeRoute(FIRST_LEG))).toEqual([{}]);
});

test('End on the call on hold ends it, and leaves the call on the phone', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  api.answer(
    `POST /api/voice/calls/${FIRST_LEG}/hangup`,
    ok(VoiceHangupResponseSchema, {
      success: true,
      legUuid: FIRST_LEG,
      conversationUuid: firstOffer.conversationUuid,
    }),
  );
  await onTwoCalls({ page, api, softphone, callController });

  await heldRow(page).getByRole('button', { name: 'End' }).click();

  await expect(heldRow(page)).toBeHidden();
  await expect(callBar(page)).toContainText('(555) 010-0145');
  await expect(
    callBar(page).getByRole('button', { name: 'Hold' }),
  ).toBeEnabled();
});

test('a Resume the controller refused says why on the row of the call on hold', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  api.answer(
    resumeRoute(FIRST_LEG),
    refusal(409, 'cannot-hold', 'That call cannot be held right now'),
  );
  await onTwoCalls({ page, api, softphone, callController });

  await heldRow(page).getByRole('button', { name: 'Resume' }).click();

  await expect(heldRow(page).getByRole('status')).toHaveText(
    'The call you are on cannot be put on hold right now',
  );
  await expect(heldRow(page)).toContainText('(555) 010-0123 · On hold');
  await expect(callBar(page)).toContainText('(555) 010-0145');
});

test('in a window not on the call, Answer says the agent is on a call in another window, and Decline still works', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  api.answer(
    answerRoute(secondOffer.conversationUuid),
    ok(AnswerOfferResponseSchema, {
      outcome: 'refused',
      reason: 'on-call-elsewhere',
    }),
  );
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();

  await callController.send('incoming_call', secondOffer);
  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Answer' }).click();

  await expect(card).toContainText('You are on a call in another window');
  // Nothing was placed: this window carries no call to set aside.
  expect(await softphone.placedCall()).toBeNull();

  await card.getByRole('button', { name: 'Decline' }).click();
  await expect(card).toBeHidden();
  expect(callController.received).toContainEqual({
    event: 'call_reject',
    args: [{ conversationUuid: secondOffer.conversationUuid }],
  });
});

test('a grant that comes after Decline gives the call set aside for it back, on the phone', async ({
  page,
  api,
  softphone,
  callController,
}) => {
  api.answer(resumeRoute(FIRST_LEG), resumed(firstOffer.conversationUuid));
  // The answer to the second offer is held back until the agent has
  // declined; its preflight is answered as usual.
  const answerHeld = Promise.withResolvers<Route>();
  await page.route(
    `**/api/voice/offers/${secondOffer.conversationUuid}/answer`,
    (route) =>
      route.request().method() === 'OPTIONS'
        ? route.fallback()
        : answerHeld.resolve(route),
  );
  await onACallWhenAnotherRings({ page, api, softphone, callController });

  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Hold and answer' }).click();
  const answer = await answerHeld.promise;
  await card.getByRole('button', { name: 'Decline' }).click();
  await expect(card).toBeHidden();

  // The controller set the first call aside and granted the answer.
  await answer.fallback();

  await expect.poll(() => api.timesAsked(resumeRoute(FIRST_LEG))).toBe(1);
  expect(api.bodiesSent(resumeRoute(FIRST_LEG))).toEqual([{}]);
  await expect(callBar(page)).toContainText('(555) 010-0123');
  await expect(
    callBar(page).getByRole('button', { name: 'Hold' }),
  ).toBeEnabled();
  await expect(heldRow(page)).toBeHidden();
  // No second call was placed.
  expect(await softphone.callsPlaced()).toBe(1);
});
