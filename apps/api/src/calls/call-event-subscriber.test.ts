import { Readable } from 'node:stream';
import type { Prisma, PrismaClient } from '@repo/db';
import { CALL_EVENT_STREAM, CHANNELS, type ChannelInput } from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { InMemoryMediaStore } from '../media-store/index.js';
import { CallEventSubscriberService } from './call-event-subscriber.js';
import { CallRecordingService } from './recording.service.js';

const timestamp = '2026-03-20T10:00:00.000Z';
const at = new Date(timestamp);
const from = '+15555550101';
const to = '+15555550102';
const transcript = 'Please call me back about my order.';

const storedCall = {
  id: 'call-1',
  callerLegUuid: 'caller-leg',
  agentLegUuid: 'agent-leg',
  externalLegUuid: null,
};

const credentials = {
  accountSid: 'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  authToken: 'not-a-real-twilio-token',
};
const recordingSid = 'REbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const recordingUrl = `https://api.twilio.com/2010-04-01/Accounts/${credentials.accountSid}/Recordings/${recordingSid}`;
const recordingKey = `recordings/conv-1/${recordingSid}.mp3`;
const audioBytes = Buffer.from('fictional mp3 bytes');
const MEBIBYTE = 1024 * 1024;
const basicAuth = `Basic ${Buffer.from(`${credentials.accountSid}:${credentials.authToken}`).toString('base64')}`;

/** Settles the way `fetch` does once its signal is aborted. */
function abortedBy(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
}

/**
 * The recording as Twilio serves it: an MP3 whose length it declares, as
 * a stored file's is. `headers` replaces that whole set.
 */
function audio(
  body: ConstructorParameters<typeof Response>[0] = audioBytes,
  headers: Record<string, string> = {
    'content-type': 'audio/mpeg',
    'content-length': String(audioBytes.byteLength),
  },
) {
  return new Response(body, { status: 200, headers });
}

/**
 * The call event stream as Redis keeps it, and the reading connections the
 * subscriber opens on it. A read answers in ioredis's reply shape with the
 * entries after the id it is given, and waits for one when there are none,
 * until its connection is dropped.
 */
function fakeStream() {
  const entries: Array<[id: string, fields: string[]]> = [];
  const waiters = new Set<() => void>();

  const append = (channel: string, payload: unknown): string => {
    const id = `${1774000000000 + entries.length + 1}-0`;
    entries.push([
      id,
      ['channel', channel, 'payload', JSON.stringify(payload)],
    ]);
    for (const wake of waiters) wake();
    return id;
  };

  const connect = () => {
    let closed = false;
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    return {
      /** What ioredis tells the connection's listeners. */
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of listeners.get(event) ?? []) listener(...args);
      },
      xread: vi.fn(async (...args: Array<string | number>) => {
        const afterId = String(args.at(-1));
        for (;;) {
          if (closed) throw new Error('Connection is closed.');
          const start = entries.findIndex(([id]) => id === afterId) + 1;
          const batch = entries.slice(start, start + 100);
          if (batch.length > 0) return [[CALL_EVENT_STREAM.KEY, batch]];
          await new Promise<void>((resolve) => {
            const wake = () => {
              waiters.delete(wake);
              resolve();
            };
            waiters.add(wake);
          });
        }
      }),
      disconnect: vi.fn(() => {
        closed = true;
        for (const wake of waiters) wake();
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      }),
    };
  };

  return { append, connect };
}

