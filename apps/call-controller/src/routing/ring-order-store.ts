import { RING_ORDER } from '@repo/events';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { type Rotation, takeRoundRobinTurn } from './ring-order.js';

/*
 * The runtime state the one-at-a-time ring orders read, in Redis under the
 * `RING_ORDER` keys of `@repo/events`: each round-robin department's
 * rotation, and when each user's last call ended. Like availability, neither
 * survives a Redis flush, and nothing needs it to: a rotation starts again
 * from the first member, and a user with no call on record counts as idle
 * the longest.
 *
 * A turn of the rotation is decided in `takeRoundRobinTurn` from what was
 * read, and written only if nobody wrote the rotation since; otherwise it is
 * decided again. Two calls arriving together therefore never start with the
 * same member because of a race.
 */

export type RingOrderRedis = Pick<Redis, 'eval'>;

/** How many times a turn is decided again after another call took one first. */
export const ROTATION_WRITE_ATTEMPTS = 10;

// Lua numbers print with 14 significant digits by default; a time in
// milliseconds has 13, but `%.0f` keeps it whole whatever it grows to.
const NOW = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`;

/** KEYS: rotation. Returns the stored rotation, or nil. */
export const READ_ROTATION_SCRIPT = `
return redis.call('GET', KEYS[1])
`;

/**
 * KEYS: rotation. ARGV: the rotation as it was read ('' for none), the
 * rotation to write. Writes it only if the stored one is still what was read.
 * Returns 1 if it wrote, 0 if another call took a turn meanwhile.
 */
export const WRITE_ROTATION_SCRIPT = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

/** KEYS: the last call end of each user. Sets each to now on Redis's clock. */
export const RECORD_CALL_ENDS_SCRIPT = `${NOW}
local at = string.format('%.0f', now)
for i = 1, #KEYS do
  redis.call('SET', KEYS[i], at)
end
return at
`;

/** KEYS: the last call end of each user. Returns each, '' for none, in order. */
export const READ_CALL_ENDS_SCRIPT = `
local ends = {}
for i = 1, #KEYS do
  ends[i] = redis.call('GET', KEYS[i]) or ''
end
return ends
`;

const StoredRotationSchema = z.object({
  members: z.string(),
  next: z.number().int().nonnegative(),
});

export class RingOrderStore {
  constructor(private readonly redis: RingOrderRedis) {}

  /**
   * A call reached the ring of a round-robin department: take its turn of
   * the department's rotation over `memberOrder`, the whole member order.
   * Resolves to the rank (from 0) the call starts with.
   */
  async takeRoundRobinStart(
    departmentId: string,
    memberOrder: readonly string[],
  ): Promise<number> {
    const key = `${RING_ORDER.ROTATION_KEY_PREFIX}${departmentId}`;

    for (let attempt = 1; attempt <= ROTATION_WRITE_ATTEMPTS; attempt += 1) {
      const read: unknown = await this.redis.eval(READ_ROTATION_SCRIPT, 1, key);
      const raw = typeof read === 'string' ? read : '';
      const turn = takeRoundRobinTurn(parseRotation(raw), memberOrder);
      const written = await this.redis.eval(
        WRITE_ROTATION_SCRIPT,
        1,
        key,
        raw,
        JSON.stringify(turn.rotation),
      );
      if (Number(written) === 1) {
        return turn.start;
      }
    }

    throw new Error(
      `Could not take a round-robin turn for department ${departmentId} in ${ROTATION_WRITE_ATTEMPTS} attempts`,
    );
  }

  /**
   * These users just stopped talking on a call: their last call ended now,
   * on Redis's clock.
   */
  async recordCallEnds(userIds: readonly string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await this.redis.eval(
      RECORD_CALL_ENDS_SCRIPT,
      userIds.length,
      ...userIds.map(lastCallEndKey),
    );
  }

  /**
   * When each of these users' last call ended, in ms on Redis's clock, for
   * those with one on record.
   */
  async lastCallEnds(userIds: readonly string[]): Promise<Map<string, number>> {
    if (userIds.length === 0) {
      return new Map();
    }
    const reply = await this.redis.eval(
      READ_CALL_ENDS_SCRIPT,
      userIds.length,
      ...userIds.map(lastCallEndKey),
    );
    if (!Array.isArray(reply) || reply.length !== userIds.length) {
      throw new Error('Redis answered the last call ends unreadably');
    }

    const ends = new Map<string, number>();
    userIds.forEach((userId, index) => {
      const endedAt = Number(reply[index]);
      if (reply[index] !== '' && Number.isFinite(endedAt)) {
        ends.set(userId, endedAt);
      }
    });
    return ends;
  }
}

/**
 * A stored rotation, or null for none and for one that is not a rotation:
 * the next call then starts again from the first member, as after a flush.
 */
function parseRotation(raw: string): Rotation | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = StoredRotationSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    // Not JSON: as unusable as a value of the wrong shape, and handled alike.
    return null;
  }
}

function lastCallEndKey(userId: string): string {
  return `${RING_ORDER.LAST_CALL_END_KEY_PREFIX}${userId}`;
}
