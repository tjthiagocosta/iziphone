import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  test,
  vi,
} from 'vitest';
import { createApiRouteApp } from '../test/route-test-helpers.js';
import { messageMediaRoutes } from './media.routes.js';
import { MessagingMediaError, MessagingMediaService } from './media.service.js';

const SANDBOX = "default-src 'none'; frame-ancestors 'none'; sandbox";

function storedFile(mimeType: string, content: string) {
  return {
    mimeType,
    sizeBytes: Buffer.byteLength(content),
    content: Readable.from(Buffer.from(content)),
  };
}

describe('messageMediaRoutes', () => {
  let app: FastifyInstance;
  let openPreparedMediaSpy: MockInstance<
    MessagingMediaService['openPreparedMedia']
  >;
  let openMessageMediaSpy: MockInstance<
    MessagingMediaService['openMessageMedia']
  >;

  beforeEach(async () => {
    openPreparedMediaSpy = vi
      .spyOn(MessagingMediaService.prototype, 'openPreparedMedia')
      .mockImplementation(async () => ({
        mimeType: 'image/png',
        sizeBytes: 9,
        content: Readable.from(Buffer.from('png-bytes')),
      }));
    openMessageMediaSpy = vi
      .spyOn(MessagingMediaService.prototype, 'openMessageMedia')
      .mockImplementation(async () => ({
        mimeType: 'application/pdf',
        sizeBytes: 9,
        content: Readable.from(Buffer.from('pdf-bytes')),
      }));

    app = await createApiRouteApp(messageMediaRoutes, { db: {}, user: null });
  });

  afterEach(async () => {
    await app.close();
  });

  test('should serve prepared media with its content type', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/prepared/prepared-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['content-length']).toBe('9');
    expect(response.body).toBe('png-bytes');
    expect(openPreparedMediaSpy).toHaveBeenCalledWith('prepared-1');
  });

  test('should serve every type an agent may attach with its own type, for the provider', async () => {
    for (const mimeType of [
      'image/jpeg',
      'image/png',
      'image/gif',
      'application/pdf',
    ]) {
      openPreparedMediaSpy.mockResolvedValueOnce(storedFile(mimeType, 'bytes'));

      const response = await app.inject({
        method: 'GET',
        url: '/media/messaging/prepared/prepared-1',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe(mimeType);
      expect(response.body).toBe('bytes');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-security-policy']).toBe(SANDBOX);
      // The slot can take another upload until the text is sent.
      expect(response.headers['cache-control']).toBeUndefined();
    }
  });

  test('should answer 410 for expired prepared media', async () => {
    openPreparedMediaSpy.mockRejectedValueOnce(
      new MessagingMediaError('expired', 'Prepared media has expired'),
    );

    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/prepared/prepared-1',
    });

    expect(response.statusCode).toBe(410);
    expect(response.json()).toEqual({ error: 'Gone' });
  });

  test('should serve message media', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/messages/media-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/pdf');
    expect(response.headers['content-disposition']).toBe('attachment');
    expect(response.body).toBe('pdf-bytes');
    expect(openMessageMediaSpy).toHaveBeenCalledWith('media-1');
  });

  test('should show a received picture in place, cached by the agent only', async () => {
    openMessageMediaSpy.mockResolvedValueOnce(
      storedFile('image/jpeg', 'jpeg-bytes'),
    );

    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/messages/media-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual(
      expect.objectContaining({
        'content-type': 'image/jpeg',
        'content-disposition': 'inline',
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
        'content-security-policy': SANDBOX,
      }),
    );
    // A page on the web app's origin draws it with a plain <img>.
    expect(response.headers['cross-origin-resource-policy']).toBeUndefined();
    expect(response.body).toBe('jpeg-bytes');
  });

  test.each(['text/html', 'image/svg+xml'])(
    'should hand a stored %s over as an inert download',
    async (mimeType) => {
      openMessageMediaSpy.mockResolvedValueOnce(
        storedFile(mimeType, '<svg><script>alert(1)</script></svg>'),
      );

      const response = await app.inject({
        method: 'GET',
        url: '/media/messaging/messages/media-1',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers).toEqual(
        expect.objectContaining({
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment',
          'x-content-type-options': 'nosniff',
          'content-security-policy': SANDBOX,
        }),
      );
    },
  );

  test('should answer 404 for unknown message media', async () => {
    openMessageMediaSpy.mockRejectedValueOnce(
      new MessagingMediaError('not_found', 'Message media not found'),
    );

    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/messages/media-404',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Not Found' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe(SANDBOX);
  });

  test('should send the protective headers when opening the media fails', async () => {
    openMessageMediaSpy.mockRejectedValueOnce(new Error('storage is down'));

    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/messages/media-1',
    });

    expect(response.statusCode).toBe(500);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe(SANDBOX);
  });

  test('should not let a picture whose read fails be kept as the picture', async () => {
    openMessageMediaSpy.mockImplementationOnce(async () => ({
      mimeType: 'image/jpeg',
      sizeBytes: 9,
      content: new Readable({
        read() {
          this.destroy(new Error('the store dropped the read'));
        },
      }),
    }));

    const response = await app.inject({
      method: 'GET',
      url: '/media/messaging/messages/media-1',
    });

    expect(response.statusCode).toBe(500);
    expect(response.headers['cache-control']).toBeUndefined();
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
});
