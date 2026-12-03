import type { Page } from '@playwright/test';
import {
  type Message,
  type MessageConversation,
  MessageConversationListResponseSchema,
  MessageConversationSchema,
  MessageListResponseSchema,
} from '@repo/dto';
import { department, expect, ok, test } from './app';

/*
 * Where a text of ours is, as the thread and the inbox show it: one that was
 * never sent failed, one the carrier did not deliver is undelivered, one the
 * carrier took is sent and stays sent, one the carrier reported is
 * delivered, and one still sending after ten minutes is unknown.
 */

const CONVERSATION = '/api/user/message-conversations/conversation-1';
const WRITTEN_AT = '2026-01-05T15:04:00.000Z';
const CARRIER_TOOK_IT_AT = '2026-01-05T15:04:03.000Z';
const MINUTE_MS = 60 * 1000;
const PROGRESS = /^(Sending…|Sent|Delivered|Status unknown)$/;

const conversation: MessageConversation = {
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
  lastMessageAt: WRITTEN_AT,
  lastMessagePreview: 'Your order is ready',
  lastMessageDirection: 'OUTBOUND',
  lastMessageStatus: 'ACCEPTED',
  lastMessageFailureCode: null,
  isSuppressed: false,
  createdAt: WRITTEN_AT,
  updatedAt: WRITTEN_AT,
};

function ourText(overrides: Partial<Message>): Message {
  return {
    id: 'message-1',
    conversationId: 'conversation-1',
    direction: 'OUTBOUND',
    channel: 'SMS',
    status: 'ACCEPTED',
    body: 'Your order is ready',
    from: department.line,
    to: '+15550100123',
    failureCode: null,
    failureReason: null,
    sentAt: null,
    deliveredAt: null,
    failedAt: null,
    createdAt: WRITTEN_AT,
    attachments: [],
    ...overrides,
  };
}

interface Desk {
  page: Page;
  api: { answer(route: string, answer: ReturnType<typeof ok>): void };
}

async function openThreadWith({ page, api }: Desk, text: Message) {
  api.answer(
    `GET ${CONVERSATION}`,
    ok(MessageConversationSchema, {
      ...conversation,
      lastMessageStatus: text.status,
      lastMessageFailureCode: text.failureCode,
    }),
  );
  api.answer(
    `GET ${CONVERSATION}/messages`,
    ok(MessageListResponseSchema, { messages: [text], hasMore: false }),
  );
  api.answer(`POST ${CONVERSATION}/read`, { status: 204 });
  await page.goto('/app/conversations/conversation-1');
  await expect(page.getByText('Your order is ready')).toBeVisible();
}

test('a text Twilio refused when it was sent reads as message failed, with its type and what to do', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    ourText({
      status: 'REJECTED',
      failureCode: '21610',
      failureReason: 'Attempt to send to unsubscribed recipient',
      failedAt: WRITTEN_AT,
    }),
  );

  await expect(page.getByText('Message failed', { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      'Invalid recipient. The contact opted out of texts from this line. They have to text START to it before they can receive texts again.',
    ),
  ).toBeVisible();
  await expect(page.getByText(PROGRESS)).toHaveCount(0);
});

test('a text Twilio took and then could not send reads as message failed', async ({
  page,
  api,
}) => {
  // Twilio reported it `failed`, which the API stores as refused.
  await openThreadWith(
    { page, api },
    ourText({
      status: 'REJECTED',
      failureCode: '30007',
      failedAt: '2026-01-05T15:04:02.000Z',
    }),
  );

  await expect(page.getByText('Message failed', { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      'Spam content. The carrier filtered it as unwanted. Change the wording and try again.',
    ),
  ).toBeVisible();
});

test('a text refused here because the contact opted out reads as message failed', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    ourText({
      status: 'FAILED',
      failureCode: 'recipient_suppressed',
      failureReason: 'Inbound STOP keyword',
      failedAt: WRITTEN_AT,
    }),
  );

  await expect(page.getByText('Message failed', { exact: true })).toBeVisible();
  await expect(page.getByText('Undelivered', { exact: true })).toHaveCount(0);
});

