import { Prisma, type PrismaClient } from '@repo/db';
import type { EventStreamEntry } from '@repo/events';
import { describe, expect, test, vi } from 'vitest';
import {
  type AfterCommit,
  type ApplyCallEvent,
  CALL_EVENT_CURSOR_ID,
  type CallEventConsumer,
  MAX_APPLY_ATTEMPTS,
  sleep,
  startCallEventConsumer,
} from './call-event-consumer.js';

const timestamp = '2026-03-20T10:00:00.000Z';

/** A readable entry: the end of a call, one call per entry. */
function ended(id: string): EventStreamEntry {
  return {
    id,
    ok: true,
    channel: 'call:ended',
    event: {
      conversationUuid: `conv-${id}`,
      duration: 30,
      status: 'completed',
      timestamp,
    },
  };
}

/** What Prisma throws when it cannot reach Postgres at all. */
function databaseUnreachable() {
  return new Prisma.PrismaClientKnownRequestError(
    "Can't reach database server at db.example.com:5432",
    { code: 'P1001', clientVersion: 'test' },
  );
}

/**
 * What the database throws in the middle of an entry's writes when it is the
 * database that fails, as Prisma and its pg driver adapter raise them: a
 * connection that closed, a deadlock, the transaction's own timeout, a
 * failover that ended the session, and a connection pg saw drop.
 */
const databaseFailuresDuringWrites = (): unknown[] => [
  new Prisma.PrismaClientKnownRequestError(
    'Server has closed the connection.',
    {
      code: 'P1017',
      clientVersion: 'test',
    },
  ),
  new Prisma.PrismaClientKnownRequestError(
    'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
    { code: 'P2034', clientVersion: 'test' },
  ),
  new Prisma.PrismaClientKnownRequestError(
    'Transaction API error: A query cannot be executed on an expired transaction.',
    { code: 'P2028', clientVersion: 'test' },
  ),
  new Prisma.PrismaClientKnownRequestError(
    'Database error. Code: `57P01`. Message: `terminating connection due to administrator command`',
    {
      code: 'P2039',
      clientVersion: 'test',
      meta: {
        driverAdapterError: Object.assign(new Error('postgres'), {
          name: 'DriverAdapterError',
          cause: { kind: 'postgres', originalCode: '57P01', code: '57P01' },
        }),
      },
    },
  ),
  new Error('Connection terminated unexpectedly'),
];

/** What an entry's transaction can see and write, as the fake database hands it over. */
interface FakeTx {
  callEventCursor: {
    updateMany(args: {
      where: { id: string; lastEntryId: string };
      data: { lastEntryId: string };
    }): Promise<{ count: number }>;
  };
  /** The entries whose writes this transaction made, in order. */
  applied: string[];
}

/**
 * The stream and the database the consumer works against.
 *
 * The database holds the cursor row and a list of the entries whose writes
 * committed. A transaction works on a copy and replaces the committed state
 * only when its work resolves, so a throw rolls everything back. One
 * transaction runs at a time, as the lock on the cursor row makes them in
 * Postgres: the second of two waits, then sees what the first committed.
 *
 * The stream answers a read with the entries after the id it is given, and
 * waits for one when there are none, until the reader's connection is closed.
 */
