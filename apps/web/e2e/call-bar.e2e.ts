import type { Page } from '@playwright/test';
import {
  type Contact,
  ContactListResponseSchema,
  MessageConversationSchema,
  MessageListResponseSchema,
  MessageSendersResponseSchema,
  OutboundGrantResponseSchema,
  TeammatesResponseSchema,
  VoiceHangupResponseSchema,
  VoiceHoldResponseSchema,
} from '@repo/dto';
import {
  answerGranted,
  answerRoute,
  department,
  expect,
  failure,
  ok,
  type Softphone,
  test,
} from './app';
import type { FakeApi } from './fakes/api';

/*
 * The bar at the bottom of the app while the agent is on a call: who the
 * call is with, its controls, and what it says when a call cannot be placed.
 */

const CALLER = '+15550100123';
const DIALED = '+15550100199';
const LEG = 'CA-leg-1';

const offer = {
  conversationUuid: 'CA-incoming-1',
  from: CALLER,
  to: department.line,
  routingType: 'DEPARTMENT',
  departmentId: department.id,
  departmentName: department.name,
} as const;

const morgan: Contact = {
  id: 'contact-1',
  name: 'Morgan Pike',
  phoneNumber: CALLER,
  conversations: [],
};

function contactsFound(...contacts: Contact[]) {
  return ok(ContactListResponseSchema, {
    contacts,
    total: contacts.length,
    page: 1,
    limit: 50,
    totalPages: contacts.length > 0 ? 1 : 0,
  });
}

function callBar(page: Page) {
  return page.getByRole('region', { name: 'Current call' });
}

function control(page: Page, word: string) {
  return callBar(page).getByRole('button', { name: word, exact: true });
}

async function softphoneOnline(softphone: Softphone) {
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
}

/**
 * The offer and the agent's answer: the controller grants the call, the
 * softphone places one into it, and Twilio connects that.
 */
async function answerCall(
  { page, api, softphone }: { page: Page; api: FakeApi; softphone: Softphone },
  callController: {
    send(event: 'incoming_call', data: typeof offer): Promise<void>;
  },
  theOffer: typeof offer = offer,
) {
  api.answer(answerRoute(theOffer.conversationUuid), answerGranted);
  await callController.send('incoming_call', theOffer);
  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Answer' }).click();
  // The card goes as the softphone places its call into the one offered.
  await expect(card).toBeHidden();
  await softphone.placedCallConnects(LEG);
  await expect(control(page, 'Hold')).toBeEnabled();
}

test.describe('who the call is with', () => {
  test('an answered call shows the caller, not the line it came in on', async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);

    await answerCall({ page, api, softphone }, callController);

    await expect(callBar(page)).toContainText('(555) 010-0123');
    await expect(callBar(page)).not.toContainText('(555) 010-0111');
  });

  test('a caller who is a contact is named, with the number under the name', async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    api.answer('GET /api/user/contacts', contactsFound(morgan));
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);

    await answerCall({ page, api, softphone }, callController);

    await expect(callBar(page).getByText('Morgan Pike')).toBeVisible();
    await expect(callBar(page).getByText('(555) 010-0123')).toBeVisible();
    expect(api.timesAsked('GET /api/user/contacts')).toBe(1);
  });

  test('a call transferred in shows the customer, and its card who handed it over', async ({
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
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);

    await callController.send('incoming_call', {
      ...offer,
      transferredBy: { userId: 'user-jordan' },
    });
    const card = page.getByRole('alertdialog');
    await expect(card).toContainText('Transferred by Jordan Hale');
    api.answer(answerRoute(offer.conversationUuid), answerGranted);
    await card.getByRole('button', { name: 'Answer' }).click();
    await expect(card).toBeHidden();
    await softphone.placedCallConnects(LEG);

    await expect(control(page, 'Hold')).toBeEnabled();
    await expect(callBar(page)).toContainText('(555) 010-0123');
    await expect(callBar(page)).not.toContainText('(555) 010-0111');
  });

  test('a call the agent dialed shows the number dialed', async ({
    page,
    api,
    softphone,
  }) => {
    api.answer(
      'POST /api/voice/outbound-grants',
      ok(OutboundGrantResponseSchema, {
        grant: 'a-grant-token',
        expiresInSeconds: 30,
      }),
    );
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);

    await page.getByRole('button', { name: 'Make a call' }).click();
    await page.getByPlaceholder('Type a number').fill(DIALED);
    await page.getByRole('button', { name: 'Call', exact: true }).click();

    await expect(callBar(page)).toContainText('(555) 010-0199');
    await expect(callBar(page)).toContainText('Connecting...');
  });
});

