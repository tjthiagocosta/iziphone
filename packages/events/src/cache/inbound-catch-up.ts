/*
 * The lock the inbound text catch-up takes before it reads Twilio. Only the
 * API runs it; the key is declared here so that every Redis key prefix has
 * one home.
 *
 *   messaging:inbound:catch-up -> the instance currently catching up
 */

export const INBOUND_CATCH_UP_LOCK = {
  KEY: 'messaging:inbound:catch-up',
  /**
   * Longer than a run takes, shorter than the five minutes between runs, so
   * an instance that dies mid-run holds nobody up past the next one. The
   * holder deletes the key when it finishes, and never deletes another
   * holder's.
   */
  TTL_SECONDS: 4 * 60,
} as const;
