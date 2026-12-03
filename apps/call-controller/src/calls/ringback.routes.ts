import type { FastifyPluginAsync } from 'fastify';
import { RINGBACK_AUDIO_PATH, ringbackWav } from './ringback.js';

/*
 * The ringing tone, for Twilio's `<Play>` to fetch. It is not a webhook: it
 * answers nothing about a call, carries nothing but a tone anybody's phone
 * makes, and is public like the hold music, so it sits outside the routes
 * whose signatures are checked. Made once, when the routes are registered.
 */

/** Long enough that Twilio keeps its copy between the loops of one call. */
const CACHE_SECONDS = 24 * 60 * 60;

export const ringbackRoutes: FastifyPluginAsync = async (fastify) => {
  const wav = ringbackWav();

  fastify.get(RINGBACK_AUDIO_PATH, async (_request, reply) =>
    reply
      .type('audio/wav')
      .header('cache-control', `public, max-age=${CACHE_SECONDS}`)
      .send(wav),
  );
};
