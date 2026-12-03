import {
  AnswerOfferResponseSchema,
  RingingOffersResponseSchema,
  TeammatesResponseSchema,
} from '@repo/dto';
import { department, expect, failure, ok, test } from './app';

const CALLER = '+15550100123';

/*
 * A call rings by its offer: the controller rings no device for it, and the
 * softphone joins the call when the agent answers. A call from outside, a
 * transfer, an ask and an add are all offered this way.
 */
const offer = {
  conversationUuid: 'CA-incoming-1',
  from: CALLER,
  to: department.line,
  routingType: 'DEPARTMENT',
  departmentId: department.id,
  departmentName: department.name,
} as const;

const ANSWER = `POST /api/voice/offers/${offer.conversationUuid}/answer`;

const granted = ok(AnswerOfferResponseSchema, {
  outcome: 'granted',
  grant: 'an-answer-grant',
  expiresInSeconds: 10,
});

test.beforeEach(async ({ page, softphone }) => {
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
});

test('an incoming call can be answered while the dialer is open', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(ANSWER, granted);
  await page.getByRole('button', { name: 'Make a call' }).click();
  await page.getByPlaceholder('Type a number').fill('5550100199');

  await callController.send('incoming_call', offer);

  const call = page.getByRole('alertdialog');
  await expect(call).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'New call' })).toBeHidden();

  await call.getByRole('button', { name: 'Answer' }).click();

  await expect(call).toBeHidden();
  await softphone.placedCallConnects('CA-leg-1');
  await expect(softphone.hold).toBeEnabled();
});

test('answering asks the controller for the call and joins it on the grant', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(ANSWER, granted);
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');

  await call.getByRole('button', { name: 'Answer' }).click();

  await expect(call).toBeHidden();
  expect(api.timesAsked(ANSWER)).toBe(1);
  // The grant is all Twilio is told; which call it answers is the grant's.
  expect(await softphone.placedCall()).toEqual({
    type: 'answer-offer',
    grant: 'an-answer-grant',
  });
  const callBar = page.getByRole('region', { name: 'Current call' });
  await expect(callBar).toContainText('(555) 010-0123');
  await expect(callBar).toContainText('Connecting...');

  await softphone.placedCallConnects('CA-leg-1');
  await expect(softphone.hold).toBeEnabled();
  await expect(callBar).toContainText('(555) 010-0123');
});

test('the dialer keeps what was typed when a call closes it', async ({
  page,
  api,
  callController,
}) => {
  await page.getByRole('button', { name: 'Make a call' }).click();
  await page.getByPlaceholder('Type a number').fill('5550100199');

  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await call.getByRole('button', { name: 'Decline' }).click();
  await expect(call).toBeHidden();
  expect(callController.received).toContainEqual({
    event: 'call_reject',
    args: [expect.objectContaining({ conversationUuid: 'CA-incoming-1' })],
  });
  // Declining is said over the socket alone: the call was never asked for.
  expect(api.timesAsked(ANSWER)).toBe(0);

  await page.getByRole('button', { name: 'Make a call' }).click();

  await expect(page.getByPlaceholder('Type a number')).toHaveValue(
    '5550100199',
  );
});

test('a key typed as the call arrives does not answer it', async ({
  page,
  api,
  callController,
}) => {
  await page.getByRole('button', { name: 'Make a call' }).click();
  await page.getByPlaceholder('Type a number').fill('555');

  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await expect(call).toBeFocused();

  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');

  await expect(call).toBeVisible();
  expect(api.timesAsked(ANSWER)).toBe(0);
});

