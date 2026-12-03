import type { Page } from '@playwright/test';
import {
  AvailabilityLookupResponseSchema,
  type CallParties,
  CallPartiesSchema,
  type CallParty,
  type CallPartyStatus,
  CallTransferOutcomeSchema,
  TeammatesResponseSchema,
  VoiceTransferResponseSchema,
} from '@repo/dto';
import {
  agent,
  answerGranted,
  answerRoute,
  department,
  expect,
  failure,
  ok,
  refusal,
  type Softphone,
  test,
} from './app';
import type { FakeApi } from './fakes/api';
import type { FakeCallController } from './fakes/call-controller';

/*
 * Sending the other party to a teammate's voicemail: from the transfer
 * picker, for any teammate, whether or not they can be rung, and from an
 * ask the teammate answered, beside Complete. Nobody rings; the agent's
 * side of the call ends as after a transfer, and an asked teammate's side
 * ends too.
 */

const CALLER = '+15550100123';
const LEG = 'CA-leg-1';
const CONVERSATION = 'CA-incoming-1';
const TRANSFER = `POST /api/voice/calls/${LEG}/transfer`;
const ASK_TO_VOICEMAIL = `POST /api/voice/calls/${LEG}/transfer/voicemail`;
const AVAILABILITY = 'GET /api/voice/availability';
const PARTIES = `GET /api/voice/calls/${LEG}/parties`;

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
const agentHosting: CallParty = {
  role: 'host',
  userId: agent.id,
  status: 'on-call',
};

const sent = ok(VoiceTransferResponseSchema, {
  success: true,
  conversationUuid: CONVERSATION,
  targetUserId: jordan.id,
});

/** The agent's roster while they ask Jordan, the customer on hold. */
function agentAsking(revision: number, status: CallPartyStatus): CallParties {
  return CallPartiesSchema.parse({
    conversationUuid: CONVERSATION,
    revision,
    parties: [customer, agentHosting],
    held: true,
    ask: { askedBy: agent.id, userId: jordan.id, status },
  });
}

/** What the controller tells the agent once the other party is on their way. */
const completed = CallTransferOutcomeSchema.parse({
  conversationUuid: CONVERSATION,
  targetUserId: jordan.id,
  status: 'completed',
});

function callBar(page: Page) {
  return page.getByRole('region', { name: 'Current call' });
}

function control(page: Page, word: string) {
  return callBar(page).getByRole('button', { name: word, exact: true });
}

/** What the bar says above the call: a notice, or what went wrong. */
function barMessage(page: Page) {
  return callBar(page).getByRole('status');
}

/** Jordan, as the controller says they stand. */
function jordanIs(api: FakeApi, state: 'available' | 'busy' | 'dnd') {
  api.answer(
    AVAILABILITY,
    ok(AvailabilityLookupResponseSchema, {
      users: [{ userId: jordan.id, state, revision: 2 }],
    }),
  );
}

async function softphoneOnline(page: Page, softphone: Softphone) {
  await page.goto('/app/inbox');
  await expect(
    softphone.status('Online - Ready to receive calls'),
  ).toBeVisible();
}

/**
 * The softphone answers the offer on screen: the controller grants the call,
 * the softphone places one into it, and Twilio connects that.
 */
async function answerOffer(page: Page, api: FakeApi, softphone: Softphone) {
  api.answer(answerRoute(CONVERSATION), answerGranted);
  const card = page.getByRole('alertdialog');
  await card.getByRole('button', { name: 'Answer' }).click();
  await expect(card).toBeHidden();
  await softphone.placedCallConnects(LEG);
}

interface Desk {
  page: Page;
  api: FakeApi;
  softphone: Softphone;
  callController: FakeCallController;
}

/** The agent at the desk answers a customer's call. */
async function onACall({ page, api, softphone, callController }: Desk) {
  await softphoneOnline(page, softphone);
  await callController.send('incoming_call', offer);
  await answerOffer(page, api, softphone);
  await expect(control(page, 'Hold')).toBeEnabled();
}

/** Opens the Transfer picker and picks Jordan, which asks how. */
async function pickJordan(page: Page) {
  await control(page, 'Transfer').click();
  await page.getByRole('option', { name: /Jordan Hale/ }).click();
  await expect(page.getByText('Transfer to Jordan Hale')).toBeVisible();
}

/** The agent asked Jordan first, and Jordan answered. */
async function talkingToJordan(page: Page, callController: FakeCallController) {
  await pickJordan(page);
  await page.getByRole('button', { name: 'Ask first' }).click();
  await callController.send('call_parties', agentAsking(2, 'ringing'));
  await expect(callBar(page)).toContainText('Asking Jordan Hale...');
  await expect(control(page, 'Send to voicemail')).toHaveCount(0);
  await callController.send('call_parties', agentAsking(3, 'on-call'));
  await expect(callBar(page)).toContainText('On hold · talking to Jordan Hale');
}

