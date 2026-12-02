/*
 * Who the agent is on the phone with. Twilio rings the agent's leg from our
 * own line, so the leg never names the other party of a call that rang in:
 * the controller's offer for that call does, in its `from` (for a transfer
 * too, where it is still the customer). For a call the agent placed it is
 * the number dialed. The offer leaves the screen once the call is answered,
 * so the rule keeps it for as long as its call is shown.
 */

import type { Contact, IncomingCall } from '@repo/dto';
import type { CallStatus } from './telephony-session';

/**
 * What the rule keeps from one question to the next. Start from
 * `NO_CALL_PARTY`, then hand back what the last answer came with.
 */
export interface CallPartyMemory {
  /** The phone as it was when the rule was last asked. */
  callStatus: CallStatus;
  /** The offer the call on screen was offered with, if one was. */
  offer: IncomingCall | null;
}

export const NO_CALL_PARTY: CallPartyMemory = {
  callStatus: 'idle',
  offer: null,
};

export interface CallPartyInput {
  memory: CallPartyMemory;
  callStatus: CallStatus;
  /** The number the session dialed, for a call this device placed. */
  dialedNumber: string | null;
  /** The offer the ring was taken to be for (`OfferMemory.rungOffer`). */
  rungOffer: IncomingCall | null;
  /** The offer answered before the device rang, while that answer stands. */
  answeredOffer: IncomingCall | null;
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
    memory: { callStatus: input.callStatus, offer },
  };
}

function offerOfCall({
  memory,
  callStatus,
  dialedNumber,
  rungOffer,
  answeredOffer,
}: CallPartyInput): IncomingCall | null {
  // A call the agent placed was offered to nobody.
  if (callStatus === 'idle' || dialedNumber !== null) {
    return null;
  }
  // "Call ended" still says who it was with.
  if (callStatus === 'disconnected') {
    return memory.offer;
  }

  const wasOnCall =
    memory.callStatus !== 'idle' && memory.callStatus !== 'disconnected';
  if (callStatus === 'ringing') {
    // A ring is a new call, even one that takes the phone from a dial still
    // being set up; an offer that turns up during it is the one it rings for.
    return memory.callStatus === 'ringing'
      ? (memory.offer ?? rungOffer)
      : rungOffer;
  }
  // An answer given before the ring is applied in the step the device rings,
  // so the phone goes from free to taken without being seen ringing.
  if (!wasOnCall) {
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
