import {
  type AddCallParty,
  type AnswerOffer,
  type AnswerOfferResponse,
  AnswerOfferResponseSchema,
  AVAILABILITY_LOOKUP_MAX_USERS,
  AvailabilityLookupResponseSchema,
  type CallParties,
  CallPartiesSchema,
  type DoNotDisturb,
  type HoldCall,
  type IncomingCall,
  type OutboundGrantRequest,
  OutboundGrantResponseSchema,
  type OwnAvailabilityResponse,
  OwnAvailabilityResponseSchema,
  type ResumeCall,
  RingingOffersResponseSchema,
  type TransferCall,
  type UserAvailability,
  VoiceCallPartyResponseSchema,
  VoiceHangupResponseSchema,
  VoiceHoldResponseSchema,
  VoiceResumeResponseSchema,
  VoiceTokenResponseSchema,
  VoiceTransferCancelResponseSchema,
  VoiceTransferCompleteResponseSchema,
  VoiceTransferResponseSchema,
} from '@repo/dto';
import { requestCallController, withQuery } from './client';

/** A Twilio access token that registers this browser as the user's device. */
export async function fetchVoiceToken(realtimeToken: string): Promise<string> {
  const { jwt } = await requestCallController('/api/voice/jwt', realtimeToken, {
    schema: VoiceTokenResponseSchema,
  });
  return jwt;
}

/**
 * Asks the controller for the grant a call to `to` from `fromNumber` is
 * placed on; the device then starts the call with it. A refusal is an
 * `ApiError` whose `code` is an `OutboundGrantRefusal` and whose message says
 * why in the user's terms.
 */
export async function requestOutboundGrant(
  realtimeToken: string,
  to: string,
  fromNumber: string,
): Promise<string> {
  const { grant } = await requestCallController(
    '/api/voice/outbound-grants',
    realtimeToken,
    {
      method: 'POST',
      body: { to, fromNumber } satisfies OutboundGrantRequest,
      schema: OutboundGrantResponseSchema,
    },
  );
  return grant;
}

/**
 * Tells the controller the user pressed Answer on a call that rings them by
 * its offer. Resolves to what came of it: a grant the device joins the call
 * on, who got there first, or that the call no longer rings the user. None
 * of the three is a failure, so none is thrown.
 */
export function requestAnswerGrant(
  realtimeToken: string,
  conversationUuid: string,
  setAside?: string,
): Promise<AnswerOfferResponse> {
  return requestCallController(
    `/api/voice/offers/${encodeURIComponent(conversationUuid)}/answer`,
    realtimeToken,
    {
      method: 'POST',
      // The user's own leg on the call they are on, which the controller
      // holds before it grants this one.
      ...(setAside === undefined
        ? {}
        : { body: { setAside } satisfies AnswerOffer }),
      schema: AnswerOfferResponseSchema,
    },
  );
}

/**
 * Brings back the call of this leg, which the user set aside to take
 * another. `setAside` names the user's leg on the call they are talking on,
 * which the controller sets aside first, so the two swap. A refusal is an
 * `ApiError` whose `code` is a `CallControlRefusal`.
 */
export async function requestResume(
  realtimeToken: string,
  legSid: string,
  setAside?: string,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/resume`,
    realtimeToken,
    {
      method: 'POST',
      body: (setAside === undefined ? {} : { setAside }) satisfies ResumeCall,
      schema: VoiceResumeResponseSchema,
    },
  );
}

/**
 * The calls ringing the user now, as the offers the socket sent for them:
 * for a softphone whose socket was down when one was sent or taken back.
 */
export async function fetchRingingOffers(
  realtimeToken: string,
): Promise<IncomingCall[]> {
  const { offers } = await requestCallController(
    '/api/voice/offers',
    realtimeToken,
    { schema: RingingOffersResponseSchema },
  );
  return offers;
}

/**
 * Asks the controller to end the conversation this leg belongs to, so the
 * other parties are released at once instead of when Twilio reports the leg.
 */
export async function requestHangup(
  realtimeToken: string,
  legSid: string,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/hangup`,
    realtimeToken,
    { method: 'POST', schema: VoiceHangupResponseSchema },
  );
}

/*
 * Hold and transfer are asked of the controller the way a hangup is: by the
 * user's own leg, which is what proves they are the agent on the call. A
 * refusal is an `ApiError` whose `code` is a `CallControlRefusal`.
 */

/** Holds or resumes the other party. Resolves to whether they are held now. */
export async function requestHold(
  realtimeToken: string,
  legSid: string,
  hold: boolean,
): Promise<boolean> {
  const { held } = await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/hold`,
    realtimeToken,
    {
      method: 'POST',
      body: { hold } satisfies HoldCall,
      schema: VoiceHoldResponseSchema,
    },
  );
  return held;
}

/**
 * Rings a teammate to take the call over, or, with `askFirst`, to talk to
 * the user first while the other party waits on hold. Resolves once they
 * ring; how it went arrives later as a `call_transfer_outcome` on the
 * socket, and how an ask goes as `call_parties`.
 */
export async function requestTransfer(
  realtimeToken: string,
  legSid: string,
  targetUserId: string,
  askFirst: boolean,
): Promise<{ conversationUuid: string }> {
  const { conversationUuid } = await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/transfer`,
    realtimeToken,
    {
      method: 'POST',
      // A blind transfer is asked for exactly as it was before asks existed.
      body: {
        targetUserId,
        ...(askFirst ? { askFirst: true } : {}),
      } satisfies TransferCall,
      schema: VoiceTransferResponseSchema,
    },
  );
  return { conversationUuid };
}

