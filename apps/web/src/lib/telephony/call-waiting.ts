/*
 * A second call while the user is on one. The controller rings a busy user
 * only behind a call they can set aside; answering it sets that call aside
 * (everybody on it held, the user's own leg muted there) and the softphone
 * joins the second on a device of its own. The call set aside waits in a row
 * of its own, with Resume, which swaps the two, and End.
 */

import type { AnswerOfferRefusal, CallControlRefusal } from '@repo/dto';
import type { CallRole } from './call-roster';
import type { HeldCall, TelephonyState } from './telephony-session';

export interface WaitsBehindInput
  extends Pick<
    TelephonyState,
    'callStatus' | 'isEndingCall' | 'transfer' | 'addition' | 'heldCall'
  > {
  /** The user's part on the call on the phone (`roleOnCall`). */
  role: CallRole;
}

/**
 * Whether a call offered to the user now would wait behind the call on the
 * phone: the user talks on it as its host, it is connected, nothing is
 * being handed over or added on it, and no other call is set aside already.
 * The controller rings a busy user only then, so the offer shows, to hold
 * this call and answer; at any other time an offer waits off screen until
 * the phone is free.
 */
export function waitsBehindCall({
  callStatus,
  isEndingCall,
  transfer,
  addition,
  heldCall,
  role,
}: WaitsBehindInput): boolean {
  return (
    callStatus === 'connected' &&
    !isEndingCall &&
    transfer === null &&
    addition === null &&
    heldCall === null &&
    role === 'host'
  );
}

/** The call set aside, as its row shows it. */
export interface HeldCallView {
  /** The other party's number, or null when nothing said who it is. */
  otherParty: string | null;
  /** Resume does something now: the call is not already coming back or going. */
  canResume: boolean;
  /** End does something now. */
  canEnd: boolean;
  /** Why the last Resume did not bring it back. */
  error: string | null;
}

/**
 * The row of the call set aside, or null without one. Resume waits while
 * another call is being placed or ended, since there is then no call to
 * swap with and none free of one.
 */
export function heldCallView(
  state: Pick<TelephonyState, 'heldCall' | 'callStatus' | 'isEndingCall'>,
): HeldCallView | null {
  const { heldCall } = state;
  if (!heldCall) {
    return null;
  }
  const phoneAllows =
    state.callStatus === 'idle' ||
    state.callStatus === 'disconnected' ||
    (state.callStatus === 'connected' && !state.isEndingCall);
  return {
    otherParty: otherPartyOf(heldCall),
    canResume: heldCall.status === 'on-hold' && phoneAllows,
    canEnd: heldCall.status === 'on-hold',
    error: heldCall.error,
  };
}

function otherPartyOf(call: HeldCall): string | null {
  return call.dialedNumber ?? call.offer?.from ?? null;
}

/** What the offer says when the controller would not let the user answer it. */
export function answerRefusalText(reason: AnswerOfferRefusal): string {
  switch (reason) {
    case 'on-call-elsewhere':
      return ON_CALL_ELSEWHERE;
    case 'cannot-hold':
      return CANNOT_HOLD;
    case 'two-calls':
      return TWO_CALLS;
    case 'provider-error':
      return 'The call you are on could not be put on hold';
  }
}

/**
 * What the row of the call set aside says when Resume was refused for one
 * of the reasons a call set aside has; null for any other, which the
 * controller's own message says.
 */
export function resumeRefusalText(
  refusal: CallControlRefusal | null,
): string | null {
  switch (refusal) {
    case 'call-set-aside':
      return 'Resume your other call first';
    case 'on-call-elsewhere':
      return ON_CALL_ELSEWHERE;
    case 'cannot-hold':
      return CANNOT_HOLD;
    case 'two-calls':
      return TWO_CALLS;
    case 'provider-error':
      return 'The call could not be taken off hold';
    case 'call-gone':
      return 'The call has already ended';
    default:
      return null;
  }
}

const ON_CALL_ELSEWHERE = 'You are on a call in another window';
const CANNOT_HOLD = 'The call you are on cannot be put on hold right now';
const TWO_CALLS = 'You are already on two calls';