function createWorld() {
  const stream: EventStreamEntry[] = [];
  const committed = {
    cursor: null as string | null,
    applied: [] as string[],
  };
  const waiters = new Set<() => void>();
  let transactionOpen = false;
  let rowLock: Promise<unknown> = Promise.resolve();

  const append = (...entries: EventStreamEntry[]) => {
    stream.push(...entries);
    for (const wake of waiters) wake();
  };

  /** Failures injected into the next transactions, before the cursor write. */
  const unreachable = { remaining: 0 };
  /** What another instance commits just before the next transaction starts. */
  const interleaved: Array<() => void> = [];

  const db = {
    callEventCursor: {
      createMany: vi.fn(
        async (args: {
          data: Array<{ id: string; lastEntryId: string }>;
          skipDuplicates: boolean;
        }) => {
          const row = args.data[0];
          if (committed.cursor !== null || !row) return { count: 0 };
          committed.cursor = row.lastEntryId;
          return { count: 1 };
        },
      ),
      findUnique: vi.fn(async (_args: unknown) =>
        committed.cursor === null ? null : { lastEntryId: committed.cursor },
      ),
    },
    $transaction: vi.fn(
      async <T>(
        work: (tx: FakeTx) => Promise<T>,
        _options: { maxWait: number; timeout: number },
      ): Promise<T> => {
        const turn = rowLock.then(async () => {
          interleaved.shift()?.();
          if (unreachable.remaining > 0) {
            unreachable.remaining -= 1;
            throw databaseUnreachable();
          }
          const draft = {
            cursor: committed.cursor,
            applied: [...committed.applied],
          };
          const tx: FakeTx = {
            callEventCursor: {
              updateMany: async ({ where, data }) => {
                if (
                  where.id !== CALL_EVENT_CURSOR_ID ||
                  draft.cursor !== where.lastEntryId
                ) {
                  return { count: 0 };
                }
                draft.cursor = data.lastEntryId;
                return { count: 1 };
              },
            },
            applied: draft.applied,
          };
          transactionOpen = true;
          try {
            const result = await work(tx);
            committed.cursor = draft.cursor;
            committed.applied = draft.applied;
            return result;
          } finally {
            transactionOpen = false;
          }
        });
        // The next transaction waits for this one, however it ends.
        rowLock = turn.catch(() => undefined);
        return turn;
      },
    ),
  };

  /** A reader on its own connection, as each API instance has. */
  const connect = () => {
    let closed = false;
    const reads: string[] = [];
    const read = vi.fn(async (afterId: string) => {
      reads.push(afterId);
      for (;;) {
        if (closed) throw new Error('Connection is closed.');
        const start = stream.findIndex((entry) => entry.id === afterId) + 1;
        const batch = stream.slice(start, start + 100);
        if (batch.length > 0) return batch;
        await new Promise<void>((resolve) => {
          const wake = () => {
            waiters.delete(wake);
            resolve();
          };
          waiters.add(wake);
        });
      }
    });
    const stopReading = vi.fn(() => {
      closed = true;
      for (const wake of waiters) wake();
    });
    return { read, stopReading, reads };
  };

  return {
    append,
    db,
    committed,
    unreachable,
    connect,
    isTransactionOpen: () => transactionOpen,
    beforeNextTransaction: (write: () => void) => {
      interleaved.push(write);
    },
  };
}

function fakeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Records each entry's writes in its transaction, and asks for nothing after. */
const recordWrites: ApplyCallEvent = async (tx, entry) => {
  (tx as unknown as FakeTx).applied.push(entry.id);
  return undefined;
};

