import { RingPhonesRequestSchema, RingPhonesResponseSchema } from '@repo/dto';
import type { FastifyPluginAsync } from 'fastify';
import { ringPhones } from './phone-ring.service.js';
import { RingablePhones } from './ringable-phones.js';

/**
 * The call controller asks the API to ring the phones of users it has just
 * offered a call. Mounted in the `/internal` group, behind its token.
 */
export const internalPhoneRingRoutes: FastifyPluginAsync = async (fastify) => {
  const ringable = new RingablePhones({
    db: fastify.db,
    redis: fastify.redis,
    sender: fastify.pushSender,
  });

  fastify.post('/internal/phones/ring', async (request) => {
    const ring = RingPhonesRequestSchema.parse(request.body);
    const answer = await ringPhones(
      {
        db: fastify.db,
        sender: fastify.pushSender,
        ringable,
        log: request.log,
      },
      ring,
    );

    return RingPhonesResponseSchema.parse(answer);
  });
};
