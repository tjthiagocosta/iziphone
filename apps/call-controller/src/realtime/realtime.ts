import type { Server as HttpServer } from 'node:http';
import type {
  CallParties,
  CallTransferOutcome,
  DoNotDisturb,
  IncomingCall,
  OwnAvailabilityResponse,
  UserAvailability,
} from '@repo/dto';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { CallOffer, CallOfferOptions } from '../calls/index.js';
import { AvailabilityService } from './availability.service.js';
import { AvailabilityStore } from './availability-store.js';
import {
  type CallEndedBroadcaster,
  startCallEndedBroadcaster,
} from './call-ended-broadcaster.js';
import { createCallNotices } from './call-notices.js';
import {
  type DoNotDisturbSweep,
  startDoNotDisturbSweep,
} from './do-not-disturb-sweep.js';
import {
  type MessageActivityRelay,
  startMessageActivityRelay,
} from './message-activity-relay.js';
import { createPhoneRinger } from './phone-ringer.js';
import { PresenceService } from './presence.service.js';
import { createRingablePhones } from './ringable-phones.js';
import { createSocketAuthMiddleware } from './socket-auth.js';
import { registerSocketHandlers } from './socket-handlers.js';
import { createSocketServer } from './socket-server.js';

/*
 * The softphone side of the service: Socket.IO connections from browsers,
 * who is online, who can take a call, and pushing calls to them, on their
 * sockets and, through the API, to their phones.
 */

export interface Realtime {
  /**
   * Offer a call to those of these users who can take it, claiming each one
   * for it first; resolves to who was offered it and why the others were not.
   * Those with a phone have it rung through the API, which is not waited for.
   */
  offerCall(
    userIds: string[],
    call: IncomingCall,
    options?: CallOfferOptions,
  ): Promise<CallOffer>;
  /** Claim users for a call they placed, whatever their availability. */
  occupy(conversationUuid: string, userIds: string[]): Promise<void>;
  /** Let go of users a call no longer occupies. */
  release(conversationUuid: string, userIds: string[]): Promise<void>;
  /**
   * Keep a live call's claims on these users from running out, and claim
   * again any that already did.
   */
  renew(conversationUuid: string, userIds: string[]): Promise<void>;
  /** Where each of these users stands now. */
  availabilityOf(userIds: string[]): Promise<UserAvailability[]>;
  ownAvailability(userId: string): Promise<OwnAvailabilityResponse>;
  /**
   * Turn do not disturb on, until turned off or for one of the offered
   * durations, or off, for all of the user's softphones.
   */
  setDoNotDisturb(
    userId: string,
    request: DoNotDisturb,
  ): Promise<OwnAvailabilityResponse>;
  /** Remember users who must hear that the call ended without being offered it. */
  trackCallParticipants(
    conversationUuid: string,
    userIds: string[],
  ): Promise<void>;
  /** Tell these users' softphones how a transfer ended. */
  notifyTransferOutcome(
    userIds: string[],
    outcome: CallTransferOutcome,
  ): Promise<void>;
  /** Tell these users' softphones who is on the call now. */
  notifyCallParties(userIds: string[], parties: CallParties): Promise<void>;
  /** Tell these users' softphones that the call no longer rings them. */
  withdrawOffer(userIds: string[], conversationUuid: string): Promise<void>;
  /**
   * Start listening for the channels whose only audience is the browsers
   * (`call:ended` and `message:activity`), and sweeping for do not disturbs
   * that ran out. Call once the app is ready.
   */
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface RealtimeDependencies {
  httpServer: HttpServer;
  redis: Redis;
  log: FastifyBaseLogger;
  authSecret: string;
  corsOrigins: string[];
  /** The API's `/internal` routes, asked to ring the phones of those offered a call. */
  internalApi: { url: string; token: string };
  onCallRejected(conversationUuid: string, userId: string): Promise<unknown>;
}

export function createRealtime(deps: RealtimeDependencies): Realtime {
  const presence = new PresenceService(deps.redis);
  const server = createSocketServer(
    deps.httpServer,
    deps.redis,
    deps.corsOrigins,
  );
  const availability = new AvailabilityService({
    store: new AvailabilityStore(deps.redis),
    presence,
    phones: createRingablePhones(deps.redis),
    phoneRinger: createPhoneRinger({ internalApi: deps.internalApi }),
    io: server.io,
    log: deps.log,
  });
  const notices = createCallNotices({ io: server.io, presence });
  let broadcaster: CallEndedBroadcaster | null = null;
  let messageActivity: MessageActivityRelay | null = null;
  let doNotDisturbSweep: DoNotDisturbSweep | null = null;

  server.io.use(createSocketAuthMiddleware(deps.authSecret, deps.log));
  registerSocketHandlers(server.io, {
    presence,
    redis: deps.redis,
    authSecret: deps.authSecret,
    log: deps.log,
    onCallRejected: deps.onCallRejected,
    onConnectionChanged: (userId) => availability.connectionChanged(userId),
  });

  return {
    offerCall: (userIds, call, options) =>
      availability.offerCall(userIds, call, options),
    occupy: (conversationUuid, userIds) =>
      availability.occupy(conversationUuid, userIds),
    release: (conversationUuid, userIds) =>
      availability.release(conversationUuid, userIds),
    renew: (conversationUuid, userIds) =>
      availability.renew(conversationUuid, userIds),
    availabilityOf: (userIds) => availability.availabilityOf(userIds),
    ownAvailability: (userId) => availability.ownAvailability(userId),
    setDoNotDisturb: (userId, request) =>
      availability.setDoNotDisturb(userId, request),

    trackCallParticipants(conversationUuid, userIds) {
      return presence.addCallParticipants(conversationUuid, userIds);
    },

    notifyTransferOutcome: (userIds, outcome) =>
      notices.notifyTransferOutcome(userIds, outcome),
    notifyCallParties: (userIds, parties) =>
      notices.notifyCallParties(userIds, parties),
    withdrawOffer: (userIds, conversationUuid) =>
      notices.withdrawOffer(userIds, conversationUuid),

    async start() {
      broadcaster = await startCallEndedBroadcaster({
        redis: deps.redis,
        io: server.io,
        presence,
        log: deps.log,
      });
      messageActivity = await startMessageActivityRelay({
        redis: deps.redis,
        io: server.io,
        presence,
        log: deps.log,
      });
      doNotDisturbSweep = startDoNotDisturbSweep({
        availability,
        log: deps.log,
      });
    },

    async close() {
      doNotDisturbSweep?.stop();
      doNotDisturbSweep = null;
      await broadcaster?.close();
      broadcaster = null;
      await messageActivity?.close();
      messageActivity = null;
      await server.close();
    },
  };
}
