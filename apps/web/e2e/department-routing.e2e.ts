import { DepartmentResponseSchema, type OpenHoursRoutingType } from '@repo/dto';
import { expect, failure, ok, signInAsAdmin, test } from './app';

const DEPARTMENT = '/api/admin/departments/department-sales';

/**
 * The Sales department as the API answers it, ringing by `ringOrder`, with
 * call waiting off and both members active unless `changes` says otherwise.
 */
const sales = (
  ringOrder: OpenHoursRoutingType = 'SIMULTANEOUS',
  changes: { callWaiting?: boolean; samActive?: boolean } = {},
) =>
  ok(DepartmentResponseSchema, {
    id: 'department-sales',
    name: 'Sales',
    description: null,
    settings: {
      id: 'settings-sales',
      timezone: 'America/Chicago',
      is24Hours: true,
      openHoursRoutingType: ringOrder,
      closedHoursRoutingType: 'VOICEMAIL',
      closedHoursExternalNumber: null,
      ringDuration: 20,
      callWaiting: changes.callWaiting ?? false,
      voicemailGreetingUrl: null,
    },
    businessHours: [],
    holidays: [],
    agents: [
      {
        id: 'membership-jordan',
        userId: 'user-jordan',
        userName: 'Jordan Reyes',
        userEmail: 'jordan@example.com',
        order: 0,
        active: true,
      },
      {
        id: 'membership-sam',
        userId: 'user-sam',
        userName: 'Sam Okafor',
        userEmail: 'sam@example.com',
        order: 1,
        active: changes.samActive ?? true,
      },
    ],
    phoneNumbers: [],
    createdAt: '2026-11-02T12:00:00.000Z',
    updatedAt: '2026-11-02T12:00:00.000Z',
    deletedAt: null,
  });

const orders: ReadonlyArray<{
  label: string;
  value: OpenHoursRoutingType;
  usesMemberOrder: boolean;
}> = [
  {
    label: 'Ring agents in order',
    value: 'FIXED_ORDER',
    usesMemberOrder: true,
  },
  { label: 'Round robin', value: 'ROUND_ROBIN', usesMemberOrder: true },
  { label: 'Longest idle', value: 'LONGEST_IDLE', usesMemberOrder: false },
  {
    label: 'Ring all agents simultaneously',
    value: 'SIMULTANEOUS',
    usesMemberOrder: false,
  },
];

test('an admin picks each open-hours ring order and saves it', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales());
  api.answer(`PATCH ${DEPARTMENT}/settings`, { status: 204 });

  await page.goto('/admin/departments/department-sales?tab=routing');

  const editOrder = page.getByRole('button', { name: 'View and edit order' });
  const ringDuration = page.getByRole('slider');
  const save = page.getByRole('button', { name: 'Save Settings' });

  await expect(
    page.getByRole('radio', { name: 'Ring all agents simultaneously' }),
  ).toBeChecked();

  for (const order of orders) {
    const choice = page.getByRole('radio', { name: order.label });
    await choice.click();
    await expect(choice).toBeChecked();

    if (order.usesMemberOrder) {
      await expect(editOrder).toBeVisible();
    } else {
      await expect(editOrder).toBeHidden();
    }
    await expect(ringDuration).toBeVisible();

    // A save reloads the department, which then rings by the saved order.
    const loads = api.timesAsked(`GET ${DEPARTMENT}`);
    api.answer(`GET ${DEPARTMENT}`, sales(order.value));
    await save.click();
    await expect
      .poll(() => api.bodiesSent(`PATCH ${DEPARTMENT}/settings`).at(-1))
      .toMatchObject({ openHoursRoutingType: order.value, ringDuration: 20 });
    await expect
      .poll(() => api.timesAsked(`GET ${DEPARTMENT}`))
      .toBe(loads + 1);
    await expect(choice).toBeChecked();
    await expect(save).toBeDisabled();
  }

  expect(api.timesAsked(`PATCH ${DEPARTMENT}/settings`)).toBe(orders.length);
});

test('round robin rings by the same agent order fixed order does', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales());

  await page.goto('/admin/departments/department-sales?tab=routing');
  await page.getByRole('radio', { name: 'Round robin' }).click();
  await page.getByRole('button', { name: 'View and edit order' }).click();

  const dialog = page.getByRole('dialog', { name: 'Edit Agent Order' });
  await expect(dialog).toContainText('fixed order or round robin');
  await expect(dialog.getByText('Jordan Reyes')).toBeVisible();
  await expect(dialog.getByText('Sam Okafor')).toBeVisible();
});

