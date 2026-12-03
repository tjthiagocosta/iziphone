import type { IncomingCall, Teammate } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  dialerStaysOpen,
  type OfferFate,
  offerAfterReadBack,
  offerBeingAnswered,
  offerFate,
  offerStatusOf,
} from './incoming-offer';
import type { CallStatus, OfferAnswer } from './telephony-session';

function offerOf(conversationUuid: string, from: string): IncomingCall {
  return { conversationUuid, from, to: '+15550100100', callerId: from };
}

/** The phone and the socket's offer at one moment. */
interface Moment {
  callStatus: CallStatus;
  offer: IncomingCall | null;
  /** The offer while its Answer is under way. */
  answeredOffer?: IncomingCall;
}

function at(
  callStatus: CallStatus,
  offer: IncomingCall | null,
  answer: Pick<Moment, 'answeredOffer'> = {},
): Moment {
  return { callStatus, offer, ...answer };
}

/**
 * Asks about each moment in turn the way the call provider does. An offer it
 * dismissed is gone from the moments that follow, as it is from the socket's
 * state.
 */
function fatesOver(moments: Moment[]): Array<OfferFate | null> {
  const dismissed = new Set<IncomingCall>();
  return moments.map(({ callStatus, offer, answeredOffer }) => {
    const current = offer && dismissed.has(offer) ? null : offer;
    const fate = offerFate({
      callStatus,
      offer: current,
      answeredOffer: answeredOffer ?? null,
    });
    if (fate === 'dismiss' && current) {
      dismissed.add(current);
    }
    return fate;
  });
}

describe('offerFate', () => {
  const offer = offerOf('CA_caller_1', '+15550100123');
  const next = offerOf('CA_caller_2', '+15550100145');

  test('is nothing without an offer', () => {
    expect(fatesOver([at('idle', null), at('connected', null)])).toEqual([
      null,
      null,
    ]);
  });

  test('shows an offer for as long as nothing takes the phone', () => {
    expect(
      fatesOver([at('idle', offer), at('idle', offer), at('idle', offer)]),
    ).toEqual(['show', 'show', 'show']);
  });

  test('shows an offer while the "call ended" of an earlier call clears', () => {
    expect(fatesOver([at('disconnected', offer)])).toEqual(['show']);
  });

  test('goes when the call it was answered into takes the phone', () => {
    expect(
      fatesOver([
        at('idle', offer),
        // Answer was pressed and the controller is being asked.
        at('idle', offer, { answeredOffer: offer }),
        at('connecting', offer, { answeredOffer: offer }),
        at('connected', null),
      ]),
    ).toEqual(['show', 'show', 'dismiss', null]);
  });

  test('is held while the user dials out instead, and shows again once the phone is free', () => {
    expect(
      fatesOver([
        at('idle', offer),
        at('connecting', offer),
        at('ringing-out', offer),
        at('disconnected', offer),
        at('idle', offer),
      ]),
    ).toEqual(['show', 'hold', 'hold', 'show', 'show']);
  });

  test('one that arrives during a call is held, and shows once the call is over', () => {
    expect(
      fatesOver([
        at('connected', null),
        at('connected', next),
        at('disconnecting', next),
        at('disconnected', next),
      ]),
    ).toEqual([null, 'hold', 'hold', 'show']);
  });

  test('an answer to another offer does not take this one away', () => {
    expect(
      fatesOver([at('connecting', next, { answeredOffer: offer })]),
    ).toEqual(['hold']);
  });

  test('shows an offer that may wait behind the call on the phone, while that call is connected', () => {
    const behind = (callStatus: CallStatus, answeredOffer = false) =>
      offerFate({
        callStatus,
        offer: next,
        answeredOffer: answeredOffer ? next : null,
        mayWaitBehind: true,
      });

    expect(behind('connected')).toBe('show');
    // Answer pressed: the controller is setting the call aside.
    expect(behind('connected', true)).toBe('show');
    // The call it was answered into takes the phone.
    expect(behind('connecting', true)).toBe('dismiss');
    // A call still being placed or ended is no call to wait behind.
    expect(behind('connecting')).toBe('hold');
    expect(behind('disconnecting')).toBe('hold');
  });
});

