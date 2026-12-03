import { answerGranted, answerRoute, department, expect, test } from './app';

const CALLER = '+15550100123';

test('a softphone whose token Twilio refuses comes back by itself', async ({
  page,
  softphone,
}) => {
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();

  await softphone.refuseToken();

  await expect(softphone.status('Connecting...')).toBeVisible();
  await expect(softphone.status('Online - Ready to receive calls')).toBeVisible(
    {
      timeout: 15_000,
    },
  );
  expect(await softphone.devicesCreated()).toBe(2);
});

test('a softphone is not replaced while a call is on it', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(answerRoute('CA-incoming-1'), answerGranted);
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  await callController.send('incoming_call', {
    conversationUuid: 'CA-incoming-1',
    from: CALLER,
    to: department.line,
  });
  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Answer' }).click();
  await expect(card).toBeHidden();
  await softphone.placedCallConnects('CA-leg-1');
  await expect(softphone.hold).toBeEnabled();

  await softphone.refuseToken();
  // Longer than the first wait before a replacement, which is what would
  // have cut the call.
  await page.waitForTimeout(4_000);

  expect(await softphone.devicesCreated()).toBe(1);
  await expect(softphone.hold).toBeEnabled();

  await softphone.otherSideHangsUp();

  await expect(softphone.status('Online - Ready to receive calls')).toBeVisible(
    {
      timeout: 15_000,
    },
  );
  expect(await softphone.devicesCreated()).toBe(2);
});

test('a softphone that never finishes registering is replaced', async ({
  page,
  softphone,
}) => {
  await page.clock.install();
  await softphone.registrationHangs();
  await page.goto('/app/inbox');
  await expect(softphone.status('Connecting...')).toBeVisible();
  await expect.poll(() => softphone.devicesCreated()).toBe(1);

  await softphone.registrationCompletes();
  // The bound on a registration is 45 s; the wait before the new device adds
  // a few seconds.
  await page.clock.runFor(60_000);

  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  expect(await softphone.devicesCreated()).toBe(2);
});
