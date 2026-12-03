/*
 * What becomes of a call the controller offered. There are two kinds of
 * offer. One announces a ring: it comes over the socket before Twilio rings
 * the device, so it normally appears while the phone is still idle, and it
 * carries the only Answer button. Whether it has had its day therefore
 * depends on what the phone was doing a moment ago, not only on what it is
 * doing now. The other is the ring itself (`ring: 'offer'`): no device will
 * ring for it, the controller says when it is withdrawn, and Answer asks the
 * controller for the call. The rules here are for both, and say where the
 * two differ.
 */

import {
  type IncomingCall,
  RING_DURATION_MAX_SECONDS,
  type Teammate,
} from '@repo/dto';
import type {
  CallStatus,
  DeviceStatus,
  OfferAnswer,
} from './telephony-session';

/** Twilio lets a leg ring this much longer than the timeout it was given. */
const TWILIO_RING_BUFFER_SECONDS = 5;

/** Room for the ring to reach the device after the offer, and for its end to. */
const SIGNALING_ALLOWANCE_SECONDS = 10;

/**
 * Longer than the device can ring for one offer. The controller announces the
 * end of a call only once the whole conversation is over, so an offer the
 * device never rings for (it is not registered, or Twilio could not reach it)
 * would otherwise stay up for as long as a colleague talks to the caller.
 */
export const OFFER_EXPIRY_MS =
  (RING_DURATION_MAX_SECONDS +
    TWILIO_RING_BUFFER_SECONDS +
    SIGNALING_ALLOWANCE_SECONDS) *
  1000;

/**
 * `show` puts the offer on screen, `hold` keeps it off screen without
 * forgetting it, and `dismiss` forgets it.
 */
export type OfferFate = 'show' | 'hold' | 'dismiss';

/** The phone as an offer sees it: nothing on, being rung, or taken by a call. */
type PhonePhase = 'free' | 'rung' | 'busy';

/**
 * What the rule keeps from one question to the next. Start from
 * `NO_OFFER_MEMORY`, then hand back what the last answer came with.
 */
export interface OfferMemory {
  phase: PhonePhase;
  /** Every offer the controller sends is its own object, even for the same call. */
  offer: IncomingCall | null;
  heldOffer: IncomingCall | null;
  /**
   * The offer the ring was taken to be for: the one there when the ring began,
   * or the first to turn up during it. The session does not say which call
   * rings, so a later offer is not mistaken for the one that rang.
   */
  rungOffer: IncomingCall | null;
}

export const NO_OFFER_MEMORY: OfferMemory = {
  phase: 'free',
  offer: null,
  heldOffer: null,
  rungOffer: null,
};

export interface OfferFateInput {
  memory: OfferMemory;
  callStatus: CallStatus;
  offer: IncomingCall | null;
  /** The offer answered before the device rang, while the session remembers the answer. */
  answeredOffer: IncomingCall | null;
  /** The offer that has been around for `OFFER_EXPIRY_MS`, if one has. */
  expiredOffer: IncomingCall | null;
}

export interface OfferDecision {
  /** What to do with the offer, or null without one. */
  fate: OfferFate | null;
  memory: OfferMemory;
}

/**
 * Asked after every change to the phone or the offer. Answering, declining
 * and the controller's `call_ended` remove an offer where they happen; this
 * is the rest: the ring stopped, the ring never came, or the phone is taken
 * by a call.
 */
export function offerFate({
  memory,
  callStatus,
  offer,
  answeredOffer,
  expiredOffer,
}: OfferFateInput): OfferDecision {
  const phase = phaseOf(callStatus);
  const fate = offer
    ? fateIn(phase, offer, memory, { answeredOffer, expiredOffer })
    : null;

  return {
    fate,
    memory: {
      phase,
      offer,
      heldOffer: fate === 'hold' ? offer : null,
      rungOffer: phase === 'rung' ? (memory.rungOffer ?? offer) : null,
    },
  };
}

