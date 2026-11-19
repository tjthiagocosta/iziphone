import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@repo/db';
import { INBOUND_CATCH_UP_LOCK, type PublishConnection } from '@repo/events';
import type { Redis } from 'ioredis';
import type { ApiConfig } from '../config.js';
import type { MediaStore } from '../media-store/index.js';
import {
  CATCH_UP_INTERVAL_MS,
  type CatchUpWindow,
  type CaughtUpTextOutcome,
  catchUpOrder,
  catchUpWindow,
  FIRST_RUN_DELAY_MS,
  runDeadline,
  windowCompleted,
} from './inbound-catch-up.js';
import type { MessagingLogger } from './logger.js';
import type {
  MessagingTransport,
  MessagingTransportInboundEvent,
  MessagingTransportListedInbound,
} from './transport.js';
import { TwilioMessagesService } from './twilio/messages.service.js';
import {
  createMessageWebhookService,
  inboundDedupeKey,
  type MessageWebhookService,
} from './webhook.service.js';

/*
 * The inbound text catch-up. Every few minutes, one API instance lists each
 * line's incoming texts at Twilio since the line's checkpoint and stores the
 * ones the webhook missed, through the webhook's own store path. The webhook
 * stays the real-time path; this is what makes a text sent while the API was
 * down arrive anyway (docs/decisions/0019).
 *
 * What is decided lives in `inbound-catch-up.ts`; this reads, stores and
 * reports.
 */

