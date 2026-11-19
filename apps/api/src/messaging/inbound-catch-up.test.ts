import type { PrismaClient } from '@repo/db';
import { INBOUND_CATCH_UP_LOCK } from '@repo/events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { MessageConversationService } from './conversation.service.js';
import {
  CHECKPOINT_OVERLAP_MS,
  catchUpOrder,
  catchUpWindow,
  MAX_LOOKBACK_MS,
  runDeadline,
  WEBHOOK_SETTLE_MS,
  windowCompleted,
} from './inbound-catch-up.js';
import {
  createInboundCatchUp,
  InboundCatchUp,
  type InboundCatchUpDeps,
  startInboundCatchUp,
} from './inbound-catch-up.service.js';
import type { MessagingTransportInboundEvent } from './transport.js';
import {
  type TwilioMessagesClientLike,
  TwilioMessagesService,
} from './twilio/messages.service.js';
import { MessageWebhookService } from './webhook.service.js';

/*
 * The inbound text catch-up: the incoming texts Twilio holds for a line and
 * the webhook never delivered are stored by the next run.
 *
 * The job runs for real over the real store path, `TwilioMessagesService`
 * over a fake SDK client that answers like Twilio's message list, an
 * in-memory stand-in for the tables they touch, and a Redis double for the
 * lock. The stand-in keeps the unique keys the store path relies on (the
 * provider event's dedupe key, the message's provider id, one suppression per
 * pair, one thread per contact, line and owner) and rolls a failed
 * transaction back. Nothing here talks to Twilio, Postgres or Redis.
 */

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const LINE_ID = 'line-1';
const LINE = '+15555550100';
const OTHER_LINE_ID = 'line-2';
const OTHER_LINE = '+15555550101';
const CUSTOMER = '+15555550102';
const OWNER = 'user-1';

const at = (time: string) => new Date(`2026-04-06T${time}.000Z`);

let sequence = 0;
const nextSid = (prefix: 'SM' | 'MM' | 'ME') =>
  `${prefix}${(++sequence).toString(16).padStart(32, '0')}`;

// ---------------------------------------------------------------------------
// The decisions
// ---------------------------------------------------------------------------

describe('catchUpWindow', () => {
  const now = at('10:05:00');

  test('starts before the checkpoint by the overlap and ends a minute before now', () => {
    expect(
      catchUpWindow({
        lineCreatedAt: at('08:00:00'),
        checkedUntil: at('10:00:00'),
        now,
      }),
    ).toEqual({
      from: new Date(at('10:00:00').getTime() - CHECKPOINT_OVERLAP_MS),
      to: new Date(now.getTime() - WEBHOOK_SETTLE_MS),
      cappedByLookback: false,
    });
  });

  test('never starts before the line joined', () => {
    expect(
      catchUpWindow({
        lineCreatedAt: at('09:58:00'),
        checkedUntil: at('10:00:00'),
        now,
      })?.from,
    ).toEqual(at('09:58:00'));
  });

  test('starts when the line joined when it has no checkpoint yet', () => {
    expect(
      catchUpWindow({ lineCreatedAt: at('09:00:00'), checkedUntil: null, now }),
    ).toMatchObject({ from: at('09:00:00'), cappedByLookback: false });
  });

  test('reads no further back than the lookback, and says when that cut it', () => {
    const lookback = new Date(now.getTime() - MAX_LOOKBACK_MS);

    expect(
      catchUpWindow({
        lineCreatedAt: new Date(now.getTime() - 30 * DAY_MS),
        checkedUntil: null,
        now,
      }),
    ).toMatchObject({ from: lookback, cappedByLookback: true });
    expect(
      catchUpWindow({
        lineCreatedAt: new Date(now.getTime() - 30 * DAY_MS),
        checkedUntil: new Date(now.getTime() - 8 * DAY_MS),
        now,
      }),
    ).toMatchObject({ from: lookback, cappedByLookback: true });
  });

  test('is not cut by the lookback when the line is that old to the millisecond', () => {
    expect(
      catchUpWindow({
        lineCreatedAt: new Date(now.getTime() - MAX_LOOKBACK_MS),
        checkedUntil: null,
        now,
      })?.cappedByLookback,
    ).toBe(false);
  });

  test('is empty while the line is younger than a minute', () => {
    expect(
      catchUpWindow({
        lineCreatedAt: new Date(now.getTime() - 30 * 1000),
        checkedUntil: null,
        now,
      }),
    ).toBeNull();
    expect(
      catchUpWindow({
        lineCreatedAt: new Date(now.getTime() - WEBHOOK_SETTLE_MS),
        checkedUntil: null,
        now,
      }),
    ).toBeNull();
  });
});

describe('windowCompleted', () => {
  test('lets the checkpoint move only when no text failed and every text was read', () => {
    expect(windowCompleted({ outcomes: [], unreadable: 0 })).toBe(true);
    expect(
      windowCompleted({
        outcomes: ['stored', 'alreadyStored', 'quarantined'],
        unreadable: 0,
      }),
    ).toBe(true);
    expect(
      windowCompleted({ outcomes: ['stored', 'failed'], unreadable: 0 }),
    ).toBe(false);
    expect(windowCompleted({ outcomes: ['stored'], unreadable: 1 })).toBe(
      false,
    );
  });
});

