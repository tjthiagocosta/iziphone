import {
  PhoneNumberListResponseSchema,
  type PhoneNumberResponse,
  RemovedPhoneNumberSchema,
} from '@repo/dto';
import { expect, ok, signInAsAdmin, test } from './app';

/*
 * Two ways to take a number in the reserve out of iziphone, each with its own
 * confirmation: Remove from iziphone, which leaves it on the Twilio account,
 * and Release, which gives it back to Twilio.
 */

const LIST = 'GET /api/admin/phone-numbers';
const REMOVE = 'POST /api/admin/phone-numbers/phone-1/remove';

function reserved(
  overrides: Partial<PhoneNumberResponse> = {},
): PhoneNumberResponse {
  return {
    id: 'phone-1',
    phoneNumber: '+15555550142',
    friendlyName: '(555) 555-0142',
    type: 'LOCAL',
    label: 'Old front desk',
    provider: 'TWILIO',
    locality: null,
    region: null,
    country: 'US',
    voiceEnabled: true,
    smsEnabled: true,
    mmsEnabled: false,
    faxEnabled: false,
    status: 'RESERVED',
    isPrimary: false,
    assignedTo: null,
    createdAt: '2026-01-05T15:04:00.000Z',
    updatedAt: '2026-01-05T15:04:00.000Z',
    ...overrides,
  };
}

function listOf(phoneNumbers: PhoneNumberResponse[]) {
  return ok(PhoneNumberListResponseSchema, {
    phoneNumbers,
    total: phoneNumbers.length,
    page: 1,
    limit: 20,
    totalPages: phoneNumbers.length > 0 ? 1 : 0,
  });
}

test.beforeEach(({ api }) => {
  signInAsAdmin(api);
});

test('an admin removes a number in the reserve from iziphone after its confirmation', async ({
  page,
  api,
}) => {
  api.answer(LIST, listOf([reserved()]));
  await page.goto('/admin/phone-numbers');

  await page
    .getByRole('button', { name: 'Actions for (555) 555-0142' })
    .click();
  await page.getByRole('menuitem', { name: 'Remove from iziphone' }).click();

  const confirmation = page.getByRole('dialog', {
    name: 'Remove (555) 555-0142 from iziphone?',
  });
  await expect(confirmation).toContainText(
    'Its calls stop reaching iziphone, and so do its texts',
  );
  await expect(confirmation).toContainText(
    'they keep arriving and are dropped until the number is taken out of the service in Twilio.',
  );
  await expect(confirmation).toContainText(
    'It stays on your Twilio account, which keeps billing its monthly fee.',
  );
  await expect(confirmation).not.toContainText('leaves your Twilio account');

  api.answer(REMOVE, ok(RemovedPhoneNumberSchema, { clearedAtTwilio: true }));
  api.answer(LIST, listOf([]));
  await confirmation
    .getByRole('button', { name: 'Remove from iziphone' })
    .click();

  await expect(confirmation).toBeHidden();
  await expect(page.getByText('No phone numbers yet')).toBeVisible();
  expect(api.timesAsked(REMOVE)).toBe(1);
  expect(api.timesAsked('DELETE /api/admin/phone-numbers/phone-1')).toBe(0);
});

test('the release confirmation says the number leaves the Twilio account', async ({
  page,
  api,
}) => {
  api.answer(LIST, listOf([reserved()]));
  await page.goto('/admin/phone-numbers');

  await page
    .getByRole('button', { name: 'Actions for (555) 555-0142' })
    .click();
  await page.getByRole('menuitem', { name: 'Release number' }).click();

  const confirmation = page.getByRole('dialog', {
    name: 'Release (555) 555-0142?',
  });
  await expect(confirmation).toContainText('leaves your Twilio account');
  await expect(confirmation).toContainText('Twilio stops charging for it');
  await confirmation.getByRole('button', { name: 'Keep the number' }).click();
  await expect(confirmation).toBeHidden();
});

test('a removal that did not finish offers only to finish it', async ({
  page,
  api,
}) => {
  api.answer(LIST, listOf([reserved({ status: 'REMOVED' })]));
  await page.goto('/admin/phone-numbers');

  await expect(page.getByText('Removal unfinished')).toBeVisible();
  await page
    .getByRole('button', { name: 'Actions for (555) 555-0142' })
    .click();

  await expect(
    page.getByRole('menuitem', { name: 'Finish removal' }),
  ).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: /Release|Assign to/ }),
  ).toHaveCount(0);
});
