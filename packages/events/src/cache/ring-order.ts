/*
 * What the call controller remembers to ring a department one member at a
 * time by round robin or longest idle. Only the call controller reads and
 * writes these keys; they are declared here so that every Redis key prefix
 * has one home.
 *
 *   ring-order:rotation:{departmentId}     JSON `{ members, next }`: a
 *                                          fingerprint of the member order
 *                                          the rotation runs over, and the
 *                                          rank (from 0) the next round-robin
 *                                          call starts with
 *   ring-order:last-call-end:{userId}      when the last call the user talked
 *                                          on ended, in ms on Redis's clock
 *
 * Neither is a saved setting and neither expires. Flushing Redis starts
 * every rotation again from the first member and makes everybody count as
 * idle the longest, until their next call ends.
 */

export const RING_ORDER = {
  ROTATION_KEY_PREFIX: 'ring-order:rotation:',
  LAST_CALL_END_KEY_PREFIX: 'ring-order:last-call-end:',
} as const;
