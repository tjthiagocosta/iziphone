/*
 * What becomes of a call the controller offered. The offer is the ring: it
 * comes over the socket, no device rings for it, the controller says when it
 * is withdrawn, and Answer asks the controller for the call, which the
 * softphone then joins by placing its own.
 */

import type { IncomingCall, Teammate } from '@repo/dto';
import { answerRefusalText } from './call-waiting';
import type { CallStatus, OfferAnswer } from './telephony-session';

/**
 * `show` puts the offer on screen, `hold` keeps it off screen without
 * forgetting it, and `dismiss` forgets it.
 */
export type OfferFate = 'show' | 'hold' | 'dismiss';

export interface OfferFateInput {
  callStatus: CallStatus;
  offer: IncomingCall | null;
  /** The offer while its Answer is under way (`offerBeingAnswered`). */
  answeredOffer: IncomingCall | null;
  /**
   * The call on the phone is one an offer may wait behind
   * (`waitsBehindCall` in `call-waiting`).
   */
  mayWaitBehind?: boolean;
}

/**
 * Asked after every change to the phone or the offer; null without an offer.
 * Answering, declining, the controller's withdrawal and `call_ended` remove
 * an offer where they happen; this is the rest. A free phone shows the offer.
 * A phone taken by the call the offer became forgets it. A phone taken by any
 * other call keeps it off screen, so it does not cover that call, and shows
 * it again once the phone is free, if the controller has not withdrawn it by
 * then. A call the offer may wait behind does not cover it: the controller
 * rang the user behind that call, and answering sets it aside.
 */
export function offerFate({
  callStatus,
  offer,
  answeredOffer,
  mayWaitBehind = false,
}: OfferFateInput): OfferFate | null {
  if (!offer) {
    return null;
  }
  if (
    callStatus === 'idle' ||
    callStatus === 'disconnected' ||
    (callStatus === 'connected' && mayWaitBehind)
  ) {
    return 'show';
  }
  return answeredOffer === offer ? 'dismiss' : 'hold';
}

/**
 * The offer as answered: `offer` while its Answer is under way, null
 * otherwise. The offer goes when the phone is taken by the call it became,
 * and that call is named from it.
 */
export function offerBeingAnswered(
  offer: IncomingCall | null,
  offerAnswer: OfferAnswer | null,
): IncomingCall | null {
  if (!offer || offerAnswer?.conversationUuid !== offer.conversationUuid) {
    return null;
  }
  return offerAnswer.status === 'asking' || offerAnswer.status === 'joining'
    ? offer
    : null;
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
  /** How answering an offer stands (`TelephonyState`). */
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
 * not pressed, or what it came to is no longer worth saying. Answer asks the
 * controller, which may say somebody else is answering.
 */
export function offerStatusOf({
  offer,
  offerAnswer,
  userId,
  teammates,
}: OfferStatusInput): OfferStatus | null {
  if (!offer || offerAnswer?.conversationUuid !== offer.conversationUuid) {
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
    case 'refused':
      return {
        text: answerRefusalText(offerAnswer.reason),
        isAnswering: false,
      };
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
 * was down, an offer or its withdrawal, was lost. The offer shown stays when
 * it still rings, and the same object, so that an answer under way on it is
 * not disturbed.
 */
export function offerAfterReadBack(
  current: IncomingCall | null,
  ringing: readonly IncomingCall[],
): IncomingCall | null {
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
