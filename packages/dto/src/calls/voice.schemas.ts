import { z } from 'zod';
import {
  E164PhoneNumberSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  PhoneNumberInputSchema,
} from '../common/primitives.js';
import {
  IncomingCallSchema,
  UserAvailabilitySchema,
} from '../socket/payloads.js';

/*
 * What the softphone and the call controller say to each other directly: a
 * Twilio access token to register the browser, the grant an outbound call is
 * placed on, and the controls an agent has over a call they are on (hang up,
 * hold, transfer). Every route is authenticated with the realtime JWT the API
 * issued and, past the first two, addressed by the agent's own leg, so the
 * controller can check the request against the live call.
 */

export const VoiceTokenResponseSchema = z.object({
  jwt: z.string().min(1),
  /** The Twilio client identity, which is the user id. */
  identity: z.string().min(1),
  provider: z.literal('twilio'),
});

/**
 * What an agent asks before dialing out: the number to call and the line to
 * call from. The controller decides whether they may, and answers with a
 * grant the softphone hands to Twilio when it starts the call. Twilio's
 * webhook then reads the caller, the destination and the line from the grant
 * and not from the call, whose parameters the browser can set to anything.
 */
export const OutboundGrantRequestSchema = z.object({
  to: PhoneNumberInputSchema,
  fromNumber: E164PhoneNumberSchema,
});

export const OutboundGrantResponseSchema = z.object({
  /** Good for one call, started within the seconds given. */
  grant: z.string().min(1),
  expiresInSeconds: z.number().int().positive(),
});

/**
 * Why the controller would not let a call leave from the line: the number is
 * not one of ours or could not be looked up, it does not do voice, or the
 * agent is not among the people it rings.
 */
export const OutboundGrantRefusalSchema = z.enum([
  'line-unavailable',
  'line-without-voice',
  'line-not-allowed',
]);

/**
 * Why an answer while on another call was refused. `on-call-elsewhere`: the
 * call the user is on is in another window, which did not name it.
 * `cannot-hold`: that call cannot be set aside now (a transfer or an add is
 * under way, or nobody on it can be held). `two-calls`: the user already has
 * a call set aside. `provider-error`: setting the call aside failed, and it
 * is as it was.
 */
export const AnswerOfferRefusalSchema = z.enum([
  'on-call-elsewhere',
  'cannot-hold',
  'two-calls',
  'provider-error',
]);

/**
 * What pressing Answer on an offered call comes to. `granted`: the call is
 * held for this user for a few seconds and the softphone joins it by placing
 * a call with the grant. `being-answered`: somebody pressed first and is
 * joining; if they do not make it the call is there to answer again.
 * `gone`: the offer is over (answered, timed out, the caller left).
 * `refused`: the user is on another call that could not be set aside.
 */
export const AnswerOfferResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('granted'),
    /** Good for one call, started within the seconds given. */
    grant: z.string().min(1),
    expiresInSeconds: z.number().int().positive(),
  }),
  z.object({
    outcome: z.literal('being-answered'),
    /** May be the asking user, answering in another window. */
    answeringUserId: z.string(),
  }),
  z.object({ outcome: z.literal('gone') }),
  z.object({
    outcome: z.literal('refused'),
    reason: AnswerOfferRefusalSchema,
  }),
]);

/**
 * The body of an answer. `setAside` names the user's own leg on the call
 * they are on in this window; the controller holds that call while they take
 * this one. Without it, an answer while on a call is refused.
 */
export const AnswerOfferSchema = z.object({
  setAside: z.string().min(1).optional(),
});

/**
 * The body of a resume. `setAside` names the user's own leg on the call they
 * are talking on, which is set aside before the call resumed comes back.
 */
export const ResumeCallSchema = z.object({
  setAside: z.string().min(1).optional(),
});

/** The call is back; `setAside` is the other call's id when it was held. */
export const VoiceResumeResponseSchema = z.object({
  success: z.literal(true),
  conversationUuid: z.string(),
  setAside: z.string().optional(),
});

/** The calls ringing for the user right now, oldest first. */
export const RingingOffersResponseSchema = z.object({
  offers: z.array(IncomingCallSchema),
});

export const VoiceHangupResponseSchema = z.object({
  success: z.literal(true),
  legUuid: z.string(),
  /** Absent when the controller no longer had state for the call. */
  conversationUuid: z.string().optional(),
});

/** `true` puts the other party on hold, `false` brings them back. */
export const HoldCallSchema = z.object({
  hold: z.boolean(),
});

export const VoiceHoldResponseSchema = z.object({
  success: z.literal(true),
  conversationUuid: z.string(),
  /** Whether the other party is on hold now, as the provider reported it. */
  held: z.boolean(),
});

