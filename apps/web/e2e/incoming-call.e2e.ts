import { department, expect, test } from './app';

const CALLER = '+15550100123';

const offer = {
  conversationUuid: 'CA-incoming-1',
  from: CALLER,
  to: department.line,
  routingType: 'DEPARTMENT',
  departmentId: department.id,
  departmentName: department.name,
} as const;

test.beforeEach(async ({ page, softphone }) => {
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
});

test('an incoming call can be answered while the dialer is open', async ({
  page,
  callController,
  softphone,
}) => {
  await page.getByRole('button', { name: 'Make a call' }).click();
  await page.getByPlaceholder('Type a number').fill('5550100199');

  callController.send('incoming_call', offer);

  const call = page.getByRole('alertdialog');
  await expect(call).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'New call' })).toBeHidden();

  await softphone.invite(CALLER, 'CA-leg-1');
  await call.getByRole('button', { name: 'Answer' }).click();

  await expect(call).toBeHidden();
  await expect(softphone.hold).toBeEnabled();
});

test('the dialer keeps what was typed when a call closes it', async ({
  page,
  callController,
}) => {
  await page.getByRole('button', { name: 'Make a call' }).click();
  await page.getByPlaceholder('Type a number').fill('5550100199');

  callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await call.getByRole('button', { name: 'Decline' }).click();
  await expect(call).toBeHidden();
  expect(callController.received).toContainEqual({
    event: 'call_reject',
    args: [expect.objectContaining({ conversationUuid: 'CA-incoming-1' })],
  });

  await page.getByRole('button', { name: 'Make a call' }).click();

  await expect(page.getByPlaceholder('Type a number')).toHaveValue(
    '5550100199',
  );
});

test('a key typed as the call arrives does not answer it', async ({
  page,
  callController,
  softphone,
}) => {
  await page.getByRole('button', { name: 'Make a call' }).click();
  await page.getByPlaceholder('Type a number').fill('555');

  callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await expect(call).toBeFocused();
  await softphone.invite(CALLER, 'CA-leg-1');

  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');

  await expect(call).toBeVisible();
  await expect(softphone.hold).toBeDisabled();
  expect(callController.received.map(({ event }) => event)).not.toContain(
    'call_accept',
  );
});

test('the call is answered from the keyboard with Tab, Tab, Enter', async ({
  page,
  callController,
  softphone,
}) => {
  callController.send('incoming_call', offer);
  const call = page.getByRole('alertdialog');
  await expect(call).toBeFocused();
  await softphone.invite(CALLER, 'CA-leg-1');

  await page.keyboard.press('Tab');
  await expect(call.getByRole('button', { name: 'Decline' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(call.getByRole('button', { name: 'Answer' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(call).toBeHidden();
  await expect(softphone.hold).toBeEnabled();
});