test('a text Twilio could not take for the moment reads as message failed, with a server failure and what to do', async ({
  page,
  api,
}) => {
  // Twilio answered the send itself with too many requests: it never left.
  await openThreadWith(
    { page, api },
    ourText({
      status: 'FAILED',
      failureCode: 'provider_temporary_error',
      failureReason: 'Too Many Requests',
      failedAt: WRITTEN_AT,
    }),
  );

  await expect(page.getByText('Message failed', { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      'Server failure. Twilio was busy or had a problem of its own when the text was sent. Wait a moment and try again.',
    ),
  ).toBeVisible();
  await expect(page.getByText('Undelivered', { exact: true })).toHaveCount(0);
  await expect(page.getByText(PROGRESS)).toHaveCount(0);
});

test('a text the carrier did not deliver reads as undelivered, with its type and what to do', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    ourText({
      status: 'FAILED',
      failureCode: '30006',
      sentAt: CARRIER_TOOK_IT_AT,
      failedAt: '2026-01-05T15:04:09.000Z',
    }),
  );

  await expect(page.getByText('Undelivered', { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      'Invalid recipient. The number is a landline, or its carrier cannot take texts. Call the contact instead.',
    ),
  ).toBeVisible();
});

test('a text the carrier reported is marked delivered', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    ourText({
      status: 'DELIVERED',
      sentAt: CARRIER_TOOK_IT_AT,
      deliveredAt: '2026-01-05T15:04:09.000Z',
    }),
  );

  await expect(page.getByText('Delivered', { exact: true })).toBeVisible();
});

test('a text the carrier took stays sent after ten minutes, and says on hover that delivery is not confirmed', async ({
  page,
  api,
}) => {
  await page.clock.install({
    time: new Date(Date.parse(WRITTEN_AT) + 5 * MINUTE_MS),
  });
  await openThreadWith(
    { page, api },
    ourText({ status: 'ACCEPTED', sentAt: CARRIER_TOOK_IT_AT }),
  );
  const sent = page.getByText('Sent', { exact: true });
  await expect(sent).toBeVisible();
  await expect(sent).not.toHaveAttribute('title');

  // The thread stays open; nothing new is loaded.
  await page.clock.fastForward(5 * MINUTE_MS);

  await expect(sent).toHaveAttribute(
    'title',
    'The carrier has not confirmed delivery. Some carriers never do.',
  );
  await expect(sent).toBeVisible();
  await expect(page.getByText('Status unknown')).toHaveCount(0);
});

test('a text still sending reads as status unknown once ten minutes have passed', async ({
  page,
  api,
}) => {
  await page.clock.install({
    time: new Date(Date.parse(WRITTEN_AT) + 5 * MINUTE_MS),
  });
  await openThreadWith({ page, api }, ourText({ status: 'ACCEPTED' }));
  await expect(page.getByText('Sending…', { exact: true })).toBeVisible();

  // The thread stays open; nothing new is loaded.
  await page.clock.fastForward(5 * MINUTE_MS);

  await expect(page.getByText('Status unknown')).toBeVisible();
  await expect(page.getByText('Sending…', { exact: true })).toHaveCount(0);
});

test('the inbox row of a conversation whose last text failed says how', async ({
  page,
  api,
}) => {
  api.answer(
    'GET /api/user/message-conversations',
    ok(MessageConversationListResponseSchema, {
      conversations: [
        {
          ...conversation,
          lastMessageStatus: 'FAILED',
          lastMessageFailureCode: '30003',
        },
        {
          ...conversation,
          id: 'conversation-2',
          contact: {
            id: 'contact-2',
            name: 'Riley Moss',
            phoneNumber: '+15550100124',
          },
          lastMessagePreview: 'See you at three',
          lastMessageStatus: 'FAILED',
          lastMessageFailureCode: 'recipient_suppressed',
        },
        {
          ...conversation,
          id: 'conversation-3',
          contact: {
            id: 'contact-3',
            name: 'Casey Lund',
            phoneNumber: '+15550100125',
          },
          lastMessagePreview: 'Thanks again',
          lastMessageStatus: 'DELIVERED',
        },
        {
          ...conversation,
          id: 'conversation-4',
          contact: {
            id: 'contact-4',
            name: 'Morgan Hale',
            phoneNumber: '+15550100126',
          },
          lastMessagePreview: 'Running ten minutes late',
          lastMessageStatus: 'FAILED',
          lastMessageFailureCode: 'provider_temporary_error',
        },
      ],
      total: 4,
      page: 1,
      limit: 20,
      totalPages: 1,
    }),
  );
  await page.goto('/app/inbox');

  await expect(
    page
      .getByRole('link', { name: /Jordan Vale/ })
      .getByText('Undelivered: Your order is ready'),
  ).toBeVisible();
  await expect(
    page
      .getByRole('link', { name: /Riley Moss/ })
      .getByText('Message failed: See you at three'),
  ).toBeVisible();
  await expect(
    page
      .getByRole('link', { name: /Casey Lund/ })
      .getByText('You: Thanks again'),
  ).toBeVisible();
  // Twilio turned the send away for the moment, so it failed.
  await expect(
    page
      .getByRole('link', { name: /Morgan Hale/ })
      .getByText('Message failed: Running ten minutes late'),
  ).toBeVisible();
});
