import { UpdateCallSettingsSchema } from '@repo/dto';
import type { FastifyPluginAsync } from 'fastify';
import { authenticatedUser } from '../auth/index.js';
import { RoutingCacheService } from '../routing/index.js';
import { changeCallSettings, readCallSettings } from './call-settings.js';

/** The signed-in user's own call settings; there is no route to anyone else's. */
export const userCallSettingsRoutes: FastifyPluginAsync = async (fastify) => {
  const routingCache = new RoutingCacheService(
    fastify.redis,
    fastify.db,
    fastify.config.routingCacheTtlSeconds,
    fastify.config.publicUrl,
    fastify.log,
  );

  fastify.get('/', async (request, reply) => {
    const settings = await readCallSettings(
      fastify.db,
      authenticatedUser(request).id,
    );

    if (!settings) {
      return reply
        .status(404)
        .send({ error: 'Not Found', message: 'User not found' });
    }

    return settings;
  });

  fastify.patch('/', async (request, reply) => {
    const data = UpdateCallSettingsSchema.parse(request.body);
    const settings = await changeCallSettings(
      fastify.db,
      routingCache,
      authenticatedUser(request).id,
      data,
    );

    if (!settings) {
      return reply
        .status(404)
        .send({ error: 'Not Found', message: 'User not found' });
    }

    return settings;
  });
};