function phaseOf(callStatus: CallStatus): PhonePhase {
  switch (callStatus) {
    case 'idle':
    case 'disconnected':
      return 'free';
    case 'connecting':
    case 'ringing-out':
    case 'connected':
    case 'disconnecting':
      return 'busy';
    case 'ringing':
      // The device rings only for a call it can take, whatever the phone
      // was doing a moment before: a dial still being set up gives way to it.
      return 'rung';
  }
}

function fateIn(
  phase: PhonePhase,
  offer: IncomingCall,
  memory: OfferMemory,
  {
    answeredOffer,
    expiredOffer,
  }: Pick<OfferFateInput, 'answeredOffer' | 'expiredOffer'>,
): OfferFate {
  const hasExpired = expiredOffer === offer;
  const wasHeld = memory.heldOffer === offer;
  const wasRinging = memory.phase === 'rung';
  const rangForThis = wasRinging && memory.rungOffer === offer;

  switch (phase) {
    case 'rung':
      // The offer carries the only Answer button: a phone being rung shows
      // it, held or not, whatever the clock says.
      return 'show';
    case 'busy': {
      if (hasExpired) {
        return 'dismiss';
      }
      // The offer was answered if the phone rang for it, or if its early
      // answer was applied, which the session does in the step the device
      // rings. Any other must not cover the call: it arrived during it, turned
      // up while the phone rang for another, or the user dialed out instead.
      // The Device drops an invite that reaches it while busy, but the call
      // may end, or fail to start, before the invite lands, so such an offer
      // waits off screen in case the device rings after all.
      const wasOnScreen = memory.offer === offer && !wasHeld;
      const wasAnsweredEarly = !wasRinging && answeredOffer === offer;
      const wasAnswered = wasOnScreen && (rangForThis || wasAnsweredEarly);
      return wasAnswered ? 'dismiss' : 'hold';
    }
    case 'free': {
      // The session may still apply an early answer; taking the offer away
      // before it forgets would connect a call the screen said was gone.
      const isAwaitingRing = answeredOffer === offer;
      // A ring for it that stopped went unanswered: a colleague took the
      // call, the caller gave up, or the ring ran out.
      if (rangForThis || (hasExpired && !isAwaitingRing)) {
        return 'dismiss';
      }
      // A held offer waits for the device to ring for it. One that is the
      // ring itself has nothing to wait for: it still rings, and a phone now
      // free can take it.
      return wasHeld && !isOwnRing(offer) ? 'hold' : 'show';
    }
  }
}

/** Whether the offer is the ring itself, with no device ringing for it. */
export function isOwnRing(offer: IncomingCall): boolean {
  return offer.ring === 'offer';
}

/**
 * The offer as answered, for one that is the ring itself: `offer` while its
 * Answer is under way, null otherwise. It plays the part an answer pressed
 * before the ring plays for the other kind: the offer goes when the phone is
 * taken by the call it became, and that call is named from it.
 */
export function ownRingBeingAnswered(
  offer: IncomingCall | null,
  offerAnswer: OfferAnswer | null,
): IncomingCall | null {
  if (
    !offer ||
    !isOwnRing(offer) ||
    offerAnswer?.conversationUuid !== offer.conversationUuid
  ) {
    return null;
  }
  return offerAnswer.status === 'asking' || offerAnswer.status === 'joining'
    ? offer
    : null;
}

/** What an Answer pressed before the device rang has come to. */
export type EarlyAnswer = 'connecting' | 'phone-not-ready';

/**
 * The session applies an early answer when the device rings, which only a
 * registered device does: saying "connecting" on any other would be a promise
 * nothing can keep.
 */
export function earlyAnswerOf(
  offer: IncomingCall | null,
  answeredOffer: IncomingCall | null,
  deviceStatus: DeviceStatus,
): EarlyAnswer | null {
  if (!offer || answeredOffer !== offer) {
    return null;
  }
  return deviceStatus === 'ready' ? 'connecting' : 'phone-not-ready';
}

