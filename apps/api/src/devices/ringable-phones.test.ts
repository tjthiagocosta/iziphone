import { RINGABLE_PHONES } from '@repo/events';
import { describe, expect, test, vi } from 'vitest';
import { type DeviceRow, fakeDeviceDb } from '../test/fake-device-db.js';
import { fakeRingableRedis } from '../test/fake-ringable-redis.js';
import {
  RingablePhones,
  ringableUserIds,
  startRingablePhonesSweep,
} from './ringable-phones.js';

const now = new Date('2026-12-03T12:00:00.000Z');

function device(id: string, userId: string, sessionId: string): DeviceRow {
  return {
    id,
    userId,
    sessionId,
    platform: 'IOS',
    callPushToken: id.padEnd(64, '0'),
    notificationToken: null,
    environment: 'PRODUCTION',
    appId: 'com.example.phone',
    appVersion: '1.4.2',
    lastRegisteredAt: now,
    createdAt: now,
  };
}

const devices = [
  device('d1', 'user-2', 'session-1'),
  device('d2', 'user-1', 'session-2'),
  device('d3', 'user-2', 'session-3'),
  device('d4', 'user-3', 'session-4'),
];

describe('ringableUserIds', () => {
  test('names each user with a device once', () => {
    expect(
      ringableUserIds(true, [
        { userId: 'user-2' },
        { userId: 'user-1' },
        { userId: 'user-2' },
      ]),
    ).toEqual(['user-1', 'user-2']);
  });

  test('names nobody on a stack that cannot push', () => {
    expect(ringableUserIds(false, [{ userId: 'user-1' }])).toEqual([]);
  });
});

describe('RingablePhones.refresh', () => {
  function setUp(
    options: {
      configured?: boolean;
      sessionExpiry?: Record<string, Date>;
    } = {},
  ) {
    const store = fakeDeviceDb(
      devices,
      options.sessionExpiry ? { sessionExpiry: options.sessionExpiry } : {},
    );
    const redis = fakeRingableRedis();
    const ringable = new RingablePhones({
      db: store.db,
      redis: redis.redis,
      sender: { configured: options.configured ?? true },
      now: () => now,
    });
    return { store, redis, ringable };
  }

  test('holds every user with a device whose session is alive, and not the one whose expired', async () => {
    const { redis, ringable } = setUp({
      sessionExpiry: { 'session-4': new Date('2026-12-03T11:00:00.000Z') },
    });

    await ringable.refresh();

    expect(redis.members(RINGABLE_PHONES.KEY)).toEqual(['user-1', 'user-2']);
  });

  test('writes the whole set in one transaction that carries its lifetime', async () => {
    const { redis, ringable } = setUp();

    await ringable.refresh();

    expect(redis.transactions).toEqual([
      [
        ['del', RINGABLE_PHONES.KEY],
        ['sadd', RINGABLE_PHONES.KEY, 'user-1', 'user-2', 'user-3'],
        ['pexpire', RINGABLE_PHONES.KEY, RINGABLE_PHONES.LIFETIME_MS],
      ],
    ]);
    expect(redis.lifetimeMs(RINGABLE_PHONES.KEY)).toBe(60_000);
  });

  test('replaces what was there: a user whose last device went is gone from it', async () => {
    const { store, redis, ringable } = setUp();
    await ringable.refresh();

    await store.db.device.deleteMany({ where: { id: 'd4' } });
    await ringable.refresh();

    expect(redis.members(RINGABLE_PHONES.KEY)).toEqual(['user-1', 'user-2']);
  });

  test('leaves no key when nobody has a phone', async () => {
    const { redis, ringable } = setUp({
      sessionExpiry: Object.fromEntries(
        devices.map((row) => [row.sessionId, new Date(0)]),
      ),
    });

    await ringable.refresh();

    expect(redis.members(RINGABLE_PHONES.KEY)).toBeNull();
    expect(redis.transactions).toEqual([[['del', RINGABLE_PHONES.KEY]]]);
  });

  test('a stack with no push key leaves it empty, without reading the devices', async () => {
    const { store, redis, ringable } = setUp({ configured: false });

    await ringable.refresh();

    expect(redis.members(RINGABLE_PHONES.KEY)).toBeNull();
    expect(store.device.findMany).not.toHaveBeenCalled();
  });

  test('says so when the write fails', async () => {
    const { redis, ringable } = setUp();
    redis.failNext(new Error('redis down'));

    await expect(ringable.refresh()).rejects.toThrow('redis down');
  });
});

describe('startRingablePhonesSweep', () => {
  test('rewrites at once and again every interval, through a failed round', async () => {
    const refresh = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValue();
    const log = { error: vi.fn() };

    const sweep = startRingablePhonesSweep({ refresh }, log, {
      intervalMs: 10,
    });
    await vi.waitFor(() =>
      expect(refresh.mock.calls.length).toBeGreaterThan(3),
    );
    sweep.stop();

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'Could not rewrite the users with a phone that can be rung',
    );
  });

  test('stops when told', async () => {
    const refresh = vi.fn(async () => {});

    const sweep = startRingablePhonesSweep(
      { refresh },
      { error: vi.fn() },
      { intervalMs: 10 },
    );
    sweep.stop();
    const calls = refresh.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(refresh.mock.calls.length).toBe(calls);
  });

  test('uses the refresh interval the controller expects', async () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn(async () => {});
      const sweep = startRingablePhonesSweep({ refresh }, { error: vi.fn() });

      await vi.advanceTimersByTimeAsync(RINGABLE_PHONES.REFRESH_INTERVAL_MS);
      sweep.stop();

      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