test.beforeEach(async ({ api }) => {
  api.answer(
    'GET /api/user/teammates',
    ok(TeammatesResponseSchema, {
      teammates: [{ ...jordan, departments: ['Support'] }],
    }),
  );
  api.answer(TRANSFER, sent);
  api.answer(ASK_TO_VOICEMAIL, sent);
});

test.describe('from the transfer picker', () => {
  test('an available teammate is offered all three ways, and Send to voicemail ends the call as transferred', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    jordanIs(api, 'available');
    await onACall({ page, api, softphone, callController });

    await pickJordan(page);

    const ways = page
      .getByRole('dialog')
      .getByRole('button')
      .filter({ hasNotText: 'Back' });
    await expect(ways).toHaveText([
      'Transfer now',
      'Ask first',
      'Send to voicemail',
    ]);
    await expect(
      page.getByRole('button', { name: 'Transfer now' }),
    ).toBeFocused();

    await page.getByRole('button', { name: 'Send to voicemail' }).click();

    await expect
      .poll(() => api.bodiesSent(TRANSFER))
      .toEqual([{ targetUserId: jordan.id, toVoicemail: true }]);
    await expect(callBar(page)).toContainText(
      "Sending to Jordan Hale's voicemail...",
    );
    // Nobody is rung, so there is nothing to call off.
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toHaveCount(0);

    await callController.send('call_transfer_outcome', completed);
    await softphone.otherSideHangsUp();
    await expect(callBar(page)).toContainText('Call transferred');
  });

  for (const [state, reason, standing] of [
    ['busy', 'On a call', 'on a call'],
    ['dnd', 'Do not disturb', 'in do not disturb'],
  ] as const) {
    test(`a teammate who is ${standing} can be picked, but only to be sent to voicemail`, async ({
      page,
      api,
      softphone,
      callController,
    }) => {
      jordanIs(api, state);
      await onACall({ page, api, softphone, callController });

      await control(page, 'Transfer').click();
      const option = page.getByRole('option', { name: /Jordan Hale/ });
      await expect(option).toContainText(reason);
      await expect(option).not.toHaveAttribute('aria-disabled', 'true');
      await option.click();

      await expect(page.getByText('Transfer to Jordan Hale')).toBeVisible();
      const sendToVoicemail = page.getByRole('button', {
        name: 'Send to voicemail',
      });
      await expect(sendToVoicemail).toBeFocused();
      await expect(page.getByRole('button', { name: 'Back' })).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Transfer now' }),
      ).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Ask first' })).toHaveCount(
        0,
      );

      // One Enter sends it, as one sends a blind transfer to somebody free.
      await page.keyboard.press('Enter');

      await expect
        .poll(() => api.bodiesSent(TRANSFER))
        .toEqual([{ targetUserId: jordan.id, toVoicemail: true }]);
      await callController.send('call_transfer_outcome', completed);
      await softphone.otherSideHangsUp();
      await expect(callBar(page)).toContainText('Call transferred');
    });
  }

  test('a teammate no longer on the team is refused with their name, and the call stays', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      TRANSFER,
      refusal(409, 'target-unknown', 'Nobody here by that id can take a call'),
    );
    jordanIs(api, 'available');
    await onACall({ page, api, softphone, callController });

    await pickJordan(page);
    await page.getByRole('button', { name: 'Send to voicemail' }).click();

    await expect(barMessage(page)).toHaveText(
      'Jordan Hale is no longer on the team',
    );
    await expect(control(page, 'Transfer')).toBeEnabled();
    await expect(control(page, 'Hold')).toBeEnabled();
  });

  test('a send the controller did not confirm says so, and the call still ends as transferred once it went', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(TRANSFER, failure(500, 'Internal Server Error'));
    jordanIs(api, 'available');
    await onACall({ page, api, softphone, callController });

    await pickJordan(page);
    await page.getByRole('button', { name: 'Send to voicemail' }).click();

    await expect(barMessage(page)).toHaveText(
      'Sending the call to voicemail could not be confirmed. If you are still on the call, try again.',
    );
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toHaveCount(0);

    await callController.send('call_transfer_outcome', completed);
    await softphone.otherSideHangsUp();
    await expect(callBar(page)).toContainText('Call transferred');
  });

  test('a redirect the provider refused says so, and the call then ends', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      TRANSFER,
      refusal(
        502,
        'provider-error',
        'The phone provider did not accept the request',
      ),
    );
    jordanIs(api, 'available');
    await onACall({ page, api, softphone, callController });

    await pickJordan(page);
    await page.getByRole('button', { name: 'Send to voicemail' }).click();
    await expect(barMessage(page)).toHaveText(
      'The phone provider did not accept the request',
    );

    // The controller ends the call and releases the agent's leg.
    await softphone.otherSideHangsUp();
    await expect(callBar(page)).toContainText('Call ended');
  });
});

