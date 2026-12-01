/*
 * The stream the call controller appends every call event to, and the API
 * reads from a position it keeps in Postgres (docs/decisions/0025). An entry
 * stays readable whatever was listening when it was written, so an API that
 * was down or restarting reads what it missed when it comes back.
 *
 *   telephony:call-events -> entries of { channel, payload }, oldest first
 */

export const CALL_EVENT_STREAM = {
  KEY: 'telephony:call-events',
  /**
   * How long an entry is kept. Every append trims, approximately, what is
   * older than this, so the stream holds about a week of calls whatever the
   * API did with them. An API down for longer than this misses the oldest.
   */
  RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
} as const;
