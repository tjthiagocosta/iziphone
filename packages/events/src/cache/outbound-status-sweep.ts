/*
 * The lock the outbound text status sweep takes before it asks Twilio about
 * texts whose delivery status never arrived. Only the API runs it; the key is
 * declared here so that every Redis key prefix has one home.
 *
 *   messaging:outbound:status-sweep -> the instance currently sweeping
 */

export const OUTBOUND_STATUS_SWEEP_LOCK = {
  KEY: 'messaging:outbound:status-sweep',
  /**
   * Longer than a run takes, shorter than the five minutes between runs, so
   * an instance that dies mid-run holds nobody up past the next one. The
   * holder deletes the key when it finishes, and never deletes another
   * holder's.
   */
  TTL_SECONDS: 4 * 60,
} as const;
