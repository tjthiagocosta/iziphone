import type { Redis } from 'ioredis';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ZodError } from 'zod';
import { CALL_EVENT_STREAM } from './cache/call-event-stream.js';
import { CHANNELS } from './channels.js';
import {
  type AppendConnection,
  appendEvent,
  encodeCallEvent,
  type ReadConnection,
  readEvents,
} from './stream.js';

/* ioredis clients must satisfy the connection slices without adapters. */
const _appendConnection: AppendConnection = {} as Redis;
const _readConnection: ReadConnection = {} as Redis;

const endedEvent = {
  conversationUuid: 'conv-1',
  duration: 42,
  status: 'completed',
  timestamp: '2026-04-21T12:00:00.000Z',
} as const;

type XreadReply = Awaited<ReturnType<ReadConnection['xread']>>;

/** A connection whose read answers with `reply`, as ioredis hands it over. */
function readingConnection(reply: XreadReply) {
  return { xread: vi.fn(async () => reply) };
}

function entry(id: string, fields: Record<string, string>) {
  return [id, Object.entries(fields).flat()] as [string, string[]];
}

describe('appendEvent', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('validates the event and appends it, trimming what is past the retention', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-21T12:00:00.000Z'));
    const connection = { xadd: vi.fn(async () => '1776772800000-0') };

    await appendEvent(connection, CHANNELS.CALL_ENDED, endedEvent);

    expect(connection.xadd).toHaveBeenCalledExactlyOnceWith(
      'telephony:call-events',
      'MINID',
      '~',
      Date.parse('2026-04-14T12:00:00.000Z'),
      '*',
      'channel',
      'call:ended',
      'payload',
      JSON.stringify(endedEvent),
    );
  });

  test('applies schema defaults before appending', async () => {
    const connection = { xadd: vi.fn(async () => '1-0') };

    await appendEvent(connection, CHANNELS.CALL_INCOMING, {
      conversationUuid: 'conv-1',
      from: '+15555550100',
      to: '+15555550199',
      timestamp: '2026-04-21T12:00:00.000Z',
    });

    const payload = connection.xadd.mock.calls[0]?.at(-1);
    expect(JSON.parse(String(payload))).toMatchObject({
      direction: 'inbound',
    });
  });

  test('refuses an event that does not match its channel, sending nothing', async () => {
    const connection = { xadd: vi.fn(async () => '1-0') };

    await expect(
      appendEvent(connection, CHANNELS.CALL_ENDED, {
        ...endedEvent,
        status: 'dropped' as 'completed',
      }),
    ).rejects.toBeInstanceOf(ZodError);
    expect(connection.xadd).not.toHaveBeenCalled();
  });
});

describe('encodeCallEvent', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('lays the event out as what XADD takes after the key, the same as an append sends', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-21T12:00:00.000Z'));
    const connection = { xadd: vi.fn(async () => '1-0') };

    const encoded = encodeCallEvent(CHANNELS.CALL_ENDED, endedEvent);
    await appendEvent(connection, CHANNELS.CALL_ENDED, endedEvent);

    expect(encoded).toEqual({
      channel: 'call:ended',
      event: endedEvent,
      xaddArgs: [
        'MINID',
        '~',
        Date.parse('2026-04-14T12:00:00.000Z'),
        '*',
        'channel',
        'call:ended',
        'payload',
        JSON.stringify(endedEvent),
      ],
    });
    expect(connection.xadd).toHaveBeenCalledExactlyOnceWith(
      CALL_EVENT_STREAM.KEY,
      ...encoded.xaddArgs,
    );
  });

  test('carries the event with its defaults, as the reader will read it back', async () => {
    const encoded = encodeCallEvent(CHANNELS.CALL_INCOMING, {
      conversationUuid: 'conv-1',
      from: '+15555550100',
      to: '+15555550199',
      timestamp: '2026-04-21T12:00:00.000Z',
    });
    // The fields an append writes, as Redis hands them back to a read.
    const fields = encoded.xaddArgs.slice(4).map(String);

    const [read] = await readEvents(
      readingConnection([[CALL_EVENT_STREAM.KEY, [['1-0', fields]]]]),
      '0-0',
      { count: 1, blockMs: 1 },
    );

    expect(encoded.event).toMatchObject({ direction: 'inbound' });
    expect(read).toEqual({
      id: '1-0',
      ok: true,
      channel: encoded.channel,
      event: encoded.event,
    });
  });

  test('refuses an event that does not match its channel', () => {
    expect(() =>
      encodeCallEvent(CHANNELS.CALL_ENDED, {
        ...endedEvent,
        duration: -1,
      }),
    ).toThrow(ZodError);
  });
});

