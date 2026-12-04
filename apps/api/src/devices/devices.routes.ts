import { RegisterDeviceSchema } from '@repo/dto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  type DeviceSession,
  forgetDevice,
  registerDevice,
} from './device.service.js';
import { RingablePhones } from './ringable-phones.js';

/** The session behind a request that already passed `requireAuth`. */
function signedInSession(request: FastifyRequest): DeviceSession {
  if (!request.session) {
    throw new Error('Route is missing the requireAuth preHandler');
  }
  return {
    userId: request.session.session.userId,
    sessionId: request.session.session.id,
  };
}

/**
 * The device of the session making the request, and nobody else's: there is
 * no id in the path. Logs name the device, never a token.
 */
export const userDeviceRoutes: FastifyPluginAsync = async (fastify) => {
  const ringable = new RingablePhones({
    db: fastify.db,
    redis: fastify.redis,
    sender: fastify.pushSender,
  });

  /** So a phone counts as ringable from the moment it registers, and stops when removed. */
  const refreshRingable = async (request: FastifyRequest) => {
    try {
      await ringable.refresh();
    } catch (error) {
      // The device is saved; the sweep rewrites the set within a refresh interval.
      request.log.warn(
        { err: error },
        'Could not rewrite the users with a phone that can be rung',
      );
    }
  };

  fastify.put('/current', async (request) => {
    const registration = RegisterDeviceSchema.parse(request.body);
    const session = signedInSession(request);
    const device = await registerDevice(fastify.db, session, registration);

    request.log.info(
      { deviceId: device.id, userId: session.userId },
      'Device registered',
    );
    await refreshRingable(request);

    return device;
  });

  fastify.delete('/current', async (request, reply) => {
    const session = signedInSession(request);
    const deviceId = await forgetDevice(fastify.db, session.sessionId);

    if (deviceId) {
      request.log.info({ deviceId, userId: session.userId }, 'Device removed');
      await refreshRingable(request);
    }

    return reply.status(204).send();
  });
};