describe('an offer over the life of a call', () => {
  const offer = offerOf('CA_caller_1', '+15550100123');
  const next = offerOf('CA_caller_2', '+15550100145');

  test('is shown until the call it was answered from is connecting', () => {
    expect(
      fatesOver([
        at('idle', offer),
        at('idle', offer, { answeredOffer: offer }),
        at('connecting', offer, { answeredOffer: offer }),
        at('connected', offer),
        at('disconnected', offer),
      ]),
    ).toEqual(['show', 'show', 'dismiss', null, null]);
  });

  test('never covers a call in progress, and comes back when that call ends if it still rings', () => {
    expect(
      fatesOver([
        at('idle', offer),
        at('idle', offer, { answeredOffer: offer }),
        at('connecting', offer, { answeredOffer: offer }),
        at('connected', next),
        at('connected', next),
        at('disconnected', next),
      ]),
    ).toEqual(['show', 'show', 'dismiss', 'hold', 'hold', 'show']);
  });
});

describe('offerBeingAnswered', () => {
  const offer = offerOf('CA_caller_1', '+15550100123');
  const answer = (status: 'asking' | 'joining'): OfferAnswer => ({
    conversationUuid: offer.conversationUuid,
    status,
  });

  test.each(['asking', 'joining'] as const)(
    'is the offer while its answer is %s',
    (status) => {
      expect(offerBeingAnswered(offer, answer(status))).toBe(offer);
    },
  );

  test('is nothing before Answer was pressed, or once it came to nothing', () => {
    expect(offerBeingAnswered(offer, null)).toBeNull();
    expect(offerBeingAnswered(null, answer('asking'))).toBeNull();
    for (const came of [
      { status: 'gone' },
      { status: 'phone-not-ready' },
      { status: 'being-answered', answeringUserId: 'user-2' },
      { status: 'failed', message: 'The call service is unavailable' },
    ] as const) {
      expect(
        offerBeingAnswered(offer, {
          conversationUuid: offer.conversationUuid,
          ...came,
        }),
      ).toBeNull();
    }
  });

  test('an answer to another call says nothing about this offer', () => {
    expect(
      offerBeingAnswered(offer, {
        conversationUuid: 'CA_caller_2',
        status: 'asking',
      }),
    ).toBeNull();
  });
});

