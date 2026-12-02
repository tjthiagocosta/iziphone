import type { TelephonyState } from './telephony-session';

/**
 * What the strip at the bottom of the app shows: the call bar while a call
 * is on screen, from its first ring or dial to "Call ended"; why a call could
 * not be placed, once an attempt failed before it became one; or nothing.
 */
export type CallDock = 'call' | 'failed-call' | 'none';

export function callDockOf({
  callStatus,
  callError,
}: Pick<TelephonyState, 'callStatus' | 'callError'>): CallDock {
  if (callStatus !== 'idle') {
    return 'call';
  }
  return callError === null ? 'none' : 'failed-call';
}