test.describe('from an answered ask', () => {
  test('sits beside Complete once the teammate answered, and ends the call as transferred', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    jordanIs(api, 'available');
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    const controls = callBar(page).getByRole('button');
    await expect(controls).toContainText([
      'Complete',
      'Send to voicemail',
      'Add',
    ]);
    await expect(control(page, 'Send to voicemail')).toBeEnabled();

    await control(page, 'Send to voicemail').click();

    await expect.poll(() => api.timesAsked(ASK_TO_VOICEMAIL)).toBe(1);
    expect(api.bodiesSent(TRANSFER)).toEqual([
      { targetUserId: jordan.id, askFirst: true },
    ]);
    await callController.send('call_transfer_outcome', completed);
    await softphone.otherSideHangsUp();
    await expect(callBar(page)).toContainText('Call transferred');
  });

  test('a send the controller turns down says why and puts the ask back', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      ASK_TO_VOICEMAIL,
      refusal(409, 'transfer-ringing', 'The teammate has not answered yet'),
    );
    jordanIs(api, 'available');
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    await control(page, 'Send to voicemail').click();

    await expect(barMessage(page)).toHaveText(
      'The teammate has not answered yet',
    );
    await expect(callBar(page)).toContainText(
      'On hold · talking to Jordan Hale',
    );
    await expect(control(page, 'Complete')).toBeEnabled();
    await expect(control(page, 'Send to voicemail')).toBeEnabled();
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toBeEnabled();
  });

  for (const width of [360, 375]) {
    test(`on a ${width} px screen every control of the ask lies inside the bar and can be pressed`, async ({
      page,
      api,
      softphone,
      callController,
    }) => {
      await page.setViewportSize({ width, height: 740 });
      jordanIs(api, 'available');
      await onACall({ page, api, softphone, callController });
      await talkingToJordan(page, callController);

      const bar = await callBar(page).boundingBox();
      expect(bar).not.toBeNull();
      if (!bar) return;
      const words = [
        'Mute',
        'Resume',
        'Complete',
        'Send to voicemail',
        'Add',
        'Keypad',
        'End',
      ];
      const waiting = new Set(['Resume', 'Add']);
      for (const word of words) {
        const button = control(page, word);
        await expect(button, `${word} is shown`).toBeVisible();
        const box = await button.boundingBox();
        expect(box, `${word} is on screen`).not.toBeNull();
        if (!box) continue;
        expect(box.x, `${word} starts inside the bar`).toBeGreaterThanOrEqual(
          bar.x,
        );
        expect(
          box.x + box.width,
          `${word} ends inside the bar`,
        ).toBeLessThanOrEqual(bar.x + bar.width);
        expect(box.y, `${word} is not above the bar`).toBeGreaterThanOrEqual(
          bar.y,
        );
        expect(
          box.y + box.height,
          `${word} is not below the bar`,
        ).toBeLessThanOrEqual(bar.y + bar.height);
        // Nothing covers it where a press would land. While the two agents
        // talk, Resume and Add wait, disabled, and take no press.
        if (!waiting.has(word)) await button.click({ trial: true });
      }
      for (const word of waiting) {
        await expect(control(page, word)).toBeDisabled();
      }

      const end = await control(page, 'End').boundingBox();
      expect(end).not.toBeNull();
      if (!end) return;
      await expect(control(page, 'End')).toBeInViewport({ ratio: 1 });
      expect(end.x + end.width).toBeLessThanOrEqual(width);
    });
  }

  test('the teammate who was asked sees their side of the call end', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      PARTIES,
      refusal(403, 'not-on-call', 'You are not on this call'),
    );
    await softphoneOnline(page, softphone);
    await callController.send('incoming_call', {
      ...offer,
      transferredBy: { userId: jordan.id, askFirst: true },
    });
    await answerOffer(page, api, softphone);
    await expect(callBar(page)).toContainText(
      'On hold · talking to Jordan Hale',
    );
    await expect(control(page, 'Send to voicemail')).toHaveCount(0);

    // Jordan, who asked, sent the caller to this agent's voicemail.
    await callController.send(
      'call_transfer_outcome',
      CallTransferOutcomeSchema.parse({
        conversationUuid: CONVERSATION,
        targetUserId: agent.id,
        status: 'failed',
        reason: 'left',
      }),
    );
    await softphone.otherSideHangsUp();

    await expect(callBar(page)).toContainText('Call ended');
    await expect(barMessage(page)).toHaveCount(0);
  });
});