/** What the offer says in place of its title once Answer was pressed. */
export interface OfferStatus {
  text: string;
  /** The answer is under way: pressing Answer again would add nothing. */
  isAnswering: boolean;
}

export interface OfferStatusInput {
  /** The offer on screen. */
  offer: IncomingCall | null;
  /** The offer answered before the device rang, while the session remembers the answer. */
  answeredOffer: IncomingCall | null;
  deviceStatus: DeviceStatus;
  /** How answering a call that rings by its offer stands (`TelephonyState`). */
  offerAnswer: OfferAnswer | null;
  /** The signed-in user. */
  userId: string | undefined;
  /** For the name of whoever pressed Answer first; the controller says an id. */
  teammates: readonly Teammate[];
}

const PHONE_NOT_READY = 'The phone is not ready';
const CONNECTING = 'Connecting...';

/**
 * What pressing Answer has come to, for the offer to say; null when it was
 * not pressed, or what it came to is no longer worth saying. An offer that
 * is the ring itself asks the controller, which may say somebody else is
 * answering; the other kind waits for the device to ring.
 */
export function offerStatusOf({
  offer,
  answeredOffer,
  deviceStatus,
  offerAnswer,
  userId,
  teammates,
}: OfferStatusInput): OfferStatus | null {
  if (!offer) {
    return null;
  }

  if (!isOwnRing(offer)) {
    const early = earlyAnswerOf(offer, answeredOffer, deviceStatus);
    if (!early) {
      return null;
    }
    return early === 'connecting'
      ? { text: CONNECTING, isAnswering: true }
      : { text: PHONE_NOT_READY, isAnswering: false };
  }

  if (offerAnswer?.conversationUuid !== offer.conversationUuid) {
    return null;
  }
  switch (offerAnswer.status) {
    case 'asking':
    case 'joining':
      return { text: CONNECTING, isAnswering: true };
    case 'being-answered':
      return {
        text: whoIsAnswering(offerAnswer.answeringUserId, userId, teammates),
        isAnswering: false,
      };
    case 'phone-not-ready':
      return { text: PHONE_NOT_READY, isAnswering: false };
    case 'failed':
      return { text: offerAnswer.message, isAnswering: false };
    case 'gone':
      // The offer goes with the call; there is nothing left to say on it.
      return null;
  }
}

function whoIsAnswering(
  answeringUserId: string,
  userId: string | undefined,
  teammates: readonly Teammate[],
): string {
  // The same user on another tab or computer: every one of them is offered
  // the call, and the first to press has it.
  if (answeringUserId === userId) {
    return 'You are answering in another window';
  }
  const name = teammates.find(
    (teammate) => teammate.id === answeringUserId,
  )?.name;
  return `${name ?? 'A teammate'} is answering`;
}

/**
 * The offer to keep once the controller has said which calls ring the user
 * right now, asked when the socket connects: what it sent while the socket
 * was down, an offer or its withdrawal, was lost. Only offers that are the
 * ring itself are read back, so one of the other kind is left alone; the
 * offer shown stays when it still rings, and the same object, so that an
 * answer under way on it is not disturbed.
 */
export function offerAfterReadBack(
  current: IncomingCall | null,
  ringing: readonly IncomingCall[],
): IncomingCall | null {
  if (current && !isOwnRing(current)) {
    return current;
  }
  const stillRings =
    current !== null &&
    ringing.some(
      (offer) => offer.conversationUuid === current.conversationUuid,
    );
  return stillRings ? current : (ringing[0] ?? null);
}

/**
 * Whether the dialer stays open while `offerOnScreen` is shown. An offer
 * closes it: the offer carries the only Answer button, and the dialer, a
 * modal dialog, would keep the pointer and the keyboard from reaching it. The
 * dialer keeps what was typed in it for the next time it is opened, and it
 * cannot be opened over an offer.
 */
export function dialerStaysOpen(
  isDialerOpen: boolean,
  offerOnScreen: IncomingCall | null,
): boolean {
  return isDialerOpen && offerOnScreen === null;
}
