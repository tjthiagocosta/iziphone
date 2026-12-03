import { z } from 'zod';
import { IsoDateTimeSchema } from '../common/primitives.js';

/*
 * The phone the signed-in user's session is on, as the app registers it with
 * `PUT /api/user/devices/current` and the API answers it. A request names no
 * device and no user: it can only reach the device of the session making it.
 * Each enum mirrors the Prisma enum of the same name.
 */

export const DevicePlatformSchema = z.enum(['IOS']);
export type DevicePlatform = z.infer<typeof DevicePlatformSchema>;

/** The push service's servers a token was issued by; it works on those only. */
export const PushEnvironmentSchema = z.enum(['SANDBOX', 'PRODUCTION']);
export type PushEnvironment = z.infer<typeof PushEnvironmentSchema>;

export const PUSH_TOKEN_MIN_LENGTH = 16;
/** Today's tokens are 64 characters; this leaves room for them to grow. */
export const PUSH_TOKEN_MAX_LENGTH = 512;

/**
 * A push token: opaque, sent as hex. Kept in lower case so one token written
 * two ways is still one token. The messages never repeat the value, because a
 * token is enough to wake the phone it belongs to.
 */
export const PushTokenSchema = z
  .string()
  .toLowerCase()
  .min(PUSH_TOKEN_MIN_LENGTH, 'Push token is too short')
  .max(PUSH_TOKEN_MAX_LENGTH, 'Push token is too long')
  .regex(/^[0-9a-f]+$/, 'Push token must be hexadecimal');

/** The app's identifier in reverse-DNS form, such as `com.example.phone`. */
export const AppIdSchema = z
  .string()
  .max(155, 'App identifier is too long')
  .regex(
    /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/,
    'App identifier must be in reverse-DNS form',
  );

/** The version the app reports, such as `1.4.2` or `1.4.2-beta.1+87`. */
export const AppVersionSchema = z
  .string()
  .max(32, 'App version is too long')
  .regex(
    /^[0-9][0-9A-Za-z.+-]*$/,
    'App version must start with a digit and hold only letters, digits, ".", "+" and "-"',
  );

/** The body of `PUT /api/user/devices/current`. */
export const RegisterDeviceSchema = z.object({
  platform: DevicePlatformSchema,
  /** Wakes the app for a call. */
  callPushToken: PushTokenSchema,
  /** Ordinary notifications; null when the user has not allowed them. */
  notificationToken: PushTokenSchema.nullable(),
  environment: PushEnvironmentSchema,
  appId: AppIdSchema,
  appVersion: AppVersionSchema,
});

/** A registered device as the API answers it: never its tokens. */
export const RegisteredDeviceSchema = z.object({
  id: z.string(),
  platform: DevicePlatformSchema,
  environment: PushEnvironmentSchema,
  appId: z.string(),
  appVersion: z.string(),
  /** Whether ordinary notifications can reach it. */
  hasNotificationToken: z.boolean(),
  /** When the app last registered it. */
  lastRegisteredAt: IsoDateTimeSchema,
});

export type RegisterDevice = z.infer<typeof RegisterDeviceSchema>;
export type RegisteredDevice = z.infer<typeof RegisteredDeviceSchema>;
