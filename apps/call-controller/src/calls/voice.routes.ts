import {
  AddCallPartySchema,
  type AnswerOfferResponse,
  AnswerOfferSchema,
  AVAILABILITY_LOOKUP_MAX_USERS,
  AvailabilityLookupQuerySchema,
  type AvailabilityLookupResponse,
  type CallControlRefusal,
  type CallParties,
  type DoNotDisturb,
  DoNotDisturbDurationSchema,
  DoNotDisturbSchema,
  HoldCallSchema,
  type OutboundGrantRefusal,
  OutboundGrantRequestSchema,
  type OutboundGrantResponse,
  type OwnAvailabilityResponse,
  ResumeCallSchema,
  type RingingOffersResponse,
  type Role,
  TransferCallSchema,
  toE164PhoneNumber,
  type UserAvailability,
  type VoiceCallPartyResponse,
  type VoiceHangupResponse,
  type VoiceHoldResponse,
  type VoiceResumeResponse,
  type VoiceTokenResponse,
  type VoiceTransferCancelResponse,
  type VoiceTransferCompleteResponse,
  type VoiceTransferResponse,
} from '@repo/dto';
import { verifyJWT } from '@repo/events';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { REFUSAL_MESSAGES } from './call-control.js';
import type { CallFlow } from './call-flow.js';
import type { AddedParty } from './call-state.js';
import { OUTBOUND_GRANT_REFUSAL_MESSAGES } from './outbound-grant.js';
import type { TelephonyService } from './telephony.service.js';

/*
 * What the softphone calls directly: a Twilio access token to register the
 * browser, the grant to place an outbound call on, the calls ringing the
 * user, the grant to answer one on (setting aside the call the agent is
 * on, when there is one) and declining one, and the controls an agent
 * has over a call they are on: hang up, hold, resume a call set aside,
 * transfer (blind, to a teammate's voicemail, or asking the teammate first
 * and then handing the call over, sending it to their voicemail or taking
 * it back), add
 * a third person or take them off again, and read back who is on the call;
 * and who can take
 * a call, with the agent's own do not disturb. Requests carry the realtime
 * JWT the API issued; the controls also name the agent's own leg, so each one
 * is checked against the live call and answered with what actually happened
 * to it.
 */

interface AuthenticatedUser {
  id: string;
  email: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

/** Who can take a call. The realtime layer keeps it; `app.ts` passes it in. */
export interface AvailabilityLookup {
  availabilityOf(userIds: string[]): Promise<UserAvailability[]>;
  ownAvailability(userId: string): Promise<OwnAvailabilityResponse>;
  setDoNotDisturb(
    userId: string,
    request: DoNotDisturb,
  ): Promise<OwnAvailabilityResponse>;
}

export interface VoiceRouteOptions {
  telephony: Pick<
    TelephonyService,
    | 'isConfigured'
    | 'ensureUser'
    | 'generateClientJwt'
    | 'getLegMetadata'
    | 'safeHangup'
  >;
  flow: Pick<
    CallFlow,
    | 'grantOutboundCall'
    | 'answerOffer'
    | 'declineOfferedCall'
    | 'ringingOffersOf'
    | 'holdCall'
    | 'resumeCall'
    | 'transferCall'
    | 'cancelTransfer'
    | 'completeAskedTransfer'
    | 'transferToVoicemail'
    | 'sendAskToVoicemail'
    | 'readCallParties'
    | 'addParty'
    | 'removeParty'
    | 'hangUp'
  >;
  availability: AvailabilityLookup;
}

const GRANT_REFUSAL_STATUS: Record<OutboundGrantRefusal, number> = {
  'line-unavailable': 409,
  'line-without-voice': 409,
  'line-not-allowed': 403,
};

const REFUSAL_STATUS: Record<CallControlRefusal, number> = {
  'leg-not-found': 404,
  'not-on-call': 403,
  'not-connected': 409,
  'transfer-pending': 409,
  'no-transfer-pending': 409,
  'transfer-ringing': 409,
  'transfer-to-self': 409,
  'target-on-call': 409,
  'target-busy': 409,
  'target-dnd': 409,
  'target-offline': 409,
  'target-unknown': 409,
  'call-gone': 409,
  'provider-error': 502,
  'party-ringing': 409,
  'party-on-call': 409,
  'call-on-hold': 409,
  'add-to-self': 409,
  'number-on-call': 409,
  'number-is-line': 409,
  'no-party': 409,
  'call-set-aside': 409,
  'not-set-aside': 409,
  'on-call-elsewhere': 409,
  'cannot-hold': 409,
  'two-calls': 409,
};

export const voiceRoutes: FastifyPluginAsync<VoiceRouteOptions> = async (
  fastify,
  { telephony, flow, availability },
) => {
  const requireAuth = async (request: FastifyRequest, reply: FastifyReply) => {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      return reply
        .status(401)
        .send({ error: 'Unauthorized', message: 'Bearer token required' });
    }

    try {
      const claims = await verifyJWT(
        header.slice('Bearer '.length),
        fastify.config.authSecret,
      );
      request.user = { id: claims.sub, email: claims.email, role: claims.role };
    } catch {
      return reply
        .status(401)
        .send({ error: 'Unauthorized', message: 'Invalid token' });
    }
  };

