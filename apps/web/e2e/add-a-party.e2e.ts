import type { Page } from '@playwright/test';
import {
  type CallParties,
  CallPartiesSchema,
  type CallParty,
  ContactListResponseSchema,
  TeammatesResponseSchema,
  type TransferFailureReason,
  VoiceCallPartyResponseSchema,
  VoiceHoldResponseSchema,
} from '@repo/dto';
import {
  agent,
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
import type { FakeCallController } from './fakes/call-controller';

/*
 * A third person on a call: the agent on it adds a teammate or a number, the
 * bar says who is ringing and then who the call is with, and the list of the
 * people on it lets the agent take the added party off. The teammate who was
 * added sees the call from their side.
 */

const CALLER = '+15550100123';
const ADDED_NUMBER = '+15550100142';
const LEG = 'CA-leg-1';
const CONVERSATION = 'CA-incoming-1';
const ADD = `POST /api/voice/calls/${LEG}/party`;
const REMOVE = `POST /api/voice/calls/${LEG}/party/remove`;

const jordan = { id: 'user-jordan', name: 'Jordan Hale' };

const offer = {
  conversationUuid: CONVERSATION,
  from: CALLER,
  to: department.line,
  routingType: 'DEPARTMENT',
  departmentId: department.id,
  departmentName: department.name,
} as const;

const customer: CallParty = {
  role: 'customer',
  phoneNumber: CALLER,
  status: 'on-call',
};
const host: CallParty = { role: 'host', userId: agent.id, status: 'on-call' };
const jordanRinging: CallParty = {
  role: 'added-teammate',
  userId: jordan.id,
  status: 'ringing',
};
const jordanOnCall: CallParty = { ...jordanRinging, status: 'on-call' };

/** Who is on the call, as the controller says it, checked against its schema. */
function roster(
  revision: number,
  parties: CallParty[],
  reason?: TransferFailureReason,
): CallParties {
  return CallPartiesSchema.parse({
    conversationUuid: CONVERSATION,
    revision,
    parties,
    reason,
  });
}

const added = ok(VoiceCallPartyResponseSchema, {
  success: true,
  conversationUuid: CONVERSATION,
});

function callBar(page: Page) {
  return page.getByRole('region', { name: 'Current call' });
}

function control(page: Page, word: string) {
  return callBar(page).getByRole('button', { name: word, exact: true });
}

function peopleButton(page: Page) {
  return callBar(page).getByRole('button', { name: 'People on this call' });
}

function peopleList(page: Page) {
  return page.getByRole('dialog', { name: 'People on this call' });
}

/** What the bar says about the people on the call, if anything. */
function barNotice(page: Page) {
  return callBar(page).getByRole('status');
}

/** The agent at the desk, with Jordan on the team and the call answered. */
async function onACall({
  page,
  api,
  softphone,
  callController,
  theOffer = offer,
}: {
  page: Page;
  api: FakeApi;
  softphone: Softphone;
  callController: FakeCallController;
  theOffer?: typeof offer & { addedBy?: { userId: string } };
}) {
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
  api.answer(answerRoute(CONVERSATION), answerGranted);
  await callController.send('incoming_call', theOffer);
  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Answer' }).click();
  // The softphone places its call into the one offered, and Twilio connects it.
  await expect(card).toBeHidden();
  await softphone.placedCallConnects(LEG);
  await expect(control(page, 'Mute')).toBeEnabled();
}

async function addJordan(page: Page) {
  await control(page, 'Add').click();
  await page.getByRole('option', { name: /Jordan Hale/ }).click();
}

test.beforeEach(async ({ api }) => {
  api.answer(
    'GET /api/user/teammates',
    ok(TeammatesResponseSchema, {
      teammates: [{ ...jordan, departments: ['Support'] }],
    }),
  );
  api.answer(ADD, added);
  api.answer(REMOVE, added);
});

test.describe('the agent on the call', () => {
  test('adds a teammate, who rings and then joins', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });

    await addJordan(page);

    await expect(callBar(page)).toContainText('Adding Jordan Hale...');
    await expect
      .poll(() => api.bodiesSent(ADD))
      .toEqual([{ userId: jordan.id }]);
    await callController.send(
      'call_parties',
      roster(1, [customer, host, jordanRinging]),
    );
    await expect(callBar(page)).toContainText('Adding Jordan Hale...');
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toBeEnabled();

    await callController.send(
      'call_parties',
      roster(2, [customer, host, jordanOnCall]),
    );
    await expect(callBar(page)).toContainText('(555) 010-0123 and Jordan Hale');
    await expect(callBar(page)).not.toContainText('Adding');
    await expect(barNotice(page)).toHaveCount(0);

    await peopleButton(page).click();
    const list = peopleList(page);
    await expect(list.getByRole('listitem')).toHaveCount(3);
    await expect(list).toContainText('(555) 010-0123');
    await expect(list).toContainText('You');
    await expect(list).toContainText('Jordan Hale');
  });

  test('adds a number typed into the picker', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });

    await control(page, 'Add').click();
    await page
      .getByPlaceholder('Add a teammate or a number...')
      .fill('555 010 0142');
    await page.getByRole('option', { name: 'Call (555) 010-0142' }).click();

    await expect
      .poll(() => api.bodiesSent(ADD))
      .toEqual([{ phoneNumber: ADDED_NUMBER }]);
    await expect(callBar(page)).toContainText('Adding (555) 010-0142...');
    await callController.send(
      'call_parties',
      roster(1, [
        customer,
        host,
        { role: 'added-number', phoneNumber: ADDED_NUMBER, status: 'on-call' },
      ]),
    );
    await expect(callBar(page)).toContainText(
      '(555) 010-0123 and (555) 010-0142',
    );
  });

  test('a contact whose number was added is named, and still named once they declined', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      'GET /api/user/contacts',
      ok(ContactListResponseSchema, {
        contacts: [
          {
            id: 'contact-sam',
            name: 'Sam Ortiz',
            phoneNumber: ADDED_NUMBER,
            conversations: [],
          },
        ],
        total: 1,
        page: 1,
        limit: 50,
        totalPages: 1,
      }),
    );
    await onACall({ page, api, softphone, callController });

    await control(page, 'Add').click();
    await page
      .getByPlaceholder('Add a teammate or a number...')
      .fill('555 010 0142');
    await page.getByRole('option', { name: 'Call (555) 010-0142' }).click();
    const sam: CallParty = {
      role: 'added-number',
      phoneNumber: ADDED_NUMBER,
      status: 'ringing',
    };
    await callController.send('call_parties', roster(1, [customer, host, sam]));
    await expect(callBar(page)).toContainText('Adding Sam Ortiz...');

    await callController.send(
      'call_parties',
      roster(2, [customer, host], 'declined'),
    );

    await expect(barNotice(page)).toHaveText('Sam Ortiz declined the call');
  });

  test('an add that was declined names who declined, and the call can take another', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await addJordan(page);
    await callController.send(
      'call_parties',
      roster(1, [customer, host, jordanRinging]),
    );

    await callController.send(
      'call_parties',
      roster(2, [customer, host], 'declined'),
    );

    await expect(barNotice(page)).toHaveText('Jordan Hale declined the call');
    await expect(callBar(page)).not.toContainText('Adding');
    await expect(control(page, 'Add')).toBeEnabled();
    await expect(control(page, 'Transfer')).toBeEnabled();
    await expect(peopleButton(page)).toHaveCount(0);
  });

  test('calling off a ring, and removing a party, each ask the controller and say nothing after', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await addJordan(page);
    await callController.send(
      'call_parties',
      roster(1, [customer, host, jordanRinging]),
    );

    await callBar(page).getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => api.timesAsked(REMOVE)).toBe(1);
    await callController.send(
      'call_parties',
      roster(2, [customer, host], 'cancelled'),
    );
    await expect(callBar(page)).not.toContainText('Adding');
    await expect(control(page, 'Add')).toBeEnabled();
    await expect(barNotice(page)).toHaveCount(0);

    await addJordan(page);
    await callController.send(
      'call_parties',
      roster(3, [customer, host, jordanRinging]),
    );
    await callController.send(
      'call_parties',
      roster(4, [customer, host, jordanOnCall]),
    );
    await peopleButton(page).click();
    await peopleList(page)
      .getByRole('button', { name: 'Remove Jordan Hale' })
      .click();
    await expect.poll(() => api.timesAsked(REMOVE)).toBe(2);
    await callController.send('call_parties', roster(5, [customer, host]));

    await expect(peopleButton(page)).toHaveCount(0);
    await expect(callBar(page)).toContainText('(555) 010-0123');
    await expect(callBar(page)).not.toContainText('Jordan Hale');
    await expect(barNotice(page)).toHaveCount(0);
  });

  test('hold, transfer and add are offered only when the controller would take them', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      `POST /api/voice/calls/${LEG}/hold`,
      ok(VoiceHoldResponseSchema, {
        success: true,
        conversationUuid: CONVERSATION,
        held: true,
      }),
      ok(VoiceHoldResponseSchema, {
        success: true,
        conversationUuid: CONVERSATION,
        held: false,
      }),
    );
    await onACall({ page, api, softphone, callController });

    // Nobody is added to a call nobody can hear.
    await control(page, 'Hold').click();
    await expect(control(page, 'Resume')).toBeEnabled();
    await expect(control(page, 'Add')).toBeDisabled();
    await control(page, 'Resume').click();
    await expect(control(page, 'Add')).toBeEnabled();

    // While they ring: nothing but calling it off.
    await addJordan(page);
    await callController.send(
      'call_parties',
      roster(1, [customer, host, jordanRinging]),
    );
    await expect(control(page, 'Hold')).toBeDisabled();
    await expect(control(page, 'Transfer')).toBeDisabled();
    await expect(control(page, 'Add')).toBeDisabled();
    await expect(control(page, 'Mute')).toBeEnabled();
    await expect(control(page, 'Keypad')).toBeEnabled();
    await expect(control(page, 'End')).toBeEnabled();

    // On the call: hold is back, a transfer and a fourth person are not.
    await callController.send(
      'call_parties',
      roster(2, [customer, host, jordanOnCall]),
    );
    await expect(control(page, 'Hold')).toBeEnabled();
    await expect(control(page, 'Transfer')).toBeDisabled();
    await expect(control(page, 'Add')).toBeDisabled();
  });

  test('a roster older than the one shown changes nothing', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await addJordan(page);
    await callController.send(
      'call_parties',
      roster(2, [customer, host, jordanOnCall]),
    );
    await expect(callBar(page)).toContainText('(555) 010-0123 and Jordan Hale');

    await callController.send(
      'call_parties',
      roster(1, [customer, host, jordanRinging]),
    );

    // Far longer than the one render the older roster would take.
    await page.waitForTimeout(500);
    await expect(callBar(page)).toContainText('(555) 010-0123 and Jordan Hale');
    await expect(callBar(page)).not.toContainText('Adding');
  });

  test('the customer leaving leaves the agent talking to the added party', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await addJordan(page);
    await callController.send(
      'call_parties',
      roster(1, [customer, host, jordanOnCall]),
    );

    await callController.send('call_parties', roster(2, [host, jordanOnCall]));

    await expect(barNotice(page)).toHaveText('(555) 010-0123 left the call');
    await expect(callBar(page)).toContainText('Jordan Hale');
    await expect(callBar(page)).not.toContainText('and Jordan Hale');
    await expect(control(page, 'End')).toBeEnabled();
    await expect(control(page, 'Mute')).toBeEnabled();
  });

  test('a refused add names the teammate it was refused for', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      ADD,
      refusal(409, 'target-busy', 'That teammate is on another call'),
    );
    await onACall({ page, api, softphone, callController });

    await addJordan(page);

    await expect(barNotice(page)).toHaveText('Jordan Hale is on another call');
    await expect(callBar(page)).not.toContainText('Adding');
    await expect(control(page, 'Add')).toBeEnabled();
  });

  test('an ordinary call has no list of people', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });

    await expect(control(page, 'Add')).toBeEnabled();
    await expect(peopleButton(page)).toHaveCount(0);
  });

  test('on a narrow screen every control stays on one row inside the bar', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await onACall({ page, api, softphone, callController });

    const bar = await callBar(page).boundingBox();
    expect(bar).not.toBeNull();
    const words = ['Mute', 'Hold', 'Transfer', 'Add', 'Keypad', 'End'];
    const tops = new Set<number>();
    for (const word of words) {
      const box = await control(page, word).boundingBox();
      expect(box, `${word} is on screen`).not.toBeNull();
      if (!box || !bar) continue;
      expect(box.x, `${word} starts inside the bar`).toBeGreaterThanOrEqual(
        bar.x,
      );
      expect(
        box.x + box.width,
        `${word} ends inside the bar`,
      ).toBeLessThanOrEqual(bar.x + bar.width);
      tops.add(Math.round(box.y));
    }
    expect([...tops]).toHaveLength(1);
  });
});