describe('catchUpOrder', () => {
  test('reads the lines never read first, then the one read longest ago', () => {
    const lines = [
      { id: 'c', checkedUntil: at('10:00:00') },
      { id: 'b', checkedUntil: null },
      { id: 'd', checkedUntil: at('09:00:00') },
      { id: 'a', checkedUntil: null },
    ];

    expect(catchUpOrder(lines).map((line) => line.id)).toEqual([
      'a',
      'b',
      'd',
      'c',
    ]);
  });
});

describe('runDeadline', () => {
  test('falls before the lock expires', () => {
    const start = at('10:00:00');
    const deadline = runDeadline(start).getTime();

    expect(deadline).toBeGreaterThan(start.getTime());
    expect(deadline).toBeLessThan(
      start.getTime() + INBOUND_CATCH_UP_LOCK.TTL_SECONDS * 1000,
    );
  });
});

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

describe('InboundCatchUp', () => {
  beforeEach(() => {
    sequence = 0;
  });

  describe('the acceptance criteria of issue #6', () => {
    test('stores a text sent while the API was down, once, on the next run', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      const missed = world.twilio.receive(
        { body: 'Are you open today?' },
        at('10:00:00'),
      );

      world.clock.set(at('10:06:00'));
      const first = await world.run();
      world.clock.set(at('10:11:00'));
      const second = await world.run();

      expect(world.thread()).toEqual([
        { body: 'Are you open today?', createdAt: at('10:00:00') },
      ]);
      expect(first).toMatchObject({ ran: true, stored: 1, failed: 0 });
      expect(second).toMatchObject({ ran: true, stored: 0, alreadyStored: 1 });
      expect(world.storedWarnings()).toEqual([
        { providerMessageId: missed, phoneNumberId: LINE_ID },
      ]);
    });

    test('stores once a text the webhook delivered and Twilio also lists', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      const sid = world.twilio.receive({ body: 'Hello' }, at('10:00:00'));
      await world.webhook(sid);

      world.clock.set(at('10:06:00'));
      const outcome = await world.run();

      expect(world.thread().map((text) => text.body)).toEqual(['Hello']);
      expect(outcome).toMatchObject({ stored: 0, alreadyStored: 1, failed: 0 });
      expect(world.storedWarnings()).toEqual([]);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('10:05:00'));
    });

    test('suppresses the contact for a STOP sent during an outage', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'STOP' }, at('10:00:00'));

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.db.suppression()).toMatchObject({
        keyword: 'STOP',
        suppressedAt: at('10:00:00'),
        releasedAt: null,
      });
    });
  });

  describe('the window', () => {
    test('reads from the checkpoint, so a text the outage dropped is found after one the webhook stored', async () => {
      // Down at 10:00 when A arrives, back at 10:01 when B arrives by webhook.
      // A window from the newest stored text would start at B and miss A.
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'A' }, at('10:00:00'));
      world.clock.set(at('10:01:00'));
      await world.webhook(world.twilio.receive({ body: 'B' }, at('10:01:00')));

      world.clock.set(at('10:06:00'));
      const outcome = await world.run();

      expect(world.thread()).toEqual([
        { body: 'A', createdAt: at('10:00:00') },
        { body: 'B', createdAt: at('10:01:00') },
      ]);
      expect(outcome).toMatchObject({ stored: 1, alreadyStored: 1 });
    });

    test('never reads texts from before the line joined', async () => {
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('10:00:00'),
      });
      world.twilio.receive({ body: 'For the previous system' }, at('09:30:00'));
      world.twilio.receive({ body: 'For us' }, at('10:02:00'));

      await world.run();

      expect(world.twilio.listed()).toEqual([
        { to: LINE, dateSentAfter: at('10:00:00') },
      ]);
      expect(world.thread().map((text) => text.body)).toEqual(['For us']);
    });

    test('reads at most seven days back, and warns that older texts are not read', async () => {
      const now = at('10:06:00');
      const world = createWorld({
        now,
        lineCreatedAt: new Date(now.getTime() - 30 * DAY_MS),
      });
      world.twilio.receive(
        { body: 'Too old' },
        new Date(now.getTime() - 8 * DAY_MS),
      );
      world.twilio.receive(
        { body: 'Recent enough' },
        new Date(now.getTime() - 6 * DAY_MS),
      );

      await world.run();

      expect(world.thread().map((text) => text.body)).toEqual([
        'Recent enough',
      ]);
      expect(world.log.warn).toHaveBeenCalledWith(
        {
          phoneNumberId: LINE_ID,
          from: new Date(now.getTime() - MAX_LOOKBACK_MS).toISOString(),
        },
        'Incoming texts older than the catch-up lookback are not read for this line',
      );
    });

    test('leaves a text younger than a minute to the next run', async () => {
      const world = createWorld({ now: at('10:00:00') });
      world.twilio.receive({ body: 'Just now' }, at('10:05:30'));

      world.clock.set(at('10:06:00'));
      await world.run();
      expect(world.thread()).toEqual([]);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('10:05:00'));

      world.clock.set(at('10:11:00'));
      await world.run();
      expect(world.thread().map((text) => text.body)).toEqual(['Just now']);
    });

    test('skips a line with nothing to read yet', async () => {
      const world = createWorld({
        now: at('10:00:30'),
        lineCreatedAt: at('10:00:00'),
      });

      const outcome = await world.run();

      expect(outcome).toMatchObject({ ran: true, lines: 0, skipped: 1 });
      expect(world.twilio.listed()).toEqual([]);
    });
  });

  describe('the checkpoint', () => {
    test('moves to the end of the window once every text in it is done', async () => {
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('09:00:00'),
      });
      world.twilio.receive({ body: 'One' }, at('10:00:00'));

      await world.run();

      expect(world.db.checkpoint(LINE_ID)).toEqual(at('10:05:00'));
    });

    test('stays while a text failed, and the others are stored', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'First' }, at('10:00:00'));
      const failing = world.twilio.receive({ body: 'Second' }, at('10:01:00'));
      world.twilio.receive({ body: 'Third' }, at('10:02:00'));
      world.db.failNextStoreOf(failing);

      world.clock.set(at('10:06:00'));
      const outcome = await world.run();

      expect(outcome).toMatchObject({ stored: 2, failed: 1 });
      expect(world.thread().map((text) => text.body)).toEqual([
        'First',
        'Third',
      ]);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('09:57:00'));
      expect(world.log.error).toHaveBeenCalledWith(
        expect.objectContaining({
          providerMessageId: failing,
          phoneNumberId: LINE_ID,
        }),
        'Could not store an incoming text read back from Twilio; its line’s checkpoint stays',
      );

      world.clock.set(at('10:11:00'));
      await world.run();

      expect(world.thread().map((text) => text.body)).toEqual([
        'First',
        'Second',
        'Third',
      ]);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('10:10:00'));
    });

    test('stays while a listed text cannot be read', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'Readable' }, at('10:00:00'));
      world.twilio.receive(
        { body: 'Unreadable', from: 'E'.repeat(65) },
        at('10:01:00'),
      );

      world.clock.set(at('10:06:00'));
      const outcome = await world.run();

      expect(outcome).toMatchObject({ found: 2, stored: 1, failed: 1 });
      expect(world.thread().map((text) => text.body)).toEqual(['Readable']);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('09:57:00'));
    });

    test('stays for a line Twilio could not list, and the other lines go on', async () => {
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('09:00:00'),
      });
      world.db.addLine(OTHER_LINE_ID, OTHER_LINE, at('09:00:00'));
      world.twilio.failListingFor(LINE);
      world.twilio.receive({ body: 'Lost for now' }, at('10:00:00'));
      world.twilio.receive({ body: 'Other line' }, at('10:00:00'), OTHER_LINE);

      const outcome = await world.run();

      expect(outcome).toMatchObject({ lines: 2, linesFailed: 1, stored: 1 });
      expect(world.db.checkpoint(LINE_ID)).toBeNull();
      expect(world.db.checkpoint(OTHER_LINE_ID)).toEqual(at('10:05:00'));
      expect(world.db.messageBodies()).toEqual(['Other line']);
      expect(world.log.error).toHaveBeenCalledWith(
        expect.objectContaining({ phoneNumberId: LINE_ID }),
        'Could not list a line’s incoming texts; its checkpoint stays',
      );
    });

    test('stores what the store path sets aside as done, so the checkpoint moves', async () => {
      // An MMS to a line that cannot receive pictures is quarantined, as it
      // would be from the webhook.
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('09:00:00'),
      });
      world.twilio.receive(
        { body: 'Look', media: ['image/png'] },
        at('10:00:00'),
      );

      const outcome = await world.run();

      expect(outcome).toMatchObject({ quarantined: 1, failed: 0 });
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('10:05:00'));
    });

    test('asks for no media of a picture message already stored, so its media cannot hold the checkpoint', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      const picture = world.twilio.receive(
        { body: 'Look', media: ['image/png'] },
        at('10:00:00'),
      );
      await world.webhook(picture);
      world.twilio.failMediaFor(picture);

      world.clock.set(at('10:06:00'));
      const outcome = await world.run();

      expect(outcome).toMatchObject({ alreadyStored: 1, failed: 0 });
      expect(world.twilio.mediaRequests()).toEqual([]);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('10:05:00'));
    });

    test('stays while a missed picture message’s media cannot be listed, and the others are stored', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      const picture = world.twilio.receive(
        { body: 'Look', media: ['image/png'] },
        at('10:00:00'),
      );
      world.twilio.receive({ body: 'And this' }, at('10:01:00'));
      world.twilio.failMediaFor(picture);

      world.clock.set(at('10:06:00'));
      const outcome = await world.run();

      expect(outcome).toMatchObject({ found: 2, stored: 1, failed: 1 });
      expect(world.thread().map((text) => text.body)).toEqual(['And this']);
      expect(world.db.checkpoint(LINE_ID)).toEqual(at('09:57:00'));
      expect(world.log.error).toHaveBeenCalledWith(
        {
          phoneNumberId: LINE_ID,
          providerMessageId: picture,
          reason:
            'The message media could not be listed: 503 20503 Service unavailable',
        },
        'Could not read an incoming text listed at Twilio; its line’s checkpoint stays',
      );
    });
  });

  describe('the lock', () => {
    test('a run that cannot take it reads and writes nothing', async () => {
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('09:00:00'),
      });
      world.twilio.receive({ body: 'Waiting' }, at('10:00:00'));
      world.redis.holdLock('another-instance');

      const outcome = await world.run();

      expect(outcome).toMatchObject({ ran: false, lines: 0, stored: 0 });
      expect(world.db.reads()).toBe(0);
      expect(world.twilio.listed()).toEqual([]);
      expect(world.redis.lockHolder()).toBe('another-instance');
      expect(world.log.info).toHaveBeenCalledWith(
        expect.objectContaining({ lockTaken: false }),
        'Inbound text catch-up ran',
      );
    });

    test('is released by the run that took it', async () => {
      const world = createWorld({ now: at('10:06:00') });

      await world.run();

      const [taken] = world.redis.set.mock.calls;
      expect(taken).toEqual([
        INBOUND_CATCH_UP_LOCK.KEY,
        expect.any(String),
        'EX',
        INBOUND_CATCH_UP_LOCK.TTL_SECONDS,
        'NX',
      ]);
      expect(world.redis.eval).toHaveBeenCalledWith(
        expect.any(String),
        1,
        INBOUND_CATCH_UP_LOCK.KEY,
        taken?.[1],
      );
      expect(world.redis.lockHolder()).toBeNull();
    });

    test('is not released when another instance holds it by then', async () => {
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('09:00:00'),
      });
      // The run outlived its lock and another instance took it meanwhile.
      world.twilio.whileListing(() => world.redis.holdLock('another-instance'));

      await world.run();

      expect(world.redis.lockHolder()).toBe('another-instance');
    });
  });

  describe('order and keywords', () => {
    test('keeps the thread’s last activity when the caught-up text is older', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'Missed' }, at('10:00:00'));
      world.clock.set(at('10:03:00'));
      await world.webhook(
        world.twilio.receive({ body: 'Delivered' }, at('10:03:00')),
      );

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.db.conversation()).toMatchObject({
        lastMessageAt: at('10:03:00'),
        unreadCount: 2,
      });
    });

    test('moves the thread’s last activity forward when the caught-up text is newer', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.clock.set(at('09:59:00'));
      await world.webhook(
        world.twilio.receive({ body: 'Delivered' }, at('09:59:00')),
      );
      world.twilio.receive({ body: 'Missed' }, at('10:00:00'));

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.db.conversation()).toMatchObject({
        lastMessageAt: at('10:00:00'),
      });
    });

    test('an older caught-up START does not undo a newer STOP', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'START' }, at('10:00:00'));
      world.clock.set(at('10:03:00'));
      await world.webhook(
        world.twilio.receive({ body: 'STOP' }, at('10:03:00')),
      );

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.thread().map((text) => text.body)).toEqual([
        'START',
        'STOP',
      ]);
      expect(world.db.suppression()).toMatchObject({
        suppressedAt: at('10:03:00'),
        releasedAt: null,
      });
    });

    test('an older caught-up STOP does not undo a newer START', async () => {
      const world = createWorld({ now: at('09:00:00') });
      await world.webhook(
        world.twilio.receive({ body: 'STOP' }, at('09:00:00')),
      );
      await world.run();
      world.clock.set(at('09:58:00'));
      await world.run();
      world.twilio.receive({ body: 'STOP' }, at('10:00:00'));
      world.clock.set(at('10:03:00'));
      await world.webhook(
        world.twilio.receive({ body: 'START' }, at('10:03:00')),
      );

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.db.suppression()).toMatchObject({
        suppressedAt: at('09:00:00'),
        releasedAt: at('10:03:00'),
      });
    });

    test('an outage STOP stays unapplied after a later START that had nothing to release', async () => {
      // The START changed no row, so only its stored text says it came last.
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      world.twilio.receive({ body: 'STOP' }, at('10:00:00'));
      world.clock.set(at('10:03:00'));
      await world.webhook(
        world.twilio.receive({ body: 'START' }, at('10:03:00')),
      );

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.db.suppression()).toBeNull();
      expect(world.thread().map((text) => text.body)).toEqual([
        'STOP',
        'START',
      ]);
    });

    test('applies an outage START that came after the STOP the webhook stored', async () => {
      const world = createWorld({ now: at('09:00:00') });
      await world.webhook(
        world.twilio.receive({ body: 'STOP' }, at('09:00:00')),
      );
      world.clock.set(at('09:58:00'));
      await world.run();
      world.twilio.receive({ body: 'START' }, at('10:00:00'));

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.db.suppression()).toMatchObject({
        suppressedAt: at('09:00:00'),
        releasedAt: at('10:00:00'),
      });
    });
  });

  describe('the logs', () => {
    test('warn once per stored text with its id and line, and never carry a body or a number', async () => {
      const world = createWorld({ now: at('09:58:00') });
      await world.run();
      const first = world.twilio.receive(
        { body: 'Secret plans' },
        at('10:00:00'),
      );
      const second = world.twilio.receive({ body: 'STOP' }, at('10:01:00'));

      world.clock.set(at('10:06:00'));
      await world.run();

      expect(world.storedWarnings()).toEqual([
        { providerMessageId: first, phoneNumberId: LINE_ID },
        { providerMessageId: second, phoneNumberId: LINE_ID },
      ]);
      expect(world.log.info).toHaveBeenLastCalledWith(
        {
          lockTaken: true,
          lines: 1,
          skipped: 0,
          linesFailed: 0,
          linesDeferred: 0,
          found: 2,
          stored: 2,
          alreadyStored: 0,
          quarantined: 0,
          failed: 0,
        },
        'Inbound text catch-up ran',
      );
      const logged = JSON.stringify([
        ...world.log.info.mock.calls,
        ...world.log.warn.mock.calls,
      ]);
      expect(logged).not.toContain('Secret plans');
      expect(logged).not.toContain('5555550100');
      expect(logged).not.toContain('5555550102');
    });
  });

  describe('a run that runs out of time', () => {
    test('stops starting lines and leaves the rest for the next run', async () => {
      const world = createWorld({
        now: at('10:06:00'),
        lineCreatedAt: at('09:00:00'),
      });
      world.db.addLine(OTHER_LINE_ID, OTHER_LINE, at('09:00:00'));
      // Listing the first line takes the whole budget.
      world.twilio.whileListing(() =>
        world.clock.set(new Date(at('10:06:00').getTime() + 10 * MINUTE_MS)),
      );

      const outcome = await world.run();

      expect(outcome).toMatchObject({ lines: 1, linesDeferred: 1 });
      expect(world.twilio.listed()).toHaveLength(1);
    });
  });
});

