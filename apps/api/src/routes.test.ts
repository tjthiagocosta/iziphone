import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { adminApiRoutes, userApiRoutes } from './routes.js';
import {
  createApiRouteApp,
  defaultAuthUser,
} from './test/route-test-helpers.js';

const emptyDb = { phoneNumber: {}, user: {}, department: {} };

describe('route groups', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  test.each(['/message-senders', '/call-lines'])(
    'user routes reject requests without an authenticated user (%s)',
    async (url) => {
      app = await createApiRouteApp(userApiRoutes, { user: null, db: emptyDb });

      const response = await app.inject({ method: 'GET', url });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: 'Unauthorized',
        message: 'Authentication required',
      });
    },
  );

  test('the teammate list is for signed-in users only', async () => {
    app = await createApiRouteApp(userApiRoutes, { user: null, db: emptyDb });

    const response = await app.inject({ method: 'GET', url: '/teammates' });

    expect(response.statusCode).toBe(401);
  });

  test('a user’s own call settings are for signed-in users only', async () => {
    app = await createApiRouteApp(userApiRoutes, { user: null, db: emptyDb });

    const response = await app.inject({
      method: 'PATCH',
      url: '/call-settings',
      payload: { callWaiting: true },
    });

    expect(response.statusCode).toBe(401);
  });

  test.each(['PUT', 'DELETE'] as const)(
    'the session’s device is for signed-in users only (%s)',
    async (method) => {
      app = await createApiRouteApp(userApiRoutes, { user: null, db: emptyDb });

      const response = await app.inject({ method, url: '/devices/current' });

      expect(response.statusCode).toBe(401);
    },
  );

  test.each([
    ['/departments/dept-1/settings', { callWaiting: true }],
    ['/departments/dept-1/agents/user-2', { active: false }],
  ])('only an admin changes %s', async (url, payload) => {
    app = await createApiRouteApp(adminApiRoutes, {
      user: { ...defaultAuthUser, role: 'SUPERVISOR' },
      db: emptyDb,
    });

    const response = await app.inject({ method: 'PATCH', url, payload });

    expect(response.statusCode).toBe(403);
  });

  test.each([
    ['GET', '/stats'],
    ['POST', '/phone-numbers/phone-1/remove'],
  ] as const)(
    'admin routes reject users without the ADMIN role (%s %s)',
    async (method, url) => {
      app = await createApiRouteApp(adminApiRoutes, {
        user: { ...defaultAuthUser, role: 'AGENT' },
        db: emptyDb,
      });

      const response = await app.inject({ method, url });

      expect(response.statusCode).toBe(403);
    },
  );
});