test.describe('the controls', () => {
  test.beforeEach(async ({ api }) => {
    api.answer(
      `POST /api/voice/calls/${LEG}/hold`,
      ok(VoiceHoldResponseSchema, {
        success: true,
        conversationUuid: offer.conversationUuid,
        held: true,
      }),
      ok(VoiceHoldResponseSchema, {
        success: true,
        conversationUuid: offer.conversationUuid,
        held: false,
      }),
    );
    api.answer(
      `POST /api/voice/calls/${LEG}/hangup`,
      ok(VoiceHangupResponseSchema, {
        success: true,
        legUuid: LEG,
        conversationUuid: offer.conversationUuid,
      }),
    );
  });

  test('each control is found by its word, and Mute and Hold say what they do next', async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);
    await answerCall({ page, api, softphone }, callController);

    for (const word of ['Mute', 'Hold', 'Transfer', 'Add', 'Keypad', 'End']) {
      await expect(control(page, word)).toBeVisible();
    }

    await control(page, 'Mute').click();
    await expect(control(page, 'Unmute')).toBeVisible();
    await control(page, 'Unmute').click();
    await expect(control(page, 'Mute')).toBeVisible();

    await control(page, 'Hold').click();
    await expect(control(page, 'Resume')).toBeEnabled();
    await expect(callBar(page)).toContainText('On hold');
    await control(page, 'Resume').click();
    await expect(control(page, 'Hold')).toBeEnabled();
  });

  test('with the keypad open, Mute, Hold and End each take one click', async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);
    await answerCall({ page, api, softphone }, callController);
    const keypad = page.getByRole('dialog', { name: 'Keypad' });

    await control(page, 'Keypad').click();
    await expect(keypad).toBeVisible();
    await control(page, 'Mute').click();
    await expect(control(page, 'Unmute')).toBeVisible();

    await control(page, 'Keypad').click();
    await expect(keypad).toBeVisible();
    await control(page, 'Hold').click();
    await expect(control(page, 'Resume')).toBeVisible();

    await control(page, 'Keypad').click();
    await expect(keypad).toBeVisible();
    await control(page, 'End').click();
    await expect(callBar(page)).toContainText('Call ended');
    expect(api.timesAsked(`POST /api/voice/calls/${LEG}/hangup`)).toBe(1);
    await expect(keypad).toBeHidden();
  });

  test('the keypad sends a key and stays open for the next', async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);
    await answerCall({ page, api, softphone }, callController);

    await control(page, 'Keypad').click();
    const keypad = page.getByRole('dialog', { name: 'Keypad' });
    await keypad.getByRole('button', { name: '1' }).click();
    await keypad.getByRole('button', { name: '#' }).click();

    await expect(keypad).toBeVisible();
    expect(await softphone.digitsSent()).toEqual(['1', '#']);
  });

  test('the bar leaves the composer of an open thread usable during a call', async ({
    page,
    api,
    callController,
    softphone,
  }) => {
    const conversation = '/api/user/message-conversations/conversation-1';
    api.answer(
      'GET /api/user/message-senders',
      ok(MessageSendersResponseSchema, {
        senders: [
          {
            id: 'line-support',
            phoneNumber: department.line,
            label: 'Main line',
            ownerType: 'department',
            ownerId: department.id,
            ownerName: department.name,
            isPrimary: true,
            smsEnabled: true,
            mmsEnabled: true,
          },
        ],
      }),
    );
    api.answer(
      `GET ${conversation}`,
      ok(MessageConversationSchema, {
        id: 'conversation-1',
        contact: { id: morgan.id, name: morgan.name, phoneNumber: CALLER },
        sourcePhoneNumber: {
          id: 'line-support',
          phoneNumber: department.line,
          label: 'Main line',
        },
        owner: { type: 'department', id: department.id, name: department.name },
        unreadCount: 0,
        lastReadAt: null,
        lastMessageAt: null,
        lastMessagePreview: null,
        lastMessageDirection: null,
        lastMessageStatus: null,
        lastMessageFailureCode: null,
        isSuppressed: false,
        createdAt: '2026-01-05T15:04:00.000Z',
        updatedAt: '2026-01-05T15:04:00.000Z',
      }),
    );
    api.answer(
      `GET ${conversation}/messages`,
      ok(MessageListResponseSchema, { messages: [], hasMore: false }),
    );
    api.answer(`POST ${conversation}/read`, { status: 204 });
    await page.goto('/app/conversations/conversation-1');
    await softphoneOnline(softphone);
    await answerCall({ page, api, softphone }, callController);

    const composer = page.getByPlaceholder('Message from Main line');
    await composer.click();
    await page.keyboard.type('On the phone with you now');

    await expect(composer).toHaveValue('On the phone with you now');
  });
});

test.describe('when something goes wrong', () => {
  test('a call the controller refuses to place says why, until it is dismissed', async ({
    page,
    api,
    softphone,
  }) => {
    api.answer(
      'POST /api/voice/outbound-grants',
      failure(403, 'You are not allowed to call from that number'),
    );
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);

    await page.getByRole('button', { name: 'Make a call' }).click();
    await page.getByPlaceholder('Type a number').fill(DIALED);
    await page.getByRole('button', { name: 'Call', exact: true }).click();

    const alert = page.getByRole('alert').filter({ hasText: 'was not placed' });
    await expect(alert).toContainText('(555) 010-0199');
    await expect(alert).toContainText(
      'You are not allowed to call from that number',
    );
    await expect(
      softphone.status('Online - Ready to receive calls'),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(alert).toBeHidden();
  });

  test('an error on a device that stays registered leaves the phone online', async ({
    page,
    softphone,
  }) => {
    await page.goto('/app/inbox');
    await softphoneOnline(softphone);

    await softphone.reportError();

    // Far longer than the one render a wrong turn of the dot would take.
    await page.waitForTimeout(500);
    await expect(
      softphone.status('Online - Ready to receive calls'),
    ).toBeVisible();
  });
});