function start(
  world: ReturnType<typeof createWorld>,
  overrides: { apply?: ApplyCallEvent } = {},
) {
  const reader = world.connect();
  const log = fakeLogger();
  const sleeps: number[] = [];
  const apply = vi.fn(overrides.apply ?? recordWrites);
  const consumer: CallEventConsumer = startCallEventConsumer({
    read: reader.read,
    stopReading: reader.stopReading,
    db: world.db as unknown as Pick<
      PrismaClient,
      '$transaction' | 'callEventCursor'
    >,
    apply,
    log,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { consumer, reader, log, apply, sleeps };
}

describe('startCallEventConsumer', () => {
  test('starts from the beginning of the stream the first time, creating its cursor', async () => {
    const world = createWorld();
    const { consumer, reader } = start(world);

    await vi.waitFor(() => expect(reader.reads).toEqual(['0-0']));

    expect(world.db.callEventCursor.createMany).toHaveBeenCalledWith({
      data: [{ id: CALL_EVENT_CURSOR_ID, lastEntryId: '0-0' }],
      skipDuplicates: true,
    });
    expect(world.committed.cursor).toBe('0-0');
    await consumer.close();
  });

  test('applies everything appended while it was away, in order, when it starts', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'), ended('3-0'));

    const { consumer, reader } = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('3-0'));

    expect(world.committed.applied).toEqual(['1-0', '2-0', '3-0']);
    expect(reader.reads).toEqual(['0-0', '3-0']);
    await consumer.close();
  });

  test('applies what is appended while it runs, after what came before', async () => {
    const world = createWorld();
    world.append(ended('1-0'));
    const { consumer } = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('1-0'));

    world.append(ended('2-0'), ended('3-0'));
    await vi.waitFor(() => expect(world.committed.cursor).toBe('3-0'));

    expect(world.committed.applied).toEqual(['1-0', '2-0', '3-0']);
    await consumer.close();
  });

  test('picks up after a restart where it left off, applying nothing twice', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    const first = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('2-0'));
    await first.consumer.close();

    world.append(ended('3-0'));
    const second = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('3-0'));

    expect(second.reader.reads[0]).toBe('2-0');
    expect(world.committed.applied).toEqual(['1-0', '2-0', '3-0']);
    await second.consumer.close();
  });

  test('applies an entry once when two instances both read it', async () => {
    const world = createWorld();
    world.append(...['1-0', '2-0', '3-0', '4-0', '5-0'].map(ended));

    const one = start(world);
    const two = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('5-0'));

    expect(world.committed.applied).toEqual([
      '1-0',
      '2-0',
      '3-0',
      '4-0',
      '5-0',
    ]);
    // Both read every entry; between them each was written once.
    expect(one.apply.mock.calls.length + two.apply.mock.calls.length).toBe(5);
    await Promise.all([one.consumer.close(), two.consumer.close()]);
  });

  test('reads the cursor again and drops the rest of the batch when another instance got there first', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'), ended('3-0'));
    // Another instance applies the first two between this one's read and
    // its first transaction.
    world.beforeNextTransaction(() => {
      world.committed.cursor = '2-0';
      world.committed.applied.push('1-0', '2-0');
    });

    const { consumer, reader, apply } = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('3-0'));

    expect(apply.mock.calls.map(([, entry]) => entry.id)).toEqual(['3-0']);
    expect(world.committed.applied).toEqual(['1-0', '2-0', '3-0']);
    expect(reader.reads).toEqual(['0-0', '2-0', '3-0']);
    expect(world.db.callEventCursor.findUnique).toHaveBeenCalledTimes(2);
    await consumer.close();
  });
});