describe('startInboundCatchUp', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  test('runs shortly after boot and then on the interval, until stopped', async () => {
    const run = vi.fn(async () => ({}) as never);
    const schedule = startInboundCatchUp(
      { run },
      { error: vi.fn() },
      { firstRunDelayMs: 1_000, intervalMs: 10_000 },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(3);

    schedule.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  test('logs a run that throws and keeps the schedule', async () => {
    const error = vi.fn();
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValue({});
    const schedule = startInboundCatchUp(
      { run },
      { error },
      { firstRunDelayMs: 1_000, intervalMs: 10_000 },
    );

    await vi.advanceTimersByTimeAsync(11_000);

    expect(error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'Inbound text catch-up failed',
    );
    expect(run).toHaveBeenCalledTimes(2);
    schedule.stop();
  });
});

describe('createInboundCatchUp', () => {
  test('builds nothing on a deployment without Twilio credentials', () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = createInboundCatchUp({
      db: {} as PrismaClient,
      redis: {} as never,
      mediaStore: {} as never,
      config: { twilio: null, publicUrl: 'https://api.example.com' },
      log,
    });

    expect(job).toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      {},
      'Twilio credentials are not configured; missed incoming texts are not read back',
    );
  });
});

// ---------------------------------------------------------------------------
// The world: the job, the store path and Twilio's client over fakes.
// ---------------------------------------------------------------------------

