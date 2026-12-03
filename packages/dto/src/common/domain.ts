import { z } from 'zod';

/*
 * Domain enumerations shared by the HTTP API, the call controller, the web app
 * and the Redis contracts. Each mirrors a Prisma enum of the same values; the
 * database package stays independent of this one, so keep them in sync by hand.
 */

export const RoleSchema = z.enum(['ADMIN', 'SUPERVISOR', 'AGENT']);
export type Role = z.infer<typeof RoleSchema>;
export const ROLES = RoleSchema.options;

/** Why a set-password link was issued: to bring someone in, or to let them back in. */
export const SetPasswordPurposeSchema = z.enum(['INVITE', 'RESET']);
export type SetPasswordPurpose = z.infer<typeof SetPasswordPurposeSchema>;

/**
 * How far a user is through getting in. Derived from the credential and the
 * outstanding invite, never stored: `active` once they have set a password,
 * `pending` while an invite of theirs is still live, `expired` otherwise.
 */
export const InviteStatusSchema = z.enum(['pending', 'expired', 'active']);
export type InviteStatus = z.infer<typeof InviteStatusSchema>;

export const PhoneNumberTypeSchema = z.enum(['LOCAL', 'TOLL_FREE']);
export type PhoneNumberType = z.infer<typeof PhoneNumberTypeSchema>;

export const PhoneNumberStatusSchema = z.enum([
  'ACTIVE',
  'RESERVED',
  'RELEASED',
  'REMOVED',
]);
export type PhoneNumberStatus = z.infer<typeof PhoneNumberStatusSchema>;

/**
 * The statuses of a number that is leaving the list or has left it: given
 * back to Twilio (`RELEASED`), or taken off this deployment while the Twilio
 * account keeps it (`REMOVED`). Such a number is not a line: nobody is given
 * it, and nothing changes it but finishing what took it away.
 */
export const DEPARTING_NUMBER_STATUSES = [
  'RELEASED',
  'REMOVED',
] as const satisfies readonly PhoneNumberStatus[];

/** `VONAGE` only remains for numbers imported from the previous provider. */
export const TelephonyProviderSchema = z.enum(['TWILIO', 'VONAGE']);
export type TelephonyProvider = z.infer<typeof TelephonyProviderSchema>;

/** Who owns a phone number or a conversation. */
export const OwnerTypeSchema = z.enum(['user', 'department']);
export type OwnerType = z.infer<typeof OwnerTypeSchema>;

/** Where an inbound call to a number is sent. */
export const RoutingTargetTypeSchema = z.enum(['DEPARTMENT', 'USER']);
export type RoutingTargetType = z.infer<typeof RoutingTargetTypeSchema>;

/**
 * How a department rings its members during open hours: everybody at once
 * (`SIMULTANEOUS`), or one at a time. `FIXED_ORDER` follows the order an admin
 * set and starts every call with its first member; `ROUND_ROBIN` follows the
 * same order and starts each call with the member after the one the previous
 * call started with; `LONGEST_IDLE` starts with whoever has been free the
 * longest and takes no notice of the order.
 */
export const OpenHoursRoutingTypeSchema = z.enum([
  'SIMULTANEOUS',
  'FIXED_ORDER',
  'ROUND_ROBIN',
  'LONGEST_IDLE',
]);
export type OpenHoursRoutingType = z.infer<typeof OpenHoursRoutingTypeSchema>;

/** What happens to a call outside business hours or on a holiday. */
export const ClosedHoursRoutingTypeSchema = z.enum([
  'VOICEMAIL',
  'EXTERNAL_NUMBER',
]);
export type ClosedHoursRoutingType = z.infer<
  typeof ClosedHoursRoutingTypeSchema
>;

export const CallDirectionSchema = z.enum(['inbound', 'outbound']);
export type CallDirection = z.infer<typeof CallDirectionSchema>;

/** Final status of a call, using the provider's vocabulary. */
export const CallEndStatusSchema = z.enum([
  'completed',
  'busy',
  'canceled',
  'failed',
  'no-answer',
]);
export type CallEndStatus = z.infer<typeof CallEndStatusSchema>;

/**
 * Every status a call record can hold, including the in-flight ones the call
 * event subscriber writes. Wider than {@link CallEndStatusSchema}, which
 * covers only how a call finished. Filters use this; `CallRecord.status`
 * stays a plain string so an unrecognised legacy row still reads back.
 */
export const CallStatusSchema = z.enum([
  ...CallEndStatusSchema.options,
  'ringing',
  'in-progress',
  'missed',
]);
export type CallStatus = z.infer<typeof CallStatusSchema>;

/** What a recording is of: the message a caller left, or the call itself. */
export const CallRecordingContextSchema = z.enum(['VOICEMAIL', 'CONFERENCE']);
export type CallRecordingContext = z.infer<typeof CallRecordingContextSchema>;

/** Why a recording's audio is gone. */
export const CallRecordingDeletionReasonSchema = z.enum([
  'RETENTION_POLICY',
  'MANUAL',
]);
export type CallRecordingDeletionReason = z.infer<
  typeof CallRecordingDeletionReasonSchema
>;

export const MessageDirectionSchema = z.enum(['INBOUND', 'OUTBOUND']);
export type MessageDirection = z.infer<typeof MessageDirectionSchema>;

export const MessageChannelSchema = z.enum(['SMS', 'MMS']);
export type MessageChannel = z.infer<typeof MessageChannelSchema>;

export const MessageStatusSchema = z.enum([
  'RECEIVED',
  'PENDING',
  'ACCEPTED',
  'DELIVERED',
  'FAILED',
  'REJECTED',
  'EXPIRED',
  'BUFFERED',
  'UNKNOWN',
]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;
