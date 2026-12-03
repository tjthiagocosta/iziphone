import type { FastifyInstance } from 'fastify';
import twilio from 'twilio';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MessageWebhookService } from './messaging/webhook.service.js';
import { adminApiRoutes, registerRoutes, userApiRoutes } from './routes.js';
import {
  createApiRouteApp,
  defaultAuthUser,
  testApiConfig,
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

describe('form bodies', () => {
  let app: FastifyInstance;
  const form = { 'content-type': 'application/x-www-form-urlencoded' };

  afterEach(async () => {
    await app.close();
  });

  function buildWholeApi() {
    return createApiRouteApp(
      async (fastify) => registerRoutes(fastify, testApiConfig),
      { db: emptyDb },
    );
  }

  test.each([
    ['PATCH', '/api/user/call-settings', 'callWaiting=true'],
    ['POST', '/api/auth/sign-in/email', 'email=a%40example.com&password=x'],
    ['POST', '/api/sessions/revoke-all', 'all=1'],
  ] as const)(
    'a form-encoded body on %s %s is answered 415',
    async (method, url, payload) => {
      app = await buildWholeApi();

      const response = await app.inject({
        method,
        url,
        headers: form,
        payload,
      });

      expect(response.statusCode).toBe(415);
      expect(response.json()).toMatchObject({
        error: 'Unsupported Media Type',
      });
    },
  );

  test('a Twilio webhook still reads its form, signature and all', async () => {
    const processInbound = vi
      .spyOn(MessageWebhookService.prototype, 'processInboundEvent')
      .mockResolvedValue({ outcome: 'processed' });
    const fields = {
      MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      From: '+15555550123',
      To: '+15555550100',
      Body: 'Hello there',
      NumMedia: '0',
    };
    const url = '/webhooks/twilio/messages/inbound';
    app = await buildWholeApi();

    const response = await app.inject({
      method: 'POST',
      url,
      headers: {
        ...form,
        'x-twilio-signature': twilio.getExpectedTwilioSignature(
          testApiConfig.twilio?.authToken ?? '',
          `${testApiConfig.publicUrl}${url}`,
          fields,
        ),
      },
      payload: new URLSearchParams(fields).toString(),
    });

    expect(response.statusCode).toBe(200);
    expect(processInbound).toHaveBeenCalledWith(fields);
  });

  test('the voice fallback still reads its form, signature and all', async () => {
    const fields = { CallSid: 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
    const url = '/webhooks/twilio/fallback/voice';
    app = await buildWholeApi();

    const response = await app.inject({
      method: 'POST',
      url,
      headers: {
        ...form,
        'x-twilio-signature': twilio.getExpectedTwilioSignature(
          testApiConfig.twilio?.authToken ?? '',
          `${testApiConfig.publicUrl}${url}`,
          fields,
        ),
      },
      payload: new URLSearchParams(fields).toString(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/xml');
  });
});
