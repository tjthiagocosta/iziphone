import { describe, expect, test, vi } from 'vitest';
import {
  type CallEventPublisher,
  createCallEventPublisher,
} from './call-events.js';

/** Redis as the publisher sees it, recording every command in the order sent. */
function fakeRedis() {
  const sent: Array<{ command: 'xadd' | 'publish'; args: unknown[] }> = [];
  const xadd = vi.fn(async (...args: (string | number)[]) => {
    sent.push({ command: 'xadd', args });
    return '1-0';
  });
  const publish = vi.fn(async (...args: [string, string]) => {
    sent.push({ command: 'publish', args });
    return 1;
  });
  return { connection: { xadd, publish }, xadd, publish, sent };
}

/** The channel and the payload of an append, by its field names. */
function appended(args: readonly unknown[]) {
  const channel = args[args.indexOf('channel') + 1];
  const payload = args[args.indexOf('payload') + 1];
  return { channel, payload: JSON.parse(String(payload)) };
}

const conversationUuid = 'CAcall1';

/** One report of every kind, as the call flow makes them. */
const everyEvent: Array<{
  channel: string;
  report: (events: CallEventPublisher) => Promise<void>;
}> = [
  {
    channel: 'call:incoming',
    report: (events) =>
      events.callIncoming({
        conversationUuid,
        from: '+15555550101',
        to: '+15555550102',
      }),
  },
  {
    channel: 'call:started',
    report: (events) =>
      events.callStarted({
        conversationUuid,
        from: '+15555550101',
        to: '+15555550102',
        userId: 'user-1',
        direction: 'inbound',
      }),
  },
  {
    channel: 'call:ended',
    report: (events) =>
      events.callEnded({ conversationUuid, duration: 12, status: 'completed' }),
  },
  {
    channel: 'call:missed',
    report: (events) =>
      events.callMissed({ conversationUuid, from: '+15555550101' }),
  },
  {
    channel: 'call:transferred',
    report: (events) =>
      events.callTransferred({
        conversationUuid,
        fromUserId: 'user-1',
        toUserId: 'user-2',
      }),
  },
  {
    channel: 'call:held',
    report: (events) => events.callHeld({ conversationUuid, userId: 'user-1' }),
  },
  {
    channel: 'call:resumed',
    report: (events) => events.callResumed({ conversationUuid }),
  },
  {
    channel: 'call:participant-status',
    report: (events) =>
      events.callParticipantStatus({
        conversationUuid,
        participantType: 'agent',
        participantId: 'user-1',
        status: 'joined',
        eventType: 'DIAL_ANSWERED',
        description: 'Agent joined',
      }),
  },
  {
    channel: 'call:recording-ready',
    report: (events) =>
      events.callRecordingReady({
        conversationUuid,
        recordingUrl: 'https://recordings.example.com/RE1',
      }),
  },
  {
    channel: 'call:transcription-ready',
    report: (events) =>
      events.callTranscriptionReady({
        conversationUuid,
        transcript: 'Please call me back.',
      }),
  },
];

describe('createCallEventPublisher', () => {
  test('stamps the event and appends it to the call event stream on its channel', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T12:34:56.000Z'));
    const redis = fakeRedis();
    const events = createCallEventPublisher(redis.connection);

    await events.callMissed({
      conversationUuid: 'CAcall1',
      from: '+15555550101',
      to: '+15555550102',
      departmentId: 'dept-1',
      reason: 'caller-hung-up',
    });

    expect(redis.xadd).toHaveBeenCalledExactlyOnceWith(
      'telephony:call-events',
      'MINID',
      '~',
      Date.parse('2026-09-01T12:34:56.000Z'),
      '*',
      'channel',
      'call:missed',
      'payload',
      JSON.stringify({
        conversationUuid: 'CAcall1',
        from: '+15555550101',
        to: '+15555550102',
        departmentId: 'dept-1',
        reason: 'caller-hung-up',
        timestamp: '2026-09-08T12:34:56.000Z',
      }),
    );
    expect(redis.publish).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  test.each(everyEvent)(
    'appends $channel to the stream',
    async ({ channel, report }) => {
      const redis = fakeRedis();

      await report(createCallEventPublisher(redis.connection));

      expect(redis.xadd).toHaveBeenCalledTimes(1);
      expect(appended(redis.xadd.mock.calls[0] ?? [])).toEqual({
        channel,
        payload: expect.objectContaining({
          conversationUuid,
          timestamp: expect.any(String),
        }),
      });
    },
  );

  test('publishes only the end of a call, besides appending it', async () => {
    const redis = fakeRedis();
    const events = createCallEventPublisher(redis.connection);

    for (const { report } of everyEvent) {
      await report(events);
    }

    expect(redis.xadd).toHaveBeenCalledTimes(everyEvent.length);
    expect(redis.publish.mock.calls.map(([channel]) => channel)).toEqual([
      'call:ended',
    ]);
  });

  test('publishes the end of a call after appending it, with the same payload', async () => {
    const redis = fakeRedis();

    await createCallEventPublisher(redis.connection).callEnded({
      conversationUuid,
      duration: 12,
      status: 'completed',
    });

    expect(redis.sent.map(({ command }) => command)).toEqual([
      'xadd',
      'publish',
    ]);
    const append = appended(redis.xadd.mock.calls[0] ?? []);
    expect(redis.publish).toHaveBeenCalledExactlyOnceWith(
      'call:ended',
      JSON.stringify(append.payload),
    );
  });

  test('publishes nothing when the end of a call cannot be appended', async () => {
    const redis = fakeRedis();
    redis.xadd.mockRejectedValueOnce(new Error('Redis unavailable'));

    await expect(
      createCallEventPublisher(redis.connection).callEnded({
        conversationUuid,
        duration: 12,
        status: 'completed',
      }),
    ).rejects.toThrow('Redis unavailable');
    expect(redis.publish).not.toHaveBeenCalled();
  });

  test('appends a hold and a resume on their own channels', async () => {
    const redis = fakeRedis();
    const events = createCallEventPublisher(redis.connection);
    const event = {
      conversationUuid: 'CAcall1',
      userId: 'user-1',
      legUuid: 'CAcall1',
    };

    await events.callHeld(event);
    await events.callResumed(event);

    const reports = redis.xadd.mock.calls.map((args) => appended(args));
    expect(reports.map(({ channel }) => channel)).toEqual([
      'call:held',
      'call:resumed',
    ]);
    expect(reports[0]?.payload).toMatchObject({
      ...event,
      timestamp: expect.any(String),
    });
  });

  test('rejects an event that does not match its schema, sending nothing', async () => {
    const redis = fakeRedis();
    const events = createCallEventPublisher(redis.connection);

    await expect(
      events.callRecordingReady({
        conversationUuid: 'CAcall1',
        recordingUrl: 'not a url',
      }),
    ).rejects.toThrow();
    expect(redis.xadd).not.toHaveBeenCalled();
    expect(redis.publish).not.toHaveBeenCalled();
  });
});
