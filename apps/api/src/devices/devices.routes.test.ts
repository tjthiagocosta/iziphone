import type { PrismaClient } from '@repo/db';
import { RegisteredDeviceSchema } from '@repo/dto';
import { RINGABLE_PHONES } from '@repo/events';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import type { AuthUser } from '../auth/index.js';
import { InMemoryPushSender } from '../push/index.js';
import { fakeDeviceDb } from '../test/fake-device-db.js';
import { fakeRingableRedis } from '../test/fake-ringable-redis.js';
import { createApiRouteApp } from '../test/route-test-helpers.js';
import { userDeviceRoutes } from './devices.routes.js';

const CALL_TOKEN = 'a1'.repeat(32);
const NOTIFICATION_TOKEN = 'b2'.repeat(32);

const alex: AuthUser = {
  id: 'user-1',
  email: 'alex@example.com',
  name: 'Alex Rivera',
  role: 'AGENT',
  emailVerified: true,
};

const registration = {
  platform: 'IOS',
  callPushToken: CALL_TOKEN,
  notificationToken: NOTIFICATION_TOKEN,
  environment: 'PRODUCTION',
  appId: 'com.example.phone',
  appVersion: '1.4.2',
};

/**
 * The routes as `/api/user` mounts them: behind `requireAuth`. The helper's
 * guard signs every request in as `session-1`; another session id stands for
 * the same user signed in somewhere else.
 */
function asSession(sessionId: string): FastifyPluginAsync {
  return async (fastify) => {
    fastify.addHook('preHandler', fastify.requireAuth);
    fastify.addHook('preHandler', async (request) => {
      if (request.session) {
        request.session = {
          ...request.session,
          session: { ...request.session.session, id: sessionId },
        };
      }
    });
    await fastify.register(userDeviceRoutes);
  };
}

function logCapture() {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      level: 'trace',
      stream: {
        write(line: string) {
          lines.push(line);
        },
      },
    },
  };
}

