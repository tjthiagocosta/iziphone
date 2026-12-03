import { RING_ORDER } from '@repo/events';
import { describe, expect, test, vi } from 'vitest';
import { createFakeRingOrderRedis } from '../test/fake-ring-order-redis.js';
import {
  RingOrderStore,
  ROTATION_WRITE_ATTEMPTS,
  WRITE_ROTATION_SCRIPT,
} from './ring-order-store.js';

const members = ['user-a', 'user-b', 'user-c'];

function buildStore() {
  const fake = createFakeRingOrderRedis();
  return { store: new RingOrderStore(fake.redis), ...fake };
}

describe('RingOrderStore', () => {
  describe('the round-robin rotation', () => {
    test('each call takes the next start, wrapping round', async () => {
      const { store } = buildStore();
      const starts: number[] = [];
      for (let call = 0; call < 4; call += 1) {
        starts.push(await store.takeRoundRobinStart('dept-1', members));
      }

      expect(starts).toEqual([0, 1, 2, 0]);
    });

    test('two calls taking a start at the same time get different starts', async () => {
      const { store, redis } = buildStore();

      const starts = await Promise.all([
        store.takeRoundRobinStart('dept-1', members),
        store.takeRoundRobinStart('dept-1', members),
        store.takeRoundRobinStart('dept-1', members),
      ]);

      expect([...starts].sort()).toEqual([0, 1, 2]);
      // They did race: some turn was decided on a rotation already taken.
      const writes = vi
        .mocked(redis.eval)
        .mock.calls.filter(([script]) => script === WRITE_ROTATION_SCRIPT);
      expect(writes.length).toBeGreaterThan(3);
    });

    test('a change of members starts the rotation again from the first member', async () => {
      const { store } = buildStore();
      await store.takeRoundRobinStart('dept-1', members);
      await store.takeRoundRobinStart('dept-1', members);

      await expect(
        store.takeRoundRobinStart('dept-1', ['user-a', 'user-c']),
      ).resolves.toBe(0);
      await expect(
        store.takeRoundRobinStart('dept-1', ['user-a', 'user-c']),
      ).resolves.toBe(1);
    });

    test('each department has a rotation of its own', async () => {
      const { store, strings } = buildStore();
      await store.takeRoundRobinStart('dept-1', members);

      await expect(store.takeRoundRobinStart('dept-2', members)).resolves.toBe(
        0,
      );
      expect([...strings.keys()].sort()).toEqual([
        `${RING_ORDER.ROTATION_KEY_PREFIX}dept-1`,
        `${RING_ORDER.ROTATION_KEY_PREFIX}dept-2`,
      ]);
    });

    test('a stored value that is not a rotation starts again from the first member', async () => {
      const { store, strings } = buildStore();
      strings.set(`${RING_ORDER.ROTATION_KEY_PREFIX}dept-1`, 'not json');

      await expect(store.takeRoundRobinStart('dept-1', members)).resolves.toBe(
        0,
      );
      await expect(store.takeRoundRobinStart('dept-1', members)).resolves.toBe(
        1,
      );
    });

    test('gives up after the turn was taken from under it every time', async () => {
      const { store, redis } = buildStore();
      const run = vi.mocked(redis.eval).getMockImplementation();
      vi.mocked(redis.eval).mockImplementation(async (script, ...rest) =>
        script === WRITE_ROTATION_SCRIPT ? 0 : run?.(script, ...rest),
      );

      await expect(
        store.takeRoundRobinStart('dept-1', members),
      ).rejects.toThrow(/round-robin turn/);
      expect(
        vi
          .mocked(redis.eval)
          .mock.calls.filter(([script]) => script === WRITE_ROTATION_SCRIPT),
      ).toHaveLength(ROTATION_WRITE_ATTEMPTS);
    });
  });

  describe('the last call ends', () => {
    test('nobody has a last call end before one is recorded', async () => {
      const { store } = buildStore();

      await expect(store.lastCallEnds(['user-a'])).resolves.toEqual(new Map());
    });

    test('a call end is recorded on Redis’s clock, and the latest one counts', async () => {
      const { store, clock } = buildStore();
      const start = clock.now;
      await store.recordCallEnds(['user-a', 'user-b']);
      clock.now += 60_000;
      await store.recordCallEnds(['user-b']);

      await expect(
        store.lastCallEnds(['user-a', 'user-b', 'user-c']),
      ).resolves.toEqual(
        new Map([
          ['user-a', start],
          ['user-b', start + 60_000],
        ]),
      );
    });

    test('asks Redis nothing for nobody', async () => {
      const { store, redis } = buildStore();

      await store.recordCallEnds([]);
      await expect(store.lastCallEnds([])).resolves.toEqual(new Map());
      expect(redis.eval).not.toHaveBeenCalled();
    });
  });
});