/** Frees the lock only when this run still holds it. */
const RELEASE_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0`;

/** Keeps each dedupe-key lookup's `IN` list a reasonable size. */
const DEDUPE_LOOKUP_BATCH = 500;

export interface InboundCatchUpOutcome {
  /** False when the lock was not taken: nothing was read or written. */
  ran: boolean;
  /** Lines whose window was listed at Twilio. */
  lines: number;
  /** Lines with nothing to read yet. */
  skipped: number;
  /** Lines Twilio could not list; their checkpoints stay. */
  linesFailed: number;
  /** Lines the run had no time left for, or stopped partway through. */
  linesDeferred: number;
  /** Texts listed in the windows, readable or not. */
  found: number;
  /** Texts the webhook had missed, stored now. */
  stored: number;
  /** Texts that were already here. */
  alreadyStored: number;
  /** Texts the store path set aside, as it would have from the webhook. */
  quarantined: number;
  /** Texts that could not be read or stored; each holds its line's checkpoint. */
  failed: number;
}

const NOTHING: Omit<InboundCatchUpOutcome, 'ran'> = {
  lines: 0,
  skipped: 0,
  linesFailed: 0,
  linesDeferred: 0,
  found: 0,
  stored: 0,
  alreadyStored: 0,
  quarantined: 0,
  failed: 0,
};

type TextCounts = Pick<
  InboundCatchUpOutcome,
  'found' | 'stored' | 'alreadyStored' | 'quarantined' | 'failed'
>;

/** What one line's turn came to. */
type LineResult =
  /** Nothing to read yet. */
  | { kind: 'skipped' }
  /** The run had no time left to start it. */
  | { kind: 'notReached' }
  /** Twilio could not list it. */
  | { kind: 'failed' }
  /** Listed, and the run ran out of time before every text was stored. */
  | { kind: 'stoppedPartway'; texts: TextCounts }
  | { kind: 'checked'; texts: TextCounts };

/** A window's texts, split by whether they are stored already. */
interface ListedTexts {
  known: MessagingTransportListedInbound[];
  missing: MessagingTransportListedInbound[];
  unreadable: { providerMessageId: string | null; reason: string }[];
}

interface CatchUpLine {
  id: string;
  phoneNumber: string;
  createdAt: Date;
  checkedUntil: Date | null;
}

export interface InboundCatchUpDeps {
  db: Pick<
    PrismaClient,
    'phoneNumber' | 'messageProviderEvent' | 'inboundMessageCheckpoint'
  >;
  redis: Pick<Redis, 'set' | 'eval'>;
  transport: Pick<MessagingTransport, 'listInboundMessages'>;
  store: Pick<MessageWebhookService, 'storeInboundEvent'>;
  log: MessagingLogger;
  now?: () => Date;
}

export class InboundCatchUp {
  private readonly db: InboundCatchUpDeps['db'];
  private readonly redis: InboundCatchUpDeps['redis'];
  private readonly transport: InboundCatchUpDeps['transport'];
  private readonly store: InboundCatchUpDeps['store'];
  private readonly log: MessagingLogger;
  private readonly now: () => Date;

  constructor(deps: InboundCatchUpDeps) {
    this.db = deps.db;
    this.redis = deps.redis;
    this.transport = deps.transport;
    this.store = deps.store;
    this.log = deps.log;
    this.now = deps.now ?? (() => new Date());
  }

  /** One run, under a lock no two instances can hold at once. */
  async run(): Promise<InboundCatchUpOutcome> {
    const holder = randomUUID();

    if (!(await this.takeLock(holder))) {
      const outcome = { ran: false, ...NOTHING };
      this.report(outcome);
      return outcome;
    }

    try {
      const outcome = await this.catchUp();
      this.report(outcome);
      return outcome;
    } finally {
      await this.releaseLock(holder);
    }
  }

  private async catchUp(): Promise<InboundCatchUpOutcome> {
    const deadline = runDeadline(this.now());
    // The lines the webhook files texts for. Which of their texts each line
    // accepts is the store path's to say, as it is for the webhook.
    const rows = await this.db.phoneNumber.findMany({
      where: { deletedAt: null, status: 'ACTIVE', smsEnabled: true },
      select: {
        id: true,
        phoneNumber: true,
        createdAt: true,
        inboundCheckpoint: { select: { checkedUntil: true } },
      },
    });
    const lines = catchUpOrder(
      rows.map((row) => ({
        id: row.id,
        phoneNumber: row.phoneNumber,
        createdAt: row.createdAt,
        checkedUntil: row.inboundCheckpoint?.checkedUntil ?? null,
      })),
    );

    let outcome: InboundCatchUpOutcome = { ran: true, ...NOTHING };

    for (const line of lines) {
      const result: LineResult = hasTimeLeft(deadline, this.now())
        ? await this.catchUpLine(line, deadline)
        : { kind: 'notReached' };
      outcome = addLine(outcome, result);
    }

    return outcome;
  }

  private async catchUpLine(
    line: CatchUpLine,
    deadline: Date,
  ): Promise<LineResult> {
    const window = catchUpWindow({
      lineCreatedAt: line.createdAt,
      checkedUntil: line.checkedUntil,
      now: this.now(),
    });

    if (!window) {
      return { kind: 'skipped' };
    }

    if (window.cappedByLookback) {
      this.log.warn(
        { phoneNumberId: line.id, from: window.from.toISOString() },
        'Incoming texts older than the catch-up lookback are not read for this line',
      );
    }

    let listing: ListedTexts;

    try {
      listing = await this.listNew(line, window);
    } catch (error) {
      this.log.error(
        { phoneNumberId: line.id, err: error },
        'Could not list a line’s incoming texts; its checkpoint stays',
      );
      return { kind: 'failed' };
    }

    for (const unreadable of listing.unreadable) {
      this.log.error(
        {
          phoneNumberId: line.id,
          providerMessageId: unreadable.providerMessageId,
          reason: unreadable.reason,
        },
        'Could not read an incoming text listed at Twilio; its line’s checkpoint stays',
      );
    }

    const outcomes: CaughtUpTextOutcome[] = listing.known.map(
      () => 'alreadyStored',
    );
    let ranOutOfTime = false;

    for (const text of listing.missing) {
      if (!hasTimeLeft(deadline, this.now())) {
        ranOutOfTime = true;
        break;
      }
      outcomes.push(await this.catchUpText(line, text));
    }

    const texts = countTexts(outcomes, listing.unreadable.length);

    if (ranOutOfTime) {
      return { kind: 'stoppedPartway', texts };
    }

    if (windowCompleted({ outcomes, unreadable: listing.unreadable.length })) {
      await this.advanceCheckpoint(line, window);
    }

    return { kind: 'checked', texts };
  }

  /**
   * The window's texts, split by whether they are stored already. Looking
   * the ids up first spares the store path a failed insert for every text
   * the overlap reads again; the store path still recognises one a webhook
   * stores in the meantime.
   */
  private async listNew(
    line: CatchUpLine,
    window: CatchUpWindow,
  ): Promise<ListedTexts> {
    const listing = await this.transport.listInboundMessages(
      line.phoneNumber,
      window,
    );
    const keys = listing.texts.map((text) =>
      inboundDedupeKey(text.providerMessageId),
    );
    const stored = new Set<string>();

    for (let start = 0; start < keys.length; start += DEDUPE_LOOKUP_BATCH) {
      const found = await this.db.messageProviderEvent.findMany({
        where: {
          dedupeKey: { in: keys.slice(start, start + DEDUPE_LOOKUP_BATCH) },
        },
        select: { dedupeKey: true },
      });
      for (const row of found) {
        stored.add(row.dedupeKey);
      }
    }

    const isStored = (text: MessagingTransportListedInbound) =>
      stored.has(inboundDedupeKey(text.providerMessageId));

    return {
      known: listing.texts.filter(isStored),
      missing: listing.texts.filter((text) => !isStored(text)),
      unreadable: listing.unreadable,
    };
  }

  /** Reads a text the webhook missed, its media included, and stores it. */
  private async catchUpText(
    line: CatchUpLine,
    text: MessagingTransportListedInbound,
  ): Promise<CaughtUpTextOutcome> {
    let event: MessagingTransportInboundEvent;

    try {
      event = await text.read();
    } catch (error) {
      this.log.error(
        {
          phoneNumberId: line.id,
          providerMessageId: text.providerMessageId,
          reason: error instanceof Error ? error.message : String(error),
        },
        'Could not read an incoming text listed at Twilio; its line’s checkpoint stays',
      );
      return 'failed';
    }

    return this.storeText(line, event);
  }

  private async storeText(
    line: CatchUpLine,
    event: MessagingTransportInboundEvent,
  ): Promise<CaughtUpTextOutcome> {
    const ids = {
      providerMessageId: event.providerMessageId,
      phoneNumberId: line.id,
    };

    try {
      const { outcome } = await this.store.storeInboundEvent(event, {
        receivedAt: new Date(event.providerTimestamp),
      });

      switch (outcome) {
        case 'processed':
          this.log.warn(
            ids,
            'Stored an incoming text the webhook missed, read back from Twilio',
          );
          return 'stored';
        case 'deduplicated':
          return 'alreadyStored';
        case 'quarantined':
          return 'quarantined';
      }
    } catch (error) {
      this.log.error(
        { ...ids, err: error },
        'Could not store an incoming text read back from Twilio; its line’s checkpoint stays',
      );
      return 'failed';
    }
  }

  /**
   * A write that fails is reported and the run goes on: the texts are
   * stored, and the next run only reads the same window again.
   */
  private async advanceCheckpoint(
    line: CatchUpLine,
    window: CatchUpWindow,
  ): Promise<void> {
    try {
      await this.db.inboundMessageCheckpoint.upsert({
        where: { phoneNumberId: line.id },
        create: { phoneNumberId: line.id, checkedUntil: window.to },
        update: { checkedUntil: window.to },
      });
    } catch (error) {
      this.log.error(
        { phoneNumberId: line.id, err: error },
        'Could not move a line’s inbound checkpoint; the next run reads its window again',
      );
    }
  }

  /** Counts only: no body, no phone number. */
  private report(outcome: InboundCatchUpOutcome): void {
    const { ran, ...counts } = outcome;
    this.log.info({ lockTaken: ran, ...counts }, 'Inbound text catch-up ran');
  }

  private async takeLock(holder: string): Promise<boolean> {
    try {
      const taken = await this.redis.set(
        INBOUND_CATCH_UP_LOCK.KEY,
        holder,
        'EX',
        INBOUND_CATCH_UP_LOCK.TTL_SECONDS,
        'NX',
      );
      return taken === 'OK';
    } catch (error) {
      this.log.warn(
        { err: error },
        'Could not take the inbound catch-up lock; skipping this run',
      );
      return false;
    }
  }

  private async releaseLock(holder: string): Promise<void> {
    try {
      await this.redis.eval(RELEASE_LOCK, 1, INBOUND_CATCH_UP_LOCK.KEY, holder);
    } catch (error) {
      // The lock expires by itself, well before the next run is due.
      this.log.warn(
        { err: error },
        'Could not release the inbound catch-up lock',
      );
    }
  }
}

function hasTimeLeft(deadline: Date, now: Date): boolean {
  return now.getTime() < deadline.getTime();
}

function countTexts(
  outcomes: readonly CaughtUpTextOutcome[],
  unreadable: number,
): TextCounts {
  const count = (wanted: CaughtUpTextOutcome) =>
    outcomes.filter((outcome) => outcome === wanted).length;

  return {
    found: outcomes.length + unreadable,
    stored: count('stored'),
    alreadyStored: count('alreadyStored'),
    quarantined: count('quarantined'),
    failed: count('failed') + unreadable,
  };
}

function addLine(
  outcome: InboundCatchUpOutcome,
  result: LineResult,
): InboundCatchUpOutcome {
  switch (result.kind) {
    case 'skipped':
      return { ...outcome, skipped: outcome.skipped + 1 };
    case 'notReached':
      return { ...outcome, linesDeferred: outcome.linesDeferred + 1 };
    case 'failed':
      return {
        ...outcome,
        lines: outcome.lines + 1,
        linesFailed: outcome.linesFailed + 1,
      };
    case 'stoppedPartway':
    case 'checked': {
      const { texts } = result;
      return {
        ...outcome,
        lines: outcome.lines + 1,
        linesDeferred:
          outcome.linesDeferred + (result.kind === 'stoppedPartway' ? 1 : 0),
        found: outcome.found + texts.found,
        stored: outcome.stored + texts.stored,
        alreadyStored: outcome.alreadyStored + texts.alreadyStored,
        quarantined: outcome.quarantined + texts.quarantined,
        failed: outcome.failed + texts.failed,
      };
    }
  }
}

export interface InboundCatchUpSchedule {
  stop(): void;
}

/**
 * Runs the catch-up on a timer for as long as the process lives. The timers
 * do not hold the event loop open, and a run that is still going when the
 * next one is due is left to finish alone.
 */
export function startInboundCatchUp(
  job: Pick<InboundCatchUp, 'run'>,
  log: Pick<MessagingLogger, 'error'>,
  options: { intervalMs?: number; firstRunDelayMs?: number } = {},
): InboundCatchUpSchedule {
  let running = false;

  const runOnce = async () => {
    if (running) return;
    running = true;

    try {
      await job.run();
    } catch (error) {
      log.error({ err: error }, 'Inbound text catch-up failed');
    } finally {
      running = false;
    }
  };

  const first = setTimeout(
    () => void runOnce(),
    options.firstRunDelayMs ?? FIRST_RUN_DELAY_MS,
  );
  const repeat = setInterval(
    () => void runOnce(),
    options.intervalMs ?? CATCH_UP_INTERVAL_MS,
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

export interface InboundCatchUpFactoryDeps {
  db: PrismaClient;
  redis: PublishConnection & Pick<Redis, 'set' | 'eval'>;
  mediaStore: MediaStore;
  config: Pick<ApiConfig, 'twilio' | 'publicUrl'>;
  log: MessagingLogger;
}

/**
 * The catch-up wired to Twilio and to the webhook's store path, or null on a
 * deployment without Twilio credentials, which has no texts to read back and
 * should not log a failure every few minutes for it.
 */
export function createInboundCatchUp(
  deps: InboundCatchUpFactoryDeps,
): InboundCatchUp | null {
  const { db, redis, config, log } = deps;

  if (!config.twilio) {
    log.info(
      {},
      'Twilio credentials are not configured; missed incoming texts are not read back',
    );
    return null;
  }

  return new InboundCatchUp({
    db,
    redis,
    transport: new TwilioMessagesService({
      credentials: config.twilio,
      publicUrl: config.publicUrl,
    }),
    store: createMessageWebhookService(deps),
    log,
  });
}