test('the call is answered from the keyboard with Tab, Tab, Enter', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(ANSWER, granted);
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await expect(call).toBeFocused();

  await page.keyboard.press('Tab');
  await expect(call.getByRole('button', { name: 'Decline' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(call.getByRole('button', { name: 'Answer' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(call).toBeHidden();
  await softphone.placedCallConnects('CA-leg-1');
  await expect(softphone.hold).toBeEnabled();
});

test('a second Answer is told who pressed first, and the card goes when they are on the call', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(
    'GET /api/user/teammates',
    ok(TeammatesResponseSchema, {
      teammates: [
        { id: 'user-jordan', name: 'Jordan Hale', departments: ['Support'] },
      ],
    }),
  );
  api.answer(
    ANSWER,
    ok(AnswerOfferResponseSchema, {
      outcome: 'being-answered',
      answeringUserId: 'user-jordan',
    }),
  );
  await page.reload();
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');

  await call.getByRole('button', { name: 'Answer' }).click();

  await expect(call).toContainText('Jordan Hale is answering');
  // Jordan may not make it: the call is still there to answer.
  await expect(call.getByRole('button', { name: 'Answer' })).toBeEnabled();
  expect(await softphone.placedCall()).toBeNull();

  await callController.send('call_offer_withdrawn', {
    conversationUuid: offer.conversationUuid,
  });
  await expect(call).toBeHidden();
});

test('the card stays when the controller withdraws another call', async ({
  page,
  api,
  callController,
}) => {
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await expect(call).toBeVisible();
  const historyReads = api.timesAsked('GET /api/calls');

  await callController.send('call_offer_withdrawn', {
    conversationUuid: 'CA-incoming-2',
  });
  // The inbox reads the call history again when a call ends. The socket
  // delivers in order, so once it has, the withdrawal was heard too.
  await callController.send('call_ended', {
    conversationUuid: 'CA-incoming-2',
    status: 'completed',
    endedAt: '2026-01-05T15:00:00.000Z',
  });
  await expect
    .poll(() => api.timesAsked('GET /api/calls'))
    .toBeGreaterThan(historyReads);

  await expect(call).toBeVisible();
  await expect(call).toContainText('(555) 010-0123');
});

for (const { kind, bringing, introduction } of [
  {
    kind: 'transfer',
    bringing: { transferredBy: { userId: 'user-jordan' } },
    introduction: 'Transferred by Jordan Hale',
  },
  {
    kind: 'add',
    bringing: { addedBy: { userId: 'user-jordan' } },
    introduction: 'Jordan Hale is adding you to a call',
  },
] as const) {
  test(`a ${kind} the controller withdraws closes its card`, async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    api.answer(
      'GET /api/user/teammates',
      ok(TeammatesResponseSchema, {
        teammates: [
          { id: 'user-jordan', name: 'Jordan Hale', departments: ['Support'] },
        ],
      }),
    );
    await page.reload();
    await expect(
      softphone.status('Online - Ready to receive calls'),
    ).toBeVisible();
    await callController.send('incoming_call', { ...offer, ...bringing });
    const call = page.getByRole('alertdialog');
    await expect(call).toContainText(introduction);

    // Jordan called it off, or it rang out.
    await callController.send('call_offer_withdrawn', {
      conversationUuid: offer.conversationUuid,
    });

    await expect(call).toBeHidden();
    expect(api.timesAsked(ANSWER)).toBe(0);
  });
}

test('a call that was taken by the time it is answered closes the card', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(ANSWER, ok(AnswerOfferResponseSchema, { outcome: 'gone' }));
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');

  await call.getByRole('button', { name: 'Answer' }).click();

  await expect(call).toBeHidden();
  expect(await softphone.placedCall()).toBeNull();
  await expect(softphone.hold).toBeHidden();
});

test('a controller that could not be asked says so, and Answer can be pressed again', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(ANSWER, failure(503, 'The call service is unavailable'), granted);
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');

  await call.getByRole('button', { name: 'Answer' }).click();
  await expect(call).toContainText('The call service is unavailable');

  await call.getByRole('button', { name: 'Answer' }).click();
  await expect(call).toBeHidden();
  await softphone.placedCallConnects('CA-leg-1');
  await expect(softphone.hold).toBeEnabled();
});

test('ending the call before it has joined gives it back to the others', async ({
  page,
  api,
  callController,
}) => {
  api.answer(ANSWER, granted);
  await callController.send('incoming_call', offer);
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Answer' })
    .click();
  const callBar = page.getByRole('region', { name: 'Current call' });
  await expect(callBar).toContainText('Connecting...');

  await callBar.getByRole('button', { name: 'End', exact: true }).click();

  await expect(callBar).toContainText('Call ended');
  expect(callController.received).toContainEqual({
    event: 'call_reject',
    args: [expect.objectContaining({ conversationUuid: 'CA-incoming-1' })],
  });
});

test('a call that began ringing while the connection was down is shown when it is back', async ({
  page,
  api,
  callController,
}) => {
  api.answer(
    'GET /api/voice/offers',
    ok(RingingOffersResponseSchema, { offers: [offer] }),
  );

  await callController.dropConnections();

  const call = page.getByRole('alertdialog');
  await expect(call).toContainText('(555) 010-0123');
});

test('a ring that ended while the connection was down is gone when it is back', async ({
  page,
  callController,
}) => {
  await callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await expect(call).toBeVisible();

  // The withdrawal was sent to nobody; the controller says nothing rings.
  await callController.dropConnections();

  await expect(call).toBeHidden();
});