/**
 * Whom to hand the call to. `askFirst` rings the teammate so that the agent
 * can talk to them alone, with the other party on hold, before handing the
 * call over (`/transfer/complete`) or taking it back (`/transfer/cancel`).
 * `toVoicemail` rings nobody: the other party is sent to the teammate's
 * voicemail, whatever the teammate's availability, and the agent leaves the
 * call. Without either the transfer is blind: the teammate who answers has
 * the call. Asking first and sending to voicemail are two different ways,
 * so a request with both is refused.
 */
export const TransferCallSchema = z
  .object({
    targetUserId: EntityIdSchema,
    askFirst: z.boolean().optional(),
    toVoicemail: z.boolean().optional(),
  })
  .refine((request) => !(request.askFirst && request.toVoicemail), {
    message: 'A transfer to voicemail rings nobody to ask first',
    path: ['toVoicemail'],
  });

/**
 * The teammate is ringing; how it ends arrives as `call_transfer_outcome`,
 * and how an ask goes as `call_parties`. Sent to voicemail, the other party
 * is on their way there, and the agent is told `completed` as
 * `call_transfer_outcome` before their leg is released. It is also the
 * answer of `/transfer/voicemail`, which sends the other party to the
 * voicemail of the teammate an ask is talking to.
 */
export const VoiceTransferResponseSchema = z.object({
  success: z.literal(true),
  conversationUuid: z.string(),
  targetUserId: z.string(),
});

export const VoiceTransferCancelResponseSchema = z.object({
  success: z.literal(true),
  conversationUuid: z.string(),
});

/**
 * The teammate an ask was talking to has the call now. The agent who asked
 * is told `completed` as `call_transfer_outcome`, and their leg is released.
 */
export const VoiceTransferCompleteResponseSchema = z.object({
  success: z.literal(true),
  conversationUuid: z.string(),
  targetUserId: z.string(),
});

/**
 * Who the agent on a call adds to it: a teammate, by user id, or an outside
 * number, as a person types it. One or the other, never both: an object with
 * both keys, or with neither, is refused.
 */
export const AddCallPartySchema = z.union([
  z.strictObject({ userId: EntityIdSchema }),
  z.strictObject({ phoneNumber: PhoneNumberInputSchema }),
]);

/**
 * The added party is ringing, or the one on the call is off it. Who is on
 * the call from then on arrives as `call_parties`.
 */
export const VoiceCallPartyResponseSchema = z.object({
  success: z.literal(true),
  conversationUuid: z.string(),
});

/**
 * Why the controller refused a hold, a transfer, a cancel or completion of
 * one, adding or removing a party, or reading back who is on a call. Sent as
 * `code` next to a readable `message`, so the softphone can word the ones
 * that name a teammate itself.
 */
export const CallControlRefusalSchema = z.enum([
  'leg-not-found',
  'not-on-call',
  'not-connected',
  'transfer-pending',
  'no-transfer-pending',
  /**
   * The teammate a transfer rings has not answered, so there is nothing to
   * complete, nor to send to their voicemail.
   */
  'transfer-ringing',
  'transfer-to-self',
  'target-on-call',
  /** The teammate is on, or being offered, another call. */
  'target-busy',
  /** The teammate turned do not disturb on. */
  'target-dnd',
  'target-offline',
  /**
   * No user a call can be handed to has that id: none, or one who was
   * deactivated. The transfer picker never lists such a user.
   */
  'target-unknown',
  'call-gone',
  'provider-error',
  /** A party added to the call is still ringing. */
  'party-ringing',
  /** A party added to the call is on it. */
  'party-on-call',
  /** The call is on hold; nobody is added to a call nobody can hear. */
  'call-on-hold',
  'add-to-self',
  /** The number to add is the other party's own. */
  'number-on-call',
  /** The number to add is the line the call is on. */
  'number-is-line',
  /** Nobody added to the call is there to remove. */
  'no-party',
  /** The call is set aside while the agent is on another; Resume first. */
  'call-set-aside',
  /** Resume is for a call the agent set aside, and this one is not. */
  'not-set-aside',
  /** The agent's other call is in another window, which did not name it. */
  'on-call-elsewhere',
  /** The agent's other call cannot be set aside now. */
  'cannot-hold',
  /** The agent is on more than one other call. */
  'two-calls',
]);

/** Most teammates one availability request may ask about. */
export const AVAILABILITY_LOOKUP_MAX_USERS = 200;

/**
 * Which teammates to report on, as a comma-separated list of user ids, the
 * way the transfer picker asks before it lets anybody be chosen.
 */