/**
 * Sends the other party to a teammate's voicemail, ringing nobody, whatever
 * the teammate's availability. Resolves once the other party is on their
 * way there; the user's leg is released after it, and
 * `call_transfer_outcome` says `completed` as well.
 */
export async function requestTransferToVoicemail(
  realtimeToken: string,
  legSid: string,
  targetUserId: string,
): Promise<{ conversationUuid: string }> {
  const { conversationUuid } = await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/transfer`,
    realtimeToken,
    {
      method: 'POST',
      body: { targetUserId, toVoicemail: true } satisfies TransferCall,
      schema: VoiceTransferResponseSchema,
    },
  );
  return { conversationUuid };
}

/**
 * Sends the other party to the voicemail of the teammate an ask has on the
 * line, instead of handing them the call. Both agents' legs are released
 * after the controller answers.
 */
export async function requestAskToVoicemail(
  realtimeToken: string,
  legSid: string,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/transfer/voicemail`,
    realtimeToken,
    { method: 'POST', schema: VoiceTransferResponseSchema },
  );
}

/**
 * Hands the call to the teammate an ask has on the line. The user's leg is
 * released after the controller answers; `call_transfer_outcome` says
 * `completed` as well.
 */
export async function requestTransferComplete(
  realtimeToken: string,
  legSid: string,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/transfer/complete`,
    realtimeToken,
    { method: 'POST', schema: VoiceTransferCompleteResponseSchema },
  );
}

/**
 * Who is on the call of this leg now, as `call_parties` would say it, for a
 * softphone that may have missed one.
 */
export function fetchCallParties(
  realtimeToken: string,
  legSid: string,
): Promise<CallParties> {
  return requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/parties`,
    realtimeToken,
    { schema: CallPartiesSchema },
  );
}

/** Stops ringing the teammate and brings the other party back. */
export async function requestTransferCancel(
  realtimeToken: string,
  legSid: string,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/transfer/cancel`,
    realtimeToken,
    { method: 'POST', schema: VoiceTransferCancelResponseSchema },
  );
}

/**
 * Adds a teammate or a number to the call. Resolves once they ring; who is
 * on the call from then on arrives as `call_parties` on the socket.
 */
export async function requestAddParty(
  realtimeToken: string,
  legSid: string,
  party: AddCallParty,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/party`,
    realtimeToken,
    {
      method: 'POST',
      body: party,
      schema: VoiceCallPartyResponseSchema,
    },
  );
}

/** Takes the added party off the call, or stops ringing them. */
export async function requestRemoveParty(
  realtimeToken: string,
  legSid: string,
): Promise<void> {
  await requestCallController(
    `/api/voice/calls/${encodeURIComponent(legSid)}/party/remove`,
    realtimeToken,
    { method: 'POST', schema: VoiceCallPartyResponseSchema },
  );
}

/*
 * Availability is the controller's to decide; the softphone only shows it.
 * The transfer picker asks about teammates, and the status menu about the
 * user and their do not disturb.
 */

/** Where each of these teammates stands now, in as few requests as fit. */
export async function fetchAvailability(
  realtimeToken: string,
  userIds: readonly string[],
): Promise<UserAvailability[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < userIds.length; i += AVAILABILITY_LOOKUP_MAX_USERS) {
    chunks.push(userIds.slice(i, i + AVAILABILITY_LOOKUP_MAX_USERS));
  }

  const answers = await Promise.all(
    chunks.map((chunk) =>
      requestCallController(
        withQuery('/api/voice/availability', { userIds: chunk.join(',') }),
        realtimeToken,
        { schema: AvailabilityLookupResponseSchema },
      ),
    ),
  );
  return answers.flatMap(({ users }) => users);
}

export function fetchOwnAvailability(
  realtimeToken: string,
): Promise<OwnAvailabilityResponse> {
  return requestCallController('/api/voice/availability/me', realtimeToken, {
    schema: OwnAvailabilityResponseSchema,
  });
}

/**
 * Turns do not disturb on, until turned off or for one of the offered
 * durations, or off, on every device of the user.
 */
export function requestDoNotDisturb(
  realtimeToken: string,
  request: DoNotDisturb,
): Promise<OwnAvailabilityResponse> {
  return requestCallController(
    '/api/voice/availability/me/do-not-disturb',
    realtimeToken,
    {
      method: 'PUT',
      body: request,
      schema: OwnAvailabilityResponseSchema,
    },
  );
}
