import {
  SyncTelephonyUserSchema,
  type TransferTargetResponse,
} from '@repo/dto';
import type { FastifyPluginAsync } from 'fastify';
import { isTransferTarget } from './teammates.js';

/**
 * What the call controller tells the API about a user once it knows their
 * provider identity, and asks of one it would hand a call to.
 */
export const internalUserRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Params: { userId: string } }>(
    '/internal/users/:userId/telephony',
    async (request, reply) => {
      const body = SyncTelephonyUserSchema.parse(request.body);
      const { userId } = request.params;
      const user = await fastify.db.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: { id: true },
      });

      if (!user) {
        return reply.status(404).send({ error: 'User not found' });
      }

      await fastify.db.user.update({
        where: { id: userId },
        data: { telephonyUserId: body.telephonyUserId },
      });

      return reply.send({ userId, telephonyUserId: body.telephonyUserId });
    },
  );

  // Whether a call can be handed to the user, for a transfer that rings
  // nobody: one to their voicemail.
  fastify.get<{ Params: { userId: string } }>(
    '/internal/users/:userId/transfer-target',
    async (request, reply) => {
      const { userId } = request.params;
      if (!(await isTransferTarget(fastify.db, userId))) {
        return reply.status(404).send({ error: 'User not found' });
      }
      return reply.send({ userId } satisfies TransferTargetResponse);
    },
  );
};
