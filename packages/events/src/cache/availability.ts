/*
 * Whether a user can be offered a call. Only the call controller reads and
 * writes these keys; they are declared here so that every Redis key prefix
 * has one home.
 *
 *   availability:user:{userId}    hash: `dnd` ("1" while do not disturb is
 *                                 on), `dndUntil` (when it ends, in ms on
 *                                 Redis's clock; absent while it lasts until
 *                                 turned off), `revision` (grows with every
 *                                 change to DND or claims, and whenever one
 *                                 of the user's softphones registers or goes
 *                                 away), `availableSince` (ms on Redis's
 *                                 clock) and `sinceRevision`
 *   availability:claims:{userId}  sorted set of the calls occupying the user,
 *                                 scored by when each claim was last renewed
 *                                 (ms on Redis's clock)
 *   availability:dnd-ends         sorted set of the users whose do not
 *                                 disturb has an end, scored by it (ms on
 *                                 Redis's clock): what the sweep reads to
 *                                 turn it off and tell them
 *
 * None is a saved preference: flushing Redis turns everybody's do not
 * disturb off, forgets when it would have ended, and frees everybody,
 * exactly as it ends every call. A do not disturb whose end has passed holds
 * nothing back even before the sweep has turned it off.
 */

export const AVAILABILITY = {
  USER_KEY_PREFIX: 'availability:user:',
  CLAIMS_KEY_PREFIX: 'availability:claims:',
  DO_NOT_DISTURB_ENDS_KEY: 'availability:dnd-ends',
  /** How often the controller renews the claims of every call still going. */
  CLAIM_RENEW_INTERVAL_MS: 30_000,
  /**
   * A claim nobody renewed for this long no longer counts. Three renewals,
   * so two can be lost in a row (Redis unreachable, a stalled event loop)
   * before a user on a call can be offered another; and a claim whose
   * release was lost frees its user within this long of the call going.
   */
  CLAIM_LIFETIME_MS: 90_000,
  /**
   * How often each controller looks for do not disturbs whose end has come,
   * to turn them off and tell the user's softphones. A third of the 30
   * seconds a user may wait to hear of it, so two sweeps can fail in a row.
   */
  DO_NOT_DISTURB_SWEEP_INTERVAL_MS: 10_000,
} as const;