export const AvailabilityLookupQuerySchema = z.object({
  userIds: z
    .string()
    .transform((list) => [
      ...new Set(
        list
          .split(',')
          .map((userId) => userId.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(EntityIdSchema).min(1).max(AVAILABILITY_LOOKUP_MAX_USERS)),
});

export const AvailabilityLookupResponseSchema = z.object({
  users: z.array(UserAvailabilitySchema),
});

/**
 * How long do not disturb can be turned on for, besides until the user turns
 * it off. The list is fixed here: a softphone names one of these, and the
 * controller works out when it ends on its own clock, so no browser's clock
 * or arbitrary length is ever involved.
 */
export const DoNotDisturbDurationSchema = z.enum([
  '30m',
  '1h',
  '2h',
  '4h',
  '24h',
  '1w',
]);

const MINUTE_MS = 60_000;

/** What each duration lasts, in milliseconds. */
export const DO_NOT_DISTURB_DURATION_MS: Record<DoNotDisturbDuration, number> =
  {
    '30m': 30 * MINUTE_MS,
    '1h': 60 * MINUTE_MS,
    '2h': 2 * 60 * MINUTE_MS,
    '4h': 4 * 60 * MINUTE_MS,
    '24h': 24 * 60 * MINUTE_MS,
    '1w': 7 * 24 * 60 * MINUTE_MS,
  };

/**
 * Turns the asking user's do not disturb on or off, on all their devices.
 * Turned on with a duration it ends by itself that long from now; without
 * one it lasts until it is turned off. Asking again while it is on replaces
 * the end. A duration sent with off must still be one of the offered ones,
 * so an unknown one is refused either way; it is then dropped, since off
 * has no end.
 */
export const DoNotDisturbSchema = z
  .discriminatedUnion('doNotDisturb', [
    z.object({
      doNotDisturb: z.literal(true),
      duration: DoNotDisturbDurationSchema.optional(),
    }),
    z.object({
      doNotDisturb: z.literal(false),
      duration: DoNotDisturbDurationSchema.optional(),
    }),
  ])
  .transform((request) =>
    request.doNotDisturb ? request : { doNotDisturb: false as const },
  );

/**
 * The asking user's own availability. Do not disturb is given apart from the
 * state because `offline` outranks it, and the softphone asks for this in
 * the same moment its socket registers: the controller may not count the
 * socket yet, and the state read then says offline whatever the switch is.
 * `doNotDisturbUntil` is when it ends, null while it is off or lasts until
 * it is turned off.
 */
export const OwnAvailabilityResponseSchema = z.object({
  availability: UserAvailabilitySchema,
  doNotDisturb: z.boolean(),
  doNotDisturbUntil: IsoDateTimeSchema.nullable(),
});

export type VoiceTokenResponse = z.infer<typeof VoiceTokenResponseSchema>;
export type OutboundGrantRequest = z.infer<typeof OutboundGrantRequestSchema>;
export type OutboundGrantResponse = z.infer<typeof OutboundGrantResponseSchema>;
export type OutboundGrantRefusal = z.infer<typeof OutboundGrantRefusalSchema>;
export type AnswerOfferResponse = z.infer<typeof AnswerOfferResponseSchema>;
export type AnswerOfferRefusal = z.infer<typeof AnswerOfferRefusalSchema>;
export type AnswerOffer = z.infer<typeof AnswerOfferSchema>;
export type ResumeCall = z.infer<typeof ResumeCallSchema>;
export type VoiceResumeResponse = z.infer<typeof VoiceResumeResponseSchema>;
export type RingingOffersResponse = z.infer<typeof RingingOffersResponseSchema>;
export type VoiceHangupResponse = z.infer<typeof VoiceHangupResponseSchema>;
export type HoldCall = z.infer<typeof HoldCallSchema>;
export type VoiceHoldResponse = z.infer<typeof VoiceHoldResponseSchema>;
export type TransferCall = z.infer<typeof TransferCallSchema>;
export type VoiceTransferResponse = z.infer<typeof VoiceTransferResponseSchema>;
export type VoiceTransferCancelResponse = z.infer<
  typeof VoiceTransferCancelResponseSchema
>;
export type VoiceTransferCompleteResponse = z.infer<
  typeof VoiceTransferCompleteResponseSchema
>;
export type AddCallParty = z.infer<typeof AddCallPartySchema>;
export type VoiceCallPartyResponse = z.infer<
  typeof VoiceCallPartyResponseSchema
>;
export type CallControlRefusal = z.infer<typeof CallControlRefusalSchema>;
export type AvailabilityLookupQuery = z.infer<
  typeof AvailabilityLookupQuerySchema
>;
export type AvailabilityLookupResponse = z.infer<
  typeof AvailabilityLookupResponseSchema
>;
export type DoNotDisturbDuration = z.infer<typeof DoNotDisturbDurationSchema>;
export type DoNotDisturb = z.infer<typeof DoNotDisturbSchema>;
export type OwnAvailabilityResponse = z.infer<
  typeof OwnAvailabilityResponseSchema
>;
