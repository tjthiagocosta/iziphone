import type { PrismaClient } from '@repo/db';
import bcrypt from 'bcryptjs';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { testApiConfig } from '../test/route-test-helpers.js';
import { authRoutes } from './auth.routes.js';
import { authPlugin } from './plugin.js';

/*
 * The real auth library, configured by the real `createAuth`, behind the real
 * plugin and routes. Only where it keeps its rows changes: the library's own
 * in-memory adapter stands in for Postgres.
 */
const { memoryDb } = vi.hoisted(() => ({
  memoryDb: {} as Record<string, unknown[]>,
}));

vi.mock('better-auth/adapters/prisma', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory');
  return { prismaAdapter: () => memoryAdapter(memoryDb) };
});

const fakePrismaPlugin = fp(
  async (fastify: FastifyInstance) => {
    fastify.decorate('db', {} as PrismaClient);
  },
  { name: 'prisma' },
);

const EMAIL = 'agent@example.com';
const PASSWORD = 'a-fictional-passphrase';
const APP_ORIGIN = testApiConfig.corsOrigins[0] ?? '';

let app: FastifyInstance;
let handled: string[];

async function buildApp(): Promise<FastifyInstance> {
  const fastify = Fastify({ logger: false });
  fastify.decorate('config', testApiConfig);
  await fastify.register(fakePrismaPlugin);
  await fastify.register(authPlugin);
  await fastify.register(authRoutes);

  fastify.post(
    '/api/user/notes',
    { preHandler: [fastify.requireRole(['AGENT'])] },
    async (request) => {
      handled.push('notes');
      return { by: request.user?.email ?? null };
    },
  );

  await fastify.ready();
  return fastify;
}

/** An invited agent who has chosen a password, as the rows the library reads. */
async function addAgent(): Promise<void> {
  const now = new Date();
  memoryDb.user?.push({
    id: 'user-1',
    email: EMAIL,
    name: 'Agent One',
    emailVerified: true,
    image: null,
    role: 'AGENT',
    createdAt: now,
    updatedAt: now,
  });
  memoryDb.account?.push({
    id: 'account-1',
    userId: 'user-1',
    providerId: 'credential',
    accountId: 'user-1',
    // The lowest cost bcrypt takes, so the suite stays quick: checking a
    // password reads the cost from the hash, so sign-in is still the real one.
    password: await bcrypt.hash(PASSWORD, 4),
    createdAt: now,
    updatedAt: now,
  });
}

/** A sign-in the way a client that is not a browser makes it. */
function signInWithoutBrowser() {
  return app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/email',
    headers: { 'content-type': 'application/json' },
    payload: { email: EMAIL, password: PASSWORD },
  });
}

async function headerToken(): Promise<string> {
  const response = await signInWithoutBrowser();
  const token = response.headers['set-auth-token'];
  if (typeof token !== 'string') {
    throw new Error('The sign-in answered no set-auth-token');
  }
  return token;
}

function me(authorization: string) {
  return app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization },
  });
}

beforeEach(async () => {
  for (const model of ['user', 'session', 'account', 'verification']) {
    memoryDb[model] = [];
  }
  handled = [];
  app = await buildApp();
  await addAgent();
});

afterEach(async () => {
  await app.close();
});

