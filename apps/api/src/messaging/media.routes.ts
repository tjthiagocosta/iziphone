import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  MessagingMediaError,
  MessagingMediaService,
  type StoredMediaFile,
} from './media.service.js';
import { MEDIA_SAFETY_HEADERS, mediaContentHeaders } from './media-headers.js';

/**
 * Public, unauthenticated media links. Prepared media is fetched by the
 * provider while it sends an MMS; message media is what clients render.
 * Ids are random UUIDs, which is the only access control these have.
 */
export const messageMediaRoutes: FastifyPluginAsync = async (fastify) => {
  // Every answer, a 404 or an error included, since they come from the same
  // origin as the session cookie.
  fastify.addHook('onSend', async (_request, reply) => {
    reply.headers(MEDIA_SAFETY_HEADERS);

    // A file whose read fails after its headers were chosen is answered as
    // an error, which must not be kept or presented as the file.
    if (reply.statusCode !== 200) {
      reply.removeHeader('cache-control');
      reply.removeHeader('content-disposition');
    }
  });

  const { config, db, log, mediaStore } = fastify;
  const mediaService = new MessagingMediaService({
    db,
    mediaStore,
    publicUrl: config.publicUrl,
    credentials: config.twilio,
    log,
  });

  fastify.get<{
    Params: { preparedMediaId: string };
  }>('/media/messaging/prepared/:preparedMediaId', async (request, reply) =>
    sendMedia(
      reply,
      () => mediaService.openPreparedMedia(request.params.preparedMediaId),
      null,
    ),
  );

  fastify.get<{
    Params: { messageMediaId: string };
  }>('/media/messaging/messages/:messageMediaId', async (request, reply) =>
    sendMedia(
      reply,
      () => mediaService.openMessageMedia(request.params.messageMediaId),
      MESSAGE_MEDIA_CACHE,
    ),
  );
};

/*
 * The bytes behind a message's attachment never change, so a thread that
 * shows the same picture again need not download it again for a while. Kept
 * to the agent's own browser: no cache between them and the API holds a copy
 * of what a contact sent.
 */
const MESSAGE_MEDIA_CACHE = 'private, max-age=3600';

/**
 * `cacheControl` is null for a prepared file: until the text is sent its slot
 * can take another upload, and the provider is its only intended reader.
 */
async function sendMedia(
  reply: FastifyReply,
  open: () => Promise<StoredMediaFile>,
  cacheControl: string | null,
) {
  try {
    const file = await open();
    reply.headers(mediaContentHeaders(file.mimeType));
    reply.header('content-length', file.sizeBytes);
    if (cacheControl !== null) {
      reply.header('cache-control', cacheControl);
    }
    return reply.send(file.content);
  } catch (error) {
    if (error instanceof MessagingMediaError) {
      return error.code === 'expired'
        ? reply.status(410).send({ error: 'Gone' })
        : reply.status(404).send({ error: 'Not Found' });
    }

    throw error;
  }
}
