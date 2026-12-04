import { ServerInfoSchema } from '@repo/dto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { rateLimitPlugin } from '../infra/index.js';
import { InMemoryPushSender } from '../push/index.js';
import { createApiRouteApp } from '../test/route-test-helpers.js';
import { serverInfoRoutes } from './index.js';

describe('serverInfoRoutes', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  test('describes the stack and where its call controller is', async () => {
    app = await createApiRouteApp(serverInfoRoutes, {
      config: { callControllerPublicUrl: 'https://calls.example.com' },
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toEqual({
      product: 'iziphone',
      apiVersion: 1,
      features: [],
      callControllerUrl: 'https://calls.example.com',
    });
    expect(ServerInfoSchema.parse(response.json())).toEqual(response.json());
  });

  test('lists call-push on a stack that holds a push key', async () => {
    app = await createApiRouteApp(serverInfoRoutes, {
      pushSender: new InMemoryPushSender(),
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(response.json()).toMatchObject({ features: ['call-push'] });
    expect(ServerInfoSchema.parse(response.json())).toEqual(response.json());
  });

  test('lists no call-push on a stack without one', async () => {
    app = await createApiRouteApp(serverInfoRoutes);

    const response = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(response.json()).toMatchObject({ features: [] });
  });

  test('answers null for a call controller the stack was not told about', async () => {
    app = await createApiRouteApp(serverInfoRoutes, {
      config: { callControllerPublicUrl: null },
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ callControllerUrl: null });
  });

  test('says nothing else about the stack', async () => {
    app = await createApiRouteApp(serverInfoRoutes);

    const response = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(Object.keys(response.json()).sort()).toEqual([
      'apiVersion',
      'callControllerUrl',
      'features',
      'product',
    ]);
    // The API's own address, the web app's and the account stay out of it.
    expect(response.body).not.toContain('api.example.com');
    expect(response.body).not.toContain('app.example.com');
    expect(response.body).not.toContain('ACaaaa');
  });

  test('needs no session', async () => {
    app = await createApiRouteApp(serverInfoRoutes, { user: null });

    const response = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(response.statusCode).toBe(200);
  });

  test('takes the ordinary rate limit, refusing the 101st request in a minute', async () => {
    const limited: FastifyPluginAsync = async (fastify) => {
      await fastify.register(rateLimitPlugin);
      await fastify.register(serverInfoRoutes);
    };
    app = await createApiRouteApp(limited, { user: null });

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await app.inject({
        method: 'GET',
        url: '/api/server-info',
      });
      statuses.push(response.statusCode);
    }
    const refused = await app.inject({
      method: 'GET',
      url: '/api/server-info',
    });

    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(refused.statusCode).toBe(429);
  });
});
