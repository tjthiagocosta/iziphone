import {
  CallDirectionSchema,
  CallEndStatusSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  MessageActivitySchema,
} from '@repo/dto';
import { z } from 'zod';
import type {
  Channel,
  CommandChannel,
  EventChannel,
  NotificationChannel,
} from './channels.js';

// ---------------------------------------------------------------------------
// Events (call controller -> API)
// ---------------------------------------------------------------------------

export const CallIncomingEventSchema = z.object({
  conversationUuid: z.string(),
  from: z.string(),
  to: z.string(),
  direction: CallDirectionSchema.default('inbound'),
  callerLegUuid: z.string().optional(),
  agentLegUuid: z.string().optional(),
  departmentId: z.string().optional(),
  userId: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallIncomingEvent = z.infer<typeof CallIncomingEventSchema>;

export const CallStartedEventSchema = z.object({
  conversationUuid: z.string(),
  from: z.string(),
  to: z.string(),
  /**
   * The agent on the call. Absent when nobody in the system answered: an
   * inbound call picked up at the outside number it was forwarded to.
   */
  userId: z.string().optional(),
  departmentId: z.string().optional(),
  direction: CallDirectionSchema,
  agentLegUuid: z.string().optional(),
  externalLegUuid: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallStartedEvent = z.infer<typeof CallStartedEventSchema>;

export const CallEndedEventSchema = z.object({
  conversationUuid: z.string(),
  duration: z.number().int().nonnegative(),
  status: CallEndStatusSchema,
  callerLegUuid: z.string().optional(),
  agentLegUuid: z.string().optional(),
  externalLegUuid: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallEndedEvent = z.infer<typeof CallEndedEventSchema>;

/**
 * Why nobody answered an inbound call: it was sent to voicemail, or the
 * caller hung up while it was still ringing.
 */
export const CallMissedReasonSchema = z.enum(['voicemail', 'caller-hung-up']);
export type CallMissedReason = z.infer<typeof CallMissedReasonSchema>;

export const CallMissedEventSchema = z.object({
  conversationUuid: z.string(),
  from: z.string(),
  to: z.string().optional(),
  departmentId: z.string().optional(),
  userId: z.string().optional(),
  // A controller from before the reason existed reported voicemail only.
  reason: CallMissedReasonSchema.default('voicemail'),
  timestamp: IsoDateTimeSchema,
});
export type CallMissedEvent = z.infer<typeof CallMissedEventSchema>;

export const CallTransferredEventSchema = z.object({
  conversationUuid: z.string(),
  fromUserId: z.string(),
  toUserId: z.string(),
  agentLegUuid: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallTransferredEvent = z.infer<typeof CallTransferredEventSchema>;

/**
 * Who joined a call because the agent on it added them: a teammate, or an
 * outside number. The agent who added them stays the call's agent; the
 * party is a third person on it, not a handover.
 */
export const CallPartyAddedEventSchema = z.object({
  conversationUuid: z.string(),
  /** The agent hosting the call, who added the party. */
  addedBy: z.string(),
  /** The party's own leg. */
  legUuid: z.string(),
  party: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('teammate'), userId: z.string() }),
    z.object({ kind: z.literal('number'), phoneNumber: z.string() }),
  ]),
  timestamp: IsoDateTimeSchema,
});
export type CallPartyAddedEvent = z.infer<typeof CallPartyAddedEventSchema>;

/**
 * The agent on the call sent the other party to a teammate's voicemail,
 * directly or from asking that teammate first. The teammate was not rung
 * and has no leg on the call: the message the other party leaves is theirs.
 * The agent who sent it, and an asked teammate, left the call with it.
 */
export const CallSentToVoicemailEventSchema = z.object({
  conversationUuid: z.string(),
  /** The agent who sent the other party there. */
  fromUserId: z.string(),
  /** The teammate whose voicemail takes the message. */
  toUserId: z.string(),
  /** The other party's leg, which records the message. */
  legUuid: z.string(),
  timestamp: IsoDateTimeSchema,
});
export type CallSentToVoicemailEvent = z.infer<
  typeof CallSentToVoicemailEventSchema
>;

/** The shape of both `call:held` and `call:resumed`. */
export const CallHoldEventSchema = z.object({
  conversationUuid: z.string(),
  /**
   * The agent who pressed hold or resume, or who started the transfer that
   * held the call. Absent when the controller resumed the call by itself,
   * because a transfer was answered or fell through.
   */
  userId: z.string().optional(),
  /** The leg that was held or resumed. */
  legUuid: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallHoldEvent = z.infer<typeof CallHoldEventSchema>;

export const CallParticipantTypeSchema = z.enum([
  'agent',
  'external',
  'caller',
]);
export type CallParticipantType = z.infer<typeof CallParticipantTypeSchema>;

export const CallParticipantStatusEventSchema = z.object({
  conversationUuid: z.string(),
  legUuid: z.string().optional(),
  participantType: CallParticipantTypeSchema,
  participantId: z.string(),
  status: z.string(),
  eventType: z.string(),
  description: z.string(),
  duration: z.number().int().nonnegative().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallParticipantStatusEvent = z.infer<
  typeof CallParticipantStatusEventSchema
>;

export const CallRecordingReadyEventSchema = z.object({
  conversationUuid: z.string(),
  recordingUrl: z.url(),
  duration: z.number().int().nonnegative().optional(),
  context: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallRecordingReadyEvent = z.infer<
  typeof CallRecordingReadyEventSchema
>;

export const CallTranscriptionReadyEventSchema = z.object({
  conversationUuid: z.string(),
  transcript: z.string(),
  recordingUrl: z.url().optional(),
  context: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallTranscriptionReadyEvent = z.infer<
  typeof CallTranscriptionReadyEventSchema
>;

export const CallConversationMigratedEventSchema = z.object({
  previousConversationUuid: z.string(),
  conversationUuid: z.string(),
  legUuid: z.string().optional(),
  timestamp: IsoDateTimeSchema,
});
export type CallConversationMigratedEvent = z.infer<
  typeof CallConversationMigratedEventSchema
>;

// ---------------------------------------------------------------------------
// Commands (API -> call controller)
// ---------------------------------------------------------------------------

export const CallHangupCommandSchema = z.object({
  conversationUuid: z.string(),
  initiatedBy: z.string(),
});
export type CallHangupCommand = z.infer<typeof CallHangupCommandSchema>;

// ---------------------------------------------------------------------------
// Notifications (API -> call controller -> browsers)
// ---------------------------------------------------------------------------

/**
 * The socket payload the browser gets, plus the only thing the call
 * controller is told: whose sockets to send it to. It resolves them through
 * presence and relays the rest untouched, so no message body, phone number or
 * message id may be added here.
 *
 * `userIds` is never empty. An audience of nobody is a message nobody can
 * read, which the API drops instead of publishing, and an empty list reaching
 * Socket.IO's `to` would address every connected socket.
 */
export const MessageActivityNotificationSchema = MessageActivitySchema.extend({
  userIds: z.array(EntityIdSchema).min(1),
});
export type MessageActivityNotification = z.infer<
  typeof MessageActivityNotificationSchema
>;

// ---------------------------------------------------------------------------
// Channel -> schema map. Adding a channel without a schema is a type error.
// ---------------------------------------------------------------------------

export const EVENT_SCHEMAS = {
  'call:incoming': CallIncomingEventSchema,
  'call:started': CallStartedEventSchema,
  'call:ended': CallEndedEventSchema,
  'call:missed': CallMissedEventSchema,
  'call:transferred': CallTransferredEventSchema,
  'call:party-added': CallPartyAddedEventSchema,
  'call:sent-to-voicemail': CallSentToVoicemailEventSchema,
  'call:held': CallHoldEventSchema,
  'call:resumed': CallHoldEventSchema,
  'call:participant-status': CallParticipantStatusEventSchema,
  'call:recording-ready': CallRecordingReadyEventSchema,
  'call:transcription-ready': CallTranscriptionReadyEventSchema,
  'call:conversation-migrated': CallConversationMigratedEventSchema,
} as const satisfies Record<EventChannel, z.ZodType>;

export const COMMAND_SCHEMAS = {
  'call:hangup': CallHangupCommandSchema,
} as const satisfies Record<CommandChannel, z.ZodType>;

export const NOTIFICATION_SCHEMAS = {
  'message:activity': MessageActivityNotificationSchema,
} as const satisfies Record<NotificationChannel, z.ZodType>;

export const CHANNEL_SCHEMAS = {
  ...EVENT_SCHEMAS,
  ...COMMAND_SCHEMAS,
  ...NOTIFICATION_SCHEMAS,
} as const satisfies Record<Channel, z.ZodType>;

/** What a subscriber receives on a channel, after validation and defaults. */
export type ChannelPayload<C extends Channel> = z.infer<
  (typeof CHANNEL_SCHEMAS)[C]
>;

/** What a publisher must supply for a channel; defaults may be omitted. */
export type ChannelInput<C extends Channel> = z.input<
  (typeof CHANNEL_SCHEMAS)[C]
>;
