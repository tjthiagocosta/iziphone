import type { PrismaClient } from '@repo/db';
import type { CallSettings, UpdateCallSettings } from '@repo/dto';
import type { RoutingCacheService } from '../routing/index.js';

/*
 * A user's own call settings. Only the user changes them: every function
 * here takes the id of the signed-in user and nobody else's.
 */

/** Null when the user is gone. */
export async function readCallSettings(
  db: PrismaClient,
  userId: string,
): Promise<CallSettings | null> {
  return db.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { callWaiting: true },
  });
}

/**
 * Stores the settings and rewrites the routing entries of the user's own
 * numbers, which carry their call waiting to the call controller. Null when
 * the user is gone.
 */
export async function changeCallSettings(
  db: PrismaClient,
  routingCache: RoutingCacheService,
  userId: string,
  data: UpdateCallSettings,
): Promise<CallSettings | null> {
  const { count } = await db.user.updateMany({
    where: { id: userId, deletedAt: null },
    data: { callWaiting: data.callWaiting },
  });

  if (count === 0) {
    return null;
  }

  await routingCache.refreshUser(userId);

  return { callWaiting: data.callWaiting };
}
