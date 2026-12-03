import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createControllerRouteApp } from '../test/route-test-helpers.js';
import { RINGBACK_AUDIO_PATH, ringbackWav } from './ringback.js';
import { ringbackRoutes } from './ringback.routes.js';

describe('ringbackRoutes', () => {
  let app: Awaited<ReturnType<typeof createControllerRouteApp>>;

  beforeEach(async () => {
    // Signatures checked, as in production: the tone needs none.
    app = await createControllerRouteApp(ringbackRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test('serves the ringback tone to anybody, with no signature, for Twilio to keep', async () => {
    const response = await app.inject({
      method: 'GET',
      url: RINGBACK_AUDIO_PATH,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('audio/wav');
    expect(response.headers['cache-control']).toBe('public, max-age=86400');
    expect(response.rawPayload.equals(ringbackWav())).toBe(true);
  });

  test('answers a HEAD with the headers alone', async () => {
    const response = await app.inject({
      method: 'HEAD',
      url: RINGBACK_AUDIO_PATH,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('audio/wav');
    expect(response.rawPayload).toHaveLength(0);
  });
});