function createWorld(options: { now: Date; lineCreatedAt?: Date }) {
  const clock = createClock(options.now);
  const db = createDatabase(clock.now);
  db.addLine(LINE_ID, LINE, options.lineCreatedAt ?? at('08:00:00'));
  const twilio = createTwilio();
  const redis = createRedis();
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const client = db.client as unknown as PrismaClient;

  const store = new MessageWebhookService({
    db: client,
    // The webhook route hands over Twilio's form; here, the event it becomes.
    transport: {
      normalizeInboundEvent: (payload) =>
        payload as MessagingTransportInboundEvent,
      normalizeStatusEvent: () => {
        throw new Error('not used');
      },
    },
    conversationService: new MessageConversationService(client),
    mediaService: { ingestInboundMedia: vi.fn(async () => {}) },
    activity: { notify: vi.fn(async () => {}) },
    log,
  });

  const job = new InboundCatchUp({
    db: client,
    redis: redis as unknown as InboundCatchUpDeps['redis'],
    transport: new TwilioMessagesService({
      credentials: { accountSid: ACCOUNT_SID, authToken: 'not-a-real-token' },
      publicUrl: 'https://api.example.com',
      client: twilio.client,
    }),
    store,
    log,
    now: clock.now,
  });

  return {
    clock,
    db,
    twilio,
    redis,
    log,
    run: () => job.run(),
    /** The webhook delivers a text Twilio holds, as it arrives now. */
    webhook: async (sid: string) => {
      const event = twilio.asWebhookEvent(sid);
      await store.processInboundEvent(event);
    },
    /** The line's one thread, oldest first. */
    thread: () => db.thread(),
    storedWarnings: () =>
      log.warn.mock.calls
        .filter(
          ([, message]) =>
            message ===
            'Stored an incoming text the webhook missed, read back from Twilio',
        )
        .map(([context]) => context),
  };
}

