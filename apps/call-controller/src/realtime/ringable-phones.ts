import { RINGABLE_PHONES } from '@repo/events';
import type { Redis } from 'ioredis';

/*
 * Which users have a phone the stack can ring, read from the set the API
 * keeps in Redis (`RINGABLE_PHONES`). The controller only reads it: the
 * devices and their push tokens stay with the API. A set that is not there,
 * because nothing wrote it yet or the API stopped refreshing it, means
 * nobody has one.
 */

export type RingablePhonesRedis = Pick<Redis, 'smismember'>;

export interface RingablePhones {
  /** Those of these users who have a phone that can be rung, in one trip. */
  usersWithPhone(userIds: readonly string[]): Promise<ReadonlySet<string>>;
}

export function createRingablePhones(
  redis: RingablePhonesRedis,
): RingablePhones {
  return {
    async usersWithPhone(userIds) {
      // SMISMEMBER needs at least one member to ask about.
      if (userIds.length === 0) {
        return new Set();
      }
      const members = await redis.smismember(RINGABLE_PHONES.KEY, ...userIds);
      return new Set(userIds.filter((_, index) => members[index] === 1));
    },
  };
}
