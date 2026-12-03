/*
 * The users who have a phone the stack can ring: at least one device whose
 * session is alive, on a stack that can send a call push. The API writes it;
 * the call controller only reads it, when it decides who can be offered a
 * call.
 *
 *   phones:ringable   set of user ids, rewritten whole by the API every
 *                     `REFRESH_INTERVAL_MS` and whenever a device is
 *                     registered or removed through its routes, and left to
 *                     run out after `LIFETIME_MS`
 *
 * It is not a saved fact: the devices are in Postgres. An API that stopped
 * leaves the key to run out, and then no phone counts, which is right: a
 * phone cannot answer a call without the API either.
 */

export const RINGABLE_PHONES = {
  KEY: 'phones:ringable',
  /** How often the API rewrites the set. */
  REFRESH_INTERVAL_MS: 15_000,
  /**
   * The set runs out this long after its last rewrite. Four refreshes, so
   * three can be lost in a row before every phone stops counting.
   */
  LIFETIME_MS: 60_000,
} as const;
