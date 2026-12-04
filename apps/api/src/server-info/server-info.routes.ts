import { ServerInfoSchema } from '@repo/dto';
import type { FastifyPluginAsync } from 'fastify';
import { describeStack } from './server-info.js';

/**
 * Public and read-only: a client reads it before anybody has signed in, to
 * learn whether it speaks this stack's API and where the call controller is.
 */
export const serverInfoRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/server-info', async () =>
    ServerInfoSchema.parse(
      describeStack(fastify.config.callControllerPublicUrl, {
        callPush: fastify.pushSender.configured,
      }),
    ),
  );
};
