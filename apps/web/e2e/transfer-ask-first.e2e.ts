import type { Page } from '@playwright/test';
import {
  type CallParties,
  CallPartiesSchema,
  type CallParty,
  type CallPartyStatus,
  CallTransferOutcomeSchema,
  TeammatesResponseSchema,
  type TransferFailureReason,
  VoiceHoldResponseSchema,
  VoiceTransferCancelResponseSchema,
  VoiceTransferCompleteResponseSchema,
  VoiceTransferResponseSchema,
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
 * A transfer that asks the teammate first: the agent picks how to transfer,
 * talks to the teammate while the customer waits on hold, then completes it
 * or takes the call back. The teammate sees the ask from their side, and the
 * call becomes theirs when a roster names them host. A softphone that may
 * have missed a roster reads it back.
 */

const CALLER = '+15550100123';
const LEG = 'CA-leg-1';
const CONVERSATION = 'CA-incoming-1';
const TRANSFER = `POST /api/voice/calls/${LEG}/transfer`;
const COMPLETE = `POST /api/voice/calls/${LEG}/transfer/complete`;
const CANCEL = `POST /api/voice/calls/${LEG}/transfer/cancel`;
const HOLD = `POST /api/voice/calls/${LEG}/hold`;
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
const jordanHosting: CallParty = {
  role: 'host',
  userId: jordan.id,
  status: 'on-call',
};

/** Who is on the call, as the controller says it, checked against its schema. */
function roster(
  revision: number,
  parties: CallParty[],
  extra: Partial<CallParties> = {},
): CallParties {
  return CallPartiesSchema.parse({
    conversationUuid: CONVERSATION,
    revision,
    parties,
    ...extra,
  });
}

/** The agent's roster while they ask Jordan, the customer on hold. */
function agentAsking(revision: number, status: CallPartyStatus) {
  return roster(revision, [customer, agentHosting], {
    held: true,
    ask: { askedBy: agent.id, userId: jordan.id, status },
  });
}

function outcome(
  status: 'completed' | 'failed',
  reason?: TransferFailureReason,
) {
  return CallTransferOutcomeSchema.parse({
    conversationUuid: CONVERSATION,
    targetUserId: jordan.id,
    status,
    reason,
  });
}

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

/** The agent at the desk answers a customer's call. */
async function onACall({
  page,
  api,
  softphone,
  callController,
}: {
  page: Page;
  api: FakeApi;
  softphone: Softphone;
  callController: FakeCallController;
}) {
  await softphoneOnline(page, softphone);
  await callController.send('incoming_call', offer);
  await answerOffer(page, api, softphone);
  await expect(control(page, 'Hold')).toBeEnabled();
}

/** Opens the Transfer picker and picks Jordan, which asks how. */
async function pickJordan(page: Page) {
  await control(page, 'Transfer').click();
  await page.getByRole('option', { name: /Jordan Hale/ }).click();
}

/** The agent asks Jordan first, and the controller says Jordan rings. */
async function askJordan(page: Page, callController: FakeCallController) {
  await pickJordan(page);
  await page.getByRole('button', { name: 'Ask first' }).click();
  await expect(callBar(page)).toContainText('Asking Jordan Hale...');
  await callController.send('call_parties', agentAsking(2, 'ringing'));
}

/** Jordan answered the ask and talks to the agent. */
async function talkingToJordan(page: Page, callController: FakeCallController) {
  await askJordan(page, callController);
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
  api.answer(
    TRANSFER,
    ok(VoiceTransferResponseSchema, {
      success: true,
      conversationUuid: CONVERSATION,
      targetUserId: jordan.id,
    }),
  );
  api.answer(
    COMPLETE,
    ok(VoiceTransferCompleteResponseSchema, {
      success: true,
      conversationUuid: CONVERSATION,
      targetUserId: jordan.id,
    }),
  );
  api.answer(
    CANCEL,
    ok(VoiceTransferCancelResponseSchema, {
      success: true,
      conversationUuid: CONVERSATION,
    }),
  );
  api.answer(
    HOLD,
    ok(VoiceHoldResponseSchema, {
      success: true,
      conversationUuid: CONVERSATION,
      held: true,
    }),
  );
});