function createClock(start: Date) {
  let current = start;
  return {
    now: () => current,
    set: (next: Date) => {
      current = next;
    },
  };
}

interface TwilioResource {
  sid: string;
  accountSid: string;
  from: string;
  to: string;
  body: string;
  direction: string;
  status: string;
  numMedia: string;
  dateCreated: Date;
  dateSent: Date;
  messagingServiceSid: string | null;
  media: { sid: string; parentSid: string; contentType: string }[];
}

/** Twilio's message log for the account, behind the SDK's list calls. */
function createTwilio() {
  const resources: TwilioResource[] = [];
  const listed: { to: string; dateSentAfter: Date }[] = [];
  const failing = new Set<string>();
  const failingMedia = new Set<string>();
  const mediaRequests: string[] = [];
  let duringListing: (() => void) | null = null;

  const messages = Object.assign(
    (sid: string) => ({
      media: {
        list: async () => {
          mediaRequests.push(sid);
          if (failingMedia.has(sid)) {
            throw Object.assign(new Error('Service unavailable'), {
              status: 503,
              code: 20503,
            });
          }
          return (
            resources.find((resource) => resource.sid === sid)?.media ?? []
          );
        },
      },
    }),
    {
      list: async (params: {
        to: string;
        dateSentAfter: Date;
        pageSize: number;
      }) => {
        listed.push({ to: params.to, dateSentAfter: params.dateSentAfter });
        const interleaved = duringListing;
        duringListing = null;
        interleaved?.();
        if (failing.has(params.to)) {
          throw Object.assign(new Error('Service unavailable'), {
            status: 503,
            code: 20503,
          });
        }
        // Like Twilio: filtered on the day sent, newest first.
        const day = Date.UTC(
          params.dateSentAfter.getUTCFullYear(),
          params.dateSentAfter.getUTCMonth(),
          params.dateSentAfter.getUTCDate(),
        );
        return resources
          .filter(
            (resource) =>
              resource.to === params.to && resource.dateSent.getTime() >= day,
          )
          .sort((a, b) => b.dateCreated.getTime() - a.dateCreated.getTime())
          .map(({ media: _media, ...resource }) => ({
            ...resource,
            _version: { password: 'not-a-real-token' },
          }));
      },
    },
  );

  return {
    client: { messages } as unknown as TwilioMessagesClientLike,
    /** A contact texts the line; returns the message sid. */
    receive(
      text: { body: string; from?: string; media?: string[] },
      createdAt: Date,
      to: string = LINE,
    ): string {
      const sid = nextSid(text.media ? 'MM' : 'SM');
      resources.push({
        sid,
        accountSid: ACCOUNT_SID,
        from: text.from ?? CUSTOMER,
        to,
        body: text.body,
        direction: 'inbound',
        status: 'received',
        numMedia: String(text.media?.length ?? 0),
        dateCreated: createdAt,
        dateSent: new Date(createdAt.getTime() + 1000),
        messagingServiceSid: null,
        media: (text.media ?? []).map((contentType) => ({
          sid: nextSid('ME'),
          parentSid: sid,
          contentType,
        })),
      });
      return sid;
    },
    /** The text as the webhook delivers it. */
    asWebhookEvent(sid: string): MessagingTransportInboundEvent {
      const resource = resources.find((candidate) => candidate.sid === sid);
      if (!resource) {
        throw new Error(`No message ${sid}`);
      }
      return {
        provider: 'TWILIO',
        channel: 'SMS',
        providerMessageId: sid,
        providerTimestamp: resource.dateCreated.toISOString(),
        from: resource.from,
        to: resource.to,
        body: resource.body,
        keyword: null,
        media: [],
        rawPayload: { MessageSid: sid },
      };
    },
    listed: () => listed,
    failListingFor(line: string) {
      failing.add(line);
    },
    failMediaFor(sid: string) {
      failingMedia.add(sid);
    },
    /** The messages whose media was asked for, in order. */
    mediaRequests: () => mediaRequests,
    /** Runs `action` while the next listing is in flight. */
    whileListing(action: () => void) {
      duringListing = action;
    },
  };
}