describe('an entry that cannot be applied', () => {
  test('is passed over when it cannot be read, logged with its id and reason only', async () => {
    const world = createWorld();
    world.append(
      ended('1-0'),
      { id: '2-0', ok: false, reason: 'schema-mismatch' },
      ended('3-0'),
    );

    const { consumer, apply, log } = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('3-0'));

    expect(world.committed.applied).toEqual(['1-0', '3-0']);
    expect(apply.mock.calls.map(([, entry]) => entry.id)).toEqual([
      '1-0',
      '3-0',
    ]);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      { entryId: '2-0', reason: 'schema-mismatch' },
      'Passed over a call event that cannot be read',
    );
    await consumer.close();
  });

  test('is tried again when its writes fail, and applied once they go through', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    let failures = 2;
    const { consumer, apply, log, sleeps } = start(world, {
      apply: async (tx, entry) => {
        if (entry.id === '1-0' && failures > 0) {
          failures -= 1;
          (tx as unknown as FakeTx).applied.push('half of 1-0');
          throw new Error('a handler failed');
        }
        return recordWrites(tx, entry);
      },
    });

    await vi.waitFor(() => expect(world.committed.cursor).toBe('2-0'));

    // The failed attempts rolled back whole, their half-writes with them.
    expect(world.committed.applied).toEqual(['1-0', '2-0']);
    expect(apply).toHaveBeenCalledTimes(4);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: '1-0',
        channel: 'call:ended',
        attempt: 1,
      }),
      'Failed to apply a call event; trying it again',
    );
    expect(sleeps).toEqual([500, 1000]);
    await consumer.close();
  });

  test('is passed over, logged with its id and channel, once its writes failed every attempt', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    const { consumer, apply, log } = start(world, {
      apply: async (tx, entry) => {
        if (entry.id === '1-0') throw new Error('value too long for column');
        return recordWrites(tx, entry);
      },
    });

    await vi.waitFor(() => expect(world.committed.cursor).toBe('2-0'));

    expect(world.committed.applied).toEqual(['2-0']);
    expect(
      apply.mock.calls.filter(([, entry]) => entry.id === '1-0'),
    ).toHaveLength(MAX_APPLY_ATTEMPTS);
    expect(log.error).toHaveBeenCalledWith(
      { entryId: '1-0', channel: 'call:ended', attempts: MAX_APPLY_ATTEMPTS },
      'Passed over a call event that failed every attempt',
    );
    await consumer.close();
  });

  test('is never passed over when the database fails in the middle of its writes, however often', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    const failures = [
      ...databaseFailuresDuringWrites(),
      ...databaseFailuresDuringWrites(),
    ];
    expect(failures.length).toBeGreaterThan(MAX_APPLY_ATTEMPTS);
    const { consumer, apply, log } = start(world, {
      apply: async (tx, entry) => {
        const failure = entry.id === '1-0' ? failures.shift() : undefined;
        if (failure !== undefined) {
          (tx as unknown as FakeTx).applied.push('half of 1-0');
          throw failure;
        }
        return recordWrites(tx, entry);
      },
    });

    await vi.waitFor(() => expect(world.committed.cursor).toBe('2-0'));

    expect(world.committed.applied).toEqual(['1-0', '2-0']);
    expect(
      apply.mock.calls.filter(([, entry]) => entry.id === '1-0'),
    ).toHaveLength(databaseFailuresDuringWrites().length * 2 + 1);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(
      databaseFailuresDuringWrites().length * 2,
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: '1-0', stage: 'writes' }),
      'The database failed while applying a call event; trying it again',
    );
    await consumer.close();
  });

  test('is never passed over while the database cannot be reached, however long that lasts', async () => {
    const world = createWorld();
    world.append(ended('1-0'));
    const { consumer, apply, log, sleeps } = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('1-0'));

    world.unreachable.remaining = MAX_APPLY_ATTEMPTS * 3;
    world.append(ended('2-0'));
    await vi.waitFor(() => expect(world.committed.cursor).toBe('2-0'));

    expect(world.committed.applied).toEqual(['1-0', '2-0']);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(log.error).not.toHaveBeenCalledWith(
      expect.anything(),
      'Passed over a call event that failed every attempt',
    );
    expect(log.warn).toHaveBeenCalledTimes(MAX_APPLY_ATTEMPTS * 3);
    expect(Math.max(...sleeps)).toBe(30_000);
    await consumer.close();
  });

  test('never logs the payload of an entry', async () => {
    const world = createWorld();
    world.append({
      id: '1-0',
      ok: true,
      channel: 'call:missed',
      event: {
        conversationUuid: 'conv-1',
        from: '+15555550101',
        reason: 'voicemail',
        timestamp,
      },
    });
    const { consumer, log } = start(world, {
      apply: async () => {
        throw new Error('boom');
      },
    });

    await vi.waitFor(() => expect(world.committed.cursor).toBe('1-0'));

    const logged = JSON.stringify([
      log.debug.mock.calls,
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
    ]);
    expect(logged).not.toContain('5555550101');
    await consumer.close();
  });
});

