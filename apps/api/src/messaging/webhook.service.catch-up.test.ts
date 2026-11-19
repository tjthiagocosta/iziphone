import type { PrismaClient } from '@repo/db';
import { describe, expect, test, vi } from 'vitest';
import type { MessageConversationSendRecord } from './conversation.service.js';
import type { MessagingTransportInboundEvent } from './transport.js';
import {
  keywordIsNewest,
  MessageWebhookService,
  SuppressionChangedError,
} from './webhook.service.js';

/*
 * The store path for a text the catch-up found at Twilio after the webhook
 * missed it. Such a text can be older than what its thread and the
 * suppression already hold, so it takes guarded writes; a text from the
 * webhook arrives now and takes the plain ones (`webhook.service.test.ts`).
 */

const CONTACT_NUMBER = '+15555550123';
const LINE_NUMBER = '+15555550100';
const MESSAGE_SID = `SM${'a'.repeat(32)}`;

const at = (time: string) => new Date(`2026-04-06T${time}:00.000Z`);

describe('keywordIsNewest', () => {
  test('applies a keyword when nothing is known about the pair', () => {
    expect(
      keywordIsNewest(at('10:00'), {
        suppression: null,
        newestKeywordTextAt: null,
      }),
    ).toBe(true);
  });

  test('applies a keyword newer than every change and every keyword text', () => {
    expect(
      keywordIsNewest(at('10:00'), {
        suppression: { suppressedAt: at('09:00'), releasedAt: at('09:30') },
        newestKeywordTextAt: at('09:45'),
      }),
    ).toBe(true);
  });

  test.each([
    ['the last suppression', { suppressedAt: at('10:30'), releasedAt: null }],
    [
      'the last release',
      { suppressedAt: at('09:00'), releasedAt: at('10:30') },
    ],
    [
      'a change at the same moment',
      { suppressedAt: at('10:00'), releasedAt: null },
    ],
  ])('leaves alone a keyword older than %s', (_case, suppression) => {
    expect(
      keywordIsNewest(at('10:00'), { suppression, newestKeywordTextAt: null }),
    ).toBe(false);
  });

  test('leaves alone a keyword older than a stored keyword text that changed no row', () => {
    // A START with nothing to release leaves no trace on the suppression;
    // the text is the only record that the contact asked for it.
    expect(
      keywordIsNewest(at('10:00'), {
        suppression: null,
        newestKeywordTextAt: at('10:05'),
      }),
    ).toBe(false);
  });
});

