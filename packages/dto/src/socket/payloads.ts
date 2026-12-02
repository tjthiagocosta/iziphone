import { z } from 'zod';
import {
  CallEndStatusSchema,
  RoutingTargetTypeSchema,
} from '../common/domain.js';
import { EntityIdSchema, IsoDateTimeSchema } from '../common/primitives.js';

/*
 * Payloads exchanged over Socket.IO between the call controller and the
 * browser. Redis pub/sub contracts between services live in @repo/events.
 */

// Server → client

export const IncomingCallSchema = z.object({
  conversationUuid: z.string(),
  from: z.string(),
  to: z.string(),
  callerId: z.string().optional(),
  routingType: RoutingTargetTypeSchema.optional(),
  departmentId: z.string().optional(),
  departmentName: z.string().optional(),
  userId: z.string().optional(),
  userName: z.string().optional(),
  /**
   * Set when a teammate is handing this call over. `from` is still the
   * customer; the softphone resolves the teammate's name from the directory.
   */
  transferredBy: z.object({ userId: z.string() }).optional(),
  /**
   * Set when the agent on the call is adding this user to it, as a third
   * person. `from` is still the customer; the agent stays on the call.
   */
  addedBy: z.object({ userId: z.string() }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const CallEndedSchema = z.object({
  conversationUuid: z.string(),
  status: CallEndStatusSchema,
  /** Seconds, when the call was answered. */
  duration: z.number().int().nonnegative().optional(),
  endedAt: IsoDateTimeSchema,
});

export const TransferFailureReasonSchema = z.enum([
  /** The teammate turned the call down. */
  'declined',
  /** The teammate's softphone rang out. */
  'no-answer',
  /** The teammate could not be rung, or their leg dropped before answering. */
  'unavailable',
  /** The transferring agent took the call back. */
  'cancelled',
]);

/**
 * How a transfer ended. Sent to the agent who started it, because their
 * softphone cannot tell a handover from a hangup when its leg is released,
 * and to the teammate when the offer they were shown is no longer valid.
 */
export const CallTransferOutcomeSchema = z.object({
  conversationUuid: z.string(),
  targetUserId: z.string(),
  status: z.enum(['completed', 'failed']),
  /** Only with `failed`. */
  reason: TransferFailureReasonSchema.optional(),
});

/** Whether a person on a call is talking on it or still being rung. */
export const CallPartyStatusSchema = z.enum(['ringing', 'on-call']);

/**
 * One person on a call, by role: the customer and the agent hosting the
 * call, and the one person the host may add, a teammate or an outside
 * number. Ids and numbers only; the softphone finds a teammate's name in the
 * directory.
 */
export const CallPartySchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('customer'),
    phoneNumber: z.string(),
    status: CallPartyStatusSchema,
  }),
  z.object({
    role: z.literal('host'),
    userId: z.string(),
    status: CallPartyStatusSchema,
  }),
  z.object({
    role: z.literal('added-teammate'),
    userId: z.string(),
    status: CallPartyStatusSchema,
  }),
  z.object({
    role: z.literal('added-number'),
    phoneNumber: z.string(),
    status: CallPartyStatusSchema,
  }),
]);

/**
 * Who is on a call now, sent whenever that changes to the agent hosting it
 * and to a teammate added to it. `revision` grows with every change to the
 * call: a softphone drops a roster older than the one it shows. `reason` is
 * set only when a party was being added and the add ended without them
 * joining.
 */
export const CallPartiesSchema = z.object({
  conversationUuid: z.string(),
  revision: z.number().int().nonnegative(),
  parties: z.array(CallPartySchema),
  reason: TransferFailureReasonSchema.optional(),
});

export const MessageActivityKindSchema = z.enum([
  /** A message arrived from the contact. */
  'received',
  /** A message we sent moved on in delivery, or failed. */
  'status',
]);

/**
 * A conversation the reader may be showing changed. Ids only, deliberately:
 * the browser fetches the conversation from the API, which is where the rule
 * about who may read it lives, so nothing here has to be kept secret and the
 * call controller relays it without understanding it.
 */
export const MessageActivitySchema = z.object({
  kind: MessageActivityKindSchema,
  conversationId: EntityIdSchema,
});

/**
 * Whether a user can be offered a call. `available` is the only state in
 * which a call rings them; the others say why not, in the order they win:
 * no softphone connected, do not disturb, then already on or being offered
 * another call.
 */
export const AvailabilityStateSchema = z.enum([
  'available',
  'offline',
  'dnd',
  'busy',
]);

/**
 * A user's availability, sent to that user's own softphones whenever it
 * changes. Nothing about the call that made them busy travels with it.
 * `revision` only grows: a softphone keeps the highest it has applied and
 * drops anything older, and reads a snapshot on every (re)connect, because a
 * change sent while it was away is not sent again.
 */
export const UserAvailabilitySchema = z.object({
  userId: EntityIdSchema,
  state: AvailabilityStateSchema,
  revision: z.number().int().nonnegative(),
});

export const AuthRefreshedSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

export const SocketErrorSchema = z.object({
  message: z.string(),
  code: z.string().optional(),
});

// Client → server

/**
 * Sent once after connecting. The user is taken from the authenticated
 * socket, never from the payload.
 */
export const UserSocketRegistrationSchema = z.object({
  deviceInfo: z
    .object({
      userAgent: z.string().max(512).optional(),
      platform: z.string().max(64).optional(),
    })
    .optional(),
});

export const CallAcceptedSchema = z.object({
  conversationUuid: z.string(),
  userId: EntityIdSchema,
  acceptedAt: IsoDateTimeSchema,
});

export const CallRejectedSchema = z.object({
  conversationUuid: z.string(),
});

export const AuthRefreshSchema = z.object({
  token: z.string().min(1),
});

export type IncomingCall = z.infer<typeof IncomingCallSchema>;
export type CallEnded = z.infer<typeof CallEndedSchema>;
export type TransferFailureReason = z.infer<typeof TransferFailureReasonSchema>;
export type CallTransferOutcome = z.infer<typeof CallTransferOutcomeSchema>;
export type CallPartyStatus = z.infer<typeof CallPartyStatusSchema>;
export type CallParty = z.infer<typeof CallPartySchema>;
export type CallParties = z.infer<typeof CallPartiesSchema>;
export type MessageActivityKind = z.infer<typeof MessageActivityKindSchema>;
export type MessageActivity = z.infer<typeof MessageActivitySchema>;
export type AvailabilityState = z.infer<typeof AvailabilityStateSchema>;
/** Why a user cannot be offered a call: every state but `available`. */
export type UnavailableReason = Exclude<AvailabilityState, 'available'>;
export type UserAvailability = z.infer<typeof UserAvailabilitySchema>;
export type AuthRefreshed = z.infer<typeof AuthRefreshedSchema>;
export type SocketError = z.infer<typeof SocketErrorSchema>;
export type UserSocketRegistration = z.infer<
  typeof UserSocketRegistrationSchema
>;
export type CallAccepted = z.infer<typeof CallAcceptedSchema>;
export type CallRejected = z.infer<typeof CallRejectedSchema>;
export type AuthRefresh = z.infer<typeof AuthRefreshSchema>;
