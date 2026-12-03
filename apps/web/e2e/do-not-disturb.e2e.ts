import { OwnAvailabilityResponseSchema } from '@repo/dto';
import { agent, expect, ok, test } from './app';

const DO_NOT_DISTURB = 'PUT /api/voice/availability/me/do-not-disturb';

// The page's clock is fixed and its time zone named, so "an hour from now"
// has one wording: 9:00 AM in New York, ending at 10:00 AM.
const NOW = new Date('2026-12-03T14:00:00.000Z');
const IN_AN_HOUR = '2026-12-03T15:00:00.000Z';

test.use({ timezoneId: 'America/New_York' });

function doNotDisturbAnswer(
  revision: number,
  doNotDisturbUntil: string | null,
  on = true,
) {
  return ok(OwnAvailabilityResponseSchema, {
    availability: {
      userId: agent.id,
      state: on ? 'dnd' : 'available',
      revision,
    },
    doNotDisturb: on,
    doNotDisturbUntil,
  });
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

test('do not disturb for an hour says until when, and ends when the controller says so', async ({
  page,
  api,
  callController,
  softphone,
}) => {
  api.answer(DO_NOT_DISTURB, doNotDisturbAnswer(2, IN_AN_HOUR));
  await page.goto('/app/inbox');
  await softphone.status('Online - Ready to receive calls').click();

  await page
    .getByRole('group', { name: 'Do not disturb for' })
    .getByRole('menuitem', { name: '1 hour' })
    .click();

  await expect(page.getByRole('menu')).toContainText(
    'Do not disturb - Calls will not ring here until 10:00 AM',
  );
  expect(api.bodiesSent(DO_NOT_DISTURB)).toEqual([
    { doNotDisturb: true, duration: '1h' },
  ]);
  await page.keyboard.press('Escape');
  await expect(
    softphone.status(
      'Do not disturb - Calls will not ring here until 10:00 AM',
    ),
  ).toBeVisible();

  await callController.send('user_availability', {
    userId: agent.id,
    state: 'available',
    revision: 3,
    doNotDisturbUntil: null,
  });

  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
});

test('do not disturb can be turned off before its end', async ({
  page,
  api,
  softphone,
}) => {
  api.answer(
    DO_NOT_DISTURB,
    doNotDisturbAnswer(2, IN_AN_HOUR),
    doNotDisturbAnswer(3, null, false),
  );
  await page.goto('/app/inbox');
  await softphone.status('Online - Ready to receive calls').click();
  await page.getByRole('menuitem', { name: '1 hour' }).click();
  await expect(page.getByRole('menu')).toContainText('until 10:00 AM');

  await page.getByRole('menuitem', { name: 'Turn off do not disturb' }).click();

  await expect(page.getByRole('menu')).toContainText(
    'Online - Ready to receive calls',
  );
  await expect(
    page.getByRole('menuitem', { name: 'Turn off do not disturb' }),
  ).toHaveCount(0);
  expect(api.bodiesSent(DO_NOT_DISTURB)).toEqual([
    { doNotDisturb: true, duration: '1h' },
    { doNotDisturb: false },
  ]);
  await page.keyboard.press('Escape');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
});

test('do not disturb until turned off says so', async ({
  page,
  api,
  softphone,
}) => {
  api.answer(DO_NOT_DISTURB, doNotDisturbAnswer(2, null));
  await page.goto('/app/inbox');
  await softphone.status('Online - Ready to receive calls').click();

  await page.getByRole('menuitem', { name: 'Until you turn it off' }).click();

  await page.keyboard.press('Escape');
  await expect(
    softphone.status(
      'Do not disturb - Calls will not ring here until you turn it off',
    ),
  ).toBeVisible();
  expect(api.bodiesSent(DO_NOT_DISTURB)).toEqual([{ doNotDisturb: true }]);
});