describe('the session in a header', () => {
  test('a sign-in with no cookie and no origin answers the signed token in set-auth-token', async () => {
    const response = await signInWithoutBrowser();

    expect(response.statusCode).toBe(200);
    expect(response.headers['set-auth-token']).toMatch(/^[^.]+\.[^.]+$/);
    // Which headers a page may read is the CORS plugin's to say.
    expect(response.headers['access-control-expose-headers']).toBeUndefined();
  });

  test('the token opens the same session on /api/auth/me', async () => {
    const token = await headerToken();

    const response = await me(`Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      user: { email: EMAIL, role: 'AGENT' },
    });
  });

  test('the token passes the role guard and the socket token route, with no origin', async () => {
    const token = await headerToken();

    const write = await app.inject({
      method: 'POST',
      url: '/api/user/notes',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    const socketToken = await app.inject({
      method: 'GET',
      url: '/api/auth/jwt-token',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(write.statusCode).toBe(200);
    expect(write.json()).toEqual({ by: EMAIL });
    expect(handled).toEqual(['notes']);
    expect(socketToken.statusCode).toBe(200);
  });

  test('the token is the session row’s own token, signed', async () => {
    const response = await signInWithoutBrowser();
    const token = response.headers['set-auth-token'];
    const sessions = memoryDb.session ?? [];

    expect(sessions).toHaveLength(1);
    expect(typeof token).toBe('string');
    expect(String(token).split('.')[0]).toBe(
      (sessions[0] as { token: string }).token,
    );
  });

  test.each([
    ['the raw token, unsigned', (token: string) => token.split('.')[0] ?? ''],
    [
      'a tampered signature',
      (token: string) => {
        const [value, signature = ''] = token.split('.');
        const flipped = signature.startsWith('A') ? 'B' : 'A';
        return `${value}.${flipped}${signature.slice(1)}`;
      },
    ],
    [
      'a signature taken from another value',
      (token: string) => `another-session-token.${token.split('.')[1] ?? ''}`,
    ],
    ['a made-up value', () => 'not-a-session-token'],
    ['a made-up signed shape', () => 'a.b'],
  ])('refuses %s with a 401, never a 500', async (_label, alter) => {
    const token = await headerToken();

    const response = await me(`Bearer ${alter(token)}`);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: 'Unauthorized',
      message: 'Authentication required',
    });
  });

  test('a sign-out with the header ends the session for the header', async () => {
    const token = await headerToken();

    const signOut = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-out',
      headers: { authorization: `Bearer ${token}` },
    });
    const after = await me(`Bearer ${token}`);

    expect(signOut.statusCode).toBe(200);
    expect(after.statusCode).toBe(401);
    expect(memoryDb.session).toEqual([]);
  });
});

describe('the session in a cookie', () => {
  /** A sign-in the way the web app makes it. */
  function signInFromTheApp() {
    return app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { 'content-type': 'application/json', origin: APP_ORIGIN },
      payload: { email: EMAIL, password: PASSWORD },
    });
  }

  function sessionCookieOf(setCookie: string | string[] | undefined): string {
    const cookies = Array.isArray(setCookie) ? setCookie : [setCookie ?? ''];
    const session = cookies.find((cookie) =>
      cookie.startsWith('iziphone.session_token='),
    );
    if (!session) throw new Error('The sign-in set no session cookie');
    return session.split(';')[0] ?? '';
  }

  test('a browser sign-in sets the cookie and is not handed the token', async () => {
    const response = await signInFromTheApp();

    expect(response.statusCode).toBe(200);
    expect(sessionCookieOf(response.headers['set-cookie'])).not.toBe('');
    expect(response.headers['set-auth-token']).toBeUndefined();
  });

  test('the cookie still opens the session', async () => {
    const cookie = sessionCookieOf(
      (await signInFromTheApp()).headers['set-cookie'],
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ user: { email: EMAIL } });
  });

  test('a write with the cookie runs from the app and is refused from another site', async () => {
    const cookie = sessionCookieOf(
      (await signInFromTheApp()).headers['set-cookie'],
    );

    const foreign = await app.inject({
      method: 'POST',
      url: '/api/user/notes',
      headers: { cookie, origin: 'https://elsewhere.example.com' },
      payload: {},
    });
    const fromTheApp = await app.inject({
      method: 'POST',
      url: '/api/user/notes',
      headers: { cookie, origin: APP_ORIGIN },
      payload: {},
    });

    expect(foreign.statusCode).toBe(403);
    expect(fromTheApp.statusCode).toBe(200);
    expect(handled).toEqual(['notes']);
  });

  test('a sign-out with the cookie and no origin is refused, and the session stays', async () => {
    const cookie = sessionCookieOf(
      (await signInFromTheApp()).headers['set-cookie'],
    );

    const signOut = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-out',
      headers: { cookie },
    });

    expect(signOut.statusCode).toBe(403);
    expect(memoryDb.session).toHaveLength(1);
  });
});