test.describe('the agent who transfers', () => {
  test('picking a teammate offers Transfer now, focused, and Ask first', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });

    await pickJordan(page);

    await expect(page.getByText('Transfer to Jordan Hale')).toBeVisible();
    const transferNow = page.getByRole('button', { name: 'Transfer now' });
    await expect(transferNow).toBeFocused();
    await expect(page.getByRole('button', { name: 'Ask first' })).toBeVisible();
    expect(api.timesAsked(TRANSFER)).toBe(0);

    // Back to the list, and a blind transfer is one more Enter.
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByPlaceholder('Transfer to...')).toBeFocused();
    await page.getByRole('option', { name: /Jordan Hale/ }).click();
    await page.keyboard.press('Enter');

    await expect
      .poll(() => api.bodiesSent(TRANSFER))
      .toEqual([{ targetUserId: jordan.id }]);
    await expect(callBar(page)).toContainText('Transferring to Jordan Hale...');
  });

  test('Ask first sends the transfer with askFirst and says who is being asked', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });

    await askJordan(page, callController);

    await expect
      .poll(() => api.bodiesSent(TRANSFER))
      .toEqual([{ targetUserId: jordan.id, askFirst: true }]);
    await expect(page.getByRole('button', { name: 'Ask first' })).toBeHidden();
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toBeEnabled();
    // The customer is on hold, so the hold button offers to resume.
    for (const word of ['Resume', 'Transfer', 'Add']) {
      await expect(control(page, word)).toBeDisabled();
    }
    await expect(control(page, 'Mute')).toBeEnabled();
    await expect(control(page, 'Keypad')).toBeEnabled();
  });

  test('once the teammate answers, the agent talks to them and completes the transfer', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    await expect(callBar(page)).toContainText('(555) 010-0123');
    await expect(control(page, 'Transfer')).toHaveCount(0);
    await expect(
      callBar(page).getByRole('button', { name: 'People on this call' }),
    ).toHaveCount(0);
    for (const word of ['Resume', 'Add']) {
      await expect(control(page, word)).toBeDisabled();
    }
    await expect(control(page, 'Mute')).toBeEnabled();
    await expect(control(page, 'Keypad')).toBeEnabled();

    await control(page, 'Complete').click();
    await expect.poll(() => api.timesAsked(COMPLETE)).toBe(1);
    await callController.send('call_transfer_outcome', outcome('completed'));
    await softphone.otherSideHangsUp();

    await expect(callBar(page)).toContainText('Call transferred');
  });

  test('while a complete is out, it reads as a transfer and nothing can be pressed again', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    // An answer that never comes leaves the request out for the test to look
    // at; its preflight is answered as usual.
    await page.route(`**/api/voice/calls/${LEG}/transfer/complete`, (route) =>
      route.request().method() === 'OPTIONS' ? route.fallback() : undefined,
    );
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    await control(page, 'Complete').click();

    await expect(callBar(page)).toContainText('Transferring to Jordan Hale...');
    await expect(control(page, 'Complete')).toBeDisabled();
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toBeDisabled();
    expect(api.timesAsked(CANCEL)).toBe(0);
  });

  test('Cancel while the two talk takes the call back with nothing said', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    await callBar(page).getByRole('button', { name: 'Cancel' }).click();

    await expect.poll(() => api.timesAsked(CANCEL)).toBe(1);
    await callController.send(
      'call_transfer_outcome',
      outcome('failed', 'cancelled'),
    );
    await callController.send(
      'call_parties',
      roster(4, [customer, agentHosting]),
    );
    await expect(control(page, 'Transfer')).toBeEnabled();
    await expect(callBar(page)).not.toContainText('On hold');
    await expect(barMessage(page)).toHaveCount(0);

    await control(page, 'Hold').click();
    await expect.poll(() => api.bodiesSent(HOLD)).toEqual([{ hold: true }]);
    await expect(control(page, 'Resume')).toBeEnabled();
  });

  test('the teammate leaving gives the call back and says so', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    await callController.send(
      'call_transfer_outcome',
      outcome('failed', 'left'),
    );

    await expect(barMessage(page)).toHaveText('Jordan Hale left the call');
    await expect(control(page, 'Hold')).toBeEnabled();
    await expect(control(page, 'Transfer')).toBeEnabled();
    await expect(callBar(page)).not.toContainText('On hold');
  });

  test('a teammate who declines while ringing is said as for any transfer', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await askJordan(page, callController);

    await callController.send(
      'call_transfer_outcome',
      outcome('failed', 'declined'),
    );

    await expect(barMessage(page)).toHaveText('Jordan Hale declined the call');
    await expect(control(page, 'Hold')).toBeEnabled();
  });

  test('a complete the controller turns down says why and leaves the ask as it was', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      COMPLETE,
      refusal(
        409,
        'transfer-ringing',
        'The teammate has not answered the transfer yet',
      ),
    );
    await onACall({ page, api, softphone, callController });
    await talkingToJordan(page, callController);

    await control(page, 'Complete').click();

    await expect(barMessage(page)).toHaveText(
      'The teammate has not answered the transfer yet',
    );
    await expect(callBar(page)).toContainText(
      'On hold · talking to Jordan Hale',
    );
    await expect(control(page, 'Complete')).toBeEnabled();
    await expect(
      callBar(page).getByRole('button', { name: 'Cancel' }),
    ).toBeEnabled();
  });
});

