import type { z } from 'zod';
import { CALL_EVENT_STREAM } from './cache/call-event-stream.js';
import { EVENT_CHANNELS, type EventChannel } from './channels.js';
import {
  type ChannelInput,
  type ChannelPayload,
  EVENT_SCHEMAS,
} from './messages.js';

/** The slice of an ioredis client that appends to the call event stream. */
export interface AppendConnection {
  xadd(key: string, ...args: (string | number)[]): Promise<string | null>;
}

/**
 * The slice of an ioredis client that reads the call event stream. A read
 * blocks, so callers pass a connection of its own (`redis.duplicate()`),
 * never the one used for commands.
 */
export interface ReadConnection {
  xread(
    countToken: 'COUNT',
    count: number,
    blockToken: 'BLOCK',
    milliseconds: number,
    streamsToken: 'STREAMS',
    key: string,
    id: string,
  ): Promise<[key: string, entries: [id: string, fields: string[]][]][] | null>;
}

/** One call event as it was appended: its channel, and its payload for that channel. */
export type StreamedCallEvent = {
  [C in EventChannel]: { channel: C; event: ChannelPayload<C> };
}[EventChannel];

/** Why an entry could not be read as a call event. */
export type UnreadableEntryReason =
  | 'missing-field'
  | 'not-json'
  | 'unknown-channel'
  | 'schema-mismatch';

/**
 * An entry of the stream, in the order it was appended. One that cannot be
 * read is returned rather than dropped, so that the reader passes over it on
 * purpose, and says so, instead of never knowing it was there.
 */
export type EventStreamEntry =
  | ({ id: string; ok: true } & StreamedCallEvent)
  | { id: string; ok: false; reason: UnreadableEntryReason };

export type ReadableEventStreamEntry = Extract<EventStreamEntry, { ok: true }>;

const EVENT_CHANNEL_NAMES: ReadonlySet<string> = new Set(EVENT_CHANNELS);

function isEventChannel(channel: string): channel is EventChannel {
  return EVENT_CHANNEL_NAMES.has(channel);
}

/**
 * A call event checked against its channel's schema, and laid out as the one
 * entry of the stream that carries it.
 */
export type EncodedCallEvent = StreamedCallEvent & {
  /**
   * What `XADD` takes after the stream's key (`CALL_EVENT_STREAM.KEY`): the
   * trim of what is older than the retention, the id, and the entry's two
   * fields. Whoever appends the entry, here or in a script of its own, sends
   * exactly these, so the layout is defined once, beside its reader.
   */
  xaddArgs: Array<string | number>;
};

/**
 * Validate one call event and lay it out as its entry of the stream. Throws a
 * `ZodError` when the payload does not match the channel's schema: that is a
 * programming error in the controller, and an entry nobody can apply helps
 * nobody, so it is caught before anything is sent.
 */
export function encodeCallEvent<C extends EventChannel>(
  channel: C,
  payload: ChannelInput<C>,
): EncodedCallEvent {
  const event = EVENT_SCHEMAS[channel].parse(payload);
  const oldestKept = Date.now() - CALL_EVENT_STREAM.RETENTION_MS;
  return {
    channel,
    event,
    xaddArgs: [
      'MINID',
      '~',
      oldestKept,
      '*',
      'channel',
      channel,
      'payload',
      JSON.stringify(event),
    ],
  } as EncodedCallEvent;
}

/**
 * Validate one call event and append it to the stream, trimming what is older
 * than the retention as it goes. Throws a `ZodError` before anything is sent
 * when the payload does not match the channel's schema. For an event that
 * reports no change of its own; one that reports a change to a call is
 * appended by the write of that change.
 */
export async function appendEvent<C extends EventChannel>(
  connection: AppendConnection,
  channel: C,
  payload: ChannelInput<C>,
): Promise<void> {
  const { xaddArgs } = encodeCallEvent(channel, payload);
  await connection.xadd(CALL_EVENT_STREAM.KEY, ...xaddArgs);
}

/** Reads the pairs of an entry's field list into the two fields it carries. */
function fieldsOf(fields: readonly string[]): {
  channel: string | undefined;
  payload: string | undefined;
} {
  let channel: string | undefined;
  let payload: string | undefined;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const name = fields[i];
    const value = fields[i + 1];
    if (name === 'channel') channel = value;
    if (name === 'payload') payload = value;
  }
  return { channel, payload };
}

function parseEntry(id: string, fields: readonly string[]): EventStreamEntry {
  const { channel, payload } = fieldsOf(fields);
  if (channel === undefined || payload === undefined) {
    return { id, ok: false, reason: 'missing-field' };
  }
  if (!isEventChannel(channel)) {
    return { id, ok: false, reason: 'unknown-channel' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    // The reason is the whole report: the payload is never logged.
    return { id, ok: false, reason: 'not-json' };
  }

  const schema: z.ZodType = EVENT_SCHEMAS[channel];
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { id, ok: false, reason: 'schema-mismatch' };
  }
  return { id, ok: true, channel, event: parsed.data } as EventStreamEntry;
}

/**
 * Read up to `count` entries appended after `afterId`, waiting up to
 * `blockMs` for one when there are none yet. Resolves to the entries in the
 * order they were appended, and to none when the wait ran out.
 */
export async function readEvents(
  connection: ReadConnection,
  afterId: string,
  options: { count: number; blockMs: number },
): Promise<EventStreamEntry[]> {
  const reply = await connection.xread(
    'COUNT',
    options.count,
    'BLOCK',
    options.blockMs,
    'STREAMS',
    CALL_EVENT_STREAM.KEY,
    afterId,
  );
  if (reply === null) {
    return [];
  }

  return reply
    .filter(([key]) => key === CALL_EVENT_STREAM.KEY)
    .flatMap(([, entries]) =>
      entries.map(([id, fields]) => parseEntry(id, fields)),
    );
}
