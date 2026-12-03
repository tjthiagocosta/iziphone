import type { PrismaClient } from '@repo/db';
import type { RegisterDevice, RegisteredDevice } from '@repo/dto';
import { isUniqueConstraintViolation } from '../admin/index.js';
import { HttpError } from '../infra/index.js';

/*
 * The phone a session is signed in on. A device belongs to the session that
 * registered it: there is one per session, and the database removes it when
 * the session goes, however the session ends (decision 0049). Every function
 * here is handed the session of the request, never an id from the client, so
 * nobody reaches another session's device.
 *
 * A push token is enough to wake the phone it belongs to. Nothing here logs
 * one, returns one or puts one in an error.
 */

/** The signed-in session a device is registered under. */
export interface DeviceSession {
  userId: string;
  sessionId: string;
}

const DEVICE_VIEW = {
  id: true,
  platform: true,
  environment: true,
  appId: true,
  appVersion: true,
  notificationToken: true,
  lastRegisteredAt: true,
} as const;

/**
 * Records the session's device, or brings it up to date: the same
 * registration twice is one row. A token another session holds has moved to
 * this one (the phone changed hands, or a sign-out never reached us), so that
 * session's device is removed in the same transaction.
 */
export async function registerDevice(
  db: PrismaClient,
  owner: DeviceSession,
  registration: RegisterDevice,
  now: Date = new Date(),
): Promise<RegisteredDevice> {
  const details = { ...registration, lastRegisteredAt: now };
  const heldElsewhere = [
    { callPushToken: registration.callPushToken },
    ...(registration.notificationToken
      ? [{ notificationToken: registration.notificationToken }]
      : []),
  ];

  try {
    const device = await db.$transaction(async (tx) => {
      await tx.device.deleteMany({
        where: { sessionId: { not: owner.sessionId }, OR: heldElsewhere },
      });

      return tx.device.upsert({
        where: { sessionId: owner.sessionId },
        create: {
          ...details,
          userId: owner.userId,
          sessionId: owner.sessionId,
        },
        update: details,
        select: DEVICE_VIEW,
      });
    });

    return {
      id: device.id,
      platform: device.platform,
      environment: device.environment,
      appId: device.appId,
      appVersion: device.appVersion,
      hasNotificationToken: device.notificationToken !== null,
      lastRegisteredAt: device.lastRegisteredAt.toISOString(),
    };
  } catch (error) {
    /*
     * Only a registration racing another for the same token gets here. The
     * database's report of it quotes the token, so it is replaced rather than
     * passed on to the error handler, which would log it. The app registers
     * again at its next launch, or on a retry.
     */
    if (isUniqueConstraintViolation(error)) {
      throw new HttpError(
        'Another registration of this device was in progress; try again',
        409,
      );
    }
    throw error;
  }
}

/** Removes the session's device and names it; null when it had none. */
export async function forgetDevice(
  db: PrismaClient,
  sessionId: string,
): Promise<string | null> {
  const device = await db.device.findUnique({
    where: { sessionId },
    select: { id: true },
  });

  if (!device) {
    return null;
  }

  // By id and session: a token that moved meanwhile took its row with it.
  const { count } = await db.device.deleteMany({
    where: { id: device.id, sessionId },
  });

  return count > 0 ? device.id : null;
}
