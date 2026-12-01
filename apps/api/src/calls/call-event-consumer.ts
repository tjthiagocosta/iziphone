import type { Prisma, PrismaClient } from '@repo/db';
import type { EventStreamEntry, ReadableEventStreamEntry } from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import { isDatabaseFailure } from './call-event-failure.js';

/*
 * Reads the call event stream from where the API left off and applies each
 * entry exactly once (docs/decisions/0025).
 *
 * Where the API left off is one row in Postgres, `call_event_cursors`. Each
 * entry is applied in one transaction whose first statement moves that row
 * from the entry before to this one, and only when it still names the entry
 * before. The entry's own writes follow in the same transaction, so they and
 * the cursor commit together or not at all. An entry read twice, by a restart
 * or by a second API instance, finds the cursor already past it and changes
 * nothing. Network I/O an entry needs, the copy of a recording, waits for the
 * commit and runs off the loop.
 */

/** The one cursor row. */
export const CALL_EVENT_CURSOR_ID = 'call-events';

/** Before the first entry Redis can ever assign. */
const STREAM_START = '0-0';

/**
 * How many times an entry is tried when its own writes fail for a reason of
 * their own: a value or a constraint the database refuses, a validation
 * error, a bug in a handler. A failure of the database itself
 * (`isDatabaseFailure`), at any point of the transaction, and any failure
 * before the entry's writes or at the commit, never counts, so an outage or a
 * failover holds the stream rather than skipping it.
 */
export const MAX_APPLY_ATTEMPTS = 5;

/** Waits between failures: half a second, doubling, at most thirty seconds. */
const BACKOFF = { firstMs: 500, maxMs: 30_000 } as const;

/**
 * An entry's transaction waits at most this long for a connection, and may
 * then run this long before Postgres rolls it back. An entry is a handful of
 * statements on one call.
 */
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

/** Work an entry needs done after its transaction commits. */
export type AfterCommit = () => Promise<void>;

/** Applies one entry's writes in the transaction it is given. */
export type ApplyCallEvent = (
  tx: Prisma.TransactionClient,
  entry: ReadableEventStreamEntry,
) => Promise<AfterCommit | undefined>;