test.describe('the teammate being asked', () => {
  const askOffer = {
    ...offer,
    transferredBy: { userId: jordan.id, askFirst: true },
  };

  /** Jordan asks the agent at the desk, who answers. */
  async function answerTheAsk({
    page,
    api,
    softphone,
    callController,
  }: {
    page: Page;
    api: FakeApi;
    softphone: Softphone;
    callController: FakeCallController;
  }) {
    await softphoneOnline(page, softphone);
    await callController.send('incoming_call', askOffer);
    await expect(page.getByRole('alertdialog')).toContainText(
      'Jordan Hale is asking to transfer this call to you',
    );
    await answerOffer(page, api, softphone);
    await expect(control(page, 'Mute')).toBeEnabled();
  }

  test('is told it is an ask, and talking can only mute, dial keys and leave', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    // The controller has not recorded the join yet when the read comes.
    api.answer(
      PARTIES,
      refusal(403, 'not-on-call', 'You are not on this call'),
    );

    await answerTheAsk({ page, api, softphone, callController });

    await expect(callBar(page)).toContainText('(555) 010-0123');
    await expect(callBar(page)).toContainText(
      'On hold · talking to Jordan Hale',
    );
    await expect(control(page, 'Keypad')).toBeEnabled();
    await expect(control(page, 'End')).toBeEnabled();
    for (const word of ['Hold', 'Resume', 'Transfer', 'Add', 'Complete']) {
      await expect(control(page, word)).toHaveCount(0);
    }
    await expect(barMessage(page)).toHaveCount(0);

    // The ask's own roster changes none of it.
    await callController.send(
      'call_parties',
      roster(3, [customer, jordanHosting], {
        held: true,
        ask: { askedBy: jordan.id, userId: agent.id, status: 'on-call' },
      }),
    );
    // Far longer than the one render the roster would take to change the bar.
    await page.waitForTimeout(300);
    await expect(callBar(page)).toContainText(
      'On hold · talking to Jordan Hale',
    );
    await expect(control(page, 'Hold')).toHaveCount(0);
  });

  test('the handover makes the call theirs, on hold where it was, and says who handed it over', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      PARTIES,
      refusal(403, 'not-on-call', 'You are not on this call'),
    );
    api.answer(
      HOLD,
      ok(VoiceHoldResponseSchema, {
        success: true,
        conversationUuid: CONVERSATION,
        held: false,
      }),
    );
    await answerTheAsk({ page, api, softphone, callController });

    await callController.send(
      'call_parties',
      roster(5, [customer, agentHosting], { held: true }),
    );

    await expect(barMessage(page)).toHaveText(
      'Jordan Hale transferred the call to you',
    );
    await expect(control(page, 'Resume')).toBeEnabled();
    await expect(control(page, 'Transfer')).toBeVisible();
    await expect(control(page, 'Add')).toBeVisible();
    await expect(callBar(page)).toContainText('On hold ·');
    await expect(callBar(page)).not.toContainText('talking to');
    await expect(callBar(page)).not.toContainText('left the call');

    await control(page, 'Resume').click();
    await expect.poll(() => api.bodiesSent(HOLD)).toEqual([{ hold: false }]);
    await expect(control(page, 'Hold')).toBeEnabled();
  });

  test('called off while they talk, their leg drops and the bar says the call ended', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      PARTIES,
      refusal(403, 'not-on-call', 'You are not on this call'),
    );
    await answerTheAsk({ page, api, softphone, callController });

    await callController.send(
      'call_transfer_outcome',
      CallTransferOutcomeSchema.parse({
        conversationUuid: CONVERSATION,
        targetUserId: agent.id,
        status: 'failed',
        reason: 'cancelled',
      }),
    );
    await softphone.otherSideHangsUp();

    await expect(callBar(page)).toContainText('Call ended');
    await expect(barMessage(page)).toHaveCount(0);
  });
});

