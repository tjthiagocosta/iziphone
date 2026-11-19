import { INBOUND_CATCH_UP_LOCK } from '@repo/events';

/*
 * The decisions of the inbound text catch-up, which reads back from Twilio the
 * incoming texts the webhook missed while the API could not answer
 * (docs/decisions/0019). Which part of a line's history a run reads, and
 * whether the run may say it has read it. `inbound-catch-up.service.ts` does
 * the reading and the storing.
 */

const MINUTE_MS = 60 * 1000;

/**
 * How often the catch-up runs, which is how late a missed text can appear.
 * Each run costs one listing request per line, so this is the balance between
 * the two.
 */
export const CATCH_UP_INTERVAL_MS = 5 * MINUTE_MS;

/**
 * After boot, soon but not during it: the usual miss is a restart, and the
 * texts it dropped should show up right away, without holding up readiness.
 */
export const FIRST_RUN_DELAY_MS = 10 * 1000;

/**
 * How far before its checkpoint a line is read again. It absorbs the clock
 * difference between Twilio and this server and the time Twilio takes to
 * list a text it has received. Reading a text twice costs nothing: one
 * already stored is recognised by its id.
 */
export const CHECKPOINT_OVERLAP_MS = 10 * MINUTE_MS;

/**
 * The furthest back a run reads. It bounds a run after an outage longer than
 * this, and a text that cannot be read holds its line's checkpoint no longer
 * than this.
 */
export const MAX_LOOKBACK_MS = 7 * 24 * 60 * MINUTE_MS;

/**
 * Texts younger than this are the webhook's. It is delivering them now, and a
 * run that reached them first would only race it; the next run covers them.
 */
export const WEBHOOK_SETTLE_MS = MINUTE_MS;

/**
 * A run stops starting work this long before its lock expires, so that the
 * text it is storing when time runs out finishes while the lock is still its
 * own.
 */
export const RUN_DEADLINE_MARGIN_MS = 30 * 1000;

export interface CatchUpWindow {
  /** Included. */
  from: Date;
  /** Left out; the line's checkpoint once the whole window is done. */
  to: Date;
  /** The lookback cut the window short: older texts are not read. */
  cappedByLookback: boolean;
}

/**
 * The part of a line's history a run reads, or null when there is none yet.
 *
 * It starts from the checkpoint, never from the newest text stored: a text
 * the webhook stored after an outage is newer than the ones the outage
 * dropped, and starting there would never see them. It never starts before
 * the line joined this deployment, whose earlier texts belong to whatever
 * held the number before; a number bought back after a release joins again
 * when it returns.
 */
export function catchUpWindow(line: {
  lineCreatedAt: Date;
  checkedUntil: Date | null;
  now: Date;
}): CatchUpWindow | null {
  const lookbackBound = line.now.getTime() - MAX_LOOKBACK_MS;
  const otherBounds = [
    line.lineCreatedAt.getTime(),
    ...(line.checkedUntil
      ? [line.checkedUntil.getTime() - CHECKPOINT_OVERLAP_MS]
      : []),
  ];
  const from = Math.max(lookbackBound, ...otherBounds);
  const to = line.now.getTime() - WEBHOOK_SETTLE_MS;

  if (from >= to) {
    return null;
  }

  return {
    from: new Date(from),
    to: new Date(to),
    cappedByLookback: otherBounds.every((bound) => lookbackBound > bound),
  };
}

/** What became of one text a run found in a line's window. */
export type CaughtUpTextOutcome =
  | 'stored'
  | 'alreadyStored'
  | 'quarantined'
  | 'failed';

/**
 * Whether a line's checkpoint may move to the end of its window: only when
 * every text in it is stored, was stored already, or was set aside. A text
 * that failed or could not be read keeps the checkpoint, so the next run
 * reads the window again and tries it once more.
 */
export function windowCompleted(window: {
  outcomes: readonly CaughtUpTextOutcome[];
  unreadable: number;
}): boolean {
  return (
    window.unreadable === 0 &&
    window.outcomes.every((outcome) => outcome !== 'failed')
  );
}

/** When a run that started at `startedAt` stops starting new work. */
export function runDeadline(startedAt: Date): Date {
  return new Date(
    startedAt.getTime() +
      INBOUND_CATCH_UP_LOCK.TTL_SECONDS * 1000 -
      RUN_DEADLINE_MARGIN_MS,
  );
}

/**
 * The lines in the order a run reads them: never read first, then the one
 * read longest ago, so that lines a short run did not reach go first next
 * time and none waits behind the others for good.
 */
export function catchUpOrder<
  Line extends { id: string; checkedUntil: Date | null },
>(lines: readonly Line[]): Line[] {
  return [...lines].sort((a, b) => {
    const [left, right] = [
      a.checkedUntil?.getTime() ?? Number.NEGATIVE_INFINITY,
      b.checkedUntil?.getTime() ?? Number.NEGATIVE_INFINITY,
    ];
    if (left !== right) {
      return left < right ? -1 : 1;
    }
    return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
  });
}
