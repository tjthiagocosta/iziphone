import formbody from '@fastify/formbody';
import type { PrismaClient } from '@repo/db';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import twilio from 'twilio';
import { afterEach, describe, expect, test } from 'vitest';
import type { MediaStore } from '../media-store/index.js';
import {
  createApiRouteApp,
  testApiConfig,
} from '../test/route-test-helpers.js';
import {
  buildVoiceFallbackTwiml,
  voiceFallbackRoutes,
} from './voice-fallback.routes.js';

const AUTH_TOKEN = testApiConfig.twilio?.authToken ?? '';
const FALLBACK_PATH = '/webhooks/twilio/fallback/voice';
const CALLER = '+15555550123';
const LINE = '+15555550101';

/** What Twilio posts to the fallback after the voice URL failed. */
const FALLBACK_REQUEST = {
  CallSid: 'CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  AccountSid: 'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  From: CALLER,
  To: LINE,
  Caller: CALLER,
  Called: LINE,
  CallStatus: 'ringing',
  Direction: 'inbound',
  ErrorCode: '11200',
  ErrorUrl: 'https://calls.example.com/webhooks/twilio/voice/inbound',
};

/** A dependency that is down: any use of it throws. */
function unreachable<T>(name: string): T {
  return new Proxy(
    {},
    {
      get(_target, property) {
        // Fastify's decorate looks for accessors on the value it is given.
        if (
          typeof property === 'symbol' ||
          property === 'getter' ||
          property === 'setter'
        ) {
          return undefined;
        }
        throw new Error(`${name} is down: ${String(property)} was used`);
      },
    },
  ) as T;
}

function signed(payload: Record<string, string>) {
  return {
    'content-type': 'application/x-www-form-urlencoded',
    'x-twilio-signature': twilio.getExpectedTwilioSignature(
      AUTH_TOKEN,
      `${testApiConfig.publicUrl}${FALLBACK_PATH}`,
      payload,
    ),
  };
}

async function buildApp(lines?: string[]) {
  return createApiRouteApp(
    async (fastify) => {
      await fastify.register(formbody);
      await fastify.register(voiceFallbackRoutes);
    },
    {
      db: unreachable<PrismaClient>('Postgres'),
      redis: unreachable<Redis>('Redis'),
      mediaStore: unreachable<MediaStore>('Object storage'),
      ...(lines
        ? {
            logger: {
              level: 'info',
              stream: {
                write(line: string) {
                  lines.push(line);
                },
              },
            },
          }
        : {}),
    },
  );
}

describe('buildVoiceFallbackTwiml', () => {
  test('says the line cannot take the call in the usual voice, then hangs up', () => {
    expect(buildVoiceFallbackTwiml()).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>' +
        '<Say voice="alice">We cannot take your call right now. Please try again in a few minutes.</Say>' +
        '<Hangup/></Response>',
    );
  });
});

describe('voiceFallbackRoutes', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  test('answers a signed request with the message, with Postgres, Redis and storage all down', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: FALLBACK_PATH,
      headers: signed(FALLBACK_REQUEST),
      payload: new URLSearchParams(FALLBACK_REQUEST).toString(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/xml');
    expect(response.body).toBe(buildVoiceFallbackTwiml());
  });

  test('refuses an unsigned request', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: FALLBACK_PATH,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(FALLBACK_REQUEST).toString(),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'Missing signature' });
  });

  test('refuses a request signed for another address', async () => {
    app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: FALLBACK_PATH,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': twilio.getExpectedTwilioSignature(
          AUTH_TOKEN,
          'https://calls.example.com/webhooks/twilio/voice/fallback',
          FALLBACK_REQUEST,
        ),
      },
      payload: new URLSearchParams(FALLBACK_REQUEST).toString(),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'Invalid signature' });
  });

  test('logs the call and Twilio’s error once, and never a phone number', async () => {
    const lines: string[] = [];
    app = await buildApp(lines);

    await app.inject({
      method: 'POST',
      url: FALLBACK_PATH,
      headers: signed(FALLBACK_REQUEST),
      payload: new URLSearchParams(FALLBACK_REQUEST).toString(),
    });

    const warnings = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.level === 40);

    expect(warnings).toEqual([
      expect.objectContaining({
        callSid: FALLBACK_REQUEST.CallSid,
        errorCode: '11200',
        errorUrl: FALLBACK_REQUEST.ErrorUrl,
      }),
    ]);
    // Twilio sends the numbers in E.164 and the form encodes the plus sign.
    const log = lines.join('\n');
    for (const number of [CALLER, LINE]) {
      expect(log).not.toContain(number.slice(1));
    }
  });

  test('still answers when the request carries none of the fields it logs', async () => {
    app = await buildApp();
    const bare = { AccountSid: 'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };

    const response = await app.inject({
      method: 'POST',
      url: FALLBACK_PATH,
      headers: signed(bare),
      payload: new URLSearchParams(bare).toString(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(buildVoiceFallbackTwiml());
  });
});
