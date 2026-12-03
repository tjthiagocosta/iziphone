import { RegisterDeviceSchema } from '@repo/dto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  type DeviceSession,
  forgetDevice,
  registerDevice,
} from './device.service.js';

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
  fastify.put('/current', async (request) => {
    const registration = RegisterDeviceSchema.parse(request.body);
    const session = signedInSession(request);
    const device = await registerDevice(fastify.db, session, registration);

    request.log.info(
      { deviceId: device.id, userId: session.userId },
      'Device registered',
    );

    return device;
  });

  fastify.delete('/current', async (request, reply) => {
    const session = signedInSession(request);
    const deviceId = await forgetDevice(fastify.db, session.sessionId);

    if (deviceId) {
      request.log.info({ deviceId, userId: session.userId }, 'Device removed');
    }

    return reply.status(204).send();
  });
};
