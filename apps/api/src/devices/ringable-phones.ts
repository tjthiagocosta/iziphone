import type { PrismaClient } from '@repo/db';
import { RINGABLE_PHONES } from '@repo/events';
import type { Redis } from 'ioredis';
import type { ServiceLogger } from '../infra/index.js';
import type { PushSender } from '../push/index.js';

/*
 * Who has a phone the stack can ring, for the call controller, which cannot
 * read the database. The set is not a saved fact: it is rewritten whole from
 * the devices on a timer, and after a device is registered or removed through
 * the API, and runs out if nobody rewrites it. A session that ends any other
 * way takes its device with it in the database, and its user leaves the set
 * at the next rewrite.
 */

/**
 * The users in the set: each user once, in a stable order. A stack that
 * cannot send a call push rings no phone, so nobody is in it.
 */
export function ringableUserIds(
  canPush: boolean,
  devices: readonly { userId: string }[],
): string[] {
  if (!canPush) {
    return [];
  }
  return [...new Set(devices.map((device) => device.userId))].sort();
}

export interface RingablePhonesDeps {
  db: Pick<PrismaClient, 'device'>;
  redis: Pick<Redis, 'multi'>;
  sender: Pick<PushSender, 'configured'>;
  now?: () => Date;
}

export class RingablePhones {
  private readonly db: RingablePhonesDeps['db'];
  private readonly redis: RingablePhonesDeps['redis'];
  private readonly sender: RingablePhonesDeps['sender'];
  private readonly now: () => Date;

  constructor(deps: RingablePhonesDeps) {
    this.db = deps.db;
    this.redis = deps.redis;
    this.sender = deps.sender;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Rewrites the set from the devices whose session has not expired. Throws
   * when the database or Redis fails; the set stays as it was until the next
   * rewrite, or runs out.
   */
  async refresh(): Promise<void> {
    const devices = this.sender.configured
      ? await this.db.device.findMany({
          where: { session: { expiresAt: { gt: this.now() } } },
          select: { userId: true },
        })
      : [];

    await this.write(ringableUserIds(this.sender.configured, devices));
  }

  /**
   * One transaction, so a reader sees the old set or the new one, never a
   * set half written or briefly empty. An empty set is no key at all.
   */
  private async write(userIds: readonly string[]): Promise<void> {
    const transaction = this.redis.multi().del(RINGABLE_PHONES.KEY);

    if (userIds.length > 0) {
      transaction
        .sadd(RINGABLE_PHONES.KEY, ...userIds)
        .pexpire(RINGABLE_PHONES.KEY, RINGABLE_PHONES.LIFETIME_MS);
    }

    const replies = await transaction.exec();

    if (replies === null) {
      throw new Error('The ringable phones transaction was discarded');
    }

    for (const [error] of replies) {
      if (error) {
        throw error;
      }
    }
  }
}

export interface RingablePhonesSweep {
  stop(): void;
}

/**
 * Rewrites the set at once and then every refresh interval, for as long as
 * the process lives. A round that fails is logged and the next one tries
 * again; one still running when the next is due is left to finish alone. The
 * timer does not hold the event loop open.
 */
export function startRingablePhonesSweep(
  job: Pick<RingablePhones, 'refresh'>,
  log: Pick<ServiceLogger, 'error'>,
  options: { intervalMs?: number } = {},
): RingablePhonesSweep {
  let running = false;

  const runOnce = async () => {
    if (running) return;
    running = true;

    try {
      await job.refresh();
    } catch (error) {
      log.error(
        { err: error },
        'Could not rewrite the users with a phone that can be rung',
      );
    } finally {
      running = false;
    }
  };

  void runOnce();
  const repeat = setInterval(
    () => void runOnce(),
    options.intervalMs ?? RINGABLE_PHONES.REFRESH_INTERVAL_MS,
  );
  repeat.unref();

  return {
    stop() {
      clearInterval(repeat);
    },
  };
}