describe('userDeviceRoutes', () => {
  const apps: FastifyInstance[] = [];

  async function appFor(
    db: PrismaClient,
    options: {
      sessionId?: string;
      user?: AuthUser | null;
      logger?: ReturnType<typeof logCapture>['logger'];
      redis?: ReturnType<typeof fakeRingableRedis>;
    } = {},
  ): Promise<FastifyInstance> {
    const app = await createApiRouteApp(
      asSession(options.sessionId ?? 'session-1'),
      {
        db,
        redis: (options.redis ?? fakeRingableRedis()).redis,
        pushSender: new InMemoryPushSender(),
        user: options.user === undefined ? alex : options.user,
        logger: options.logger,
      },
    );
    apps.push(app);
    return app;
  }

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  test.each([
    ['PUT', registration],
    ['DELETE', undefined],
  ] as const)('%s answers 401 without a session', async (method, payload) => {
    const store = fakeDeviceDb();
    const app = await appFor(store.db, { user: null });

    const response = await app.inject({ method, url: '/current', payload });

    expect(response.statusCode).toBe(401);
    expect(store.device.upsert).not.toHaveBeenCalled();
    expect(store.device.deleteMany).not.toHaveBeenCalled();
  });

  test('PUT registers the session’s device and answers it without a token', async () => {
    const store = fakeDeviceDb();
    const app = await appFor(store.db);

    const response = await app.inject({
      method: 'PUT',
      url: '/current',
      payload: registration,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(CALL_TOKEN);
    expect(response.body).not.toContain(NOTIFICATION_TOKEN);
    expect(RegisteredDeviceSchema.strict().parse(response.json())).toEqual(
      expect.objectContaining({
        platform: 'IOS',
        environment: 'PRODUCTION',
        hasNotificationToken: true,
      }),
    );
    expect(store.rows()).toEqual([
      expect.objectContaining({ userId: 'user-1', sessionId: 'session-1' }),
    ]);
  });

  test('PUT twice with the same body is one device', async () => {
    const store = fakeDeviceDb();
    const app = await appFor(store.db);

    const first = await app.inject({
      method: 'PUT',
      url: '/current',
      payload: registration,
    });
    const second = await app.inject({
      method: 'PUT',
      url: '/current',
      payload: registration,
    });

    expect(second.json().id).toBe(first.json().id);
    expect(store.rows()).toHaveLength(1);
  });

  test('a second session of the same user has its own device', async () => {
    const store = fakeDeviceDb();
    const phone = await appFor(store.db, { sessionId: 'session-1' });
    const tablet = await appFor(store.db, { sessionId: 'session-2' });

    await phone.inject({
      method: 'PUT',
      url: '/current',
      payload: registration,
    });
    await tablet.inject({
      method: 'PUT',
      url: '/current',
      payload: {
        ...registration,
        callPushToken: 'c3'.repeat(32),
        notificationToken: null,
      },
    });

    expect(store.rows().map((row) => row.sessionId)).toEqual([
      'session-1',
      'session-2',
    ]);

    const removed = await tablet.inject({ method: 'DELETE', url: '/current' });

    expect(removed.statusCode).toBe(204);
    expect(store.rows()).toEqual([
      expect.objectContaining({
        sessionId: 'session-1',
        callPushToken: CALL_TOKEN,
      }),
    ]);
  });

  test('a body cannot aim at another user or session', async () => {
    const store = fakeDeviceDb();
    const app = await appFor(store.db);

    await app.inject({
      method: 'PUT',
      url: '/current',
      payload: { ...registration, userId: 'user-2', sessionId: 'session-9' },
    });

    expect(store.rows()).toEqual([
      expect.objectContaining({ userId: 'user-1', sessionId: 'session-1' }),
    ]);
  });

  test.each([
    ['a token that is not hex', { callPushToken: `${'a'.repeat(62)}zz` }],
    ['an absurd token', { notificationToken: 'f'.repeat(513) }],
    ['an unknown platform', { platform: 'ANDROID' }],
    ['an unknown environment', { environment: 'STAGING' }],
    ['a bad app identifier', { appId: 'not an id' }],
    ['no body fields at all', null],
  ])(
    'PUT refuses %s with a 400 that quotes no token',
    async (_name, change) => {
      const store = fakeDeviceDb();
      const app = await appFor(store.db);

      const response = await app.inject({
        method: 'PUT',
        url: '/current',
        payload: change === null ? {} : { ...registration, ...change },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'Bad Request',
        message: expect.any(String),
      });
      expect(response.body).not.toContain(CALL_TOKEN);
      expect(response.body).not.toContain('a'.repeat(62));
      expect(response.body).not.toContain('f'.repeat(513));
      expect(store.device.upsert).not.toHaveBeenCalled();
    },
  );

  test('DELETE removes the session’s device', async () => {
    const store = fakeDeviceDb();
    const app = await appFor(store.db);
    await app.inject({ method: 'PUT', url: '/current', payload: registration });

    const response = await app.inject({ method: 'DELETE', url: '/current' });

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(store.rows()).toEqual([]);
  });

  test('DELETE answers 204 when the session has no device', async () => {
    const store = fakeDeviceDb();
    const app = await appFor(store.db);

    const response = await app.inject({ method: 'DELETE', url: '/current' });

    expect(response.statusCode).toBe(204);
  });

  test('logs the device, never a token, at any level', async () => {
    const store = fakeDeviceDb();
    const capture = logCapture();
    const app = await appFor(store.db, { logger: capture.logger });

    const registered = await app.inject({
      method: 'PUT',
      url: '/current',
      payload: registration,
    });
    await app.inject({ method: 'DELETE', url: '/current' });
    const log = capture.lines.join('\n');

    expect(log).toContain(registered.json().id);
    expect(log).toContain('Device registered');
    expect(log).toContain('Device removed');
    expect(log).not.toContain(CALL_TOKEN);
    expect(log).not.toContain(NOTIFICATION_TOKEN);
  });

  test('a registered phone counts as ringable at once, and stops when removed', async () => {
    const store = fakeDeviceDb();
    const redis = fakeRingableRedis();
    const app = await appFor(store.db, { redis });

    await app.inject({ method: 'PUT', url: '/current', payload: registration });

    expect(redis.members(RINGABLE_PHONES.KEY)).toEqual(['user-1']);
    expect(redis.lifetimeMs(RINGABLE_PHONES.KEY)).toBe(
      RINGABLE_PHONES.LIFETIME_MS,
    );

    await app.inject({ method: 'DELETE', url: '/current' });

    expect(redis.members(RINGABLE_PHONES.KEY)).toBeNull();
  });

  test('a failed rewrite of the ringable set does not fail the registration', async () => {
    const store = fakeDeviceDb();
    const redis = fakeRingableRedis();
    redis.failNext(new Error('redis down'));
    const app = await appFor(store.db, { redis });

    const response = await app.inject({
      method: 'PUT',
      url: '/current',
      payload: registration,
    });

    expect(response.statusCode).toBe(200);
    expect(store.rows()).toHaveLength(1);
  });
});
