import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { corsOptions } from './cors.js';
import { authRateLimit, rateLimitPlugin } from './rate-limit.js';

const WEB_APP = 'https://phone.example.com';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  await app.register(cors, corsOptions([WEB_APP]));
  app.get('/busy', async (_request, reply) =>
    reply.code(429).header('Retry-After', '30').send({ error: 'busy' }),
  );
  await app.ready();

  return app;
}

describe('corsOptions', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  test('lets the web app read how long a refusal asks it to wait', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/busy',
      headers: { origin: WEB_APP },
    });

    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('30');
    expect(response.headers['access-control-expose-headers']).toBe(
      'Retry-After',
    );
  });

  test("the rate limiter's own refusal can be read the same way", async () => {
    // Registered in the order `app.ts` uses: a limiter that answered before
    // the cross-origin headers were set would send a 429 no page could read.
    app = Fastify({ logger: false });
    await app.register(cors, corsOptions([WEB_APP]));
    await app.register(rateLimitPlugin);
    app.post('/api/auth/*', { config: authRateLimit }, async () => ({
      ok: true,
    }));
    await app.ready();
    const request = {
      method: 'POST',
      url: '/api/auth/sign-in',
      headers: { origin: WEB_APP },
    } as const;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await app.inject(request);
    }

    const response = await app.inject(request);

    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBeDefined();
    expect(response.headers['access-control-allow-origin']).toBe(WEB_APP);
    expect(response.headers['access-control-expose-headers']).toBe(
      'Retry-After',
    );
  });

  test('answers the web app with its origin and allows its cookies', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/busy',
      headers: { origin: WEB_APP },
    });

    expect(response.headers['access-control-allow-origin']).toBe(WEB_APP);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  test('gives a page on another origin no access', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/busy',
      headers: { origin: 'https://elsewhere.example.com' },
    });

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('keeps PATCH, PUT and DELETE allowed in a preflight', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'OPTIONS',
      url: '/busy',
      headers: {
        origin: WEB_APP,
        'access-control-request-method': 'PATCH',
      },
    });

    expect(response.headers['access-control-allow-methods']).toBe(
      'GET, HEAD, PUT, PATCH, POST, DELETE',
    );
  });
});
