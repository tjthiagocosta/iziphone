import { RINGABLE_PHONES } from '@repo/events';
import { describe, expect, test, vi } from 'vitest';
import { createFakeAvailabilityRedis } from '../test/fake-availability-redis.js';
import { createRingablePhones } from './ringable-phones.js';

function buildReader(withPhone?: string[]) {
  const fake = createFakeAvailabilityRedis();
  if (withPhone) {
    fake.sets.set(RINGABLE_PHONES.KEY, new Set(withPhone));
  }
  return { phones: createRingablePhones(fake.redis), ...fake };
}

describe('createRingablePhones', () => {
  test('answers which of the users asked about have a phone', async () => {
    const { phones } = buildReader(['user-1', 'user-3', 'user-9']);

    await expect(
      phones.usersWithPhone(['user-1', 'user-2', 'user-3']),
    ).resolves.toEqual(new Set(['user-1', 'user-3']));
  });

  test('takes a set nobody wrote, or one that ran out, for nobody having one', async () => {
    const { phones } = buildReader();

    await expect(phones.usersWithPhone(['user-1', 'user-2'])).resolves.toEqual(
      new Set(),
    );
  });

  test('asks about a whole batch in one trip, from the shared key', async () => {
    const { phones, redis } = buildReader(['user-2']);

    await phones.usersWithPhone(['user-1', 'user-2', 'user-3']);

    expect(redis.smismember).toHaveBeenCalledExactlyOnceWith(
      'phones:ringable',
      'user-1',
      'user-2',
      'user-3',
    );
  });

  test('asks Redis nothing about nobody', async () => {
    const { phones, redis } = buildReader(['user-1']);

    await expect(phones.usersWithPhone([])).resolves.toEqual(new Set());
    expect(vi.mocked(redis.smismember)).not.toHaveBeenCalled();
  });
});
