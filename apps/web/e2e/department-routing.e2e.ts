import { DepartmentResponseSchema, type OpenHoursRoutingType } from '@repo/dto';
import { expect, ok, signInAsAdmin, test } from './app';

const DEPARTMENT = '/api/admin/departments/department-sales';

/** The Sales department as the API answers it, ringing by `ringOrder`. */
const sales = (ringOrder: OpenHoursRoutingType = 'SIMULTANEOUS') =>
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
      },
      {
        id: 'membership-sam',
        userId: 'user-sam',
        userName: 'Sam Okafor',
        userEmail: 'sam@example.com',
        order: 1,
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