export interface CallEventConsumerDependencies {
  /** The entries appended after `afterId`, in order; waits a while for one. */
  read(afterId: string): Promise<readonly EventStreamEntry[]>;
  /** Ends a read that is waiting, so that `close()` need not wait it out. */
  stopReading(): void;
  db: Pick<PrismaClient, '$transaction' | 'callEventCursor'>;
  apply: ApplyCallEvent;
  log: Pick<FastifyBaseLogger, 'debug' | 'info' | 'warn' | 'error'>;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface CallEventConsumer {
  /**
   * Stops reading and resolves once the entry being applied has committed or
   * rolled back, and the work after a commit already under way is done.
   */
  close(): Promise<void>;
}

export function backoffMs(failures: number): number {
  return Math.min(
    BACKOFF.firstMs * 2 ** Math.max(failures - 1, 0),
    BACKOFF.maxMs,
  );
}

/** The real `sleep`: a timer that an abort cuts short. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The compare-and-set lost: another instance applied the entry first. */
const LOST = Symbol('lost');

type EntryOutcome = 'applied' | 'lost' | 'stopped';

/** Starts the loop. It never throws: every failure is logged and retried. */
export function startCallEventConsumer(
  deps: CallEventConsumerDependencies,
): CallEventConsumer {
  const { db, log } = deps;
  const stopping = new AbortController();
  let afterCommit: Promise<void> = Promise.resolve();

  const stopped = () => stopping.signal.aborted;
  const pause = (failures: number) =>
    deps.sleep(backoffMs(failures), stopping.signal);

  /**
   * Queues work after a commit, one at a time and off the loop. Work still
   * queued at close is left: a recording copy that never ran is owed, and
   * the retention sweep retries owed copies.
   */
  const runAfterCommit = (
    work: AfterCommit,
    entry: ReadableEventStreamEntry,
  ) => {
    afterCommit = afterCommit.then(async () => {
      if (stopped()) return;
      try {
        await work();
      } catch (error) {
        log.error(
          { err: error, entryId: entry.id, channel: entry.channel },
          'Work after applying a call event failed',
        );
      }
    });
  };

  /** Creates the cursor at the start of the stream the first time, then reads it. */
  const loadCursor = async (): Promise<string> => {
    await db.callEventCursor.createMany({
      data: [{ id: CALL_EVENT_CURSOR_ID, lastEntryId: STREAM_START }],
      skipDuplicates: true,
    });
    const cursor = await db.callEventCursor.findUnique({
      where: { id: CALL_EVENT_CURSOR_ID },
      select: { lastEntryId: true },
    });
    if (!cursor) {
      throw new Error('The call event cursor was not created');
    }
    return cursor.lastEntryId;
  };

  /**
   * Applies one entry, retrying until it commits, another instance is found
   * to have applied it, or the consumer stops. Past the attempt limit the
   * cursor moves over it alone; an unreadable entry is passed over the same
   * way at once.
   */
  const applyEntry = async (
    after: string,
    entry: EventStreamEntry,
  ): Promise<EntryOutcome> => {
    let attempts = 0;
    let failures = 0;

    while (!stopped()) {
      const skip = !entry.ok || attempts >= MAX_APPLY_ATTEMPTS;
      // Where the transaction got to, so that a failure is counted against
      // the entry only when its own writes threw.
      const progress: { stage: 'cursor' | 'writes' | 'commit' } = {
        stage: 'cursor',
      };

      try {
        const result = await db.$transaction(async (tx) => {
          const moved = await tx.callEventCursor.updateMany({
            where: { id: CALL_EVENT_CURSOR_ID, lastEntryId: after },
            data: { lastEntryId: entry.id },
          });
          if (moved.count === 0) return LOST;
          if (!entry.ok || skip) return undefined;

          progress.stage = 'writes';
          const work = await deps.apply(tx, entry);
          progress.stage = 'commit';
          return work;
        }, TRANSACTION_OPTIONS);

        if (result === LOST) {
          log.debug(
            { entryId: entry.id },
            'Another instance applied this call event; reading the cursor again',
          );
          return 'lost';
        }

        if (!entry.ok) {
          log.error(
            { entryId: entry.id, reason: entry.reason },
            'Passed over a call event that cannot be read',
          );
        } else if (skip) {
          log.error(
            { entryId: entry.id, channel: entry.channel, attempts },
            'Passed over a call event that failed every attempt',
          );
        }

        if (result && entry.ok) {
          runAfterCommit(result, entry);
        }
        return 'applied';
      } catch (error) {
        failures += 1;
        if (progress.stage === 'writes' && !isDatabaseFailure(error)) {
          attempts += 1;
          log.error(
            {
              err: error,
              entryId: entry.id,
              channel: entry.ok ? entry.channel : undefined,
              attempt: attempts,
            },
            'Failed to apply a call event; trying it again',
          );
        } else {
          // Not the entry's fault: the database failed at any stage (no
          // connection, a connection lost, a deadlock, a lock or transaction
          // that ran out of time, a failover), or something failed before the
          // entry's writes or at the commit. Never counted, so a database
          // outage holds the stream rather than skipping it.
          log.warn(
            { err: error, entryId: entry.id, stage: progress.stage },
            'The database failed while applying a call event; trying it again',
          );
        }
        await pause(failures);
      }
    }
    return 'stopped';
  };

  const run = async (): Promise<void> => {
    let cursor: string | null = null;
    let cursorFailures = 0;
    let readFailures = 0;

    while (!stopped()) {
      if (cursor === null) {
        try {
          cursor = await loadCursor();
          cursorFailures = 0;
        } catch (error) {
          cursorFailures += 1;
          if (cursorFailures === 1) {
            log.error(
              { err: error },
              'Could not read the call event cursor; trying again',
            );
          }
          await pause(cursorFailures);
        }
        continue;
      }

      let entries: readonly EventStreamEntry[];
      try {
        entries = await deps.read(cursor);
      } catch (error) {
        // Closing ends a waiting read by dropping its connection.
        if (stopped()) break;
        readFailures += 1;
        if (readFailures === 1) {
          log.error(
            { err: error },
            'Could not read the call event stream; trying again',
          );
        }
        await pause(readFailures);
        continue;
      }
      if (readFailures > 0) {
        log.info('Reading the call event stream again');
        readFailures = 0;
      }

      for (const entry of entries) {
        const outcome = await applyEntry(cursor, entry);
        if (outcome === 'applied') {
          cursor = entry.id;
          continue;
        }
        // The rest of the batch follows a position this instance no longer
        // holds; it is read again from wherever the cursor is now.
        if (outcome === 'lost') {
          cursor = null;
        }
        break;
      }
    }
  };

  const loop = run();

  return {
    async close() {
      stopping.abort();
      deps.stopReading();
      await loop;
      await afterCommit;
    },
  };
}
