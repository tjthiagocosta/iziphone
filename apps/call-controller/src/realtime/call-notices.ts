import type { CallParties, CallTransferOutcome } from '@repo/dto';
import type { PresenceService } from './presence.service.js';
import type { TypedSocketServer } from './socket-server.js';

/**
 * What the call flow tells particular users about a call they are on or are
 * offered: how a transfer ended, who is on the call now, and that a call no
 * longer rings them. Each notice goes to every
 * softphone the user has connected, whichever instance holds its socket,
 * and to nobody else.
 */
export interface CallNotices {
  notifyTransferOutcome(
    userIds: string[],
    outcome: CallTransferOutcome,
  ): Promise<void>;
  notifyCallParties(userIds: string[], parties: CallParties): Promise<void>;
  withdrawOffer(userIds: string[], conversationUuid: string): Promise<void>;
}

export function createCallNotices(deps: {
  io: Pick<TypedSocketServer, 'to'>;
  presence: Pick<PresenceService, 'socketIdsOf'>;
}): CallNotices {
  // `socketIdsOf` leaves out a user with no socket, so no list here is ever
  // empty: `to([])` would address every socket there is.
  const socketsOf = async (userIds: string[]) => [
    ...(await deps.presence.socketIdsOf(userIds)).values(),
  ];

  return {
    async notifyTransferOutcome(userIds, outcome) {
      for (const socketIds of await socketsOf(userIds)) {
        deps.io.to(socketIds).emit('call_transfer_outcome', outcome);
      }
    },

    async notifyCallParties(userIds, parties) {
      for (const socketIds of await socketsOf(userIds)) {
        deps.io.to(socketIds).emit('call_parties', parties);
      }
    },

    async withdrawOffer(userIds, conversationUuid) {
      for (const socketIds of await socketsOf(userIds)) {
        deps.io
          .to(socketIds)
          .emit('call_offer_withdrawn', { conversationUuid });
      }
    },
  };
}