function createHarness() {
  const stream = fakeStream();
  const readers: Array<ReturnType<typeof stream.connect>> = [];
  const duplicate = vi.fn((_options: object) => {
    const reader = stream.connect();
    readers.push(reader);
    return reader;
  });
  const redis = { duplicate } as unknown as Redis;

  /** The cursor row, and whether an entry's transaction is open. */
  const cursor = { lastEntryId: null as string | null };
  let inTransaction = false;

  /**
   * `call_participants` as Postgres keeps it: a row whose (call, leg) is
   * already there is skipped, and one with no leg never matches another.
   */
  const participants: Array<Prisma.CallParticipantCreateManyInput> = [];

  const db = {
    // One transaction per entry. Only the cursor is rolled back on a throw:
    // the tests that throw do so before any other write.
    $transaction: vi.fn(
      async <T>(
        work: (tx: unknown) => Promise<T>,
        _options: { maxWait: number; timeout: number },
      ): Promise<T> => {
        const before = cursor.lastEntryId;
        inTransaction = true;
        try {
          return await work(db);
        } catch (error) {
          cursor.lastEntryId = before;
          throw error;
        } finally {
          inTransaction = false;
        }
      },
    ),
    callEventCursor: {
      createMany: vi.fn(
        async (args: { data: Array<{ lastEntryId: string }> }) => {
          const row = args.data[0];
          if (cursor.lastEntryId !== null || !row) return { count: 0 };
          cursor.lastEntryId = row.lastEntryId;
          return { count: 1 };
        },
      ),
      findUnique: vi.fn(async () =>
        cursor.lastEntryId === null
          ? null
          : { lastEntryId: cursor.lastEntryId },
      ),
      updateMany: vi.fn(
        async (args: {
          where: { lastEntryId: string };
          data: { lastEntryId: string };
        }) => {
          if (cursor.lastEntryId !== args.where.lastEntryId) {
            return { count: 0 };
          }
          cursor.lastEntryId = args.data.lastEntryId;
          return { count: 1 };
        },
      ),
    },
    call: {
      upsert: vi.fn(async (_args: Prisma.CallUpsertArgs) => ({ id: 'call-1' })),
      update: vi.fn(async (_args: Prisma.CallUpdateArgs) => ({ id: 'call-1' })),
      updateMany: vi.fn(async (_args: Prisma.CallUpdateManyArgs) => ({
        count: 1,
      })),
      findUnique: vi.fn(
        async (_args: Prisma.CallFindUniqueArgs): Promise<unknown> =>
          storedCall,
      ),
    },
    callEvent: {
      create: vi.fn(async (_args: Prisma.CallEventCreateArgs) => ({
        id: 'event-1',
      })),
    },
    callParticipant: {
      createMany: vi.fn(
        async (args: {
          data: Prisma.CallParticipantCreateManyInput[];
          skipDuplicates: boolean;
        }) => {
          let count = 0;
          for (const row of args.data) {
            const taken = participants.some(
              (other) =>
                row.legUuid != null &&
                other.callId === row.callId &&
                other.legUuid === row.legUuid,
            );
            if (taken && !args.skipDuplicates) {
              throw new Error(
                'Unique constraint failed on (call_id, leg_uuid)',
              );
            }
            if (taken) continue;
            participants.push(row);
            count += 1;
          }
          return { count };
        },
      ),
      findFirst: vi.fn(
        async (args: {
          where: { callId: string; userId: string; joinedAs: string };
        }) => {
          const row = participants.find(
            (other) =>
              other.callId === args.where.callId &&
              other.userId === args.where.userId &&
              other.joinedAs === args.where.joinedAs,
          );
          return row
            ? { id: `participant-${participants.indexOf(row)}` }
            : null;
        },
      ),
    },
    // Every user exists but the one a test names as gone.
    user: {
      findUnique: vi.fn(async (args: { where: { id: string } }) =>
        args.where.id === 'user-gone' ? null : { id: args.where.id },
      ),
    },
    callRecording: {
      // The row as Twilio announced it: no copy yet, still at Twilio.
      upsert: vi.fn(
        async (args: {
          where: { recordingSid: string };
          create: { context: string; providerUrl: string };
        }) => ({
          id: 'recording-1',
          context: args.create.context,
          recordingSid: args.where.recordingSid,
          providerUrl: args.create.providerUrl,
          objectKey: null,
          providerDeletedAt: null,
          deletedAt: null,
          deletionReason: null,
        }),
      ),
      update: vi.fn(async () => ({ id: 'recording-1' })),
      // The claim the copy takes before it fetches; taken unless a test says
      // otherwise.
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };

  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const mediaStore = new InMemoryMediaStore();
  /** Twilio as the copy sees it: the MP3 on a GET, 204 on a DELETE. */
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) =>
    init?.method === 'DELETE' ? new Response(null, { status: 204 }) : audio(),
  );
  vi.stubGlobal('fetch', fetchMock);

  /** An API instance on this stream and this database. */
  const makeService = () =>
    new CallEventSubscriberService(
      redis,
      db as unknown as PrismaClient,
      logger as unknown as FastifyBaseLogger,
      new CallRecordingService(
        db as unknown as PrismaClient,
        mediaStore,
        credentials,
        logger,
      ),
    );
  const service = makeService();

  /** Waits until the entry is applied, and the work after its commit has run. */
  const settled = async (id: string) => {
    await vi.waitFor(
      () => {
        if (cursor.lastEntryId !== id) {
          throw new Error(`entry ${id} is not applied yet`);
        }
      },
      { timeout: 5_000, interval: 1 },
    );
    // The copy after a commit runs off the loop; let its (already resolved)
    // awaits settle.
    for (let i = 0; i < 25; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  /** The controller appends an event; resolves once the API has applied it. */
  const emit = async (channel: string, payload: unknown) => {
    await settled(stream.append(channel, payload));
  };

  return {
    service,
    makeService,
    db,
    redis,
    logger,
    mediaStore,
    fetchMock,
    stream,
    readers,
    duplicate,
    cursor,
    /**
     * Who was on the call, as stored: how they joined, who (the user, or the
     * number of a row that has none), on which leg, when.
     */
    participants: () =>
      participants.map(
        (row) =>
          `${row.joinedAs} ${row.userId ?? row.phoneNumber} ${row.legUuid ?? '-'} ${
            row.joinedAt instanceof Date
              ? row.joinedAt.toISOString()
              : row.joinedAt
          }`,
      ),
    inTransaction: () => inTransaction,
    settled,
    emit,
  };
}

/**
 * The one `calls` row the events are about, written as Postgres would write
 * it: each write lands whole, and a conditional one only where its condition
 * holds. It knows the plain values and the two conditions the subscriber
 * writes with, `status: { not }` and `status: <value>`, and nothing else of
 * Prisma.
 */
function storeOneCall(db: ReturnType<typeof createHarness>['db']) {
  let row: Record<string, unknown> | null = null;
  const holds = (where: Prisma.CallWhereInput) => {
    if (where.status === undefined || where.status === null) return true;
    if (typeof where.status === 'string') return row?.status === where.status;
    return row?.status !== where.status.not;
  };
  // As Prisma does, a field given as undefined is left as it is.
  const write = (data: object) => {
    row = {
      ...row,
      ...Object.fromEntries(
        Object.entries(data).filter(([, value]) => value !== undefined),
      ),
    };
  };

  db.call.findUnique.mockImplementation(async () =>
    row ? { ...storedCall, ...row } : null,
  );
  db.call.upsert.mockImplementation(async ({ create, update }) => {
    write(row ? update : { id: 'call-1', ...create });
    return { id: 'call-1' };
  });
  db.call.update.mockImplementation(async ({ data }) => {
    write(data);
    return { id: 'call-1' };
  });
  db.call.updateMany.mockImplementation(async ({ where, data }) => {
    if (!row || !holds(where ?? {})) return { count: 0 };
    write(data);
    return { count: 1 };
  });

  return () => row;
}

describe('CallEventSubscriberService', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(async () => {
    harness = createHarness();
    await harness.service.start();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.service.close();
  });

  test('reads the call event stream on a connection of its own, which holds a read through an outage', async () => {
    await harness.emit(CHANNELS.CALL_INCOMING, {
      conversationUuid: 'conv-1',
      from,
      to,
      timestamp,
    } satisfies ChannelInput<'call:incoming'>);

    expect(harness.duplicate).toHaveBeenCalledExactlyOnceWith({
      maxRetriesPerRequest: null,
    });
    expect(harness.readers[0]?.xread).toHaveBeenCalledWith(
      'COUNT',
      100,
      'BLOCK',
      5000,
      'STREAMS',
      'telephony:call-events',
      '0-0',
    );
  });

  test('records an incoming call and its ringing timeline entry', async () => {
    const event: ChannelInput<'call:incoming'> = {
      conversationUuid: 'conv-1',
      from,
      to,
      callerLegUuid: 'caller-leg',
      departmentId: 'dept-1',
      timestamp,
    };

    await harness.emit(CHANNELS.CALL_INCOMING, event);

    expect(harness.db.call.upsert).toHaveBeenCalledWith({
      where: { conversationUuid: 'conv-1' },
      create: {
        conversationUuid: 'conv-1',
        callerLegUuid: 'caller-leg',
        agentLegUuid: undefined,
        from,
        to,
        direction: 'inbound',
        status: 'ringing',
        departmentId: 'dept-1',
        userId: null,
        createdAt: at,
      },
      update: {
        callerLegUuid: 'caller-leg',
        agentLegUuid: undefined,
        from,
        to,
        direction: 'inbound',
        departmentId: 'dept-1',
        userId: null,
      },
    });
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        callId: 'call-1',
        eventType: 'CALL_RINGING',
        actorType: 'CALLER',
        actorId: from,
      }),
    });
  });

  test('records an outbound dial on the line it left from, for the agent and the department of the line', async () => {
    const line = '+15555550102';
    const customer = '+15555550199';
    const event: ChannelInput<'call:incoming'> = {
      conversationUuid: 'conv-2',
      from: line,
      to: customer,
      direction: 'outbound',
      agentLegUuid: 'agent-leg',
      departmentId: 'dept-1',
      userId: 'user-1',
      timestamp,
    };

    await harness.emit(CHANNELS.CALL_INCOMING, event);

    // `from` is what the line filter and the thread match on; the agent is
    // the user of the record and the actor of the timeline entry.
    expect(harness.db.call.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          from: line,
          to: customer,
          direction: 'outbound',
          departmentId: 'dept-1',
          userId: 'user-1',
        }),
      }),
    );
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'DIAL_INITIATED',
        actorType: 'AGENT',
        actorId: 'user-1',
      }),
    });
  });

  test('marks an answered call in progress', async () => {
    const event: ChannelInput<'call:started'> = {
      conversationUuid: 'conv-1',
      from,
      to,
      userId: 'user-1',
      direction: 'inbound',
      agentLegUuid: 'agent-leg',
      timestamp,
    };

    await harness.emit(CHANNELS.CALL_STARTED, event);

    expect(harness.db.call.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationUuid: 'conv-1' },
        create: expect.objectContaining({ status: 'in-progress' }),
        update: {
          userId: 'user-1',
          departmentId: undefined,
          agentLegUuid: 'agent-leg',
          externalLegUuid: undefined,
        },
      }),
    );
    expect(harness.db.call.updateMany).toHaveBeenCalledWith({
      where: { id: 'call-1', status: 'ringing' },
      data: { status: 'in-progress' },
    });
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        callId: 'call-1',
        eventType: 'CALL_ANSWERED',
        actorType: 'AGENT',
        actorId: 'user-1',
      }),
    });
  });

  test('marks a call answered at the number it was forwarded to in progress, naming no agent', async () => {
    await harness.emit(CHANNELS.CALL_STARTED, {
      conversationUuid: 'conv-1',
      from,
      to,
      departmentId: 'dept-1',
      direction: 'inbound',
      externalLegUuid: 'forward-leg',
      timestamp,
    } satisfies ChannelInput<'call:started'>);

    const upsert = harness.db.call.upsert.mock.calls[0]?.[0];
    expect(upsert?.create.userId).toBeUndefined();
    expect(upsert?.update.userId).toBeUndefined();
    expect(upsert?.update.externalLegUuid).toBe('forward-leg');
    expect(harness.db.call.updateMany).toHaveBeenCalledWith({
      where: { id: 'call-1', status: 'ringing' },
      data: { status: 'in-progress' },
    });
    expect(harness.db.callEvent.create).toHaveBeenCalledExactlyOnceWith({
      data: {
        callId: 'call-1',
        timestamp: at,
        eventType: 'CALL_ANSWERED',
        actorType: 'PROVIDER',
        actorId: undefined,
        description: 'Call answered at the number it was forwarded to',
        metadata: {
          direction: 'inbound',
          agentLegUuid: undefined,
          externalLegUuid: 'forward-leg',
        },
      },
    });
    expect(harness.participants()).toEqual([]);
  });

  test('closes a call with its final status and keeps known legs', async () => {
    const event: ChannelInput<'call:ended'> = {
      conversationUuid: 'conv-1',
      duration: 42,
      status: 'busy',
      timestamp,
    };

    const writtenInTransaction: boolean[] = [];
    harness.db.call.update.mockImplementation(async () => {
      writtenInTransaction.push(harness.inTransaction());
      return { id: 'call-1' };
    });
    harness.db.call.updateMany.mockImplementation(async () => {
      writtenInTransaction.push(harness.inTransaction());
      return { count: 1 };
    });

    await harness.emit(CHANNELS.CALL_ENDED, event);

    expect(harness.db.call.update).toHaveBeenCalledWith({
      where: { id: 'call-1' },
      data: {
        duration: 42,
        callerLegUuid: 'caller-leg',
        agentLegUuid: 'agent-leg',
        externalLegUuid: null,
      },
    });
    expect(harness.db.call.updateMany).toHaveBeenCalledWith({
      where: { id: 'call-1', status: { not: 'missed' } },
      data: { status: 'busy' },
    });
    // Both or neither: a call left with a duration but no end status would
    // show as still going. Both are written in the entry's one transaction.
    expect(writtenInTransaction).toEqual([true, true]);
    expect(harness.db.$transaction).toHaveBeenCalledTimes(1);
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'CALL_BUSY',
        actorType: 'PROVIDER',
      }),
    });
  });

  test('skips an ended event for an unknown call', async () => {
    harness.db.call.findUnique.mockResolvedValue(null);

    await harness.emit(CHANNELS.CALL_ENDED, {
      conversationUuid: 'conv-unknown',
      duration: 1,
      status: 'completed',
      timestamp,
    } satisfies ChannelInput<'call:ended'>);

    expect(harness.db.call.update).not.toHaveBeenCalled();
    expect(harness.db.callEvent.create).not.toHaveBeenCalled();
    expect(harness.logger.warn).toHaveBeenCalledWith(
      { conversationUuid: 'conv-unknown' },
      'No call record for event',
    );
  });

  test('records a missed call', async () => {
    await harness.emit(CHANNELS.CALL_MISSED, {
      conversationUuid: 'conv-3',
      from,
      departmentId: 'dept-1',
      timestamp,
    } satisfies ChannelInput<'call:missed'>);

    expect(harness.db.call.upsert).toHaveBeenCalledWith({
      where: { conversationUuid: 'conv-3' },
      create: {
        conversationUuid: 'conv-3',
        from,
        to: '',
        direction: 'inbound',
        status: 'missed',
        departmentId: 'dept-1',
        userId: null,
        createdAt: at,
      },
      update: { status: 'missed' },
    });
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'CALL_NO_ANSWER',
        actorType: 'SYSTEM',
        description: 'Call missed: no agent answered',
        metadata: expect.objectContaining({ reason: 'voicemail' }),
      }),
    });
  });

  test('says on the timeline when the caller hung up before anyone answered', async () => {
    await harness.emit(CHANNELS.CALL_MISSED, {
      conversationUuid: 'conv-3',
      from,
      to,
      departmentId: 'dept-1',
      reason: 'caller-hung-up',
      timestamp,
    } satisfies ChannelInput<'call:missed'>);

    expect(harness.db.call.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { status: 'missed' } }),
    );
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'CALL_NO_ANSWER',
        actorType: 'CALLER',
        actorId: from,
        description: 'Call missed: the caller hung up before anyone answered',
        metadata: expect.objectContaining({ reason: 'caller-hung-up' }),
      }),
    });
  });

  describe('a call nobody answered', () => {
    const incoming = {
      conversationUuid: 'conv-1',
      from,
      to,
      callerLegUuid: 'caller-leg',
      departmentId: 'dept-1',
      timestamp,
    } satisfies ChannelInput<'call:incoming'>;
    const gaveUp = {
      conversationUuid: 'conv-1',
      from,
      to,
      departmentId: 'dept-1',
      reason: 'caller-hung-up',
      timestamp,
    } satisfies ChannelInput<'call:missed'>;
    const sentToVoicemail = { ...gaveUp, reason: 'voicemail' } as const;
    // Twilio's word for the caller's leg, which the controller answered to
    // hold it in the conference: all of it was ringing.
    const callerLegCompleted = {
      conversationUuid: 'conv-1',
      duration: 32,
      status: 'completed',
      callerLegUuid: 'caller-leg',
      timestamp,
    } satisfies ChannelInput<'call:ended'>;

    async function stored(events: Array<[string, unknown]>) {
      const row = storeOneCall(harness.db);
      await harness.emit(CHANNELS.CALL_INCOMING, incoming);
      for (const [channel, payload] of events) {
        await harness.emit(channel, payload);
      }
      return row();
    }

    const voicemailLeft = { ...callerLegCompleted, duration: 0 };

    test.each([
      { first: 'the missed report', events: [gaveUp, callerLegCompleted] },
      { first: 'the end', events: [callerLegCompleted, gaveUp] },
    ])(
      'is missed when the caller hangs up while it rings, $first first',
      async ({ events }) => {
        await expect(
          stored(
            events.map((event) => [
              'reason' in event ? CHANNELS.CALL_MISSED : CHANNELS.CALL_ENDED,
              event,
            ]),
          ),
        ).resolves.toMatchObject({ status: 'missed', duration: 32 });
      },
    );

    test.each([
      { first: 'the missed report', events: [sentToVoicemail, voicemailLeft] },
      { first: 'the end', events: [voicemailLeft, sentToVoicemail] },
    ])('stays missed after a voicemail, $first first', async ({ events }) => {
      await expect(
        stored(
          events.map((event) => [
            'reason' in event ? CHANNELS.CALL_MISSED : CHANNELS.CALL_ENDED,
            event,
          ]),
        ),
      ).resolves.toMatchObject({ status: 'missed', duration: 0 });
    });

    test('stays missed however often either report is delivered', async () => {
      await expect(
        stored([
          [CHANNELS.CALL_ENDED, callerLegCompleted],
          [CHANNELS.CALL_MISSED, gaveUp],
          [CHANNELS.CALL_ENDED, callerLegCompleted],
          [CHANNELS.CALL_MISSED, gaveUp],
          [CHANNELS.CALL_ENDED, callerLegCompleted],
        ]),
      ).resolves.toMatchObject({ status: 'missed' });
    });

    test('an answered call ends with the status Twilio reports', async () => {
      await expect(
        stored([
          [
            CHANNELS.CALL_STARTED,
            {
              conversationUuid: 'conv-1',
              from,
              to,
              userId: 'user-1',
              direction: 'inbound',
              agentLegUuid: 'agent-leg',
              timestamp,
            } satisfies ChannelInput<'call:started'>,
          ],
          [CHANNELS.CALL_ENDED, { ...callerLegCompleted, duration: 95 }],
        ]),
      ).resolves.toMatchObject({ status: 'completed', duration: 95 });
    });

    test('a start appended after the end does not reopen the call', async () => {
      await expect(
        stored([
          [CHANNELS.CALL_ENDED, { ...callerLegCompleted, duration: 95 }],
          [
            CHANNELS.CALL_STARTED,
            {
              conversationUuid: 'conv-1',
              from,
              to,
              userId: 'user-1',
              direction: 'inbound',
              agentLegUuid: 'agent-leg',
              timestamp,
            } satisfies ChannelInput<'call:started'>,
          ],
        ]),
      ).resolves.toMatchObject({
        status: 'completed',
        duration: 95,
        userId: 'user-1',
        agentLegUuid: 'agent-leg',
      });
    });

    const answeredWhereForwarded = {
      conversationUuid: 'conv-1',
      from,
      to,
      departmentId: 'dept-1',
      direction: 'inbound',
      externalLegUuid: 'forward-leg',
      timestamp,
    } satisfies ChannelInput<'call:started'>;
    const forwardEnded = {
      ...callerLegCompleted,
      duration: 61,
      externalLegUuid: 'forward-leg',
    };

    test('a call answered at the number it was forwarded to is in progress', async () => {
      await expect(
        stored([[CHANNELS.CALL_STARTED, answeredWhereForwarded]]),
      ).resolves.toMatchObject({
        status: 'in-progress',
        externalLegUuid: 'forward-leg',
      });
    });

    test('a call answered at the number it was forwarded to ends with the status Twilio reports', async () => {
      await expect(
        stored([
          [CHANNELS.CALL_STARTED, answeredWhereForwarded],
          [CHANNELS.CALL_ENDED, forwardEnded],
        ]),
      ).resolves.toMatchObject({ status: 'completed', duration: 61 });
    });

    test('an answer at the number it was forwarded to appended after the end does not reopen the call', async () => {
      await expect(
        stored([
          [CHANNELS.CALL_ENDED, forwardEnded],
          [CHANNELS.CALL_STARTED, answeredWhereForwarded],
        ]),
      ).resolves.toMatchObject({
        status: 'completed',
        duration: 61,
        externalLegUuid: 'forward-leg',
      });
    });

    test('a start appended after the missed report leaves it missed', async () => {
      await expect(
        stored([
          [CHANNELS.CALL_MISSED, gaveUp],
          [
            CHANNELS.CALL_STARTED,
            {
              conversationUuid: 'conv-1',
              from,
              to,
              userId: 'user-1',
              direction: 'inbound',
              timestamp,
            } satisfies ChannelInput<'call:started'>,
          ],
        ]),
      ).resolves.toMatchObject({ status: 'missed' });
    });
  });

  test('a transfer moves the call to the teammate’s leg and keeps the agent it was stored under', async () => {
    await harness.emit(CHANNELS.CALL_TRANSFERRED, {
      conversationUuid: 'conv-1',
      fromUserId: 'user-1',
      toUserId: 'user-2',
      agentLegUuid: 'teammate-leg',
      timestamp,
    } satisfies ChannelInput<'call:transferred'>);

    expect(harness.db.call.update).toHaveBeenCalledWith({
      where: { id: 'call-1' },
      data: { agentLegUuid: 'teammate-leg' },
    });
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: {
        callId: 'call-1',
        timestamp: at,
        eventType: 'CALL_TRANSFERRED',
        actorType: 'AGENT',
        actorId: 'user-1',
        description: 'Call transferred to another agent',
        metadata: {
          fromUserId: 'user-1',
          toUserId: 'user-2',
          agentLegUuid: 'teammate-leg',
        },
      },
    });
  });

  test('a transfer that names no leg keeps the one the call had', async () => {
    await harness.emit(CHANNELS.CALL_TRANSFERRED, {
      conversationUuid: 'conv-1',
      fromUserId: 'user-1',
      toUserId: 'user-2',
      timestamp,
    } satisfies ChannelInput<'call:transferred'>);

    expect(harness.db.call.update).toHaveBeenCalledWith({
      where: { id: 'call-1' },
      data: { agentLegUuid: 'agent-leg' },
    });
    expect(harness.participants()).toEqual([
      `TRANSFERRED user-2 - ${timestamp}`,
    ]);
  });

  test('drops a transfer for a call it has no record of', async () => {
    harness.db.call.findUnique.mockResolvedValue(null);

    await harness.emit(CHANNELS.CALL_TRANSFERRED, {
      conversationUuid: 'conv-9',
      fromUserId: 'user-1',
      toUserId: 'user-2',
      agentLegUuid: 'teammate-leg',
      timestamp,
    } satisfies ChannelInput<'call:transferred'>);

    expect(harness.participants()).toEqual([]);
    expect(harness.db.call.update).not.toHaveBeenCalled();
  });

  describe('the agents on a call', () => {
    const ringing = '2026-03-20T10:00:00.000Z';
    const answered = '2026-03-20T10:00:07.000Z';
    const toJordan = '2026-03-20T10:02:31.000Z';
    const toSam = '2026-03-20T10:04:12.000Z';
    const backToAlex = '2026-03-20T10:05:55.000Z';
    const hungUp = '2026-03-20T10:06:40.000Z';

    /** A call on a line Alex owns, answered by Alex. */
    const incoming = {
      conversationUuid: 'conv-1',
      from,
      to,
      callerLegUuid: 'caller-leg',
      userId: 'user-alex',
      timestamp: ringing,
    } satisfies ChannelInput<'call:incoming'>;
    const alexAnswers = {
      conversationUuid: 'conv-1',
      from,
      to,
      userId: 'user-alex',
      direction: 'inbound',
      agentLegUuid: 'alex-leg',
      timestamp: answered,
    } satisfies ChannelInput<'call:started'>;
    const transfer = (
      fromUserId: string,
      toUserId: string,
      agentLegUuid: string,
      when: string,
    ) =>
      ({
        conversationUuid: 'conv-1',
        fromUserId,
        toUserId,
        agentLegUuid,
        timestamp: when,
      }) satisfies ChannelInput<'call:transferred'>;
    const ended = {
      conversationUuid: 'conv-1',
      duration: 393,
      status: 'completed',
      timestamp: hungUp,
    } satisfies ChannelInput<'call:ended'>;

    async function stored(events: Array<[string, unknown]>) {
      const row = storeOneCall(harness.db);
      for (const [channel, payload] of events) {
        await harness.emit(channel, payload);
      }
      return row();
    }

    describe("sent to a teammate's voicemail", () => {
      const toVoicemail = '2026-03-20T10:03:18.000Z';
      const sentToJordan = (toUserId = 'user-jordan') =>
        ({
          conversationUuid: 'conv-1',
          fromUserId: 'user-alex',
          toUserId,
          legUuid: 'caller-leg',
          timestamp: toVoicemail,
        }) satisfies ChannelInput<'call:sent-to-voicemail'>;

      test('names Jordan on the call with no leg, keeps Alex as its agent, and the call is not missed', async () => {
        const call = await stored([
          [CHANNELS.CALL_INCOMING, incoming],
          [CHANNELS.CALL_STARTED, alexAnswers],
          [CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan()],
          [CHANNELS.CALL_ENDED, ended],
        ]);

        expect(call).toMatchObject({
          userId: 'user-alex',
          agentLegUuid: 'alex-leg',
          status: 'completed',
        });
        expect(harness.participants()).toEqual([
          `ANSWERED user-alex alex-leg ${answered}`,
          `VOICEMAIL user-jordan - ${toVoicemail}`,
        ]);
      });

      test('an event delivered twice names Jordan once', async () => {
        await stored([
          [CHANNELS.CALL_INCOMING, incoming],
          [CHANNELS.CALL_STARTED, alexAnswers],
          [CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan()],
          [CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan()],
        ]);

        expect(harness.participants()).toEqual([
          `ANSWERED user-alex alex-leg ${answered}`,
          `VOICEMAIL user-jordan - ${toVoicemail}`,
        ]);
      });

      test('looks for an earlier row by the teammate and the way they joined, since it has no leg', async () => {
        await stored([
          [CHANNELS.CALL_INCOMING, incoming],
          [CHANNELS.CALL_STARTED, alexAnswers],
          [CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan()],
        ]);

        expect(harness.db.callParticipant.findFirst).toHaveBeenCalledWith({
          where: {
            callId: 'call-1',
            userId: 'user-jordan',
            joinedAs: 'VOICEMAIL',
          },
          select: { id: true },
        });
      });

      test('puts it on the timeline as Alex sending the call there', async () => {
        await stored([
          [CHANNELS.CALL_INCOMING, incoming],
          [CHANNELS.CALL_STARTED, alexAnswers],
          [CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan()],
        ]);

        expect(harness.db.callEvent.create).toHaveBeenLastCalledWith({
          data: {
            callId: 'call-1',
            timestamp: new Date(toVoicemail),
            eventType: 'VOICEMAIL_STARTED',
            actorType: 'AGENT',
            actorId: 'user-alex',
            description: "Call sent to another agent's voicemail",
            metadata: {
              fromUserId: 'user-alex',
              toUserId: 'user-jordan',
              legUuid: 'caller-leg',
            },
          },
        });
      });

      test('a teammate who does not exist is named nowhere, and the stream goes on', async () => {
        await stored([
          [CHANNELS.CALL_INCOMING, incoming],
          [CHANNELS.CALL_STARTED, alexAnswers],
          [CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan('user-gone')],
          [CHANNELS.CALL_ENDED, ended],
        ]);

        expect(harness.participants()).toEqual([
          `ANSWERED user-alex alex-leg ${answered}`,
        ]);
        expect(harness.logger.warn).toHaveBeenCalledWith(
          { conversationUuid: 'conv-1' },
          'A call was sent to the voicemail of a user who does not exist; nobody is named on it',
        );
      });

      test('for a call it has no record of, it writes nothing', async () => {
        harness.db.call.findUnique.mockResolvedValue(null);

        await harness.emit(CHANNELS.CALL_SENT_TO_VOICEMAIL, sentToJordan());

        expect(harness.participants()).toEqual([]);
        expect(harness.db.callEvent.create).not.toHaveBeenCalled();
      });
    });

    test('a call transferred from Alex to Jordan keeps Alex as its agent and names both, in order', async () => {
      const call = await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
        [CHANNELS.CALL_ENDED, ended],
      ]);

      expect(call).toMatchObject({
        userId: 'user-alex',
        agentLegUuid: 'jordan-leg',
        status: 'completed',
      });
      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `TRANSFERRED user-jordan jordan-leg ${toJordan}`,
      ]);
    });

    test('a call transferred twice names all three agents', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-jordan', 'user-sam', 'sam-leg', toSam),
        ],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `TRANSFERRED user-jordan jordan-leg ${toJordan}`,
        `TRANSFERRED user-sam sam-leg ${toSam}`,
      ]);
    });

    test('a call handed back to the agent who answered it is three rows', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-jordan', 'user-alex', 'alex-leg-2', backToAlex),
        ],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `TRANSFERRED user-jordan jordan-leg ${toJordan}`,
        `TRANSFERRED user-alex alex-leg-2 ${backToAlex}`,
      ]);
    });

    test('a transfer appended after the end of the call still names the teammate', async () => {
      const call = await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_ENDED, ended],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
      ]);

      expect(call).toMatchObject({ userId: 'user-alex', status: 'completed' });
      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `TRANSFERRED user-jordan jordan-leg ${toJordan}`,
      ]);
    });

    const addedAt = '2026-03-20T10:03:05.000Z';
    const jordanAdded = {
      conversationUuid: 'conv-1',
      addedBy: 'user-alex',
      legUuid: 'jordan-leg',
      party: { kind: 'teammate', userId: 'user-jordan' },
      timestamp: addedAt,
    } satisfies ChannelInput<'call:party-added'>;

    test('a teammate added to the call is named beside the agent, who keeps the call and its leg', async () => {
      const call = await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
        [CHANNELS.CALL_ENDED, ended],
      ]);

      expect(call).toMatchObject({
        userId: 'user-alex',
        agentLegUuid: 'alex-leg',
        status: 'completed',
      });
      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED user-jordan jordan-leg ${addedAt}`,
      ]);
      expect(harness.db.callEvent.create).toHaveBeenCalledWith({
        data: {
          callId: 'call-1',
          timestamp: new Date(addedAt),
          eventType: 'DIAL_ANSWERED',
          actorType: 'AGENT',
          actorId: 'user-alex',
          description: 'Another agent joined the call',
          metadata: {
            addedBy: 'user-alex',
            legUuid: 'jordan-leg',
            kind: 'teammate',
            userId: 'user-jordan',
          },
        },
      });
    });

    test('an add appended after the end of the call still names the teammate', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_ENDED, ended],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED user-jordan jordan-leg ${addedAt}`,
      ]);
    });

    test('an add appended twice names the teammate once', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED user-jordan jordan-leg ${addedAt}`,
      ]);
    });

    const numberAdded = {
      ...jordanAdded,
      legUuid: 'number-leg',
      party: { kind: 'number', phoneNumber: '+15555550103' },
    } satisfies ChannelInput<'call:party-added'>;

    test('an outside number added to the call is named on it by its number, with no user, and is on its timeline', async () => {
      const call = await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, numberAdded],
      ]);

      expect(call).toMatchObject({
        userId: 'user-alex',
        agentLegUuid: 'alex-leg',
      });
      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED +15555550103 number-leg ${addedAt}`,
      ]);
      expect(harness.db.callParticipant.createMany).toHaveBeenLastCalledWith({
        data: [
          {
            callId: 'call-1',
            userId: null,
            phoneNumber: '+15555550103',
            legUuid: 'number-leg',
            joinedAs: 'ADDED',
            joinedAt: new Date(addedAt),
          },
        ],
        skipDuplicates: true,
      });
      expect(harness.db.callEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventType: 'DIAL_ANSWERED',
          actorId: 'user-alex',
          description: 'An outside number joined the call',
          metadata: {
            addedBy: 'user-alex',
            legUuid: 'number-leg',
            kind: 'number',
            phoneNumber: '+15555550103',
          },
        }),
      });
    });

    test('an agent is stored with a user and no number', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
      ]);

      for (const [args] of harness.db.callParticipant.createMany.mock.calls) {
        expect(args.data).toEqual([
          expect.objectContaining({
            userId: expect.any(String),
            phoneNumber: null,
          }),
        ]);
      }
    });

    test('an add of an outside number appended twice names it once', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, numberAdded],
        [CHANNELS.CALL_PARTY_ADDED, numberAdded],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED +15555550103 number-leg ${addedAt}`,
      ]);
    });

    test('an outside number that rang and never answered is not named', async () => {
      // An add that did not go through reports only its leg's progress: the
      // join is the one thing that sends `call:party-added`.
      const leg = (status: string, eventType: string) =>
        ({
          conversationUuid: 'conv-1',
          legUuid: 'number-leg',
          participantType: 'external',
          participantId: '+15555550103',
          status,
          eventType,
          description: `Number +15555550103 ${status}`,
          timestamp: addedAt,
        }) satisfies ChannelInput<'call:participant-status'>;

      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTICIPANT_STATUS, leg('initiated', 'DIAL_INITIATED')],
        [CHANNELS.CALL_PARTICIPANT_STATUS, leg('ringing', 'CALL_RINGING')],
        [CHANNELS.CALL_PARTICIPANT_STATUS, leg('no-answer', 'DIAL_NO_ANSWER')],
        [CHANNELS.CALL_ENDED, ended],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
      ]);
    });

    test('an outside number added after a teammate is named after them, in order', async () => {
      const later = '2026-03-20T10:05:20.000Z';

      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
        [CHANNELS.CALL_PARTY_ADDED, { ...numberAdded, timestamp: later }],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED user-jordan jordan-leg ${addedAt}`,
        `ADDED +15555550103 number-leg ${later}`,
      ]);
    });

    test('a teammate added and then a transfer name all three, in order', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_PARTY_ADDED, jordanAdded],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-sam', 'sam-leg', toSam),
        ],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `ADDED user-jordan jordan-leg ${addedAt}`,
        `TRANSFERRED user-sam sam-leg ${toSam}`,
      ]);
    });

    test('an outbound call names the agent who placed it when it is dialled, and nobody more when the number answers', async () => {
      const line = '+15555550102';
      const customer = '+15555550199';

      await stored([
        [
          CHANNELS.CALL_INCOMING,
          {
            conversationUuid: 'conv-1',
            from: line,
            to: customer,
            direction: 'outbound',
            agentLegUuid: 'alex-leg',
            userId: 'user-alex',
            timestamp: ringing,
          } satisfies ChannelInput<'call:incoming'>,
        ],
      ]);
      // Placed and never picked up: it still says who placed it.
      expect(harness.participants()).toEqual([
        `PLACED user-alex alex-leg ${ringing}`,
      ]);

      await harness.emit(CHANNELS.CALL_STARTED, {
        conversationUuid: 'conv-1',
        from: line,
        to: customer,
        userId: 'user-alex',
        direction: 'outbound',
        agentLegUuid: 'alex-leg',
        externalLegUuid: 'customer-leg',
        timestamp: answered,
      } satisfies ChannelInput<'call:started'>);
      expect(harness.participants()).toEqual([
        `PLACED user-alex alex-leg ${ringing}`,
      ]);

      await harness.emit(
        CHANNELS.CALL_TRANSFERRED,
        transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
      );
      expect(harness.participants()).toEqual([
        `PLACED user-alex alex-leg ${ringing}`,
        `TRANSFERRED user-jordan jordan-leg ${toJordan}`,
      ]);
    });

    test('an inbound call answered at the number it was forwarded to keeps the owner it was written under and names nobody', async () => {
      const call = await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [
          CHANNELS.CALL_STARTED,
          {
            conversationUuid: 'conv-1',
            from,
            to,
            direction: 'inbound',
            externalLegUuid: 'forward-leg',
            timestamp: answered,
          } satisfies ChannelInput<'call:started'>,
        ],
        [CHANNELS.CALL_ENDED, ended],
      ]);

      expect(call).toMatchObject({
        userId: 'user-alex',
        externalLegUuid: 'forward-leg',
        status: 'completed',
      });
      expect(harness.participants()).toEqual([]);
    });

    test('an inbound call nobody answered names nobody, not even the owner of its line', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [
          CHANNELS.CALL_MISSED,
          {
            conversationUuid: 'conv-1',
            from,
            to,
            userId: 'user-alex',
            timestamp: hungUp,
          } satisfies ChannelInput<'call:missed'>,
        ],
      ]);

      expect(harness.participants()).toEqual([]);
    });

    test('an event appended twice names its agent once', async () => {
      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
      ]);

      expect(harness.participants()).toEqual([
        `ANSWERED user-alex alex-leg ${answered}`,
        `TRANSFERRED user-jordan jordan-leg ${toJordan}`,
      ]);
    });

    test('writes each agent in the entry’s own transaction, stamped with the event’s time', async () => {
      const writtenInTransaction: boolean[] = [];
      const write =
        harness.db.callParticipant.createMany.getMockImplementation();
      if (!write) throw new Error('The harness stores participants');
      harness.db.callParticipant.createMany.mockImplementation(async (args) => {
        writtenInTransaction.push(harness.inTransaction());
        return write(args);
      });

      await stored([
        [CHANNELS.CALL_INCOMING, incoming],
        [CHANNELS.CALL_STARTED, alexAnswers],
        [
          CHANNELS.CALL_TRANSFERRED,
          transfer('user-alex', 'user-jordan', 'jordan-leg', toJordan),
        ],
      ]);

      expect(writtenInTransaction).toEqual([true, true]);
      expect(harness.db.callParticipant.createMany).toHaveBeenLastCalledWith({
        data: [
          {
            callId: 'call-1',
            userId: 'user-jordan',
            phoneNumber: null,
            legUuid: 'jordan-leg',
            joinedAs: 'TRANSFERRED',
            joinedAt: new Date(toJordan),
          },
        ],
        skipDuplicates: true,
      });
    });
  });

  test('writes a timeline entry when the agent holds the call and when they resume it', async () => {
    const event = {
      conversationUuid: 'conv-1',
      userId: 'user-1',
      legUuid: 'caller-leg',
      timestamp,
    } satisfies ChannelInput<'call:held'>;

    await harness.emit(CHANNELS.CALL_HELD, event);
    await harness.emit(CHANNELS.CALL_RESUMED, event);

    expect(harness.db.callEvent.create.mock.calls).toEqual([
      [
        {
          data: {
            callId: 'call-1',
            timestamp: at,
            eventType: 'CALL_HELD',
            actorType: 'AGENT',
            actorId: 'user-1',
            description: 'Call placed on hold',
            metadata: { legUuid: 'caller-leg' },
          },
        },
      ],
      [
        {
          data: {
            callId: 'call-1',
            timestamp: at,
            eventType: 'CALL_RESUMED',
            actorType: 'AGENT',
            actorId: 'user-1',
            description: 'Call taken off hold',
            metadata: { legUuid: 'caller-leg' },
          },
        },
      ],
    ]);
    expect(harness.db.call.update).not.toHaveBeenCalled();
  });

  test('a resume nobody asked for, after a transfer settled, is the system’s', async () => {
    await harness.emit(CHANNELS.CALL_RESUMED, {
      conversationUuid: 'conv-1',
      legUuid: 'caller-leg',
      timestamp,
    } satisfies ChannelInput<'call:resumed'>);

    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'CALL_RESUMED',
        actorType: 'SYSTEM',
        actorId: undefined,
      }),
    });
  });

  test('drops a hold for a call it has no record of', async () => {
    harness.db.call.findUnique.mockResolvedValue(null);

    await harness.emit(CHANNELS.CALL_HELD, {
      conversationUuid: 'conv-9',
      userId: 'user-1',
      timestamp,
    } satisfies ChannelInput<'call:held'>);

    expect(harness.db.callEvent.create).not.toHaveBeenCalled();
  });

  test('adds a participant status entry with a known event type', async () => {
    await harness.emit(CHANNELS.CALL_PARTICIPANT_STATUS, {
      conversationUuid: 'conv-1',
      participantType: 'caller',
      participantId: from,
      status: 'on-hold',
      eventType: 'CALL_HELD',
      description: 'Caller placed on hold',
      timestamp,
    } satisfies ChannelInput<'call:participant-status'>);

    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        callId: 'call-1',
        eventType: 'CALL_HELD',
        actorType: 'CALLER',
        actorId: from,
      }),
    });
  });

  test('drops a participant status with an unknown event type', async () => {
    await harness.emit(CHANNELS.CALL_PARTICIPANT_STATUS, {
      conversationUuid: 'conv-1',
      participantType: 'agent',
      participantId: 'user-1',
      status: 'weird',
      eventType: 'NOT_A_REAL_EVENT',
      description: 'Something new',
      timestamp,
    } satisfies ChannelInput<'call:participant-status'>);

    expect(harness.db.callEvent.create).not.toHaveBeenCalled();
    expect(harness.logger.warn).toHaveBeenCalledWith(
      { conversationUuid: 'conv-1', eventType: 'NOT_A_REAL_EVENT' },
      'Dropped participant status with an unknown event type',
    );
  });

  describe('recordings', () => {
    function recordingReady(
      overrides: Partial<ChannelInput<'call:recording-ready'>> = {},
    ): ChannelInput<'call:recording-ready'> {
      return {
        conversationUuid: 'conv-1',
        recordingUrl,
        duration: 12,
        context: 'voicemail',
        timestamp,
        ...overrides,
      };
    }

    /** What the copy asked Twilio, in order. */
    function twilioRequests() {
      return harness.fetchMock.mock.calls.map(([url, init]) => ({
        method: init?.method ?? 'GET',
        url,
        authorization: new Headers(init?.headers).get('authorization'),
      }));
    }

    test('records a voicemail recording, copies it into the store and deletes it at Twilio', async () => {
      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.db.callRecording.upsert).toHaveBeenCalledWith({
        where: { recordingSid },
        create: {
          callId: 'call-1',
          context: 'VOICEMAIL',
          recordingSid,
          providerUrl: recordingUrl,
          duration: 12,
          createdAt: at,
        },
        update: {},
        select: expect.any(Object),
      });
      expect(harness.db.callEvent.create).toHaveBeenCalledWith({
        data: {
          callId: 'call-1',
          timestamp: at,
          eventType: 'VOICEMAIL_COMPLETED',
          actorType: 'PROVIDER',
          actorId: undefined,
          description: 'Voicemail recording ready',
          metadata: { recordingSid, duration: 12, context: 'voicemail' },
        },
      });

      expect(twilioRequests()).toEqual([
        { method: 'GET', url: `${recordingUrl}.mp3`, authorization: basicAuth },
        {
          method: 'DELETE',
          url: `${recordingUrl}.json`,
          authorization: basicAuth,
        },
      ]);
      expect(harness.mediaStore.keys()).toEqual([recordingKey]);
      await expect(harness.mediaStore.head(recordingKey)).resolves.toEqual({
        contentType: 'audio/mpeg',
        contentLength: audioBytes.byteLength,
      });
      expect(harness.db.callRecording.updateMany).toHaveBeenCalledWith({
        where: { id: 'recording-1', deletedAt: null },
        data: { objectKey: recordingKey, storedAt: expect.any(Date) },
      });
      expect(harness.db.callRecording.update.mock.calls).toEqual([
        [
          {
            where: { id: 'recording-1' },
            data: { providerDeletedAt: expect.any(Date) },
          },
        ],
      ]);
    });

    test('records a conference recording under its own timeline entry and copies it too', async () => {
      await harness.emit(
        CHANNELS.CALL_RECORDING_READY,
        recordingReady({ context: 'conference', duration: 340 }),
      );

      expect(harness.db.callRecording.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            context: 'CONFERENCE',
            duration: 340,
          }),
        }),
      );
      expect(harness.db.callEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventType: 'RECORDING_COMPLETED',
          description: 'Call recording ready',
          metadata: { recordingSid, duration: 340, context: 'conference' },
        }),
      });
      expect(harness.mediaStore.keys()).toEqual([recordingKey]);
      expect(twilioRequests().map(({ method }) => method)).toEqual([
        'GET',
        'DELETE',
      ]);
    });

    test('a recording without a context is a voicemail', async () => {
      await harness.emit(
        CHANNELS.CALL_RECORDING_READY,
        recordingReady({ context: undefined }),
      );

      expect(harness.db.callEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ eventType: 'VOICEMAIL_COMPLETED' }),
      });
    });

    test('streams the audio into the store as Twilio sends it, so a whole call never sits in memory', async () => {
      const put = vi.spyOn(harness.mediaStore, 'put');

      await harness.emit(
        CHANNELS.CALL_RECORDING_READY,
        recordingReady({ context: 'conference', duration: 3_600 }),
      );

      expect(put).toHaveBeenCalledWith({
        key: recordingKey,
        contentType: 'audio/mpeg',
        contentLength: audioBytes.byteLength,
        body: expect.any(Readable),
      });
      await expect(harness.mediaStore.get(recordingKey)).resolves.toEqual({
        contentType: 'audio/mpeg',
        contentLength: audioBytes.byteLength,
        body: expect.any(Readable),
      });
    });

    test('holds the audio whole, within its cap, when Twilio declares no length', async () => {
      const put = vi.spyOn(harness.mediaStore, 'put');
      harness.fetchMock.mockImplementation(async (_url, init) =>
        init?.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : audio(audioBytes, { 'content-type': 'audio/mpeg' }),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(put).toHaveBeenCalledWith({
        key: recordingKey,
        contentType: 'audio/mpeg',
        body: audioBytes,
      });
      expect(twilioRequests().map(({ method }) => method)).toEqual([
        'GET',
        'DELETE',
      ]);
    });

    test('keeps the recording at Twilio when Twilio stops sending it midway', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let pulls = 0;
      harness.fetchMock.mockImplementation(async (_url, init) =>
        audio(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(new Uint8Array(1024));
                return;
              }
              return abortedBy(init?.signal);
            },
          }),
          { 'content-type': 'audio/mpeg', 'content-length': '4096' },
        ),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());
      await vi.waitFor(() => expect(pulls).toBe(2));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(harness.logger.warn).toHaveBeenCalled());

      expect(harness.mediaStore.keys()).toEqual([]);
      expect(harness.db.callRecording.update).not.toHaveBeenCalled();
      expect(twilioRequests().map(({ method }) => method)).toEqual(['GET']);
      expect(harness.logger.warn).toHaveBeenCalledWith(
        { conversationUuid: 'conv-1', recordingSid, reason: 'cut-off' },
        'Twilio did not send the whole recording; playback keeps fetching it from Twilio',
      );
    });

    test('refuses a recording that declares more than a call recording can weigh, unread', async () => {
      const body = new ReadableStream<Uint8Array>();
      harness.fetchMock.mockImplementation(async () =>
        audio(body, {
          'content-type': 'audio/mpeg',
          'content-length': String(64 * MEBIBYTE + 1),
        }),
      );

      await harness.emit(
        CHANNELS.CALL_RECORDING_READY,
        recordingReady({ context: 'conference' }),
      );

      expect(body.locked).toBe(false);
      expect(harness.fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(harness.mediaStore.keys()).toEqual([]);
      expect(harness.logger.warn).toHaveBeenCalledWith(
        {
          conversationUuid: 'conv-1',
          recordingSid,
          status: 200,
          contentType: 'audio/mpeg',
          contentLength: 64 * MEBIBYTE + 1,
        },
        'Twilio did not answer with a recording',
      );
    });

    test('stops reading a recording that runs past its cap whatever Twilio declared', async () => {
      harness.fetchMock.mockImplementation(async () =>
        audio(new Uint8Array(5 * MEBIBYTE + 1), {
          'content-type': 'audio/mpeg',
          'content-length': '1024',
        }),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(harness.mediaStore.keys()).toEqual([]);
      expect(harness.db.callRecording.update).not.toHaveBeenCalled();
      expect(harness.logger.warn).toHaveBeenCalledWith(
        { conversationUuid: 'conv-1', recordingSid, reason: 'too-large' },
        'Twilio did not send the whole recording; playback keeps fetching it from Twilio',
      );
    });

    test('keeps the recording at Twilio, and playable from there, while Twilio has no media for it yet', async () => {
      harness.fetchMock.mockResolvedValue(
        new Response('<TwilioResponse>not found</TwilioResponse>', {
          status: 404,
          headers: { 'content-type': 'application/xml' },
        }),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      // The row and the timeline entry are written before the copy is tried.
      expect(harness.db.callRecording.upsert).toHaveBeenCalledTimes(1);
      expect(harness.db.callEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ eventType: 'VOICEMAIL_COMPLETED' }),
      });
      expect(harness.mediaStore.keys()).toEqual([]);
      expect(harness.db.callRecording.update).not.toHaveBeenCalled();
      expect(twilioRequests().map(({ method }) => method)).toEqual(['GET']);
      expect(harness.logger.info).toHaveBeenCalledWith(
        { conversationUuid: 'conv-1', recordingSid },
        'Recording not yet available at Twilio; playback will fetch it from Twilio until it is copied',
      );
      expect(harness.logger.warn).not.toHaveBeenCalled();
    });

    test('keeps the recording at Twilio when Twilio does not answer in time', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      harness.fetchMock.mockImplementation((_url, init) =>
        abortedBy(init?.signal),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());
      await vi.advanceTimersByTimeAsync(30_000);
      await harness.emit(CHANNELS.CALL_INCOMING, {
        conversationUuid: 'conv-2',
        from,
        to,
        timestamp,
      } satisfies ChannelInput<'call:incoming'>);

      expect(harness.mediaStore.keys()).toEqual([]);
      expect(harness.db.callRecording.update).not.toHaveBeenCalled();
      expect(twilioRequests().map(({ method }) => method)).toEqual(['GET']);
      expect(harness.logger.warn).toHaveBeenCalledWith(
        { conversationUuid: 'conv-1', recordingSid, reason: 'TimeoutError' },
        'Could not reach Twilio for a recording',
      );
    });

    test('keeps the recording at Twilio when the store refuses the copy', async () => {
      vi.spyOn(harness.mediaStore, 'put').mockRejectedValue(
        new Error('bucket unavailable'),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.db.callRecording.update).not.toHaveBeenCalled();
      expect(twilioRequests().map(({ method }) => method)).toEqual(['GET']);
      expect(harness.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ conversationUuid: 'conv-1', recordingSid }),
        'Could not store the recording; playback keeps fetching it from Twilio',
      );
    });

    test('keeps the recording at Twilio when the copy cannot be recorded', async () => {
      // The claim is taken first; the write that records the copy is next.
      harness.db.callRecording.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(new Error('db down'));

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.mediaStore.keys()).toEqual([recordingKey]);
      expect(harness.db.callRecording.update).not.toHaveBeenCalled();
      expect(twilioRequests().map(({ method }) => method)).toEqual(['GET']);
      expect(harness.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ conversationUuid: 'conv-1', recordingSid }),
        'Stored the recording but could not record the copy; playback keeps fetching it from Twilio',
      );
    });

    test('drops the copy of a recording deleted while it was being copied', async () => {
      // The claim succeeds; the write that records the copy finds it deleted.
      harness.db.callRecording.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.mediaStore.keys()).toEqual([]);
      expect(twilioRequests().map(({ method }) => method)).toEqual(['GET']);
      expect(harness.logger.info).toHaveBeenCalledWith(
        { conversationUuid: 'conv-1', recordingSid },
        'The recording was deleted while it was being copied; dropping the copy',
      );
    });

    test.each([
      {
        name: 'refuses to delete',
        respond: () => new Response('upstream detail', { status: 500 }),
        expected: {
          context: { conversationUuid: 'conv-1', recordingSid, status: 500 },
          message:
            'Twilio did not delete the recording; it stays there until a later sweep',
        },
      },
      {
        name: 'cannot be reached for the deletion',
        respond: () => Promise.reject(new TypeError('fetch failed')),
        expected: {
          context: {
            conversationUuid: 'conv-1',
            recordingSid,
            reason: 'TypeError',
          },
          message:
            'Could not reach Twilio to delete the recording; it stays there until a later sweep',
        },
      },
    ])(
      'keeps the copy and logs the SID when Twilio $name',
      async ({ respond, expected }) => {
        harness.fetchMock.mockImplementation(async (_url, init) =>
          init?.method === 'DELETE' ? respond() : audio(),
        );

        await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

        expect(harness.mediaStore.keys()).toEqual([recordingKey]);
        expect(harness.db.callRecording.update).not.toHaveBeenCalled();
        expect(harness.db.callRecording.updateMany).toHaveBeenCalledWith({
          where: { id: 'recording-1', deletedAt: null },
          data: { objectKey: recordingKey, storedAt: expect.any(Date) },
        });
        expect(harness.logger.warn).toHaveBeenCalledWith(
          expected.context,
          expected.message,
        );
      },
    );

    test('treats a recording Twilio no longer has as deleted', async () => {
      harness.fetchMock.mockImplementation(async (_url, init) =>
        init?.method === 'DELETE'
          ? new Response('<TwilioResponse>not found</TwilioResponse>', {
              status: 404,
            })
          : audio(),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.db.callRecording.update).toHaveBeenLastCalledWith({
        where: { id: 'recording-1' },
        data: { providerDeletedAt: expect.any(Date) },
      });
    });

    test('drops a recording whose URL is not a Twilio recording', async () => {
      await harness.emit(
        CHANNELS.CALL_RECORDING_READY,
        recordingReady({
          recordingUrl: 'https://recordings.example.com/rec-1.mp3',
        }),
      );

      expect(harness.db.callRecording.upsert).not.toHaveBeenCalled();
      expect(harness.db.callEvent.create).not.toHaveBeenCalled();
      expect(harness.fetchMock).not.toHaveBeenCalled();
      expect(harness.logger.error).toHaveBeenCalledWith(
        { conversationUuid: 'conv-1', context: 'VOICEMAIL' },
        'Dropped a recording whose URL is not a Twilio recording',
      );
    });

    test('skips a recording for a call it has no record of', async () => {
      harness.db.call.findUnique.mockResolvedValue(null);

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      expect(harness.db.callRecording.upsert).not.toHaveBeenCalled();
      expect(harness.fetchMock).not.toHaveBeenCalled();
    });

    test('never logs the recording URL or the credentials', async () => {
      harness.fetchMock.mockRejectedValue(
        new TypeError(`fetch failed for ${recordingUrl}.mp3`),
      );

      await harness.emit(CHANNELS.CALL_RECORDING_READY, recordingReady());

      const logged = JSON.stringify([
        harness.logger.info.mock.calls,
        harness.logger.warn.mock.calls,
        harness.logger.error.mock.calls,
      ]);
      expect(logged).not.toContain('api.twilio.com');
      expect(logged).not.toContain(credentials.authToken);
      expect(logged).not.toContain(basicAuth);
    });
  });

  test('stores a transcript without logging it, naming its recording by SID', async () => {
    await harness.emit(CHANNELS.CALL_TRANSCRIPTION_READY, {
      conversationUuid: 'conv-1',
      transcript,
      recordingUrl,
      timestamp,
    } satisfies ChannelInput<'call:transcription-ready'>);

    expect(harness.db.call.update).toHaveBeenCalledWith({
      where: { id: 'call-1' },
      data: { transcript },
    });
    expect(harness.db.callEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventType: 'VOICEMAIL_COMPLETED',
        metadata: { recordingSid, context: undefined },
      }),
    });
    expect(
      harness.db.callEvent.create.mock.calls[0]?.[0].data.metadata,
    ).not.toHaveProperty('transcript');
    expect(JSON.stringify(harness.logger.info.mock.calls)).not.toContain(
      transcript,
    );
  });

  test('renames a migrated conversation once', async () => {
    harness.db.call.findUnique.mockResolvedValue(null);

    await harness.emit(CHANNELS.CALL_CONVERSATION_MIGRATED, {
      previousConversationUuid: 'conv-old',
      conversationUuid: 'conv-new',
      timestamp,
    } satisfies ChannelInput<'call:conversation-migrated'>);

    expect(harness.db.call.updateMany).toHaveBeenCalledWith({
      where: { conversationUuid: 'conv-old' },
      data: { conversationUuid: 'conv-new' },
    });

    harness.db.call.updateMany.mockClear();
    harness.db.call.findUnique.mockResolvedValue({ id: 'call-1' });

    await harness.emit(CHANNELS.CALL_CONVERSATION_MIGRATED, {
      previousConversationUuid: 'conv-old',
      conversationUuid: 'conv-new',
      timestamp,
    } satisfies ChannelInput<'call:conversation-migrated'>);

    expect(harness.db.call.updateMany).not.toHaveBeenCalled();
  });

  test('never logs phone numbers at info level', async () => {
    await harness.emit(CHANNELS.CALL_INCOMING, {
      conversationUuid: 'conv-1',
      from,
      to,
      timestamp,
    } satisfies ChannelInput<'call:incoming'>);

    const logged = JSON.stringify(harness.logger.info.mock.calls);
    expect(logged).not.toContain(from);
    expect(logged).not.toContain(to);
    expect(harness.logger.info).toHaveBeenCalledWith(
      { channel: CHANNELS.CALL_INCOMING, conversationUuid: 'conv-1' },
      'Received call event',
    );
  });

  test('passes over an entry that does not match its channel schema, and applies the next', async () => {
    const unreadable = harness.stream.append(CHANNELS.CALL_ENDED, {
      conversationUuid: 'conv-1',
    });
    await harness.emit(CHANNELS.CALL_MISSED, {
      conversationUuid: 'conv-3',
      from,
      timestamp,
    } satisfies ChannelInput<'call:missed'>);

    expect(harness.db.call.update).not.toHaveBeenCalled();
    expect(harness.db.call.upsert).toHaveBeenCalledTimes(1);
    expect(harness.logger.error).toHaveBeenCalledWith(
      { entryId: unreadable, reason: 'schema-mismatch' },
      'Passed over a call event that cannot be read',
    );
  });

  test('tries an entry again when its writes fail, without logging the caller', async () => {
    harness.db.call.upsert.mockRejectedValueOnce(new Error('db down'));

    const id = harness.stream.append(CHANNELS.CALL_MISSED, {
      conversationUuid: 'conv-9',
      from,
      timestamp,
    } satisfies ChannelInput<'call:missed'>);
    await harness.settled(id);

    expect(harness.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: id,
        channel: CHANNELS.CALL_MISSED,
        attempt: 1,
      }),
      'Failed to apply a call event; trying it again',
    );
    expect(harness.db.call.upsert).toHaveBeenCalledTimes(2);
    expect(harness.db.callEvent.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(harness.logger.error.mock.calls)).not.toContain(from);
  });

  test('puts the time of the event, not the time it was applied, on the call, its timeline and its recording', async () => {
    const earlier = '2026-03-19T23:58:07.000Z';
    harness.db.call.findUnique.mockResolvedValue(null);

    await harness.emit(CHANNELS.CALL_INCOMING, {
      conversationUuid: 'conv-1',
      from,
      to,
      timestamp: earlier,
    } satisfies ChannelInput<'call:incoming'>);
    harness.db.call.findUnique.mockResolvedValue(storedCall);
    await harness.emit(CHANNELS.CALL_RECORDING_READY, {
      conversationUuid: 'conv-1',
      recordingUrl,
      duration: 12,
      context: 'voicemail',
      timestamp: earlier,
    } satisfies ChannelInput<'call:recording-ready'>);

    expect(harness.db.call.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ createdAt: new Date(earlier) }),
      }),
    );
    expect(
      harness.db.callEvent.create.mock.calls.map(
        (call) =>
          (call as unknown as [{ data: { timestamp: Date } }])[0].data
            .timestamp,
      ),
    ).toEqual([new Date(earlier), new Date(earlier)]);
    expect(harness.db.callRecording.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ createdAt: new Date(earlier) }),
      }),
    );
  });

  describe('after the API was down', () => {
    test('applies the calls that came and went meanwhile, in order, and copies their voicemail once committed', async () => {
      await harness.service.close();
      const row = storeOneCall(harness.db);
      const recordingInTransaction: Array<[string, boolean]> = [];
      const register = harness.db.callRecording.upsert.getMockImplementation();
      harness.db.callRecording.upsert.mockImplementation(async (args) => {
        recordingInTransaction.push(['register', harness.inTransaction()]);
        if (!register) throw new Error('no upsert');
        return register(args);
      });
      harness.db.callRecording.updateMany.mockImplementation(async () => {
        recordingInTransaction.push(['copy', harness.inTransaction()]);
        return { count: 1 };
      });

      harness.stream.append(CHANNELS.CALL_INCOMING, {
        conversationUuid: 'conv-1',
        from,
        to,
        callerLegUuid: 'caller-leg',
        timestamp,
      } satisfies ChannelInput<'call:incoming'>);
      harness.stream.append(CHANNELS.CALL_STARTED, {
        conversationUuid: 'conv-1',
        from,
        to,
        userId: 'user-1',
        direction: 'inbound',
        agentLegUuid: 'agent-leg',
        timestamp,
      } satisfies ChannelInput<'call:started'>);
      harness.stream.append(CHANNELS.CALL_ENDED, {
        conversationUuid: 'conv-1',
        duration: 61,
        status: 'completed',
        timestamp,
      } satisfies ChannelInput<'call:ended'>);
      const last = harness.stream.append(CHANNELS.CALL_RECORDING_READY, {
        conversationUuid: 'conv-1',
        recordingUrl,
        duration: 12,
        context: 'voicemail',
        timestamp,
      } satisfies ChannelInput<'call:recording-ready'>);

      harness.service = harness.makeService();
      await harness.service.start();
      await harness.settled(last);
      await vi.waitFor(() =>
        expect(
          harness.fetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET'),
        ).toEqual(['GET', 'DELETE']),
      );

      expect(row()).toMatchObject({
        status: 'completed',
        duration: 61,
        userId: 'user-1',
        agentLegUuid: 'agent-leg',
      });
      expect(
        harness.db.callEvent.create.mock.calls.map(
          (call) =>
            (call as unknown as [{ data: { eventType: string } }])[0].data
              .eventType,
        ),
      ).toEqual([
        'CALL_RINGING',
        'CALL_ANSWERED',
        'CALL_COMPLETED',
        'VOICEMAIL_COMPLETED',
      ]);
      expect(harness.mediaStore.keys()).toEqual([
        `recordings/conv-1/${recordingSid}.mp3`,
      ]);
      // Registered with the entry; the copy claims the row and records itself
      // only after that entry committed.
      expect(recordingInTransaction).toEqual([
        ['register', true],
        ['copy', false],
        ['copy', false],
      ]);
    });

    test('a restart applies nothing twice', async () => {
      await harness.emit(CHANNELS.CALL_MISSED, {
        conversationUuid: 'conv-3',
        from,
        timestamp,
      } satisfies ChannelInput<'call:missed'>);
      await harness.service.close();

      harness.service = harness.makeService();
      await harness.service.start();
      await harness.emit(CHANNELS.CALL_MISSED, {
        conversationUuid: 'conv-4',
        from,
        timestamp,
      } satisfies ChannelInput<'call:missed'>);

      expect(
        harness.db.call.upsert.mock.calls.map(
          ([args]) => args.where.conversationUuid,
        ),
      ).toEqual(['conv-3', 'conv-4']);
      expect(harness.db.callEvent.create).toHaveBeenCalledTimes(2);
      expect(harness.readers[1]?.xread).toHaveBeenCalledWith(
        'COUNT',
        100,
        'BLOCK',
        5000,
        'STREAMS',
        'telephony:call-events',
        expect.not.stringMatching(/^0-0$/),
      );
    });
  });

  test('says once per outage that the connection reading the stream is down, and when it is back', async () => {
    const reader = harness.readers[0];
    if (!reader) throw new Error('no reader');
    const lost = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });

    reader.emit('ready');
    reader.emit('error', lost);
    reader.emit('error', lost);
    reader.emit('error', lost);
    reader.emit('ready');
    reader.emit('ready');
    reader.emit('error', lost);

    const said = (level: 'warn' | 'info') =>
      harness.logger[level].mock.calls.filter((args) =>
        String(args.at(-1)).includes('the call event stream'),
      );
    expect(said('warn')).toEqual([
      [
        { err: lost },
        'Lost the connection that reads the call event stream; call history waits until it is back',
      ],
      [
        { err: lost },
        'Lost the connection that reads the call event stream; call history waits until it is back',
      ],
    ]);
    expect(said('info')).toEqual([
      ['The connection that reads the call event stream is back'],
    ]);
  });

  test('closing drops the reading connection and stops', async () => {
    await harness.service.close();

    expect(harness.readers[0]?.disconnect).toHaveBeenCalled();
    harness.stream.append(CHANNELS.CALL_MISSED, {
      conversationUuid: 'conv-5',
      from,
      timestamp,
    } satisfies ChannelInput<'call:missed'>);
    await new Promise((resolve) => setImmediate(resolve));
    expect(harness.db.call.upsert).not.toHaveBeenCalled();
  });
});
