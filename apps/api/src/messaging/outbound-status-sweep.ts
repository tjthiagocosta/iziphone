import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@repo/db';
import {
  OUTBOUND_STATUS_SWEEP_LOCK,
  type PublishConnection,
} from '@repo/events';
import type { Redis } from 'ioredis';
import type { ApiConfig } from '../config.js';
import { MessageActivityNotifier } from './activity-notifier.js';
import type { MessagingLogger } from './logger.js';
import type { MessagingTransport } from './transport.js';
import { TwilioMessagesService } from './twilio/messages.service.js';
import { applyStatusEvent } from './webhook.service.js';

/*
 * The outbound text status sweep. Twilio reports where a text is through
 * status callbacks, and a callback can be lost: the API was down when it
 * came, or it was stored as an orphan that nothing replayed. A text left that
 * way would stay where it was for ever. Every few minutes one API instance asks
 * Twilio about the texts that have gone too long without a final status and
 * applies what it says through the rule a callback goes through
 * (docs/decisions/0023).
 */

const MINUTE_MS = 60 * 1000;

/**
 * How long an outgoing text may go without a final status before the sweep
 * asks Twilio about it. From the same moment the web app reads a text still
 * sending as status unknown, under a constant of the same name and value; the
 * two are separate deployables, so each keeps its own.
 */
export const STATUS_UNKNOWN_AFTER_MS = 10 * MINUTE_MS;

/** How often the sweep runs. */
export const STATUS_SWEEP_INTERVAL_MS = 5 * MINUTE_MS;

/** After boot, soon but not during it. */
export const STATUS_SWEEP_FIRST_RUN_DELAY_MS = 30 * 1000;

/**
 * The most texts one run asks Twilio about, so that a backlog after an
 * outage is worked off a run at a time rather than in one burst of requests.
 */
export const STATUS_SWEEP_BATCH = 50;

/** The sweep never asks about a text older than this. */
export const STATUS_SWEEP_LOOKBACK_MS = 7 * 24 * 60 * MINUTE_MS;

/**
 * A run stops starting work this long before its lock expires, so the text
 * it is on when time runs out finishes while the lock is still its own.
 */
const RUN_DEADLINE_MARGIN_MS = 30 * 1000;

