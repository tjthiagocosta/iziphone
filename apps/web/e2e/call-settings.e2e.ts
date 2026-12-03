import { CallSettingsSchema, SessionListResponseSchema } from '@repo/dto';
import { expect, ok, test } from './app';

test('an agent turns on call waiting for their own number from the Calls settings page', async ({
  page,
  api,
}) => {
  api.answer(
    'GET /api/user/call-settings',
    ok(CallSettingsSchema, { callWaiting: false }),
  );
  api.answer(
    'PATCH /api/user/call-settings',
    ok(CallSettingsSchema, { callWaiting: true }),
  );

  await page.goto('/settings/calls');

  const callWaiting = page.getByRole('switch', { name: 'Call waiting' });
  await expect(callWaiting).not.toBeChecked();
  await expect(callWaiting).toHaveAccessibleDescription(
    'Let calls to your own number ring while you are on a call.',
  );

  await callWaiting.click();

  await expect
    .poll(() => api.bodiesSent('PATCH /api/user/call-settings'))
    .toEqual([{ callWaiting: true }]);
  await expect(callWaiting).toBeChecked();
});

test('the Calls and Sessions settings pages lead to each other', async ({
  page,
  api,
}) => {
  api.answer(
    'GET /api/user/call-settings',
    ok(CallSettingsSchema, { callWaiting: false }),
  );
  api.answer(
    'GET /api/sessions',
    ok(SessionListResponseSchema, { sessions: [] }),
  );

  await page.goto('/settings/sessions');
  const settings = page.getByRole('navigation', { name: 'Settings' });
  await expect(
    settings.getByRole('link', { name: 'Sessions' }),
  ).toHaveAttribute('aria-current', 'page');

  await settings.getByRole('link', { name: 'Calls' }).click();
  await expect(page).toHaveURL(/\/settings\/calls$/);
  await expect(
    page.getByRole('switch', { name: 'Call waiting' }),
  ).toBeVisible();

  await settings.getByRole('link', { name: 'Sessions' }).click();
  await expect(page).toHaveURL(/\/settings\/sessions$/);
  await expect(page.getByText('No active sessions found.')).toBeVisible();
});