  fastify.get(
    '/api/voice/jwt',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);

      if (!telephony.isConfigured()) {
        return reply.status(503).send({ error: 'Voice is not configured' });
      }

      // The realtime token outlives a user removed meanwhile by minutes at
      // most; this refuses them a phone in that window. An API that cannot
      // say does not: a softphone must not go dark because the API blinked.
      if ((await telephony.ensureUser(user.id)) === 'user-unknown') {
        return reply.status(403).send({
          error: 'Forbidden',
          message: 'No such user',
        });
      }
      const jwt = telephony.generateClientJwt(user.id);

      request.log.info({ userId: user.id }, 'Issued a Twilio client token');

      return {
        jwt,
        identity: user.id,
        provider: 'twilio',
      } satisfies VoiceTokenResponse;
    },
  );

  fastify.post(
    '/api/voice/outbound-grants',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);

      const body = OutboundGrantRequestSchema.safeParse(request.body);
      const to = body.success ? toE164PhoneNumber(body.data.to) : null;
      const fromNumber = body.success
        ? toE164PhoneNumber(body.data.fromNumber)
        : null;
      if (!to || !fromNumber) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: 'to and fromNumber must be phone numbers',
        });
      }

      const result = await flow.grantOutboundCall({
        userId: user.id,
        to,
        fromNumber,
      });
      if (!result.ok) {
        return reply.status(GRANT_REFUSAL_STATUS[result.refusal]).send({
          error: 'Refused',
          message: OUTBOUND_GRANT_REFUSAL_MESSAGES[result.refusal],
          code: result.refusal,
        });
      }

      return {
        grant: result.grant,
        expiresInSeconds: result.expiresInSeconds,
      } satisfies OutboundGrantResponse;
    },
  );

  fastify.get(
    '/api/voice/offers',
    { preHandler: requireAuth },
    async (request) => {
      const user = requireUser(request);

      return {
        offers: await flow.ringingOffersOf(user.id),
      } satisfies RingingOffersResponse;
    },
  );

  // Answered 200 whatever it comes to: that somebody else is answering, or
  // that the call is gone, is an answer the softphone words, not a failure.
  fastify.post<{ Params: { conversationUuid: string } }>(
    '/api/voice/offers/:conversationUuid/answer',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);

      const body = AnswerOfferSchema.safeParse(request.body ?? {});
      if (!body.success) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: 'setAside must name a call leg',
        });
      }

      return (await flow.answerOffer(
        request.params.conversationUuid,
        user.id,
        body.data.setAside,
      )) satisfies AnswerOfferResponse;
    },
  );

  // What the socket's `call_reject` does, for a client with no socket: the
  // same call into the flow, which ends this user's ring and nothing else.
  // A call that no longer rings them is no error, as the event tells its
  // sender nothing either.
  fastify.post<{ Params: { conversationUuid: string } }>(
    '/api/voice/offers/:conversationUuid/decline',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { conversationUuid } = request.params;
      // The router matches an empty segment too.
      if (conversationUuid === '') {
        return reply.status(400).send({
          error: 'Bad Request',
          message: 'The path must name a call',
        });
      }

      await flow.declineOfferedCall(conversationUuid, user.id);
      request.log.info(
        { userId: user.id, conversationUuid },
        'Call declined over HTTP',
      );
      return reply.status(204).send();
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/hangup',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const metadata = await telephony.getLegMetadata(legUuid);
      if (!metadata) {
        return reply.status(404).send({ error: 'Call leg not found' });
      }

      // Whoever has a leg on the call may name another leg of it; what
      // their hangup is about is still their own, which the flow finds.
      const ownsLeg =
        metadata.participantType === 'agent' &&
        metadata.participantId === user.id;
      const outcome = await flow.hangUp(
        metadata.conversationUuid,
        user.id,
        ownsLeg ? legUuid : undefined,
      );

      if (outcome === 'not-on-call' || (outcome === 'call-gone' && !ownsLeg)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      if (outcome === 'call-gone') {
        // Their leg outlived its call: nothing else is left to decide.
        await telephony.safeHangup(legUuid);
        return { success: true, legUuid } satisfies VoiceHangupResponse;
      }

      request.log.info(
        { userId: user.id, legUuid, outcome },
        'Accepted hangup request',
      );

      return {
        success: true,
        legUuid,
        conversationUuid: metadata.conversationUuid,
      } satisfies VoiceHangupResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/hold',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const body = HoldCallSchema.safeParse(request.body);
      if (!body.success) {
        return reply
          .status(400)
          .send({ error: 'Bad Request', message: 'hold must be a boolean' });
      }

      const result = await flow.holdCall(
        { userId: user.id, legUuid },
        body.data.hold,
      );
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      request.log.info(
        {
          userId: user.id,
          conversationUuid: result.conversationUuid,
          held: result.held,
        },
        'Changed the hold on a call',
      );

      return {
        success: true,
        conversationUuid: result.conversationUuid,
        held: result.held,
      } satisfies VoiceHoldResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/resume',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const body = ResumeCallSchema.safeParse(request.body ?? {});
      if (!body.success) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: 'setAside must name a call leg',
        });
      }

      const result = await flow.resumeCall(
        { userId: user.id, legUuid },
        body.data.setAside,
      );
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      request.log.info(
        {
          userId: user.id,
          conversationUuid: result.conversationUuid,
          setAside: result.setAside,
        },
        'Resumed a call set aside',
      );

      return {
        success: true,
        conversationUuid: result.conversationUuid,
        ...(result.setAside ? { setAside: result.setAside } : {}),
      } satisfies VoiceResumeResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/transfer',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const body = TransferCallSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({
          error: 'Bad Request',
          message:
            'targetUserId is required, askFirst and toVoicemail must be true or false, and not both true',
        });
      }

      const control = { userId: user.id, legUuid };
      const result = body.data.toVoicemail
        ? await flow.transferToVoicemail(control, body.data.targetUserId)
        : await flow.transferCall(
            control,
            body.data.targetUserId,
            body.data.askFirst ?? false,
          );
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return {
        success: true,
        conversationUuid: result.conversationUuid,
        targetUserId: result.targetUserId,
      } satisfies VoiceTransferResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/party',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const party = addedPartyOf(request.body);
      if (!party) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: 'Name either a userId or a phoneNumber',
        });
      }

      const result = await flow.addParty({ userId: user.id, legUuid }, party);
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return {
        success: true,
        conversationUuid: result.conversationUuid,
      } satisfies VoiceCallPartyResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/party/remove',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const result = await flow.removeParty({ userId: user.id, legUuid });
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return {
        success: true,
        conversationUuid: result.conversationUuid,
      } satisfies VoiceCallPartyResponse;
    },
  );

  // What the transfer picker shows. It only informs the choice: a transfer
  // to somebody who cannot take it is refused on its own when it is asked for.
  fastify.get(
    '/api/voice/availability',
    { preHandler: requireAuth },
    async (request, reply) => {
      const query = AvailabilityLookupQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: `userIds must list between 1 and ${AVAILABILITY_LOOKUP_MAX_USERS} user ids`,
        });
      }

      return {
        users: await availability.availabilityOf(query.data.userIds),
      } satisfies AvailabilityLookupResponse;
    },
  );

  fastify.get(
    '/api/voice/availability/me',
    { preHandler: requireAuth },
    async (request) => {
      const user = requireUser(request);
      return (await availability.ownAvailability(
        user.id,
      )) satisfies OwnAvailabilityResponse;
    },
  );

  fastify.put(
    '/api/voice/availability/me/do-not-disturb',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);

      const body = DoNotDisturbSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: `doNotDisturb must be a boolean, and duration one of ${DoNotDisturbDurationSchema.options.join(', ')}`,
        });
      }

      const own = await availability.setDoNotDisturb(user.id, body.data);
      request.log.info(
        {
          userId: user.id,
          doNotDisturb: own.doNotDisturb,
          doNotDisturbUntil: own.doNotDisturbUntil,
        },
        'Changed do not disturb',
      );
      return own satisfies OwnAvailabilityResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/transfer/cancel',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const result = await flow.cancelTransfer({ userId: user.id, legUuid });
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return {
        success: true,
        conversationUuid: result.conversationUuid,
      } satisfies VoiceTransferCancelResponse;
    },
  );

  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/transfer/complete',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const result = await flow.completeAskedTransfer({
        userId: user.id,
        legUuid,
      });
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return {
        success: true,
        conversationUuid: result.conversationUuid,
        targetUserId: result.targetUserId,
      } satisfies VoiceTransferCompleteResponse;
    },
  );

  // The other way out of an ask: the teammate the agent is talking to takes
  // a message instead of the call.
  fastify.post<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/transfer/voicemail',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const result = await flow.sendAskToVoicemail({
        userId: user.id,
        legUuid,
      });
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return {
        success: true,
        conversationUuid: result.conversationUuid,
        targetUserId: result.targetUserId,
      } satisfies VoiceTransferResponse;
    },
  );

  // For a softphone that may have missed a `call_parties`: after its socket
  // reconnects, or when it answers a transfer that asks first.
  fastify.get<{ Params: { legUuid: string } }>(
    '/api/voice/calls/:legUuid/parties',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = requireUser(request);
      const { legUuid } = request.params;

      const result = await flow.readCallParties({ userId: user.id, legUuid });
      if (!result.ok) {
        return refuse(reply, result.refusal);
      }

      return result.roster satisfies CallParties;
    },
  );
};

/** Every refusal has the same shape: a status, a sentence and its code. */
function refuse(reply: FastifyReply, refusal: CallControlRefusal) {
  return reply.status(REFUSAL_STATUS[refusal]).send({
    error: 'Refused',
    message: REFUSAL_MESSAGES[refusal],
    code: refusal,
  });
}

/**
 * The party an add request names, with a number in E.164 as the provider
 * dials it, or null when the body names neither or both.
 */
function addedPartyOf(body: unknown): AddedParty | null {
  const parsed = AddCallPartySchema.safeParse(body);
  if (!parsed.success) {
    return null;
  }
  if ('userId' in parsed.data) {
    return { kind: 'teammate', userId: parsed.data.userId };
  }
  const phoneNumber = toE164PhoneNumber(parsed.data.phoneNumber);
  return phoneNumber ? { kind: 'number', phoneNumber } : null;
}

/** Only reachable behind `requireAuth`, which always sets the user. */
function requireUser(request: FastifyRequest): AuthenticatedUser {
  if (!request.user) {
    throw new Error('Route is missing the requireAuth preHandler');
  }
  return request.user;
}
