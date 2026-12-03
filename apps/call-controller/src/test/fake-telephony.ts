import { CALL_EVENT_STREAM } from '@repo/events';
import type { Redis } from 'ioredis';
import { vi } from 'vitest';
import {
  RELEASE_RECONCILE_LOCK_SCRIPT,
  TelephonyService,
  type TwilioClient,
  WRITE_CALL_STATE_SCRIPT,
} from '../calls/telephony.service.js';
import { createFakeLogger } from './fake-logger.js';
import { testControllerConfig } from './route-test-helpers.js';

/*
 * A real TelephonyService on an in-memory Redis and a scripted Twilio
 * client, so call flows are tested through the code that talks to Twilio
 * rather than around it.
 */

/** One run of `WRITE_CALL_STATE_SCRIPT`: what it was asked to do and with which events. */
export interface CallStateWriteRun {
  action: string;
  /** The channel of each event it carried, in order. */
  channels: string[];
  /** What the script answered, or `failed` when it never ran. */
  answer: number | 'failed';
}

/** The channel an event argument of the script names. */
function channelOf(arg: string): string {
  const fields: unknown = JSON.parse(arg);
  if (!Array.isArray(fields)) return '';
  return String(fields[fields.indexOf('channel') + 1] ?? '');
}

export function createFakeRedis() {
  const store = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  /** Seconds each key was written with, so a test can see what would expire. */
  const ttls = new Map<string, number | undefined>();
  /** Each stream's entries in order: the id, then the field list. */
  const streams = new Map<string, Array<[string, string[]]>>();
  let lastEntry = 0;
  /** Keys a test made Redis fail to write. */
  const unwritable = new Set<string>();
  let beforeCallStateWrite: (() => Promise<void>) | undefined;
  let failCallStateWrite: Error | undefined;
  let afterCallStateWrite: (() => Promise<void>) | undefined;
  /** Every run of `WRITE_CALL_STATE_SCRIPT`, in order, and what it answered. */
  const callStateWrites: CallStateWriteRun[] = [];

  /**
   * `XADD key [MINID|MAXLEN [~|=] threshold] * field value ...`. Ids count
   * up from 1; the trim is read and left alone, since a test never lives
   * long enough for the retention to matter.
   */
  const xadd = (key: string, args: string[]): string => {
    let at = 0;
    if (args[at] === 'MINID' || args[at] === 'MAXLEN') {
      at += args[at + 1] === '~' || args[at + 1] === '=' ? 3 : 2;
    }
    if (args[at] !== '*') {
      throw new Error('The fake Redis only appends with a generated id');
    }
    const fields = args.slice(at + 1);
    if (fields.length === 0 || fields.length % 2 !== 0) {
      throw new Error('ERR wrong number of arguments for XADD');
    }
    lastEntry += 1;
    const id = `${lastEntry}-0`;
    const entries = streams.get(key) ?? [];
    streams.set(key, [...entries, [id, fields]]);
    return id;
  };

  /** `WRITE_CALL_STATE_SCRIPT`, as Redis runs it: all at once. */
  const writeCallState = (keys: string[], args: string[]): number => {
    const [stateKey = '', liveKey = '', streamKey = ''] = keys;
    const [action, version, payload = '', seconds, conversationUuid = ''] =
      args;
    if (unwritable.has(stateKey)) {
      throw new Error(`The fake Redis was told not to write ${stateKey}`);
    }
    if (action !== 'create') {
      const stored = store.get(stateKey);
      if (stored === undefined) return -1;
      if ((JSON.parse(stored).version ?? 0) !== Number(version)) return 0;
    }
    const entries = args.slice(5).map((arg) => {
      const entry: unknown = JSON.parse(arg);
      if (
        !Array.isArray(entry) ||
        !entry.every((item) => typeof item === 'string')
      ) {
        throw new Error('ERR an event is not a list of strings');
      }
      return entry;
    });
    for (const entry of entries) xadd(streamKey, entry);
    if (action === 'forget') {
      store.delete(stateKey);
      sets.get(liveKey)?.delete(conversationUuid);
    } else if (action === 'create' || action === 'write') {
      store.set(stateKey, payload);
      ttls.set(stateKey, Number(seconds));
      if (action === 'create') {
        const live = sets.get(liveKey) ?? new Set<string>();
        live.add(conversationUuid);
        sets.set(liveKey, live);
      }
    }
    return 1;
  };

  const redis = {
    eval: vi.fn(
      async (
        script: string,
        numberOfKeys: number,
        ...rest: Array<string | number>
      ) => {
        if (script === RELEASE_RECONCILE_LOCK_SCRIPT) {
          const [key = '', holder] = rest.map(String);
          if (store.get(key) !== holder) return 0;
          store.delete(key);
          return 1;
        }
        if (script !== WRITE_CALL_STATE_SCRIPT) {
          throw new Error('The fake Redis does not know this script');
        }
        const values = rest.map(String);
        const keys = values.slice(0, numberOfKeys);
        const args = values.slice(numberOfKeys);
        // Another write landing between the read and this one, as a test
        // arranged; it runs once. A new call has no read to come between.
        if (args[0] !== 'create') {
          const interloper = beforeCallStateWrite;
          beforeCallStateWrite = undefined;
          await interloper?.();
        }
        const run: CallStateWriteRun = {
          action: args[0] ?? '',
          channels: args.slice(5).map(channelOf),
          answer: 'failed',
        };
        callStateWrites.push(run);
        const failure = failCallStateWrite;
        failCallStateWrite = undefined;
        if (failure) {
          throw failure;
        }
        run.answer = writeCallState(keys, args);
        if (run.answer === 1) {
          await afterCallStateWrite?.();
        }
        return run.answer;
      },
    ),
    xadd: vi.fn(async (key: string, ...args: Array<string | number>) =>
      xadd(key, args.map(String)),
    ),
    /** `XREAD COUNT n BLOCK ms STREAMS key id`; it never waits. */
    xread: vi.fn(
      async (
        _countToken: 'COUNT',
        count: number,
        _blockToken: 'BLOCK',
        _milliseconds: number,
        _streamsToken: 'STREAMS',
        key: string,
        afterId: string,
      ) => {
        const after = Number(afterId.split('-')[0]);
        const entries = (streams.get(key) ?? [])
          .filter(([id]) => Number(id.split('-')[0]) > after)
          .slice(0, count);
        return entries.length > 0
          ? ([[key, entries]] as [string, [string, string[]][]][])
          : null;
      },
    ),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      const set = sets.get(key) ?? new Set<string>();
      sets.set(key, set);
      const before = set.size;
      for (const member of members) set.add(member);
      return set.size - before;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      let removed = 0;
      for (const member of members) {
        if (sets.get(key)?.delete(member)) removed += 1;
      }
      return removed;
    }),
    smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),
    /** One page holds every key; only a trailing `*` is understood. */
    scan: vi.fn(
      async (_cursor: string, _match: 'MATCH', pattern: string) =>
        [
          '0',
          [...store.keys()].filter((key) =>
            key.startsWith(pattern.replace(/\*$/, '')),
          ),
        ] as const,
    ),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    /** `SET key value [EX seconds | PX ms] [NX]`, without the expiry itself. */
    set: vi.fn(
      async (
        key: string,
        value: string,
        ...options: Array<string | number>
      ) => {
        if (unwritable.has(key)) {
          throw new Error(`The fake Redis was told not to write ${key}`);
        }
        if (options.includes('NX') && store.has(key)) {
          return null;
        }
        const ex = options.indexOf('EX');
        const px = options.indexOf('PX');
        store.set(key, value);
        ttls.set(
          key,
          ex >= 0
            ? Number(options[ex + 1])
            : px >= 0
              ? Number(options[px + 1]) / 1000
              : undefined,
        );
        return 'OK';
      },
    ),
    del: vi.fn(async (...keys: string[]) => {
      let removed = 0;
      for (const key of keys) if (store.delete(key)) removed += 1;
      return removed;
    }),
    getdel: vi.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
  };
  return {
    redis: redis as unknown as Redis,
    store,
    sets,
    ttls,
    /** The entries of the call event stream, in order. */
    callEvents: () => streams.get(CALL_EVENT_STREAM.KEY) ?? [],
    /** Every write of a call's state sent, in order. */
    callStateWrites: (): readonly CallStateWriteRun[] => callStateWrites,
    /** Make every write of this key fail, as when Redis goes away. */
    failWritesTo(key: string) {
      unwritable.add(key);
    },
    /**
     * Run something (a decline, say) after the next change to a call state
     * has read the state and before it is written, once.
     */
    beforeNextCallStateWrite(hook: () => Promise<void>) {
      beforeCallStateWrite = hook;
    },
    /**
     * Make the next write of a call's state fail with `error` before it
     * writes or appends anything, as when the connection drops.
     */
    failNextCallStateWrite(error: Error) {
      failCallStateWrite = error;
    },
    /** Run `listener` after every write of a call's state that took. */
    afterEveryCallStateWrite(listener: () => Promise<void>) {
      afterCallStateWrite = listener;
    },
  };
}