test.describe('a roster the softphone may have missed', () => {
  test('one sent while the call still rang is read back once it connects', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    // The agent who asked hung up while this softphone rang: the roster
    // naming it host went out before the call connected here.
    api.answer(
      PARTIES,
      ok(CallPartiesSchema, roster(6, [customer, agentHosting])),
    );
    await softphoneOnline(page, softphone);
    await callController.send('incoming_call', {
      ...offer,
      transferredBy: { userId: jordan.id, askFirst: true },
    });
    await callController.send(
      'call_parties',
      roster(6, [customer, agentHosting]),
    );
    await answerOffer(page, api, softphone);

    await expect(barMessage(page)).toHaveText(
      'Jordan Hale transferred the call to you',
    );
    await expect(control(page, 'Hold')).toBeEnabled();
    expect(api.timesAsked(PARTIES)).toBe(1);
  });

  test('one sent while the socket was down is read back when it reconnects', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    await onACall({ page, api, softphone, callController });
    await askJordan(page, callController);
    await expect(control(page, 'Complete')).toHaveCount(0);

    // Jordan answers while the socket is down.
    api.answer(PARTIES, ok(CallPartiesSchema, agentAsking(3, 'on-call')));
    await callController.dropConnections();

    await expect(callBar(page)).toContainText(
      'On hold · talking to Jordan Hale',
    );
    await expect(control(page, 'Complete')).toBeEnabled();
  });

  test('an ordinary call looks as it did after the socket reconnects', async ({
    page,
    api,
    softphone,
    callController,
  }) => {
    api.answer(
      PARTIES,
      ok(CallPartiesSchema, roster(1, [customer, agentHosting])),
    );
    await onACall({ page, api, softphone, callController });

    await callController.dropConnections();
    await expect.poll(() => api.timesAsked(PARTIES)).toBe(1);

    await expect(callBar(page)).toContainText('(555) 010-0123');
    await expect(callBar(page)).not.toContainText('On hold');
    await expect(barMessage(page)).toHaveCount(0);
    await expect(
      callBar(page).getByRole('button', { name: 'People on this call' }),
    ).toHaveCount(0);
    for (const word of ['Hold', 'Transfer', 'Add']) {
      await expect(control(page, word)).toBeEnabled();
    }
  });
});