/** Frees the lock only when this run still holds it. */
const RELEASE_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0`;

export interface OutboundStatusSweepOutcome {
  /** False when the lock was not taken: nothing was read or written. */
  ran: boolean;
  /** Texts Twilio was asked about. */
  asked: number;
  /** Texts whose status changed on Twilio's answer. */
  resolved: number;
  /** Texts Twilio still has where they were. */
  unchanged: number;
  /** Texts Twilio could not be asked about, or whose answer did not parse. */
  failed: number;
  /** Texts the run picked and had no time left for. */
  deferred: number;
}

const NOTHING: Omit<OutboundStatusSweepOutcome, 'ran'> = {
  asked: 0,
  resolved: 0,
  unchanged: 0,
  failed: 0,
  deferred: 0,
};

type SweptText = {
  id: string;
  conversationId: string;
  status: 'PENDING' | 'ACCEPTED';
  providerMessageId: string;
};

export interface OutboundStatusSweepDeps {
  db: Pick<PrismaClient, 'message'>;
  redis: Pick<Redis, 'set' | 'eval'>;
  transport: Pick<MessagingTransport, 'readMessageStatus'>;
  activity: Pick<MessageActivityNotifier, 'notify'>;
  log: MessagingLogger;
  now?: () => Date;
}

export class OutboundStatusSweep {
  private readonly db: OutboundStatusSweepDeps['db'];
  private readonly redis: OutboundStatusSweepDeps['redis'];
  private readonly transport: OutboundStatusSweepDeps['transport'];
  private readonly activity: OutboundStatusSweepDeps['activity'];
  private readonly log: MessagingLogger;
  private readonly now: () => Date;

  constructor(deps: OutboundStatusSweepDeps) {
    this.db = deps.db;
    this.redis = deps.redis;
    this.transport = deps.transport;
    this.activity = deps.activity;
    this.log = deps.log;
    this.now = deps.now ?? (() => new Date());
  }

  /** One run, under a lock no two instances can hold at once. */
  async run(): Promise<OutboundStatusSweepOutcome> {
    const holder = randomUUID();

    if (!(await this.takeLock(holder))) {
      const outcome = { ran: false, ...NOTHING };
      this.report(outcome);
      return outcome;
    }

    try {
      const outcome = await this.sweep();
      this.report(outcome);
      return outcome;
    } finally {
      await this.releaseLock(holder);
    }
  }

  private async sweep(): Promise<OutboundStatusSweepOutcome> {
    const startedAt = this.now();
    const deadline =
      startedAt.getTime() +
      OUTBOUND_STATUS_SWEEP_LOCK.TTL_SECONDS * 1000 -
      RUN_DEADLINE_MARGIN_MS;
    const texts = await this.staleTexts(startedAt);
    let outcome: OutboundStatusSweepOutcome = { ran: true, ...NOTHING };

    for (const text of texts) {
      if (this.now().getTime() >= deadline) {
        outcome = { ...outcome, deferred: outcome.deferred + 1 };
        continue;
      }

      outcome = tally(outcome, await this.ask(text));
    }

    return outcome;
  }

  /**
   * The outgoing texts still sending or sent past the limit, at most a batch
   * of them, the one asked about longest ago first. A text never asked about
   * was last written when Twilio accepted it, so among those the oldest goes
   * first; one Twilio still has as sent goes to the back once asked, so that a
   * carrier that never reports delivery cannot keep the same texts at the
   * front of every run. A text with no provider id cannot be asked about and
   * is left alone: it may have been sent.
   */
  private async staleTexts(now: Date): Promise<SweptText[]> {
    const rows = await this.db.message.findMany({
      where: {
        direction: 'OUTBOUND',
        status: { in: ['PENDING', 'ACCEPTED'] },
        providerMessageId: { not: null },
        createdAt: {
          gte: new Date(now.getTime() - STATUS_SWEEP_LOOKBACK_MS),
          lte: new Date(now.getTime() - STATUS_UNKNOWN_AFTER_MS),
        },
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: STATUS_SWEEP_BATCH,
      select: {
        id: true,
        conversationId: true,
        status: true,
        providerMessageId: true,
      },
    });

    return rows.flatMap((row) =>
      row.providerMessageId &&
      (row.status === 'PENDING' || row.status === 'ACCEPTED')
        ? [
            {
              ...row,
              status: row.status,
              providerMessageId: row.providerMessageId,
            },
          ]
        : [],
    );
  }

  private async ask(
    text: SweptText,
  ): Promise<'resolved' | 'unchanged' | 'failed'> {
    try {
      const event = await this.transport.readMessageStatus(
        text.providerMessageId,
      );
      const transition = await applyStatusEvent(this.db, text.id, event);

      if (transition.applied) {
        await this.activity.notify(text.conversationId, 'status');
        return 'resolved';
      }

      await this.markAsked(text);
      return 'unchanged';
    } catch (error) {
      // Counted and logged; the text stays as it is and is asked about again
      // on a later run, behind the ones not yet asked.
      this.log.warn(
        {
          messageId: text.id,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not read an outgoing text’s status from Twilio',
      );
      await this.markAsked(text);
      return 'failed';
    }
  }

  /** Moves a text Twilio had nothing new about behind the others. */
  private async markAsked(text: SweptText): Promise<void> {
    try {
      await this.db.message.updateMany({
        where: { id: text.id, status: text.status },
        data: { updatedAt: this.now() },
      });
    } catch (error) {
      // The text keeps its place and is asked about first next time; that
      // costs one request, not a status.
      this.log.warn(
        {
          messageId: text.id,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not move an outgoing text behind the others in the status sweep',
      );
    }
  }

  /** Counts only: no body, no phone number. */
  private report(outcome: OutboundStatusSweepOutcome): void {
    const { ran, ...counts } = outcome;
    this.log.info(
      { lockTaken: ran, ...counts },
      'Outbound text status sweep ran',
    );
  }

  private async takeLock(holder: string): Promise<boolean> {
    try {
      const taken = await this.redis.set(
        OUTBOUND_STATUS_SWEEP_LOCK.KEY,
        holder,
        'EX',
        OUTBOUND_STATUS_SWEEP_LOCK.TTL_SECONDS,
        'NX',
      );
      return taken === 'OK';
    } catch (error) {
      this.log.warn(
        { err: error },
        'Could not take the outbound status sweep lock; skipping this run',
      );
      return false;
    }
  }

  private async releaseLock(holder: string): Promise<void> {
    try {
      await this.redis.eval(
        RELEASE_LOCK,
        1,
        OUTBOUND_STATUS_SWEEP_LOCK.KEY,
        holder,
      );
    } catch (error) {
      // The lock expires by itself, before the next run is due.
      this.log.warn(
        { err: error },
        'Could not release the outbound status sweep lock',
      );
    }
  }
}

function tally(
  outcome: OutboundStatusSweepOutcome,
  result: 'resolved' | 'unchanged' | 'failed',
): OutboundStatusSweepOutcome {
  const asked = { ...outcome, asked: outcome.asked + 1 };

  switch (result) {
    case 'resolved':
      return { ...asked, resolved: outcome.resolved + 1 };
    case 'unchanged':
      return { ...asked, unchanged: outcome.unchanged + 1 };
    case 'failed':
      return { ...asked, failed: outcome.failed + 1 };
  }
}

export interface OutboundStatusSweepSchedule {
  stop(): void;
}

/**
 * Runs the sweep on a timer for as long as the process lives. The timers do
 * not hold the event loop open, and a run that is still going when the next
 * one is due is left to finish alone.
 */
export function startOutboundStatusSweep(
  job: Pick<OutboundStatusSweep, 'run'>,
  log: Pick<MessagingLogger, 'error'>,
  options: { intervalMs?: number; firstRunDelayMs?: number } = {},
): OutboundStatusSweepSchedule {
  let running = false;

  const runOnce = async () => {
    if (running) return;
    running = true;

    try {
      await job.run();
    } catch (error) {
      log.error({ err: error }, 'Outbound text status sweep failed');
    } finally {
      running = false;
    }
  };

  const first = setTimeout(
    () => void runOnce(),
    options.firstRunDelayMs ?? STATUS_SWEEP_FIRST_RUN_DELAY_MS,
  );
  const repeat = setInterval(
    () => void runOnce(),
    options.intervalMs ?? STATUS_SWEEP_INTERVAL_MS,
  );

  first.unref();
  repeat.unref();

  return {
    stop() {
      clearTimeout(first);
      clearInterval(repeat);
    },
  };
}

export interface OutboundStatusSweepFactoryDeps {
  db: PrismaClient;
  redis: PublishConnection & Pick<Redis, 'set' | 'eval'>;
  config: Pick<ApiConfig, 'twilio' | 'publicUrl'>;
  log: MessagingLogger;
}

/**
 * The sweep wired to Twilio, or null on a deployment without Twilio
 * credentials, which sends no texts to ask about and should not log a
 * failure every few minutes for it.
 */
export function createOutboundStatusSweep(
  deps: OutboundStatusSweepFactoryDeps,
): OutboundStatusSweep | null {
  const { db, redis, config, log } = deps;

  if (!config.twilio) {
    log.info(
      {},
      'Twilio credentials are not configured; outgoing text statuses are not swept',
    );
    return null;
  }

  return new OutboundStatusSweep({
    db,
    redis,
    transport: new TwilioMessagesService({
      credentials: config.twilio,
      publicUrl: config.publicUrl,
    }),
    activity: new MessageActivityNotifier({ db, redis, log }),
    log,
  });
}
