/*
 * Who the agent is on the phone with. The call the softphone places to
 * answer an offer names nobody, so the other party of an answered call is
 * named by the controller's offer for it, in its `from` (for a transfer too,
 * where it is still the customer). For a call the agent dialed it is the
 * number dialed. The offer leaves the screen once the call is answered, so
 * the rule keeps it for as long as its call is shown. A call answered behind
 * another, or brought back from being set aside, takes the phone from the
 * call on it, and is named by its own offer from then on.
 */

import type { Contact, IncomingCall } from '@repo/dto';
import type { CallStatus, HeldCall } from './telephony-session';

/**
 * What the rule keeps from one question to the next. Start from
 * `NO_CALL_PARTY`, then hand back what the last answer came with.
 */
export interface CallPartyMemory {
  /** The phone as it was when the rule was last asked. */
  callStatus: CallStatus;
  /** The offer the call on screen was offered with, if one was. */
  offer: IncomingCall | null;
  /** The call Resume had brought back when the rule was last asked. */
  resumedCall: HeldCall | null;
}

export const NO_CALL_PARTY: CallPartyMemory = {
  callStatus: 'idle',
  offer: null,
  resumedCall: null,
};

export interface CallPartyInput {
  memory: CallPartyMemory;
  callStatus: CallStatus;
  /** The number the session dialed, for a call this device placed. */
  dialedNumber: string | null;
  /** The offer while its Answer is under way (`offerBeingAnswered`). */
  answeredOffer: IncomingCall | null;
  /** The call Resume brought back last (`TelephonyState.resumedCall`). */
  resumedCall?: HeldCall | null;
}

export interface CallParty {
  /** The other party's number, or null when nothing said who it is. */
  number: string | null;
  memory: CallPartyMemory;
}

/** Asked after every change to the phone, the number dialed or the offer. */
export function callPartyOf(input: CallPartyInput): CallParty {
  const offer = offerOfCall(input);
  return {
    number: input.dialedNumber ?? offer?.from ?? null,
    memory: {
      callStatus: input.callStatus,
      offer,
      resumedCall: input.resumedCall ?? null,
    },
  };
}

function offerOfCall({
  memory,
  callStatus,
  dialedNumber,
  answeredOffer,
  resumedCall = null,
}: CallPartyInput): IncomingCall | null {
  // A call the agent placed was offered to nobody.
  if (callStatus === 'idle' || dialedNumber !== null) {
    return null;
  }
  // Resume put the call set aside back on the phone.
  if (resumedCall !== null && resumedCall !== memory.resumedCall) {
    return resumedCall.offer;
  }
  // "Call ended" still says who it was with.
  if (callStatus === 'disconnected') {
    return memory.offer;
  }

  const wasOnCall =
    memory.callStatus !== 'idle' && memory.callStatus !== 'disconnected';
  // The phone is taken by an answered offer in the same step its Answer
  // turns to joining the call, behind a call on it or not.
  if (
    !wasOnCall ||
    (callStatus === 'connecting' && memory.callStatus !== 'connecting')
  ) {
    return answeredOffer;
  }
  // Any offer that arrives during the call is for another one.
  return memory.offer;
}

/**
 * The contact whose number is exactly `number`, or null. The API keeps a
 * contact's number in the one canonical form the controller's offer and the
 * app's own call buttons use, so equal strings are the same number. A number
 * typed another way in the dialer finds nobody and is shown as typed; no
 * looser comparison is tried, since it could put the wrong person's name on
 * the call.
 */
export function contactWithNumber(
  contacts: readonly Contact[],
  number: string,
): Contact | null {
  return contacts.find((contact) => contact.phoneNumber === number) ?? null;
}
