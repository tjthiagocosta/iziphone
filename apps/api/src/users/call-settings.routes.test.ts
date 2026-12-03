import { CallSettingsSchema } from '@repo/dto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AuthUser } from '../auth/index.js';
import { RoutingCacheService } from '../routing/index.js';
import {
  createApiRouteApp,
  withAuthenticatedUser,
} from '../test/route-test-helpers.js';
import { userCallSettingsRoutes } from './call-settings.routes.js';

const agent: AuthUser = {
  id: 'user-7',
  email: 'agent@example.com',
  name: 'Agent Seven',
  role: 'AGENT',
  emailVerified: true,
};

describe('userCallSettingsRoutes', () => {
  let app: FastifyInstance;
  const findFirst = vi.fn();
  const updateMany = vi.fn();
  let refreshUser: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    findFirst.mockResolvedValue({ callWaiting: false });
    updateMany.mockResolvedValue({ count: 1 });
    refreshUser = vi
      .spyOn(RoutingCacheService.prototype, 'refreshUser')
      .mockResolvedValue(undefined);
    app = await createApiRouteApp(
      withAuthenticatedUser(userCallSettingsRoutes, agent),
      { user: agent, db: { user: { findFirst, updateMany } } as never },
    );
  });

  afterEach(async () => {
    refreshUser.mockRestore();
    await app.close();
  });

  test('reads the signed-in user’s own settings', async () => {
    findFirst.mockResolvedValue({ callWaiting: true });

    const response = await app.inject({ method: 'GET', url: '/' });

    expect(response.statusCode).toBe(200);
    expect(CallSettingsSchema.parse(response.json())).toEqual({
      callWaiting: true,
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'user-7', deletedAt: null },
      select: { callWaiting: true },
    });
  });

  test.each([true, false])(
    'stores call waiting %s for the signed-in user and refreshes their own numbers',
    async (callWaiting) => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/',
        payload: { callWaiting },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ callWaiting });
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'user-7', deletedAt: null },
        data: { callWaiting },
      });
      expect(refreshUser).toHaveBeenCalledWith('user-7');
    },
  );

  test('refuses a request to set somebody else’s', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/',
      payload: { callWaiting: true, userId: 'user-9' },
    });

    expect(response.statusCode).toBe(400);
    expect(updateMany).not.toHaveBeenCalled();
    expect(refreshUser).not.toHaveBeenCalled();
  });

  test('answers 404 and refreshes nothing for a user who is gone', async () => {
    findFirst.mockResolvedValue(null);
    updateMany.mockResolvedValue({ count: 0 });

    expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(
      404,
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/',
          payload: { callWaiting: true },
        })
      ).statusCode,
    ).toBe(404);
    expect(refreshUser).not.toHaveBeenCalled();
  });
});
