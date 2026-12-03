/*
 * The grant a softphone answers an offered call on. The call controller
 * issues it to the first user who presses Answer and takes it back from
 * Twilio's webhook when that softphone's call arrives, so only the call
 * controller reads and writes it; it is declared here so that every Redis key
 * prefix has one home.
 *
 *   voice:answer-grant:{token}  -> the call and the user answering it
 */

export const ANSWER_GRANT = {
  KEY_PREFIX: 'voice:answer-grant:',
  /**
   * A little longer than the few seconds the call is held for the user who
   * pressed Answer, and no longer: a softphone that has not placed its call
   * by then has lost its turn.
   */
  TTL_SECONDS: 10,
} as const;
