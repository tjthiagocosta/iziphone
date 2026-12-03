import { AVAILABILITY } from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import type { AvailabilityService } from './availability.service.js';

/*
 * Tells users that their do not disturb ended. Nothing waits for it to hold
 * calls back correctly: from its end on, every read already takes the do
 * not disturb for off. The sweep turns it off in Redis, which moves the
 * user's revision on, and sends the change to their softphones.
 *
 * Every controller sweeps, at start and then every interval, so the notice
 * comes after a restart and whichever process is up. Two sweeps that find
 * the same end both try to turn it off; only the first does, and only it
 * tells the user.
 */

/**
 * The most do not disturbs one sweep turns off. More ending at once than
 * this are left for the next sweep, an interval later.
 */
export const SWEEP_BATCH = 500;

export interface DoNotDisturbSweep {
  stop(): void;
}

export function startDoNotDisturbSweep(deps: {
  availability: Pick<AvailabilityService, 'endDoNotDisturbDue'>;
  log: FastifyBaseLogger;
  intervalMs?: number;
}): DoNotDisturbSweep {
  const { availability, log } = deps;
  const intervalMs =
    deps.intervalMs ?? AVAILABILITY.DO_NOT_DISTURB_SWEEP_INTERVAL_MS;
  let sweeping = false;

  const sweep = async (): Promise<void> => {
    // A sweep slower than the interval is not joined by a second one going
    // through the same ends.
    if (sweeping) {
      return;
    }
    sweeping = true;
    try {
      await availability.endDoNotDisturbDue(SWEEP_BATCH);
    } catch (error) {
      // The next sweep tries again; the notice is late, and no call was
      // held back meanwhile.
      log.warn(
        { err: error },
        'Failed to end the do not disturbs that ran out',
      );
    } finally {
      sweeping = false;
    }
  };

  void sweep();
  const timer = setInterval(() => {
    void sweep();
  }, intervalMs);
  // Telling users their do not disturb ended is no reason to keep the
  // process alive.
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