describe('MessageWebhookService.storeInboundEvent for a caught-up text', () => {
  test('sorts the text where it arrived and never moves the thread’s activity backwards', async () => {
    const harness = createHarness();

    const result = await harness.service.storeInboundEvent(buildEvent(), {
      receivedAt: at('10:00'),
    });

    expect(result).toEqual({ outcome: 'processed' });
    expect(harness.tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        createdAt: at('10:00'),
        providerTimestamp: at('10:00'),
      }),
    });
    expect(harness.tx.messageConversation.update).toHaveBeenCalledWith({
      where: { id: 'conversation-1' },
      data: { unreadCount: { increment: 1 } },
    });
    expect(harness.tx.messageConversation.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'conversation-1',
        OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: at('10:00') } }],
      },
      data: { lastMessageAt: at('10:00') },
    });
    expect(harness.tx.messageSuppression.findUnique).not.toHaveBeenCalled();
    expect(harness.activity.notify).toHaveBeenCalledWith(
      'conversation-1',
      'received',
    );
  });

  test('creates the suppression for a caught-up STOP when the pair has none', async () => {
    const harness = createHarness();

    await harness.service.storeInboundEvent(buildEvent({ body: 'STOP' }), {
      receivedAt: at('10:00'),
    });

    expect(harness.tx.messageSuppression.create).toHaveBeenCalledWith({
      data: {
        contactId: 'contact-1',
        sourcePhoneNumberId: 'phone-1',
        keyword: 'STOP',
        reason: 'Inbound STOP keyword',
        suppressedAt: at('10:00'),
      },
    });
  });

  test('suppresses again, guarded on what it read, when the last change is older', async () => {
    const harness = createHarness({
      suppression: {
        id: 'suppression-1',
        suppressedAt: at('08:00'),
        releasedAt: at('09:00'),
      },
    });

    await harness.service.storeInboundEvent(buildEvent({ body: 'stop' }), {
      receivedAt: at('10:00'),
    });

    expect(harness.tx.messageSuppression.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'suppression-1',
        suppressedAt: at('08:00'),
        releasedAt: at('09:00'),
      },
      data: {
        keyword: 'STOP',
        reason: 'Inbound STOP keyword',
        suppressedAt: at('10:00'),
        releasedAt: null,
      },
    });
  });

  test('releases with the text’s own time when a caught-up START is the newest word', async () => {
    const harness = createHarness({
      suppression: {
        id: 'suppression-1',
        suppressedAt: at('09:00'),
        releasedAt: null,
      },
    });

    await harness.service.storeInboundEvent(buildEvent({ body: 'START' }), {
      receivedAt: at('10:00'),
    });

    expect(harness.tx.messageSuppression.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'suppression-1',
        suppressedAt: at('09:00'),
        releasedAt: null,
      },
      data: { releasedAt: at('10:00') },
    });
  });

  test('stores an older caught-up keyword and leaves the newer suppression alone', async () => {
    const harness = createHarness({
      suppression: {
        id: 'suppression-1',
        suppressedAt: at('09:00'),
        releasedAt: at('10:30'),
      },
    });

    const result = await harness.service.storeInboundEvent(
      buildEvent({ body: 'STOP' }),
      { receivedAt: at('10:00') },
    );

    expect(result).toEqual({ outcome: 'processed' });
    expect(harness.tx.message.create).toHaveBeenCalledTimes(1);
    expect(harness.tx.messageSuppression.create).not.toHaveBeenCalled();
    expect(harness.tx.messageSuppression.updateMany).not.toHaveBeenCalled();
  });

  test('leaves the suppression alone when a newer keyword text from the contact is stored', async () => {
    const harness = createHarness({
      newerTexts: [
        { body: 'Thanks', createdAt: at('10:20') },
        { body: ' start ', createdAt: at('10:10') },
      ],
    });

    await harness.service.storeInboundEvent(buildEvent({ body: 'STOP' }), {
      receivedAt: at('10:00'),
    });

    expect(harness.tx.message.findMany).toHaveBeenCalledWith({
      where: {
        direction: 'INBOUND',
        createdAt: { gt: at('10:00') },
        conversation: {
          contactId: 'contact-1',
          sourcePhoneNumberId: 'phone-1',
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { body: true, createdAt: true },
    });
    expect(harness.tx.messageSuppression.create).not.toHaveBeenCalled();
  });

  test('applies the keyword when the newer texts carry no keyword', async () => {
    const harness = createHarness({
      newerTexts: [{ body: 'please stop calling', createdAt: at('10:10') }],
    });

    await harness.service.storeInboundEvent(buildEvent({ body: 'STOP' }), {
      receivedAt: at('10:00'),
    });

    expect(harness.tx.messageSuppression.create).toHaveBeenCalledTimes(1);
  });

  test('fails the text, keeping nothing, when the suppression changed after it was read', async () => {
    const harness = createHarness({
      suppression: {
        id: 'suppression-1',
        suppressedAt: at('09:00'),
        releasedAt: null,
      },
    });
    harness.tx.messageSuppression.updateMany.mockResolvedValueOnce({
      count: 0,
    });

    await expect(
      harness.service.storeInboundEvent(buildEvent({ body: 'START' }), {
        receivedAt: at('10:00'),
      }),
    ).rejects.toBeInstanceOf(SuppressionChangedError);
    expect(harness.rolledBack).toHaveBeenCalledTimes(1);
    expect(harness.activity.notify).not.toHaveBeenCalled();
  });

  test('releases nothing for a START when the pair is not suppressed', async () => {
    const harness = createHarness({
      suppression: {
        id: 'suppression-1',
        suppressedAt: at('08:00'),
        releasedAt: at('09:00'),
      },
    });

    await harness.service.storeInboundEvent(buildEvent({ body: 'START' }), {
      receivedAt: at('10:00'),
    });

    expect(harness.tx.messageSuppression.updateMany).not.toHaveBeenCalled();
  });

  test('leaves a text from the webhook to the plain writes', async () => {
    const harness = createHarness();

    await harness.service.storeInboundEvent(buildEvent({ body: 'STOP' }));

    expect(harness.tx.message.create).toHaveBeenCalledWith({
      data: expect.not.objectContaining({ createdAt: expect.anything() }),
    });
    expect(harness.tx.messageConversation.updateMany).not.toHaveBeenCalled();
    expect(harness.tx.messageSuppression.findUnique).not.toHaveBeenCalled();
    expect(harness.tx.message.findMany).not.toHaveBeenCalled();
    expect(harness.tx.messageSuppression.upsert).toHaveBeenCalledTimes(1);
  });

  test('says in the log that the text was caught up, without its body or numbers', async () => {
    const harness = createHarness();

    await harness.service.storeInboundEvent(buildEvent(), {
      receivedAt: at('10:00'),
    });

    expect(harness.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ providerMessageId: MESSAGE_SID }),
      'Processed a caught-up inbound message',
    );
    const logged = JSON.stringify(harness.log.info.mock.calls);
    expect(logged).not.toContain('Hello there');
    expect(logged).not.toContain('5555550123');
    expect(logged).not.toContain('5555550100');
  });
});

