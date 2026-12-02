import { CHANNELS, createChannelSubscriber } from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { CallFlow } from './call-flow.js';

/*
 * The API asks this service to hang up for a user over Redis. The command is
 * validated by @repo/events before it gets here, and names a call and who is
 * asking, which the API checked only as far as "they can see this call". The
 * flow decides what it means from where that user stands on the live call,
 * exactly as it does for a softphone: nothing at all for somebody with no leg
 * on it. Hold and transfer do not come this way: the softphone asks for them
 * on the voice routes, where the request is answered with what happened.
 */

export type CallCommandTarget = Pick<CallFlow, 'hangUp'>;

export interface CallCommandSubscriber {
  close(): Promise<void>;
}

export async function startCallCommandSubscriber(deps: {
  redis: Pick<Redis, 'duplicate'>;
  flow: CallCommandTarget;
  log: FastifyBaseLogger;
}): Promise<CallCommandSubscriber> {
  // Subscribing puts a connection into subscriber mode, so it gets its own.
  const connection = deps.redis.duplicate();

  await createChannelSubscriber(connection, deps.log)
    .on(CHANNELS.CALL_HANGUP, (command) =>
      deps.flow.hangUp(command.conversationUuid, command.initiatedBy),
    )
    .start();

  return {
    async close() {
      await connection.quit();
    },
  };
}