describe('work after a commit', () => {
  test('runs once the entry has committed, never inside its transaction', async () => {
    const world = createWorld();
    world.append(ended('1-0'));
    const seen: Array<{ inTransaction: boolean; cursor: string | null }> = [];
    const { consumer } = start(world, {
      apply: async (tx, entry) => {
        await recordWrites(tx, entry);
        return async () => {
          seen.push({
            inTransaction: world.isTransactionOpen(),
            cursor: world.committed.cursor,
          });
        };
      },
    });

    await vi.waitFor(() => expect(seen).toHaveLength(1));

    expect(seen).toEqual([{ inTransaction: false, cursor: '1-0' }]);
    await consumer.close();
  });

  test('does not hold up the entries after it', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'), ended('3-0'));
    let finishCopy: () => void = () => {};
    const copy: AfterCommit = () =>
      new Promise<void>((resolve) => {
        finishCopy = resolve;
      });
    const { consumer } = start(world, {
      apply: async (tx, entry) => {
        await recordWrites(tx, entry);
        return entry.id === '1-0' ? copy : undefined;
      },
    });

    await vi.waitFor(() => expect(world.committed.cursor).toBe('3-0'));

    finishCopy();
    await consumer.close();
  });

  test('runs one at a time, in the order the entries committed', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    const order: string[] = [];
    let finishFirst: () => void = () => {};
    const { consumer } = start(world, {
      apply: async (tx, entry) => {
        await recordWrites(tx, entry);
        return async () => {
          order.push(`start ${entry.id}`);
          if (entry.id === '1-0') {
            await new Promise<void>((resolve) => {
              finishFirst = resolve;
            });
          }
          order.push(`end ${entry.id}`);
        };
      },
    });

    await vi.waitFor(() => expect(order).toEqual(['start 1-0']));
    finishFirst();
    await vi.waitFor(() => expect(order).toHaveLength(4));

    expect(order).toEqual(['start 1-0', 'end 1-0', 'start 2-0', 'end 2-0']);
    await consumer.close();
  });

  test('logs a failure without stopping the next', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    const ran: string[] = [];
    const { consumer, log } = start(world, {
      apply: async (tx, entry) => {
        await recordWrites(tx, entry);
        return async () => {
          if (entry.id === '1-0') throw new Error('bucket unavailable');
          ran.push(entry.id);
        };
      },
    });

    await vi.waitFor(() => expect(ran).toEqual(['2-0']));

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: '1-0', channel: 'call:ended' }),
      'Work after applying a call event failed',
    );
    await consumer.close();
  });
});

describe('Redis', () => {
  test('a read that fails is logged once per outage and tried again', async () => {
    const world = createWorld();
    world.append(ended('1-0'));
    const reader = world.connect();
    const log = fakeLogger();
    const read = vi
      .fn<(afterId: string) => Promise<readonly EventStreamEntry[]>>()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockImplementation(reader.read);
    const consumer = startCallEventConsumer({
      read,
      stopReading: reader.stopReading,
      db: world.db as unknown as Pick<
        PrismaClient,
        '$transaction' | 'callEventCursor'
      >,
      apply: recordWrites,
      log,
      sleep: async () => {},
    });

    await vi.waitFor(() => expect(world.committed.cursor).toBe('1-0'));

    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Could not read the call event stream; trying again',
    );
    expect(log.info).toHaveBeenCalledWith(
      'Reading the call event stream again',
    );
    await consumer.close();
  });
});

describe('close', () => {
  test('returns promptly from a read that is waiting for entries', async () => {
    const world = createWorld();
    const { consumer, reader } = start(world);
    await vi.waitFor(() => expect(reader.reads).toEqual(['0-0']));

    await consumer.close();

    expect(reader.stopReading).toHaveBeenCalledTimes(1);
  });

  test('lets the entry being applied commit before it returns', async () => {
    const world = createWorld();
    world.append(ended('1-0'), ended('2-0'));
    let release: () => void = () => {};
    const { consumer, apply } = start(world, {
      apply: async (tx, entry) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return recordWrites(tx, entry);
      },
    });
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));

    const closed = consumer.close();
    release();
    await closed;

    expect(world.committed.cursor).toBe('1-0');
    expect(world.committed.applied).toEqual(['1-0']);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('never throws on start when the database is down, and starts once it is back', async () => {
    const world = createWorld();
    world.db.callEventCursor.createMany.mockRejectedValueOnce(
      databaseUnreachable(),
    );
    world.append(ended('1-0'));

    const { consumer, log } = start(world);
    await vi.waitFor(() => expect(world.committed.cursor).toBe('1-0'));

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Could not read the call event cursor; trying again',
    );
    await consumer.close();
  });
});

describe('sleep', () => {
  test('wakes as soon as it is aborted', async () => {
    const stop = new AbortController();
    const slept = sleep(60_000, stop.signal);

    stop.abort();

    await expect(slept).resolves.toBeUndefined();
  });

  test('does not wait at all once aborted', async () => {
    const stop = new AbortController();
    stop.abort();

    await expect(sleep(60_000, stop.signal)).resolves.toBeUndefined();
  });
});
