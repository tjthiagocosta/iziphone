import type { PrismaClient } from '@repo/db';
import { OUTBOUND_STATUS_SWEEP_LOCK } from '@repo/events';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createOutboundStatusSweep,
  OutboundStatusSweep,
  STATUS_SWEEP_BATCH,
  STATUS_SWEEP_LOOKBACK_MS,
  STATUS_UNKNOWN_AFTER_MS,
  startOutboundStatusSweep,
} from './outbound-status-sweep.js';
import {
  type TwilioMessagesClientLike,
  TwilioMessagesService,
} from './twilio/messages.service.js';

/*
 * The outbound text status sweep: a text whose status callback never came is
 * asked about at Twilio and ends where Twilio says it is.
 *
 * The sweep runs for real over `TwilioMessagesService` with a fake SDK client
 * that answers like Twilio's message resource, an in-memory stand-in for the
 * messages table, a Redis double for the lock and a clock the test moves.
 * Nothing here talks to Twilio, Postgres or Redis.
 */

const MINUTE_MS = 60 * 1000;
const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const NOW = new Date('2026-04-06T12:00:00.000Z');

let sequence = 0;
const nextSid = () => `SM${(++sequence).toString(16).padStart(32, '0')}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('OutboundStatusSweep', () => {
  test('ends a text left sent past ten minutes delivered once Twilio has it delivered', async () => {
    const stage = createStage();
    const text = stage.addText({ ageMs: 11 * MINUTE_MS });
    stage.twilio.answer(text.providerMessageId, { status: 'delivered' });

    const outcome = await stage.sweep.run();

    expect(outcome).toMatchObject({ ran: true, asked: 1, resolved: 1 });
    expect(stage.message(text.id)).toMatchObject({
      status: 'DELIVERED',
      deliveredAt: new Date('2026-04-06T11:59:00.000Z'),
    });
    expect(stage.activity.notify).toHaveBeenCalledWith(
      text.conversationId,
      'status',
    );
  });

  test('ends a text failed, with its code, when Twilio says it was not delivered', async () => {
    const stage = createStage();
    const text = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.answer(text.providerMessageId, {
      status: 'undelivered',
      errorCode: 30006,
    });

    await stage.sweep.run();

    expect(stage.message(text.id)).toMatchObject({
      status: 'FAILED',
      failureCode: '30006',
    });
  });

  test('ends a text refused, with its code, when Twilio says it could not send it', async () => {
    const stage = createStage();
    const text = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.answer(text.providerMessageId, {
      status: 'failed',
      errorCode: 30007,
      errorMessage: 'Message filtered',
    });

    await stage.sweep.run();

    expect(stage.message(text.id)).toMatchObject({
      status: 'REJECTED',
      failureCode: '30007',
      failureReason: 'Message filtered',
      failedAt: new Date('2026-04-06T11:59:00.000Z'),
    });
  });

  test('marks a text sent when Twilio says the carrier took it', async () => {
    const stage = createStage();
    const text = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.answer(text.providerMessageId, { status: 'sent' });

    const outcome = await stage.sweep.run();

    expect(outcome).toMatchObject({ asked: 1, resolved: 1 });
    expect(stage.message(text.id)).toMatchObject({
      status: 'ACCEPTED',
      sentAt: new Date('2026-04-06T11:59:00.000Z'),
    });
    expect(stage.activity.notify).toHaveBeenCalledWith(
      text.conversationId,
      'status',
    );
  });

  test('leaves a text already sent where it is while Twilio still has it as sent', async () => {
    const stage = createStage();
    const sentAt = new Date('2026-04-06T11:31:00.000Z');
    const text = stage.addText({ ageMs: 30 * MINUTE_MS, sentAt });
    stage.twilio.answer(text.providerMessageId, { status: 'sent' });

    const outcome = await stage.sweep.run();

    expect(outcome).toMatchObject({ asked: 1, resolved: 0, unchanged: 1 });
    expect(stage.message(text.id)).toMatchObject({
      status: 'ACCEPTED',
      sentAt,
    });
    expect(stage.activity.notify).not.toHaveBeenCalled();
  });

  test('keeps asking about a sent text, since its delivery report can be lost too', async () => {
    const stage = createStage();
    const text = stage.addText({
      ageMs: 30 * MINUTE_MS,
      sentAt: new Date('2026-04-06T11:31:00.000Z'),
    });
    stage.twilio.answer(text.providerMessageId, { status: 'delivered' });

    await stage.sweep.run();

    expect(stage.message(text.id)?.status).toBe('DELIVERED');
  });

  test('does not ask about a text younger than ten minutes', async () => {
    const stage = createStage();
    stage.addText({ ageMs: STATUS_UNKNOWN_AFTER_MS - 1 });

    const outcome = await stage.sweep.run();

    expect(outcome.asked).toBe(0);
    expect(stage.twilio.asked).toEqual([]);
  });

  test('never asks about a text older than seven days', async () => {
    const stage = createStage();
    stage.addText({ ageMs: STATUS_SWEEP_LOOKBACK_MS + 1 });

    await stage.sweep.run();

    expect(stage.twilio.asked).toEqual([]);
  });

  test('leaves a text that has no provider id alone, and does not mark it failed', async () => {
    const stage = createStage();
    const text = stage.addText({
      ageMs: 30 * MINUTE_MS,
      status: 'PENDING',
      providerMessageId: null,
    });

    await stage.sweep.run();

    expect(stage.twilio.asked).toEqual([]);
    expect(stage.message(text.id)?.status).toBe('PENDING');
  });

  test('asks about texts only while they are sending or sent, and only outgoing ones', async () => {
    const stage = createStage();
    stage.addText({ ageMs: 30 * MINUTE_MS, status: 'DELIVERED' });
    stage.addText({ ageMs: 30 * MINUTE_MS, status: 'FAILED' });
    stage.addText({
      ageMs: 30 * MINUTE_MS,
      status: 'RECEIVED',
      direction: 'INBOUND',
    });

    await stage.sweep.run();

    expect(stage.twilio.asked).toEqual([]);
  });

  test('asks about at most a batch of texts in one run, oldest first', async () => {
    const stage = createStage();
    const texts = Array.from({ length: STATUS_SWEEP_BATCH + 1 }, (_, index) =>
      stage.addText({ ageMs: (200 - index) * MINUTE_MS }),
    );

    const outcome = await stage.sweep.run();

    expect(outcome.asked).toBe(STATUS_SWEEP_BATCH);
    expect(stage.twilio.asked).toEqual(
      texts.slice(0, STATUS_SWEEP_BATCH).map((text) => text.providerMessageId),
    );
  });

  test('asks next time first about the texts it did not reach, not the ones Twilio still has as sent', async () => {
    const stage = createStage();
    const texts = Array.from({ length: STATUS_SWEEP_BATCH + 1 }, (_, index) =>
      stage.addText({ ageMs: (200 - index) * MINUTE_MS }),
    );
    await stage.sweep.run();
    stage.twilio.asked.length = 0;
    stage.clock.advance(5 * MINUTE_MS);

    await stage.sweep.run();

    expect(stage.twilio.asked[0]).toBe(texts.at(-1)?.providerMessageId);
  });

  test('goes on to the next text when Twilio cannot be asked about one', async () => {
    const stage = createStage();
    const lost = stage.addText({ ageMs: 40 * MINUTE_MS });
    const found = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.refuse(lost.providerMessageId);
    stage.twilio.answer(found.providerMessageId, { status: 'delivered' });

    const outcome = await stage.sweep.run();

    expect(outcome).toMatchObject({ asked: 2, resolved: 1, failed: 1 });
    expect(stage.message(lost.id)?.status).toBe('ACCEPTED');
    expect(stage.message(found.id)?.status).toBe('DELIVERED');
  });

  test('does not undo a status a callback stored while Twilio was being asked', async () => {
    const stage = createStage();
    const text = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.answer(text.providerMessageId, { status: 'sent' }, () => {
      stage.setStatus(text.id, 'DELIVERED');
    });

    await stage.sweep.run();

    expect(stage.message(text.id)?.status).toBe('DELIVERED');
  });

  test('stops starting work before its lock runs out', async () => {
    const stage = createStage();
    const slow = stage.addText({ ageMs: 40 * MINUTE_MS });
    const late = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.answer(slow.providerMessageId, { status: 'sent' }, () => {
      stage.clock.advance(OUTBOUND_STATUS_SWEEP_LOCK.TTL_SECONDS * 1000);
    });

    const outcome = await stage.sweep.run();

    expect(outcome).toMatchObject({ asked: 1, deferred: 1 });
    expect(stage.twilio.asked).not.toContain(late.providerMessageId);
  });

  test('does nothing while another instance holds the lock', async () => {
    const stage = createStage();
    stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.redis.held = true;

    const outcome = await stage.sweep.run();

    expect(outcome.ran).toBe(false);
    expect(stage.twilio.asked).toEqual([]);
  });

  test('takes the lock for a while and gives it back when done', async () => {
    const stage = createStage();

    await stage.sweep.run();

    expect(stage.redis.set).toHaveBeenCalledWith(
      OUTBOUND_STATUS_SWEEP_LOCK.KEY,
      expect.any(String),
      'EX',
      OUTBOUND_STATUS_SWEEP_LOCK.TTL_SECONDS,
      'NX',
    );
    expect(stage.redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      OUTBOUND_STATUS_SWEEP_LOCK.KEY,
      expect.any(String),
    );
  });

  test('logs counts and message ids, never a body or a number', async () => {
    const stage = createStage();
    const lost = stage.addText({ ageMs: 40 * MINUTE_MS });
    const found = stage.addText({ ageMs: 30 * MINUTE_MS });
    stage.twilio.refuse(lost.providerMessageId);
    stage.twilio.answer(found.providerMessageId, { status: 'delivered' });

    await stage.sweep.run();

    const logged = JSON.stringify([
      ...stage.log.info.mock.calls,
      ...stage.log.warn.mock.calls,
      ...stage.log.error.mock.calls,
    ]);
    expect(stage.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ asked: 2, resolved: 1, failed: 1 }),
      'Outbound text status sweep ran',
    );
    expect(logged).toContain(lost.id);
    expect(logged).not.toContain('5550100100');
    expect(logged).not.toContain('5550100123');
    expect(logged).not.toContain('Hello there');
  });
});

describe('startOutboundStatusSweep', () => {
  test('runs soon after boot and then on every interval', async () => {
    vi.useFakeTimers();
    const job = { run: vi.fn(async () => ({}) as never) };
    const schedule = startOutboundStatusSweep(
      job,
      { error: vi.fn() },
      {
        firstRunDelayMs: 1_000,
        intervalMs: 60_000,
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(job.run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(job.run).toHaveBeenCalledTimes(2);

    schedule.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(job.run).toHaveBeenCalledTimes(2);
  });

  test('logs a run that throws and keeps the schedule', async () => {
    vi.useFakeTimers();
    const log = { error: vi.fn() };
    const job = {
      run: vi.fn(async () => {
        throw new Error('database unreachable');
      }),
    };
    const schedule = startOutboundStatusSweep(job, log, {
      firstRunDelayMs: 1_000,
      intervalMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(61_000);

    expect(log.error).toHaveBeenCalledTimes(2);
    schedule.stop();
  });
});

describe('createOutboundStatusSweep', () => {
  test('builds nothing on a deployment without Twilio credentials', () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    expect(
      createOutboundStatusSweep({
        db: {} as PrismaClient,
        redis: {} as never,
        config: { twilio: null, publicUrl: 'https://api.example.com' },
        log,
      }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The stage
// ---------------------------------------------------------------------------

type Status =
  | 'PENDING'
  | 'ACCEPTED'
  | 'DELIVERED'
  | 'FAILED'
  | 'REJECTED'
  | 'RECEIVED';

interface MessageRow {
  id: string;
  conversationId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  status: Status;
  providerMessageId: string | null;
  body: string;
  from: string;
  to: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  failureCode: string | null;
  failureReason: string | null;
}

interface FindManyArgs {
  where: {
    direction: string;
    status: { in: string[] };
    providerMessageId: { not: null };
    createdAt: { gte: Date; lte: Date };
  };
  take: number;
}

interface UpdateManyArgs {
  where: { id: string; status: string | { in: string[] }; sentAt?: null };
  data: Partial<MessageRow>;
}

function createStage() {
  let now = NOW.getTime();
  const clock = {
    now: () => new Date(now),
    advance: (ms: number) => {
      now += ms;
    },
  };
  const rows: MessageRow[] = [];

  const db = {
    message: {
      findMany: vi.fn(async ({ where, take }: FindManyArgs) =>
        rows
          .filter(
            (row) =>
              row.direction === where.direction &&
              where.status.in.includes(row.status) &&
              row.providerMessageId !== null &&
              row.createdAt >= where.createdAt.gte &&
              row.createdAt <= where.createdAt.lte,
          )
          .sort(
            (a, b) =>
              a.updatedAt.getTime() - b.updatedAt.getTime() ||
              (a.id < b.id ? -1 : 1),
          )
          .slice(0, take)
          .map(({ id, conversationId, status, providerMessageId }) => ({
            id,
            conversationId,
            status,
            providerMessageId,
          })),
      ),
      updateMany: vi.fn(async ({ where, data }: UpdateManyArgs) => {
        const allowed =
          typeof where.status === 'string' ? [where.status] : where.status.in;
        const matched = rows.filter(
          (row) =>
            row.id === where.id &&
            allowed.includes(row.status) &&
            (where.sentAt !== null || row.sentAt === null),
        );
        for (const row of matched) {
          const defined = Object.fromEntries(
            Object.entries(data).filter(([, value]) => value !== undefined),
          );
          Object.assign(row, { updatedAt: clock.now() }, defined);
        }
        return { count: matched.length };
      }),
    },
  };

  const redis = {
    held: false,
    set: vi.fn(async () => (redis.held ? null : 'OK')),
    eval: vi.fn(async () => 1),
  };

  const answers = new Map<
    string,
    { resource: Record<string, unknown> | Error; before?: () => void }
  >();
  const asked: string[] = [];
  const messages = Object.assign(
    (sid: string) => ({
      fetch: async () => {
        asked.push(sid);
        const answer = answers.get(sid);
        answer?.before?.();
        if (!answer) {
          return twilioResource(sid, { status: 'sent' });
        }
        if (answer.resource instanceof Error) {
          throw answer.resource;
        }
        return answer.resource;
      },
      media: { list: async () => [] },
    }),
    { list: async () => [] },
  );
  const twilio = {
    asked,
    answer(sid: string, fields: Record<string, unknown>, before?: () => void) {
      answers.set(sid, {
        resource: twilioResource(sid, fields),
        ...(before ? { before } : {}),
      });
    },
    refuse(sid: string) {
      answers.set(sid, {
        resource: Object.assign(new Error('Service unavailable'), {
          status: 503,
        }),
      });
    },
  };

  const activity = { notify: vi.fn(async () => {}) };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const sweep = new OutboundStatusSweep({
    db: db as unknown as PrismaClient,
    redis: redis as never,
    transport: new TwilioMessagesService({
      credentials: { accountSid: ACCOUNT_SID, authToken: 'not-a-real-token' },
      publicUrl: 'https://api.example.com',
      client: { messages } as unknown as TwilioMessagesClientLike,
    }),
    activity,
    log,
    now: clock.now,
  });

  return {
    sweep,
    clock,
    redis,
    twilio,
    activity,
    log,
    message: (id: string) => rows.find((row) => row.id === id),
    setStatus: (id: string, status: Status) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (row) {
        row.status = status;
      }
    },
    /** An outgoing text created `ageMs` ago and last written then. */
    addText(options: {
      ageMs: number;
      status?: Status;
      sentAt?: Date;
      direction?: 'INBOUND' | 'OUTBOUND';
      providerMessageId?: string | null;
    }) {
      const createdAt = new Date(now - options.ageMs);
      const row: MessageRow = {
        id: `message-${rows.length + 1}`.padEnd(12, '0'),
        conversationId: `conversation-${rows.length + 1}`,
        direction: options.direction ?? 'OUTBOUND',
        status: options.status ?? 'ACCEPTED',
        providerMessageId:
          options.providerMessageId === undefined
            ? nextSid()
            : options.providerMessageId,
        body: 'Hello there',
        from: '+15550100100',
        to: '+15550100123',
        createdAt,
        updatedAt: createdAt,
        sentAt: options.sentAt ?? null,
        deliveredAt: null,
        failedAt: null,
        failureCode: null,
        failureReason: null,
      };
      rows.push(row);
      return {
        id: row.id,
        conversationId: row.conversationId,
        providerMessageId: row.providerMessageId ?? '',
      };
    },
  };
}

/** A message resource as the SDK returns it, sent a minute before NOW. */
function twilioResource(sid: string, fields: Record<string, unknown>) {
  return {
    sid,
    accountSid: ACCOUNT_SID,
    status: 'sent',
    errorCode: null,
    errorMessage: null,
    numMedia: '0',
    from: '+15550100100',
    to: '+15550100123',
    body: 'Hello there',
    direction: 'outbound-api',
    dateUpdated: new Date(NOW.getTime() - MINUTE_MS),
    ...fields,
  };
}
