import { z } from 'zod';
import { EntityIdSchema, IsoDateTimeSchema } from '../common/primitives.js';
import { IncomingCallSchema } from '../socket/payloads.js';

/*
 * The call controller asking the API to ring the phones of users it has just
 * offered a call (`POST /internal/phones/ring`). Only the API knows a user's
 * devices and holds the key that sends a push.
 */

/** The most users one request may name. */
export const RING_PHONES_MAX_USERS = 100;

export const RingPhonesRequestSchema = z.object({
  /** The users the call was offered to. */
  userIds: z.array(EntityIdSchema).min(1).max(RING_PHONES_MAX_USERS),
  /** When the controller made the offer. */
  offeredAt: IsoDateTimeSchema,
  /** The offer, as the controller sends it to a connected softphone. */
  call: IncomingCallSchema,
});

export const RingPhonesResponseSchema = z.object({
  /** How many devices of those users the API tried to ring. */
  devices: z.number().int().nonnegative(),
  /** How many of them the push service accepted the push for. */
  sent: z.number().int().nonnegative(),
});

export type RingPhonesRequest = z.infer<typeof RingPhonesRequestSchema>;
export type RingPhonesResponse = z.infer<typeof RingPhonesResponseSchema>;