test.describe('the teammate who was added', () => {
  const addedOffer = { ...offer, addedBy: { userId: jordan.id } };

  // Their softphone reads the roster back once the call connects; the
  // controller has not recorded the join yet, and says so.
  test.beforeEach(async ({ api }) => {
    api.answer(
      `GET /api/voice/calls/${LEG}/parties`,
      refusal(403, 'not-on-call', 'You are not on this call'),
    );
  });

  test('is told who is adding them, and on the call can only mute, dial keys and leave', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await page.goto('/app/inbox');
    await expect(
      softphone.status('Online - Ready to receive calls'),
    ).toBeVisible();
    await callController.send('incoming_call', addedOffer);
    const card = page.getByRole('alertdialog');
    await expect(card).toContainText('Jordan Hale is adding you to a call');
    api.answer(answerRoute(CONVERSATION), answerGranted);
    await card.getByRole('button', { name: 'Answer' }).click();
    await expect(card).toBeHidden();
    await softphone.placedCallConnects(LEG);
    await expect(control(page, 'Mute')).toBeEnabled();

    await expect(control(page, 'Keypad')).toBeEnabled();
    await expect(control(page, 'End')).toBeEnabled();
    for (const word of ['Hold', 'Transfer', 'Add']) {
      await expect(control(page, word)).toHaveCount(0);
    }
    await expect(callBar(page)).toContainText('(555) 010-0123 and Jordan Hale');

    // The roster puts the agent where the offer did.
    await callController.send(
      'call_parties',
      roster(2, [
        customer,
        { role: 'host', userId: jordan.id, status: 'on-call' },
        { role: 'added-teammate', userId: agent.id, status: 'on-call' },
      ]),
    );
    await peopleButton(page).click();
    const list = peopleList(page);
    await expect(list.getByRole('listitem')).toHaveCount(3);
    await expect(list).toContainText('You');
    await expect(list).toContainText('Jordan Hale');
    await expect(list.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
  });

  test('hears the hold while the host holds the call, and the bar says so until the host resumes', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({
      page,
      api,
      softphone,
      callController,
      theOffer: addedOffer,
    });
    const jordanHosting: CallParty = {
      role: 'host',
      userId: jordan.id,
      status: 'on-call',
    };
    const agentAdded: CallParty = {
      role: 'added-teammate',
      userId: agent.id,
      status: 'on-call',
    };
    await callController.send(
      'call_parties',
      roster(2, [customer, jordanHosting, agentAdded]),
    );
    await expect(callBar(page)).not.toContainText('On hold');

    // Jordan holds the call.
    await callController.send(
      'call_parties',
      CallPartiesSchema.parse({
        ...roster(3, [customer, jordanHosting, agentAdded]),
        held: true,
      }),
    );
    await expect(callBar(page)).toContainText(/On hold · \d+:\d\d/);
    // The hold is the host's: the added teammate still has no button for it.
    await expect(control(page, 'Hold')).toHaveCount(0);

    // Jordan resumes.
    await callController.send(
      'call_parties',
      roster(4, [customer, jordanHosting, agentAdded]),
    );
    await expect(callBar(page)).not.toContainText('On hold');
    await expect(callBar(page)).toContainText('(555) 010-0123 and Jordan Hale');
  });

  test('an offer called off before they answer goes away', async ({
    page,
    softphone,
    callController,
  }) => {
    await page.goto('/app/inbox');
    await expect(
      softphone.status('Online - Ready to receive calls'),
    ).toBeVisible();
    await callController.send('incoming_call', addedOffer);
    const card = page.getByRole('alertdialog');
    await expect(card).toContainText('Jordan Hale is adding you to a call');

    await callController.send(
      'call_parties',
      roster(3, [customer, { ...host, userId: jordan.id }], 'cancelled'),
    );

    await expect(card).toBeHidden();
  });
});