export function createFakeTwilioClient() {
  let nextLeg = 1;
  const created: Array<Record<string, unknown>> = [];
  const updates: Array<{ legUuid: string; params: Record<string, unknown> }> =
    [];
  const participantUpdates: Array<{
    conferenceSid: string;
    legUuid: string;
    params: Record<string, unknown>;
  }> = [];
  const failures = new Map<string, unknown>();
  /** What Twilio says of a leg when asked; `in-progress` unless set. */
  const legStatuses = new Map<string, string>();
  const legEnds = new Map<string, Date>();
  const unknownLegs = new Set<string>();
  const fetched: string[] = [];
  let fetchesStalled = false;
  let beforeCreate: (() => Promise<void>) | undefined;
  let beforeHold: (() => Promise<void>) | undefined;
  let holdFailure: unknown;
  const legHoldFailures = new Map<string, unknown>();
  let holdAnswer: boolean | undefined;
  let conferenceSids = ['CFconference1'];
  let nextQueueTime: string | undefined;

  const client = {
    api: {
      accounts: () => ({ fetch: vi.fn(async () => ({ sid: 'ACfake' })) }),
    },
    calls: (legUuid: string) => ({
      update: async (params: Record<string, unknown>) => {
        const failure = failures.get(legUuid);
        if (failure) throw failure;
        updates.push({ legUuid, params });
        if (params.status === 'completed') {
          legStatuses.set(legUuid, 'completed');
        }
        return { sid: legUuid };
      },
      fetch: async () => {
        fetched.push(legUuid);
        if (fetchesStalled) {
          return new Promise<never>(() => undefined);
        }
        const failure = failures.get(legUuid);
        if (failure) throw failure;
        if (unknownLegs.has(legUuid)) {
          throw Object.assign(
            new Error('The requested resource was not found'),
            {
              status: 404,
            },
          );
        }
        const status = legStatuses.get(legUuid) ?? 'in-progress';
        return {
          sid: legUuid,
          status,
          duration: '42',
          endTime: legEnds.get(legUuid),
        };
      },
    }),
    conferences: Object.assign(
      (conferenceSid: string) => ({
        participants: Object.assign(
          (legUuid: string) => ({
            update: async (params: Record<string, unknown>) => {
              await beforeHold?.();
              if (holdFailure) throw holdFailure;
              if (legHoldFailures.has(legUuid)) {
                throw legHoldFailures.get(legUuid);
              }
              participantUpdates.push({ conferenceSid, legUuid, params });
              return {
                callSid: legUuid,
                hold: holdAnswer ?? params.hold === true,
              };
            },
          }),
          {
            create: async (params: Record<string, unknown>) => {
              await beforeCreate?.();
              const failure = failures.get(String(params.to));
              if (failure) throw failure;
              created.push({ conferenceSid, ...params });
              const queueTime = nextQueueTime;
              nextQueueTime = undefined;
              return {
                callSid: `CAleg${nextLeg++}`,
                ...(queueTime === undefined ? {} : { queueTime }),
              };
            },
          },
        ),
      }),
      {
        list: vi.fn(async () => conferenceSids.map((sid) => ({ sid }))),
      },
    ),
  };

  return {
    client: client as unknown as TwilioClient,
    /**
     * The sid of a call a softphone placed itself, which Twilio numbers in
     * the same sequence as the legs it is asked to create.
     */
    placeCall: () => `CAleg${nextLeg++}`,
    /** Participants created through `participants.create`, in order. */
    created,
    /** `calls(sid).update(...)` calls: hangups and TwiML redirects. */
    updates,
    participantUpdates,
    /**
     * The next participant Twilio creates says it waited this long, in
     * milliseconds, as Twilio does when the account's call rate holds it.
     */
    queueNextCreate(queueTimeMs: string) {
      nextQueueTime = queueTimeMs;
    },
    /** Run something (a hangup, say) while Twilio is creating a participant. */
    whileCreating(hook: () => Promise<void>) {
      beforeCreate = hook;
    },
    /** Run something (a decline, say) while Twilio is holding a participant. */
    whileHolding(hook: () => Promise<void>) {
      beforeHold = hook;
    },
    /** Make holding and resuming throw, or work again with `undefined`. */
    failHoldWith(error: unknown) {
      holdFailure = error;
    },
    /**
     * Make holding and resuming this one participant throw, while the
     * others are held and resumed as asked; `undefined` makes it work again.
     */
    failHoldOf(legUuid: string, error: unknown) {
      if (error === undefined) {
        legHoldFailures.delete(legUuid);
      } else {
        legHoldFailures.set(legUuid, error);
      }
    },
    /** Make Twilio answer every hold and resume with this flag, whatever was asked. */
    answerHoldsWith(hold: boolean) {
      holdAnswer = hold;
    },
    /** Twilio lists no conference in progress, as once everybody has left. */
    endConference() {
      conferenceSids = [];
    },
    /** The hold flag of every participant update, in order. */
    holds: () => participantUpdates.map((update) => update.params.hold),
    /**
     * What Twilio answers when asked about the leg from now on, as when its
     * status callback never arrived, and when it ended if it says. A leg hung
     * up here reads `completed`.
     */
    reportLeg(legUuid: string, status: string, endedAt?: Date) {
      legStatuses.set(legUuid, status);
      if (endedAt) {
        legEnds.set(legUuid, endedAt);
      }
    },
    /** Twilio answers 404 when asked about the leg. */
    forgetLeg(legUuid: string) {
      unknownLegs.add(legUuid);
    },
    /** The legs Twilio was asked about, in order. */
    fetched,
    /** Twilio never answers when asked about a leg, from now on. */
    stallLegFetches() {
      fetchesStalled = true;
    },
    /** Make the next operation on a leg id or dial target throw. */
    failWith(target: string, error: unknown) {
      failures.set(target, error);
    },
    hangups: () =>
      updates
        .filter((u) => u.params.status === 'completed')
        .map((u) => u.legUuid),
    redirects: () => updates.filter((u) => typeof u.params.twiml === 'string'),
  };
}

export function createFakeTelephony() {
  const {
    redis,
    store,
    sets,
    ttls,
    callEvents,
    callStateWrites,
    failWritesTo,
    beforeNextCallStateWrite,
    failNextCallStateWrite,
    afterEveryCallStateWrite,
  } = createFakeRedis();
  const twilio = createFakeTwilioClient();
  const config = testControllerConfig.twilio;
  if (!config) {
    throw new Error('test config must include Twilio');
  }

  const telephonyLog = createFakeLogger();
  const telephony = new TelephonyService({
    redis,
    voice: { config, client: twilio.client },
    internalApi: testControllerConfig.internalApi,
    log: telephonyLog,
  });

  return {
    telephony,
    twilio,
    redis,
    store,
    sets,
    ttls,
    callEvents,
    callStateWrites,
    failWritesTo,
    telephonyLog,
    beforeNextCallStateWrite,
    failNextCallStateWrite,
    afterEveryCallStateWrite,
  };
}