function buildEvent(
  overrides: Partial<MessagingTransportInboundEvent> = {},
): MessagingTransportInboundEvent {
  return {
    provider: 'TWILIO',
    channel: 'SMS',
    providerMessageId: MESSAGE_SID,
    providerTimestamp: at('10:00').toISOString(),
    from: CONTACT_NUMBER,
    to: LINE_NUMBER,
    body: 'Hello there',
    keyword: null,
    media: [],
    rawPayload: { sid: MESSAGE_SID },
    ...overrides,
  };
}

function createHarness(
  state: {
    suppression?: {
      id: string;
      suppressedAt: Date;
      releasedAt: Date | null;
    } | null;
    newerTexts?: { body: string | null; createdAt: Date }[];
  } = {},
) {
  const tx = {
    messageProviderEvent: {
      create: vi.fn(async () => ({ id: 'event-1' })),
      update: vi.fn(async () => ({})),
    },
    phoneNumber: {
      findFirst: vi.fn(async () => ({
        id: 'phone-1',
        userId: 'user-1',
        departmentId: null,
      })),
    },
    message: {
      create: vi.fn(async ({ data }: { data: { createdAt?: Date } }) => ({
        id: 'message-1',
        createdAt: data.createdAt ?? at('12:00'),
      })),
      findMany: vi.fn(async () => state.newerTexts ?? []),
    },
    messageConversation: {
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    messageSuppression: {
      findUnique: vi.fn(async () => state.suppression ?? null),
      create: vi.fn(async () => ({})),
      upsert: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const rolledBack = vi.fn();
  const activity = { notify: vi.fn(async () => {}) };
  const log = { info: vi.fn(), warn: vi.fn() };
  const conversation: MessageConversationSendRecord = {
    id: 'conversation-1',
    contactId: 'contact-1',
    sourcePhoneNumberId: 'phone-1',
    userId: 'user-1',
    departmentId: null,
    contact: { id: 'contact-1', name: null, phoneNumber: CONTACT_NUMBER },
    sourcePhoneNumber: {
      id: 'phone-1',
      phoneNumber: LINE_NUMBER,
      label: 'Support',
      userId: 'user-1',
      departmentId: null,
    },
  };

  const service = new MessageWebhookService({
    db: {
      $transaction: async (work: (client: typeof tx) => Promise<unknown>) => {
        try {
          return await work(tx);
        } catch (error) {
          rolledBack(error);
          throw error;
        }
      },
    } as unknown as PrismaClient,
    transport: {
      normalizeInboundEvent: () => buildEvent(),
      normalizeStatusEvent: () => {
        throw new Error('not used');
      },
    },
    conversationService: { findOrCreateFor: vi.fn(async () => conversation) },
    mediaService: { ingestInboundMedia: vi.fn(async () => {}) },
    activity,
    log,
  });

  return { service, tx, rolledBack, activity, log };
}
