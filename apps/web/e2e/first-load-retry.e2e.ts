import {
  MessageConversationSchema,
  MessageListResponseSchema,
} from '@repo/dto';
import {
  department,
  departmentsLoaded,
  expect,
  failure,
  ok,
  test,
} from './app';

const CONVERSATION = '/api/user/message-conversations/conversation-1';

const conversationLoaded = ok(MessageConversationSchema, {
  id: 'conversation-1',
  contact: {
    id: 'contact-1',
    name: 'Jordan Vale',
    phoneNumber: '+15550100123',
  },
  sourcePhoneNumber: {
    id: 'line-support',
    phoneNumber: department.line,
    label: 'Main line',
  },
  owner: null,
  unreadCount: 0,
  lastReadAt: null,
  lastMessageAt: '2026-01-05T15:04:00.000Z',
  lastMessagePreview: 'Is my order ready?',
  lastMessageDirection: 'INBOUND',
  lastMessageStatus: 'RECEIVED',
  lastMessageFailureCode: null,
  isSuppressed: false,
  createdAt: '2026-01-05T15:04:00.000Z',
  updatedAt: '2026-01-05T15:04:00.000Z',
});

const messagesLoaded = ok(MessageListResponseSchema, {
  messages: [
    {
      id: 'message-1',
      conversationId: 'conversation-1',
      direction: 'INBOUND',
      channel: 'SMS',
      status: 'RECEIVED',
      body: 'Is my order ready?',
      from: '+15550100123',
      to: department.line,
      failureCode: null,
      failureReason: null,
      sentAt: null,
      deliveredAt: null,
      failedAt: null,
      createdAt: '2026-01-05T15:04:00.000Z',
      attachments: [],
    },
  ],
  hasMore: false,
});

test('the department list loads by itself after its first load fails', async ({
  page,
  api,
}) => {
  api.answer(
    'GET /api/user/departments',
    failure(503, 'The service is starting'),
  );
  await page.goto('/app/inbox');

  await expect(
    page.getByText('Departments could not be loaded. Trying again…'),
  ).toBeVisible();
  // A list that did not load says nothing about the departments the agent
  // is in.
  await expect(page.getByText('No departments assigned')).toBeHidden();

  api.answer('GET /api/user/departments', departmentsLoaded);

  await expect(page.getByRole('link', { name: department.name })).toBeVisible({
    timeout: 15_000,
  });
});

test('a refused department list is asked for again when the API says to', async ({
  page,
  api,
}) => {
  await page.clock.install();
  api.answer(
    'GET /api/user/departments',
    failure(429, 'Too many requests', { 'retry-after': '20' }),
  );
  await page.goto('/app/inbox');
  const tryingAgain = page.getByText(
    'Departments could not be loaded. Trying again…',
  );
  await expect(tryingAgain).toBeVisible();
  api.answer('GET /api/user/departments', departmentsLoaded);

  // Left to itself the list is asked for again after one second. The API
  // asked for twenty.
  await page.clock.runFor(12_000);
  await page.waitForTimeout(1_000);
  await expect(tryingAgain).toBeVisible();

  await page.clock.runFor(10_000);

  await expect(page.getByRole('link', { name: department.name })).toBeVisible();
});

test('an open thread loads by itself after its first load is refused', async ({
  page,
  api,
}) => {
  api.answer(`GET ${CONVERSATION}`, failure(429, 'Too many requests'));
  api.answer(`GET ${CONVERSATION}/messages`, messagesLoaded);
  api.answer(`POST ${CONVERSATION}/read`, { status: 204 });
  await page.goto('/app/conversations/conversation-1');
  await expect(page.getByText('Too many requests')).toBeVisible();

  api.answer(`GET ${CONVERSATION}`, conversationLoaded);

  await expect(page.getByText('Is my order ready?')).toBeVisible({
    timeout: 15_000,
  });
});

test('a thread that does not exist is not asked for again', async ({
  page,
  api,
}) => {
  api.answer(`GET ${CONVERSATION}`, failure(404, 'Conversation not found'));
  api.answer(`GET ${CONVERSATION}/messages`, messagesLoaded);
  await page.goto('/app/conversations/conversation-1');
  await expect(page.getByText('Conversation not found')).toBeVisible();
  const asked = api.timesAsked(`GET ${CONVERSATION}`);

  // Longer than the first two waits of a load that is retried.
  await page.waitForTimeout(4_000);

  expect(api.timesAsked(`GET ${CONVERSATION}`)).toBe(asked);
});
