import { CHANNELS } from '@repo/events';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ZodError } from 'zod';
import {
  type CallEventPublisher,
  createCallEventPublisher,
  encodeForWrite,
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

/** One report of every kind the publisher appends by itself. */
const everyAppend: Array<{
  channel: string;
  report: (events: CallEventPublisher) => Promise<void>;
}> = [
  {
    channel: 'call:participant-status',
    report: (events) =>
      events.callParticipantStatus({
        conversationUuid,
        participantType: 'agent',
        participantId: 'user-1',
        status: 'ringing',
        eventType: 'DIAL_RINGING',
        description: 'Agent ringing',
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
  afterEach(() => {
    vi.useRealTimers();
  });

  test('stamps the event and appends it to the call event stream on its channel', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T12:34:56.000Z'));
    const redis = fakeRedis();
    const events = createCallEventPublisher(redis.connection);

    await events.callRecordingReady({
      conversationUuid: 'CAcall1',
      recordingUrl: 'https://recordings.example.com/RE1',
      context: 'voicemail',
    });

    expect(redis.xadd).toHaveBeenCalledExactlyOnceWith(
      'telephony:call-events',
      'MINID',
      '~',
      Date.parse('2026-09-01T12:34:56.000Z'),
      '*',
      'channel',
      'call:recording-ready',
      'payload',
      JSON.stringify({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://recordings.example.com/RE1',
        context: 'voicemail',
        timestamp: '2026-09-08T12:34:56.000Z',
      }),
    );
    expect(redis.publish).not.toHaveBeenCalled();
  });

  test.each(everyAppend)(
    'appends $channel to the stream, and publishes nothing',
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
      expect(redis.publish).not.toHaveBeenCalled();
    },
  );

  test('announces the end of a call as it was appended, and appends nothing', async () => {
    const redis = fakeRedis();
    const ended = {
      conversationUuid,
      duration: 12,
      status: 'completed',
      timestamp: '2026-09-08T12:34:56.000Z',
    } as const;

    await createCallEventPublisher(redis.connection).announceCallEnded(ended);

    expect(redis.publish).toHaveBeenCalledExactlyOnceWith(
      'call:ended',
      JSON.stringify(ended),
    );
    expect(redis.xadd).not.toHaveBeenCalled();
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

describe('encodeForWrite', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('stamps the event with the time it is encoded and lays it out for the stream', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T12:34:56.000Z'));

    const encoded = encodeForWrite({
      channel: CHANNELS.CALL_MISSED,
      event: {
        conversationUuid,
        from: '+15555550101',
        to: '+15555550102',
        reason: 'caller-hung-up',
      },
    });

    const event = {
      conversationUuid,
      from: '+15555550101',
      to: '+15555550102',
      reason: 'caller-hung-up',
      timestamp: '2026-09-08T12:34:56.000Z',
    };
    expect(encoded).toEqual({
      channel: 'call:missed',
      event,
      xaddArgs: [
        'MINID',
        '~',
        Date.parse('2026-09-01T12:34:56.000Z'),
        '*',
        'channel',
        'call:missed',
        'payload',
        JSON.stringify(event),
      ],
    });
  });

  test('refuses an event that does not match its schema', () => {
    expect(() =>
      encodeForWrite({
        channel: CHANNELS.CALL_ENDED,
        event: { conversationUuid, duration: -1, status: 'completed' },
      }),
    ).toThrow(ZodError);
  });
});