describe('readEvents', () => {
  test('asks for entries after the given id, blocking for the given time', async () => {
    const connection = readingConnection(null);

    await readEvents(connection, '1700000000000-3', {
      count: 100,
      blockMs: 5000,
    });

    expect(connection.xread).toHaveBeenCalledExactlyOnceWith(
      'COUNT',
      100,
      'BLOCK',
      5000,
      'STREAMS',
      CALL_EVENT_STREAM.KEY,
      '1700000000000-3',
    );
  });

  test('reads a wait that ran out as no entries', async () => {
    await expect(
      readEvents(readingConnection(null), '0-0', { count: 1, blockMs: 1 }),
    ).resolves.toEqual([]);
  });

  test('returns valid entries in order, parsed for their channel', async () => {
    const connection = readingConnection([
      [
        CALL_EVENT_STREAM.KEY,
        [
          entry('1-0', {
            channel: 'call:incoming',
            payload: JSON.stringify({
              conversationUuid: 'conv-1',
              from: '+15555550100',
              to: '+15555550199',
              timestamp: '2026-04-21T12:00:00.000Z',
            }),
          }),
          entry('2-0', {
            channel: 'call:ended',
            payload: JSON.stringify(endedEvent),
          }),
        ],
      ],
    ]);

    await expect(
      readEvents(connection, '0-0', { count: 10, blockMs: 1 }),
    ).resolves.toEqual([
      {
        id: '1-0',
        ok: true,
        channel: 'call:incoming',
        event: {
          conversationUuid: 'conv-1',
          from: '+15555550100',
          to: '+15555550199',
          direction: 'inbound',
          timestamp: '2026-04-21T12:00:00.000Z',
        },
      },
      { id: '2-0', ok: true, channel: 'call:ended', event: endedEvent },
    ]);
  });

  test('returns an entry it cannot read, with the reason, instead of dropping it', async () => {
    const connection = readingConnection([
      [
        CALL_EVENT_STREAM.KEY,
        [
          entry('1-0', {
            channel: 'call:ended',
            payload: '{not json +15555550100',
          }),
          entry('2-0', { channel: 'call:nonsense', payload: '{}' }),
          entry('3-0', {
            channel: 'call:hangup',
            payload: JSON.stringify({
              conversationUuid: 'conv-1',
              initiatedBy: 'user-1',
            }),
          }),
          entry('4-0', {
            channel: 'message:activity',
            payload: JSON.stringify({}),
          }),
          entry('5-0', {
            channel: 'call:ended',
            payload: JSON.stringify({ ...endedEvent, status: 'dropped' }),
          }),
          entry('6-0', { channel: 'call:ended' }),
          entry('7-0', { channel: 'call:ended', payload: '{}' }),
        ],
      ],
    ]);

    await expect(
      readEvents(connection, '0-0', { count: 10, blockMs: 1 }),
    ).resolves.toEqual([
      { id: '1-0', ok: false, reason: 'not-json' },
      { id: '2-0', ok: false, reason: 'unknown-channel' },
      { id: '3-0', ok: false, reason: 'unknown-channel' },
      { id: '4-0', ok: false, reason: 'unknown-channel' },
      { id: '5-0', ok: false, reason: 'schema-mismatch' },
      { id: '6-0', ok: false, reason: 'missing-field' },
      { id: '7-0', ok: false, reason: 'schema-mismatch' },
    ]);
  });

  test('keeps an entry valid around one it cannot read, in their order', async () => {
    const valid = entry('3-0', {
      channel: 'call:ended',
      payload: JSON.stringify(endedEvent),
    });
    const connection = readingConnection([
      [
        CALL_EVENT_STREAM.KEY,
        [entry('2-0', { channel: 'call:ended', payload: 'x' }), valid],
      ],
    ]);

    const entries = await readEvents(connection, '0-0', {
      count: 10,
      blockMs: 1,
    });

    expect(entries.map(({ id, ok }) => [id, ok])).toEqual([
      ['2-0', false],
      ['3-0', true],
    ]);
  });
});
