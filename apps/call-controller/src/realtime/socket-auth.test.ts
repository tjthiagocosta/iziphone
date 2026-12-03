import { REALTIME_TOKEN_TTL_SECONDS, signJWT } from '@repo/events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeLogger } from '../test/fake-logger.js';
import {
  createSocketAuthMiddleware,
  enforceTokenLifetime,
} from './socket-auth.js';
import type { TypedSocket } from './socket-server.js';

const authSecret = 'a-fictional-secret-that-is-long-enough';
const log = createFakeLogger();
const TOKEN_LIFE_MS = REALTIME_TOKEN_TTL_SECONDS * 1000;

const agent = {
  sub: 'user-1',
  email: 'agent@example.com',
  role: 'AGENT',
} as const;

function buildFakeSocket(token: unknown, data: Record<string, unknown> = {}) {
  const handlers = new Map<string, ((data: unknown) => Promise<void>)[]>();
  const fire = async (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload);
    }
  };
  const socket = {
    handshake: { auth: { token } },
    data,
    emit: vi.fn(),
    on: vi.fn((event: string, handler: (data: unknown) => Promise<void>) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    }),
    // As Socket.IO does, the server's own disconnect reaches every listener.
    disconnect: vi.fn((_close?: boolean) => {
      void fire('disconnect', 'server namespace disconnect');
    }),
  };
  return {
    socket: socket as unknown as TypedSocket,
    raw: socket,
    send: fire,
  };
}

async function runMiddleware(token: unknown) {
  const fake = buildFakeSocket(token);
  const error = await new Promise<Error | undefined>((resolve) => {
    createSocketAuthMiddleware(authSecret, log)(fake.socket, resolve);
  });
  return { ...fake, error };
}

describe('createSocketAuthMiddleware', () => {
  test('accepts a token signed with the shared secret, and remembers when it runs out', async () => {
    const token = await signJWT(agent, authSecret);

    const { error, raw } = await runMiddleware(token);

    expect(error).toBeUndefined();
    expect(raw.data).toEqual({
      userId: 'user-1',
      email: 'agent@example.com',
      role: 'AGENT',
      connectedAt: expect.any(String),
      tokenExpiresAt: expect.any(Number),
    });
    const { tokenExpiresAt } = raw.data as { tokenExpiresAt: number };
    expect(tokenExpiresAt - Date.now()).toBeGreaterThan(TOKEN_LIFE_MS - 2000);
    expect(tokenExpiresAt - Date.now()).toBeLessThanOrEqual(TOKEN_LIFE_MS);
  });

  test('rejects a missing token', async () => {
    const { error } = await runMiddleware(undefined);

    expect(error?.message).toBe('Authentication failed: token required');
  });

  test('rejects a token signed with another secret', async () => {
    const token = await signJWT(
      agent,
      'a-different-secret-that-is-long-enough',
    );

    const { error, raw } = await runMiddleware(token);

    expect(error?.message).toBe('Authentication failed: invalid token');
    expect(raw.data).toEqual({});
  });
});

describe('enforceTokenLifetime', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-03T12:00:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A socket that connected just now on a fresh token for user-1. */
  function connected() {
    const fake = buildFakeSocket('ignored', {
      userId: 'user-1',
      email: 'agent@example.com',
      role: 'AGENT',
      tokenExpiresAt: Date.now() + TOKEN_LIFE_MS,
    });
    enforceTokenLifetime(fake.socket, authSecret, log);
    return fake;
  }

  test('drops the socket when its token runs out, and not before', async () => {
    const { raw } = connected();

    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS - 1);
    expect(raw.disconnect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(raw.disconnect).toHaveBeenCalledExactlyOnceWith(true);
  });

  test('a refresh for the same user moves the deadline to the new token’s', async () => {
    const { raw, send } = connected();
    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS / 2);
    const token = await signJWT(
      { ...agent, role: 'SUPERVISOR', email: 'agent.new@example.com' },
      authSecret,
    );

    await send('auth:refresh', { token });

    expect(raw.emit).toHaveBeenCalledWith('auth:refreshed', { success: true });
    expect(raw.data).toEqual({
      userId: 'user-1',
      email: 'agent.new@example.com',
      role: 'SUPERVISOR',
      tokenExpiresAt: Date.now() + TOKEN_LIFE_MS,
    });
    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS - 1);
    expect(raw.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(raw.disconnect).toHaveBeenCalledTimes(1);
  });

  test('a refresh for another user is refused and changes nothing', async () => {
    const { raw, send } = connected();
    const before = structuredClone(raw.data);
    const token = await signJWT(
      { sub: 'user-2', email: 'other@example.com', role: 'ADMIN' },
      authSecret,
    );

    await send('auth:refresh', { token });

    expect(raw.emit).toHaveBeenCalledExactlyOnceWith('auth:refreshed', {
      success: false,
      error: 'Invalid token',
    });
    expect(raw.data).toEqual(before);
    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS);
    expect(raw.disconnect).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a token that is not one', async () => 'not-a-jwt'],
    [
      'a token signed with another secret',
      () => signJWT(agent, 'a-different-secret-that-is-long-enough'),
    ],
    [
      'an expired token',
      async () => {
        vi.setSystemTime(Date.now() - TOKEN_LIFE_MS);
        const token = await signJWT(agent, authSecret);
        vi.setSystemTime(Date.now() + TOKEN_LIFE_MS);
        return token;
      },
    ],
  ])(
    'a refresh with %s is refused and does not extend the deadline',
    async (_name, tokenOf) => {
      const { raw, send } = connected();
      const deadline = (raw.data as { tokenExpiresAt: number }).tokenExpiresAt;
      await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS / 2);

      await send('auth:refresh', { token: await tokenOf() });

      expect(raw.emit).toHaveBeenCalledExactlyOnceWith('auth:refreshed', {
        success: false,
        error: 'Invalid token',
      });
      expect(raw.data).toMatchObject({
        userId: 'user-1',
        tokenExpiresAt: deadline,
      });
      await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS / 2 - 1);
      expect(raw.disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(raw.disconnect).toHaveBeenCalledTimes(1);
    },
  );

  test('a malformed refresh is refused', async () => {
    const { raw, send } = connected();

    await send('auth:refresh', { token: 42 });

    expect(raw.emit).toHaveBeenCalledExactlyOnceWith('auth:refreshed', {
      success: false,
      error: 'Invalid token',
    });
  });

  test('no timer outlives a socket that disconnected', async () => {
    const { raw, send } = connected();

    await send('disconnect', 'transport close');

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_MS);
    expect(raw.disconnect).not.toHaveBeenCalled();
  });

  test('a refresh still being checked when the socket goes starts no timer', async () => {
    const { raw, send } = connected();
    const token = await signJWT(agent, authSecret);

    const refreshing = send('auth:refresh', { token });
    await send('disconnect', 'transport close');
    await refreshing;

    expect(vi.getTimerCount()).toBe(0);
    expect(raw.emit).not.toHaveBeenCalled();
  });
});