test('longest idle says it does not use the agent order', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales());

  await page.goto('/admin/departments/department-sales?tab=routing');
  const longestIdle = page.getByRole('radio', { name: 'Longest idle' });
  await longestIdle.click();

  await expect(longestIdle).toHaveAccessibleDescription(
    /the agent order is not used/,
  );
  await expect(
    page.getByRole('button', { name: 'View and edit order' }),
  ).toBeHidden();
});

test('an admin turns department call waiting on, which only ring everyone offers', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales());
  api.answer(`PATCH ${DEPARTMENT}/settings`, { status: 204 });

  await page.goto('/admin/departments/department-sales?tab=routing');

  const callWaiting = page.getByRole('switch', { name: 'Call waiting' });
  await expect(callWaiting).not.toBeChecked();
  await expect(callWaiting).toHaveAccessibleDescription(
    'When every member is on a call, ring them anyway as a second call.',
  );
  await callWaiting.click();
  await expect(callWaiting).toBeChecked();

  // Another order hides it; ring everyone brings it back as it was.
  for (const label of ['Ring agents in order', 'Round robin', 'Longest idle']) {
    await page.getByRole('radio', { name: label }).click();
    await expect(callWaiting).toBeHidden();
  }
  await page
    .getByRole('radio', { name: 'Ring all agents simultaneously' })
    .click();
  await expect(callWaiting).toBeChecked();

  api.answer(`GET ${DEPARTMENT}`, sales('SIMULTANEOUS', { callWaiting: true }));
  await page.getByRole('button', { name: 'Save Settings' }).click();
  await expect
    .poll(() => api.bodiesSent(`PATCH ${DEPARTMENT}/settings`))
    .toEqual([
      expect.objectContaining({
        openHoursRoutingType: 'SIMULTANEOUS',
        callWaiting: true,
      }),
    ]);
  await expect(callWaiting).toBeChecked();
});

test('a department ringing one at a time keeps its call waiting without showing it', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales('FIXED_ORDER', { callWaiting: true }));

  await page.goto('/admin/departments/department-sales?tab=routing');
  await expect(
    page.getByRole('radio', { name: 'Ring agents in order' }),
  ).toBeChecked();
  await expect(page.getByRole('switch', { name: 'Call waiting' })).toBeHidden();

  await page
    .getByRole('radio', { name: 'Ring all agents simultaneously' })
    .click();
  await expect(
    page.getByRole('switch', { name: 'Call waiting' }),
  ).toBeChecked();
});

test('an admin makes a member inactive, who stays in the member list', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales());
  api.answer(`PATCH ${DEPARTMENT}/agents/user-sam`, { status: 204 });

  await page.goto('/admin/departments/department-sales?tab=agents');

  const sam = page.getByRole('listitem').filter({ hasText: 'Sam Okafor' });
  const jordan = page.getByRole('listitem').filter({ hasText: 'Jordan Reyes' });
  const samActive = sam.getByRole('switch', { name: 'Active' });
  await expect(samActive).toBeChecked();
  await expect(samActive).toHaveAccessibleDescription(
    "Inactive members are not rung for this department's calls.",
  );

  api.answer(`GET ${DEPARTMENT}`, sales('SIMULTANEOUS', { samActive: false }));
  await samActive.click();

  await expect
    .poll(() => api.bodiesSent(`PATCH ${DEPARTMENT}/agents/user-sam`))
    .toEqual([{ active: false }]);
  await expect(samActive).not.toBeChecked();
  await expect(sam).toBeVisible();
  await expect(jordan.getByRole('switch', { name: 'Active' })).toBeChecked();
});

test('a member whose activity could not be changed stays as they were, and the admin is told why', async ({
  page,
  api,
}) => {
  signInAsAdmin(api);
  api.answer(`GET ${DEPARTMENT}`, sales());
  api.answer(
    `PATCH ${DEPARTMENT}/agents/user-sam`,
    failure(404, 'Agent assignment not found'),
  );

  await page.goto('/admin/departments/department-sales?tab=agents');

  const samActive = page
    .getByRole('listitem')
    .filter({ hasText: 'Sam Okafor' })
    .getByRole('switch', { name: 'Active' });
  await expect(samActive).toBeChecked();

  await samActive.click();

  await expect(
    page.getByRole('alert').filter({ hasText: 'not saved' }),
  ).toHaveText('The change was not saved: Agent assignment not found');
  await expect(samActive).toBeChecked();
  expect(api.bodiesSent(`PATCH ${DEPARTMENT}/agents/user-sam`)).toEqual([
    { active: false },
  ]);
});