function createRedis() {
  const keys = new Map<string, string>();

  const set = vi.fn(
    async (
      key: string,
      value: string,
      _ex: 'EX',
      _ttl: number,
      _nx: 'NX',
    ): Promise<'OK' | null> => {
      if (keys.has(key)) {
        return null;
      }
      keys.set(key, value);
      return 'OK';
    },
  );
  const evalScript = vi.fn(
    async (_script: string, _count: number, key: string, holder: string) => {
      if (keys.get(key) !== holder) {
        return 0;
      }
      keys.delete(key);
      return 1;
    },
  );

  return {
    set,
    eval: evalScript,
    holdLock(holder: string) {
      keys.set(INBOUND_CATCH_UP_LOCK.KEY, holder);
    },
    lockHolder: () => keys.get(INBOUND_CATCH_UP_LOCK.KEY) ?? null,
  };
}

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** A P2002 naming the unique key, as the pg driver adapter reports it. */
function uniqueViolation(constraint: string) {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: {
      driverAdapterError: {
        cause: {
          kind: 'UniqueConstraintViolation',
          constraint: { index: constraint },
        },
      },
    },
  });
}

/**
 * The tables the job and the store path touch, with the unique keys they
 * rely on, and a transaction that puts every table back when it fails.
 */
function createDatabase(now: () => Date) {
  let tables = {
    phoneNumber: [] as Row[],
    contact: [] as Row[],
    messageConversation: [] as Row[],
    message: [] as Row[],
    messageProviderEvent: [] as Row[],
    messageSuppression: [] as Row[],
    inboundMessageCheckpoint: [] as Row[],
  };
  let ids = 0;
  let reads = 0;
  const failingStores = new Set<string>();
  const nextId = (prefix: string) => `${prefix}-${++ids}`;

  function same(value: unknown, condition: unknown): boolean {
    if (value instanceof Date && condition instanceof Date) {
      return value.getTime() === condition.getTime();
    }
    return value === condition;
  }

  function matches(row: Row, where: Where): boolean {
    return Object.entries(where).every(([key, condition]) => {
      if (key === 'OR') {
        return (condition as Where[]).some((clause) => matches(row, clause));
      }
      if (key === 'conversation') {
        const conversation = tables.messageConversation.find(
          (candidate) => candidate.id === row.conversationId,
        );
        return !!conversation && matches(conversation, condition as Where);
      }
      if (
        condition !== null &&
        typeof condition === 'object' &&
        !(condition instanceof Date)
      ) {
        return Object.entries(condition as Row).every(([operator, operand]) => {
          const value = row[key];
          switch (operator) {
            case 'in':
              return (operand as unknown[]).includes(value);
            case 'lt':
              return value instanceof Date && value < (operand as Date);
            case 'gt':
              return value instanceof Date && value > (operand as Date);
            default:
              throw new Error(`Unsupported operator ${operator}`);
          }
        });
      }
      return same(row[key], condition);
    });
  }

  function apply(row: Row, data: Row) {
    for (const [key, value] of Object.entries(data)) {
      if (value !== null && typeof value === 'object' && 'increment' in value) {
        row[key] = (row[key] as number) + (value.increment as number);
      } else if (value !== undefined) {
        row[key] = value;
      }
    }
  }

  function pairOf(where: { contactId_sourcePhoneNumberId: Row }) {
    return where.contactId_sourcePhoneNumberId;
  }

  const client = {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const snapshot = structuredClone(tables);
      try {
        return await work(client);
      } catch (error) {
        tables = snapshot;
        throw error;
      }
    },
    phoneNumber: {
      findMany: async ({ where }: { where: Where }) => {
        reads += 1;
        return tables.phoneNumber
          .filter((row) => matches(row, where))
          .map((row) => {
            const checkpoint = tables.inboundMessageCheckpoint.find(
              (candidate) => candidate.phoneNumberId === row.id,
            );
            return {
              id: row.id,
              phoneNumber: row.phoneNumber,
              createdAt: row.createdAt,
              inboundCheckpoint: checkpoint
                ? { checkedUntil: checkpoint.checkedUntil }
                : null,
            };
          });
      },
      findFirst: async ({ where }: { where: Where }) => {
        const row = tables.phoneNumber.find((line) => matches(line, where));
        return row
          ? { id: row.id, userId: row.userId, departmentId: row.departmentId }
          : null;
      },
    },
    contact: {
      findUnique: async ({ where }: { where: { phoneNumber: string } }) =>
        tables.contact.find((row) => row.phoneNumber === where.phoneNumber) ??
        null,
      create: async ({ data }: { data: Row }) => {
        const row = { id: nextId('contact'), name: null, ...data };
        tables.contact.push(row);
        return row;
      },
    },
    messageConversation: {
      upsert: async ({
        where,
        create,
      }: {
        where: Record<string, Row>;
        create: Row;
      }) => {
        const [key] = Object.values(where);
        const existing = tables.messageConversation.find((row) =>
          Object.entries(key ?? {}).every(
            ([field, value]) => row[field] === value,
          ),
        );
        if (existing) {
          return existing;
        }
        const row: Row = {
          id: nextId('conversation'),
          unreadCount: 0,
          lastMessageAt: null,
          ...create,
        };
        tables.messageConversation.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        const row = tables.messageConversation.find((c) => c.id === where.id);
        if (!row) throw new Error('Conversation not found');
        apply(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Where; data: Row }) => {
        const rows = tables.messageConversation.filter((row) =>
          matches(row, where),
        );
        for (const row of rows) apply(row, data);
        return { count: rows.length };
      },
    },
    message: {
      create: async ({ data }: { data: Row }) => {
        if (failingStores.delete(data.providerMessageId as string)) {
          throw new Error('connection terminated');
        }
        if (
          tables.message.some(
            (row) => row.providerMessageId === data.providerMessageId,
          )
        ) {
          throw uniqueViolation('messages_provider_message_id_key');
        }
        const row: Row = { id: nextId('message'), createdAt: now(), ...data };
        tables.message.push(row);
        return row;
      },
      findMany: async ({ where }: { where: Where }) =>
        tables.message
          .filter((row) => matches(row, where))
          .sort(
            (a, b) =>
              (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
          )
          .map((row) => ({ body: row.body, createdAt: row.createdAt })),
    },
    messageProviderEvent: {
      create: async ({ data }: { data: Row }) => {
        if (
          tables.messageProviderEvent.some(
            (row) => row.dedupeKey === data.dedupeKey,
          )
        ) {
          throw uniqueViolation('message_provider_events_dedupe_key_key');
        }
        const row = { id: nextId('event'), ...data };
        tables.messageProviderEvent.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        const row = tables.messageProviderEvent.find((e) => e.id === where.id);
        if (row) apply(row, data);
        return row;
      },
      findMany: async ({ where }: { where: Where }) => {
        reads += 1;
        return tables.messageProviderEvent
          .filter((row) => matches(row, where))
          .map((row) => ({ dedupeKey: row.dedupeKey }));
      },
    },
    messageSuppression: {
      findUnique: async ({
        where,
      }: {
        where: { contactId_sourcePhoneNumberId: Row };
      }) => {
        const row = tables.messageSuppression.find((candidate) =>
          matches(candidate, pairOf(where)),
        );
        return row
          ? {
              id: row.id,
              suppressedAt: row.suppressedAt,
              releasedAt: row.releasedAt,
            }
          : null;
      },
      create: async ({ data }: { data: Row }) => {
        if (
          tables.messageSuppression.some(
            (row) =>
              row.contactId === data.contactId &&
              row.sourcePhoneNumberId === data.sourcePhoneNumberId,
          )
        ) {
          throw uniqueViolation(
            'message_suppressions_contact_id_source_phone_number_id_key',
          );
        }
        const row = { id: nextId('suppression'), releasedAt: null, ...data };
        tables.messageSuppression.push(row);
        return row;
      },
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { contactId_sourcePhoneNumberId: Row };
        update: Row;
        create: Row;
      }) => {
        const existing = tables.messageSuppression.find((candidate) =>
          matches(candidate, pairOf(where)),
        );
        if (existing) {
          apply(existing, update);
          return existing;
        }
        const row = { id: nextId('suppression'), releasedAt: null, ...create };
        tables.messageSuppression.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Where; data: Row }) => {
        const rows = tables.messageSuppression.filter((row) =>
          matches(row, where),
        );
        for (const row of rows) apply(row, data);
        return { count: rows.length };
      },
    },
    inboundMessageCheckpoint: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { phoneNumberId: string };
        create: Row;
        update: Row;
      }) => {
        const existing = tables.inboundMessageCheckpoint.find(
          (row) => row.phoneNumberId === where.phoneNumberId,
        );
        if (existing) {
          apply(existing, update);
          return existing;
        }
        const row = { ...create };
        tables.inboundMessageCheckpoint.push(row);
        return row;
      },
    },
  };

  return {
    client,
    addLine(id: string, phoneNumber: string, createdAt: Date) {
      tables.phoneNumber.push({
        id,
        phoneNumber,
        createdAt,
        deletedAt: null,
        status: 'ACTIVE',
        smsEnabled: true,
        mmsEnabled: false,
        userId: OWNER,
        departmentId: null,
      });
    },
    /** The next attempt to store this text fails as a dropped connection would. */
    failNextStoreOf(sid: string) {
      failingStores.add(sid);
    },
    checkpoint: (phoneNumberId: string) =>
      (tables.inboundMessageCheckpoint.find(
        (row) => row.phoneNumberId === phoneNumberId,
      )?.checkedUntil as Date | undefined) ?? null,
    thread: () =>
      tables.message
        .filter((row) => {
          const conversation = tables.messageConversation.find(
            (candidate) => candidate.id === row.conversationId,
          );
          return conversation?.sourcePhoneNumberId === LINE_ID;
        })
        .sort(
          (a, b) =>
            (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime(),
        )
        .map((row) => ({ body: row.body, createdAt: row.createdAt })),
    messageBodies: () => tables.message.map((row) => row.body),
    conversation: () => tables.messageConversation[0] ?? null,
    suppression: () => tables.messageSuppression[0] ?? null,
    reads: () => reads,
  };
}