describe('offerStatusOf', () => {
  const offer = offerOf('CA_caller_1', '+15550100123');
  const teammates: Teammate[] = [
    { id: 'user-2', name: 'Jordan Reyes', departments: ['Support'] },
  ];

  function statusOf(
    offerShown: IncomingCall | null,
    offerAnswer?: OfferAnswer,
  ) {
    return offerStatusOf({
      offer: offerShown,
      offerAnswer: offerAnswer ?? null,
      userId: 'user-1',
      teammates,
    });
  }

  const cameTo = (
    came:
      | { status: 'asking' | 'joining' | 'gone' | 'phone-not-ready' }
      | { status: 'being-answered'; answeringUserId: string }
      | { status: 'failed'; message: string }
      | Extract<OfferAnswer, { status: 'refused' }>,
  ): OfferAnswer => ({ conversationUuid: offer.conversationUuid, ...came });

  test('says nothing until Answer was pressed', () => {
    expect(statusOf(offer)).toBeNull();
    expect(statusOf(null, cameTo({ status: 'asking' }))).toBeNull();
  });

  test.each(['asking', 'joining'] as const)(
    'is connecting, with Answer spent, while the answer is %s',
    (status) => {
      expect(statusOf(offer, cameTo({ status }))).toEqual({
        text: 'Connecting...',
        isAnswering: true,
      });
    },
  );

  test('names the teammate who pressed first, and leaves Answer to press again', () => {
    expect(
      statusOf(
        offer,
        cameTo({ status: 'being-answered', answeringUserId: 'user-2' }),
      ),
    ).toEqual({ text: 'Jordan Reyes is answering', isAnswering: false });
  });

  test('says a teammate is answering when the list does not name them', () => {
    expect(
      statusOf(
        offer,
        cameTo({ status: 'being-answered', answeringUserId: 'user-9' }),
      )?.text,
    ).toBe('A teammate is answering');
  });

  test('says so when the user pressed first in another window', () => {
    expect(
      statusOf(
        offer,
        cameTo({ status: 'being-answered', answeringUserId: 'user-1' }),
      )?.text,
    ).toBe('You are answering in another window');
  });

  test('says the phone is not ready, and why the controller could not be asked', () => {
    expect(statusOf(offer, cameTo({ status: 'phone-not-ready' }))).toEqual({
      text: 'The phone is not ready',
      isAnswering: false,
    });
    expect(
      statusOf(
        offer,
        cameTo({
          status: 'failed',
          message: 'The call service is unavailable',
        }),
      ),
    ).toEqual({ text: 'The call service is unavailable', isAnswering: false });
  });

  test.each([
    ['on-call-elsewhere', 'You are on a call in another window'],
    ['cannot-hold', 'The call you are on cannot be put on hold right now'],
    ['two-calls', 'You are already on two calls'],
    ['provider-error', 'The call you are on could not be put on hold'],
  ] as const)(
    'says why the call the user is on could not be set aside for it (%s), and leaves Answer to press again',
    (reason, text) => {
      expect(
        statusOf(
          offer,
          cameTo({
            conversationUuid: offer.conversationUuid,
            status: 'refused',
            reason,
          }),
        ),
      ).toEqual({ text, isAnswering: false });
    },
  );

  test('says nothing of a call that is gone, nor of an answer to another call', () => {
    expect(statusOf(offer, cameTo({ status: 'gone' }))).toBeNull();
    expect(
      statusOf(offer, { conversationUuid: 'CA_caller_2', status: 'asking' }),
    ).toBeNull();
  });
});

describe('offerAfterReadBack', () => {
  const offer = offerOf('CA_caller_1', '+15550100123');
  const other = offerOf('CA_caller_2', '+15550100145');

  test('shows a call that began ringing while the socket was down', () => {
    expect(offerAfterReadBack(null, [offer])).toBe(offer);
  });

  test('takes away a ring that ended while the socket was down', () => {
    expect(offerAfterReadBack(offer, [])).toBeNull();
  });

  test('keeps the offer shown, the same object, while it still rings', () => {
    const readBack = offerOf('CA_caller_1', '+15550100123');
    expect(offerAfterReadBack(offer, [other, readBack])).toBe(offer);
  });

  test('moves on to a call that rings now when the one shown stopped', () => {
    expect(offerAfterReadBack(offer, [other])).toBe(other);
  });

  test('takes away a transfer or an add that stopped ringing while the socket was down', () => {
    const transfer = {
      ...offerOf('CA_caller_3', '+15550100167'),
      transferredBy: { userId: 'user-2' },
    };
    const add = {
      ...offerOf('CA_caller_4', '+15550100178'),
      addedBy: { userId: 'user-2' },
    };
    expect(offerAfterReadBack(transfer, [])).toBeNull();
    expect(offerAfterReadBack(add, [])).toBeNull();
  });

  test('is nothing when nothing rings', () => {
    expect(offerAfterReadBack(null, [])).toBeNull();
  });
});

describe('dialerStaysOpen', () => {
  const offer = offerOf('CA_caller_1', '+15550100123');

  test('an open dialer stays open while nothing rings', () => {
    expect(dialerStaysOpen(true, null)).toBe(true);
  });

  test('an offer on screen closes the dialer', () => {
    expect(dialerStaysOpen(true, offer)).toBe(false);
  });

  test('the dialer cannot be opened over an offer', () => {
    expect(dialerStaysOpen(false, offer)).toBe(false);
  });

  test('a closed dialer stays closed once the offer is gone', () => {
    expect(dialerStaysOpen(false, null)).toBe(false);
  });
});
