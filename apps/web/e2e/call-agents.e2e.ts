import type { Page } from '@playwright/test';
import {
  CallListResponseSchema,
  type CallParticipantSummary,
  type CallRecord,
  MessageConversationSchema,
  MessageListResponseSchema,
} from '@repo/dto';
import { department, expect, ok, test } from './app';

/*
 * Who handled a call, as its card in the thread and its row in the inbox say:
 * the agent who answered or placed it, then each teammate it was transferred
 * to or who was added to it, in order.
 */

const CONVERSATION = '/api/user/message-conversations/conversation-1';
const CONTACT = { id: 'contact-1', name: 'Morgan Pike', phone: '+15550100123' };
const RANG_AT = '2026-01-05T15:04:00.000Z';

const alex: CallParticipantSummary = {
  userId: 'user-alex',
  name: 'Alex Rivera',
  joinedAs: 'ANSWERED',
  joinedAt: '2026-01-05T15:04:06.000Z',
};
const jordan: CallParticipantSummary = {
  userId: 'user-jordan',
  name: 'Jordan Hale',
  joinedAs: 'TRANSFERRED',
  joinedAt: '2026-01-05T15:05:10.000Z',
};
const sam: CallParticipantSummary = {
  userId: 'user-sam',
  name: 'Sam Okafor',
  joinedAs: 'TRANSFERRED',
  joinedAt: '2026-01-05T15:06:02.000Z',
};

/** An answered call from the contact to the department's line, 2:31 long. */
function call(overrides: Partial<CallRecord>): CallRecord {
  return {
    id: 'call-1',
    conversationUuid: 'CA-call-1',
    callerLegUuid: 'CA-caller-1',
    agentLegUuid: 'CA-agent-1',
    externalLegUuid: null,
    from: CONTACT.phone,
    to: department.line,
    status: 'completed',
    duration: 151,
    transcript: null,
    direction: 'inbound',
    provider: 'TWILIO',
    userId: null,
    departmentId: department.id,
    user: null,
    department: { id: department.id, name: department.name },
    contact: {
      id: CONTACT.id,
      name: CONTACT.name,
      phoneNumber: CONTACT.phone,
    },
    line: {
      id: 'line-support',
      phoneNumber: department.line,
      label: 'Main line',
    },
    hasVoicemail: false,
    recordings: [],
    participants: [],
    createdAt: RANG_AT,
    updatedAt: RANG_AT,
    ...overrides,
  };
}

function callsLoaded(...calls: CallRecord[]) {
  return ok(CallListResponseSchema, {
    calls,
    total: calls.length,
    limit: 20,
    offset: 0,
  });
}

interface Desk {
  page: Page;
  api: { answer(route: string, answer: ReturnType<typeof ok>): void };
}

/** Opens the thread with the contact, holding no texts and this one call. */
async function openThreadWith({ page, api }: Desk, theCall: CallRecord) {
  api.answer(
    `GET ${CONVERSATION}`,
    ok(MessageConversationSchema, {
      id: 'conversation-1',
      contact: {
        id: CONTACT.id,
        name: CONTACT.name,
        phoneNumber: CONTACT.phone,
      },
      sourcePhoneNumber: {
        id: 'line-support',
        phoneNumber: department.line,
        label: 'Main line',
      },
      owner: null,
      unreadCount: 0,
      lastReadAt: null,
      lastMessageAt: null,
      lastMessagePreview: null,
      lastMessageDirection: null,
      lastMessageStatus: null,
      lastMessageFailureCode: null,
      isSuppressed: false,
      createdAt: RANG_AT,
      updatedAt: RANG_AT,
    }),
  );
  api.answer(
    `GET ${CONVERSATION}/messages`,
    ok(MessageListResponseSchema, { messages: [], hasMore: false }),
  );
  api.answer(`POST ${CONVERSATION}/read`, { status: 204 });
  api.answer('GET /api/calls', callsLoaded(theCall));
  await page.goto('/app/conversations/conversation-1');
  // The card is there before anything on it is checked.
  await expect(page.getByText('Lasted 2:31')).toBeVisible();
}

/** Any line on a card that names who handled the call. */
const AGENT_LINE = /^(Answered by|Placed by|Transferred to|Joined by) /;

test('a call one agent answered says who answered it', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [alex] }));

  await expect(
    page.getByText('Answered by Alex Rivera', { exact: true }),
  ).toBeVisible();
});

test('a call transferred once names both agents, in order', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [alex, jordan] }));

  await expect(
    page.getByText('Answered by Alex Rivera, transferred to Jordan Hale', {
      exact: true,
    }),
  ).toBeVisible();
});

test('a call transferred twice names all three agents, in order', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    call({ participants: [alex, jordan, sam] }),
  );

  await expect(
    page.getByText(
      'Answered by Alex Rivera, transferred to Jordan Hale, then to Sam Okafor',
      { exact: true },
    ),
  ).toBeVisible();
});

test('an outbound call that was transferred says who placed it and who took it', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    call({
      direction: 'outbound',
      from: department.line,
      to: CONTACT.phone,
      participants: [{ ...alex, joinedAs: 'PLACED' }, jordan],
    }),
  );

  await expect(page.getByText('Main line called Morgan Pike')).toBeVisible();
  await expect(
    page.getByText('Placed by Alex Rivera, transferred to Jordan Hale', {
      exact: true,
    }),
  ).toBeVisible();
});

test('a call a teammate was added to names them as joining it, and its inbox row leaves them out', async ({
  page,
  api,
}) => {
  const jordanAdded: CallParticipantSummary = { ...jordan, joinedAs: 'ADDED' };
  await openThreadWith(
    { page, api },
    call({ participants: [alex, jordanAdded, sam] }),
  );

  await expect(
    page.getByText(
      'Answered by Alex Rivera, joined by Jordan Hale, transferred to Sam Okafor',
      { exact: true },
    ),
  ).toBeVisible();

  await page.goto('/app/inbox');
  await expect(
    page.getByText('Inbound · 2:31 · Alex Rivera → Sam Okafor', {
      exact: true,
    }),
  ).toBeVisible();
});

test('a call no agent is named on shows no agent line', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [] }));

  await expect(page.getByText(AGENT_LINE)).toHaveCount(0);
});

test('the inbox row of a transferred call names every agent, in order', async ({
  page,
  api,
}) => {
  api.answer(
    'GET /api/calls',
    callsLoaded(
      call({ participants: [alex, jordan, sam] }),
      call({
        id: 'call-2',
        conversationUuid: 'CA-call-2',
        contact: {
          id: 'contact-2',
          name: 'Riley Moss',
          phoneNumber: '+15550100124',
        },
        from: '+15550100124',
        duration: 64,
        participants: [alex],
        createdAt: '2026-01-05T14:00:00.000Z',
        updatedAt: '2026-01-05T14:00:00.000Z',
      }),
    ),
  );
  await page.goto('/app/inbox');

  await expect(
    page.getByText('Inbound · 2:31 · Alex Rivera → Jordan Hale → Sam Okafor', {
      exact: true,
    }),
  ).toBeVisible();
  // A call that was not transferred reads as it always did.
  await expect(page.getByText('Inbound · 1:04', { exact: true })).toBeVisible();
});
