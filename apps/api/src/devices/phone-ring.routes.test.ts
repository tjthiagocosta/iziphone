import { RingPhonesResponseSchema } from '@repo/dto';
import { RINGABLE_PHONES } from '@repo/events';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { InMemoryPushSender, type PushSender } from '../push/index.js';
import { internalApiRoutes } from '../routes.js';
import { type DeviceRow, fakeDeviceDb } from '../test/fake-device-db.js';
import { fakeRingableRedis } from '../test/fake-ringable-redis.js';
import {
  createApiRouteApp,
  testApiConfig,
} from '../test/route-test-helpers.js';

const INTERNAL_TOKEN = testApiConfig.internalApiToken;
const registered = new Date('2026-12-01T09:00:00.000Z');

function device(
  id: string,
  userId: string,
  sessionId: string,
  callPushToken: string,
): DeviceRow {
  return {
    id,
    userId,
    sessionId,
    platform: 'IOS',
    callPushToken,
    notificationToken: null,
    environment: 'PRODUCTION',
    appId: 'com.example.phone',
    appVersion: '1.4.2',
    lastRegisteredAt: registered,
    createdAt: registered,
  };
}

const ring = {
  userIds: ['user-1', 'user-2'],
  offeredAt: '2026-12-03T12:00:00.000Z',
  call: {
    conversationUuid: 'conv-1',
    from: '+15555550123',
    to: '+15555550100',
    routingType: 'USER',
    userId: 'user-1',
    userName: 'Alex Rivera',
  },
};

/** The `/internal` group as the API mounts it, behind the shared token. */
const internalGroup: FastifyPluginAsync = async (fastify) => {
  await fastify.register(internalApiRoutes, { token: INTERNAL_TOKEN });
};

describe('POST /internal/phones/ring', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function appWith(pushSender: PushSender, rows: DeviceRow[] = []) {
    const store = fakeDeviceDb(rows);
    const redis = fakeRingableRedis();
    const app = await createApiRouteApp(internalGroup, {
      db: store.db,
      redis: redis.redis,
      pushSender,
    });
    apps.push(app);
    return { app, store, redis };
  }

  function post(
    app: FastifyInstance,
    payload: unknown,
    token = INTERNAL_TOKEN,
  ) {
    return app.inject({
      method: 'POST',
      url: '/internal/phones/ring',
      headers: { authorization: `Bearer ${token}` },
      payload: payload as object,
    });
  }

  test('rings the users’ phones and says how many it tried and how many were taken', async () => {
    const sender = new InMemoryPushSender((push) =>
      push.deviceToken === 'b2'.repeat(32)
        ? {
            outcome: 'transient',
            status: 503,
            reason: 'Shutdown',
            apnsId: null,
          }
        : { outcome: 'accepted', apnsId: null },
    );
    const { app } = await appWith(sender, [
      device('device-1', 'user-1', 'session-1', 'a1'.repeat(32)),
      device('device-2', 'user-2', 'session-2', 'b2'.repeat(32)),
      device('device-3', 'user-3', 'session-3', 'c3'.repeat(32)),
    ]);

    const response = await post(app, ring);

    expect(response.statusCode).toBe(200);
    expect(RingPhonesResponseSchema.strict().parse(response.json())).toEqual({
      devices: 2,
      sent: 1,
    });
    expect(response.body).not.toContain('a1'.repeat(32));
  });

  test('answers 200 even when every push failed', async () => {
    const sender = new InMemoryPushSender(() => ({
      outcome: 'transient',
      status: null,
      reason: 'Timeout',
      apnsId: null,
    }));
    const { app } = await appWith(sender, [
      device('device-1', 'user-1', 'session-1', 'a1'.repeat(32)),
    ]);

    const response = await post(app, ring);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ devices: 1, sent: 0 });
  });

  test('a device the push service says is gone is removed, and its user leaves the ringable set', async () => {
    const sender = new InMemoryPushSender(() => ({
      outcome: 'device-gone',
      reason: 'Unregistered',
      apnsId: null,
      goneSince: null,
    }));
    const { app, store, redis } = await appWith(sender, [
      device('device-1', 'user-1', 'session-1', 'a1'.repeat(32)),
      device('device-3', 'user-3', 'session-3', 'c3'.repeat(32)),
    ]);

    await post(app, ring);

    expect(store.rows().map((row) => row.id)).toEqual(['device-3']);
    expect(redis.members(RINGABLE_PHONES.KEY)).toEqual(['user-3']);
  });

  test('a stack with no push key answers zeros without reading the database', async () => {
    const { app, store } = await appWith(
      {
        configured: false,
        send: async () => ({ outcome: 'not-configured' }),
        close: async () => {},
      },
      [device('device-1', 'user-1', 'session-1', 'a1'.repeat(32))],
    );

    const response = await post(app, ring);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ devices: 0, sent: 0 });
    expect(store.device.findMany).not.toHaveBeenCalled();
  });

  test.each([
    ['without the internal token', undefined],
    ['with a wrong one', 'not-the-internal-token-value'],
  ])('answers 401 %s', async (_case, token) => {
    const sender = new InMemoryPushSender();
    const { app, store } = await appWith(sender);

    const response =
      token === undefined
        ? await app.inject({
            method: 'POST',
            url: '/internal/phones/ring',
            payload: ring,
          })
        : await post(app, ring, token);

    expect(response.statusCode).toBe(401);
    expect(store.device.findMany).not.toHaveBeenCalled();
    expect(sender.sent).toEqual([]);
  });

  test.each([
    ['no users', { ...ring, userIds: [] }],
    [
      'too many users',
      { ...ring, userIds: Array.from({ length: 101 }, (_, i) => `user-${i}`) },
    ],
    ['no offer', { userIds: ring.userIds, offeredAt: ring.offeredAt }],
    ['a time that is not one', { ...ring, offeredAt: 'yesterday' }],
    [
      'an offer with no caller',
      { ...ring, call: { conversationUuid: 'conv-1' } },
    ],
  ])('answers 400 to a body with %s', async (_case, body) => {
    const sender = new InMemoryPushSender();
    const { app } = await appWith(sender);

    const response = await post(app, body);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'Bad Request',
      message: expect.any(String),
    });
    expect(sender.sent).toEqual([]);
  });
});
