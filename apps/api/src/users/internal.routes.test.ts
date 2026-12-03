import { TransferTargetResponseSchema } from '@repo/dto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { internalAuthHook } from '../infra/index.js';
import {
  createApiRouteApp,
  testApiConfig,
} from '../test/route-test-helpers.js';
import { internalUserRoutes } from './internal.routes.js';

describe('internalUserRoutes', () => {
  let app: FastifyInstance;

  const findFirst = vi.fn(async (): Promise<unknown> => null);
  const update = vi.fn(async () => undefined);

  beforeEach(async () => {
    findFirst.mockClear();
    update.mockClear();

    app = await createApiRouteApp(internalUserRoutes, {
      db: {
        user: {
          findFirst,
          update,
        },
      },
      user: null,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  test('should sync the telephony user id for an existing user', async () => {
    findFirst.mockImplementation(async () => ({
      id: 'user-1',
      deletedAt: null,
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/internal/users/user-1/telephony',
      payload: {
        telephonyUserId: 'twilio-user-1',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        telephonyUserId: 'twilio-user-1',
      },
    });
    expect(response.json()).toEqual({
      userId: 'user-1',
      telephonyUserId: 'twilio-user-1',
    });
  });

  test('should return 404 when the target user does not exist', async () => {
    findFirst.mockImplementation(async () => null);

    const response = await app.inject({
      method: 'POST',
      url: '/internal/users/missing-user/telephony',
      payload: {
        telephonyUserId: 'twilio-user-404',
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: 'User not found',
    });
    expect(update).not.toHaveBeenCalled();
  });

  test('should reject a body without a telephony user id', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/internal/users/user-1/telephony',
      payload: { telephonyUserId: '   ' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'Bad Request' });
    expect(findFirst).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('GET /internal/users/:userId/transfer-target', () => {
  let app: FastifyInstance;
  const token = testApiConfig.internalApiToken;

  /** The users as Postgres has them: Alex is there, Riley was deleted. */
  const users = new Map<string, { id: string; deletedAt: Date | null }>([
    ['user-alex', { id: 'user-alex', deletedAt: null }],
    [
      'user-riley',
      { id: 'user-riley', deletedAt: new Date('2026-03-01T00:00:00.000Z') },
    ],
  ]);
  const findFirst = vi.fn(
    async (args: { where: { id: string; deletedAt?: null } }) => {
      const row = users.get(args.where.id);
      if (!row) return null;
      if ('deletedAt' in args.where && row.deletedAt !== args.where.deletedAt) {
        return null;
      }
      return { id: row.id };
    },
  );

  // The internal group as `routes.ts` mounts it, behind the shared token.
  const internalGroup: FastifyPluginAsync = async (fastify) => {
    fastify.addHook('onRequest', internalAuthHook(token));
    await fastify.register(internalUserRoutes);
  };

  beforeEach(async () => {
    app = await createApiRouteApp(internalGroup, {
      db: { user: { findFirst } } as never,
      user: null,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const ask = (
    userId: string,
    headers = { authorization: `Bearer ${token}` },
  ) =>
    app.inject({
      method: 'GET',
      url: `/internal/users/${userId}/transfer-target`,
      headers,
    });

  test('answers a user a call can be handed to', async () => {
    const response = await ask('user-alex');

    expect(response.statusCode).toBe(200);
    expect(TransferTargetResponseSchema.parse(response.json())).toEqual({
      userId: 'user-alex',
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'user-alex', deletedAt: null },
      select: { id: true },
    });
  });

  test.each([
    ['a user who does not exist', 'user-nobody'],
    ['a deleted user', 'user-riley'],
  ])('answers 404 for %s', async (_name, userId) => {
    const response = await ask(userId);

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'User not found' });
  });

  test('requires the shared internal token', async () => {
    for (const headers of [
      {},
      { authorization: 'Bearer not-the-internal-token-at-all' },
    ]) {
      const response = await ask('user-alex', headers as never);
      expect(response.statusCode).toBe(401);
    }
    expect(findFirst).not.toHaveBeenCalled();
  });
});
