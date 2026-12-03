import { z } from 'zod';

/*
 * The signed-in user's own call settings, as `GET /api/user/call-settings`
 * answers them and `PATCH` changes them. Each user changes only their own,
 * so the request names no user, and a body that tries to is refused.
 */

export const CallSettingsSchema = z.object({
  /** A call to the user's own number rings them while they are on a call. */
  callWaiting: z.boolean(),
});

export const UpdateCallSettingsSchema = CallSettingsSchema.strict();

export type CallSettings = z.infer<typeof CallSettingsSchema>;
export type UpdateCallSettings = z.infer<typeof UpdateCallSettingsSchema>;
