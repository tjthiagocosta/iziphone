import { generateKeyPairSync } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, test } from 'vitest';
import type { ApiConfig } from '../config.js';
import { testApiConfig } from '../test/route-test-helpers.js';
import { ApnsPushSender } from './apns-sender.js';
import { pushPlugin } from './plugin.js';
import { NotConfiguredPushSender } from './push-sender.js';

async function appWith(push: ApiConfig['push']) {
  const app = Fastify({ logger: false });

  app.decorate('config', { ...testApiConfig, push });
  await app.register(pushPlugin);
  await app.ready();

  return app;
}

describe('pushPlugin', () => {
  test('rings no phone on a stack with no push key', async () => {
    const app = await appWith(null);

    expect(app.pushSender).toBeInstanceOf(NotConfiguredPushSender);
    expect(app.pushSender.configured).toBe(false);
    expect(
      await app.pushSender.send({
        deviceToken: 'a1'.repeat(32),
        environment: 'PRODUCTION',
        pushType: 'voip',
        topic: 'com.example.phone.voip',
        priority: 10,
        expiresAt: new Date('2026-12-03T12:00:10.000Z'),
        payload: '{}',
      }),
    ).toEqual({ outcome: 'not-configured' });

    await app.close();
  });

  test('builds the real sender from the key and closes it with the app', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const app = await appWith({
      key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      keyId: 'KEY0000001',
      teamId: 'TEAM000001',
    });

    expect(app.pushSender).toBeInstanceOf(ApnsPushSender);
    expect(app.pushSender.configured).toBe(true);

    // Nothing is connected until a push is sent, so closing is all we do.
    await app.close();
  });
});
