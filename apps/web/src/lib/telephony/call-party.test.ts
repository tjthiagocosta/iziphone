import type { Contact, IncomingCall } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  type CallPartyInput,
  type CallPartyMemory,
  callPartyOf,
  contactWithNumber,
  NO_CALL_PARTY,
} from './call-party';
import type { CallStatus } from './telephony-session';

const LINE = '+15550100111';
const CALLER = '+15550100123';
const DIALED = '+15550100199';

function offer(overrides: Partial<IncomingCall> = {}): IncomingCall {
  return {
    conversationUuid: 'CA-incoming-1',
    from: CALLER,
    to: LINE,
    ...overrides,
  };
}

type Step = Partial<Omit<CallPartyInput, 'memory'>> & {
  callStatus: CallStatus;
};

/** Asks the rule once per step, as the provider does, and keeps its memory. */
function walk(...steps: Step[]): (string | null)[] {
  let memory: CallPartyMemory = NO_CALL_PARTY;
  return steps.map((step) => {
    const party = callPartyOf({
      memory,
      dialedNumber: null,
      rungOffer: null,
      answeredOffer: null,
      ...step,
    });
    memory = party.memory;
    return party.number;
  });
}

describe('callPartyOf', () => {
  test('a call that rang in is with the caller of its offer, until it leaves the screen', () => {
    const rang = offer();

    expect(
      walk(
        { callStatus: 'ringing', rungOffer: rang },
        // Answered: the offer is taken off the screen.
        { callStatus: 'connecting' },
        { callStatus: 'connected' },
        { callStatus: 'disconnected' },
        { callStatus: 'idle' },
      ),
    ).toEqual([CALLER, CALLER, CALLER, CALLER, null]);
  });

  test('a call answered before the device rang is with the caller of the offer answered', () => {
    const answered = offer();

    expect(
      walk(
        { callStatus: 'connecting', answeredOffer: answered },
        { callStatus: 'connected' },
        { callStatus: 'disconnected' },
      ),
    ).toEqual([CALLER, CALLER, CALLER]);
  });

  test('a call transferred in is with the customer, not the teammate who handed it over', () => {
    const transfer = offer({ transferredBy: { userId: 'user-jordan' } });

    expect(
      walk(
        { callStatus: 'ringing', rungOffer: transfer },
        { callStatus: 'connected' },
      ),
    ).toEqual([CALLER, CALLER]);
  });

  test('a call the agent dialed is with the number dialed', () => {
    expect(
      walk(
        { callStatus: 'connecting', dialedNumber: DIALED },
        { callStatus: 'ringing-out', dialedNumber: DIALED },
        { callStatus: 'connected', dialedNumber: DIALED },
        { callStatus: 'disconnected', dialedNumber: DIALED },
        { callStatus: 'idle' },
      ),
    ).toEqual([DIALED, DIALED, DIALED, DIALED, null]);
  });

  test('a ring with no offer is with nobody known, until its offer turns up', () => {
    const late = offer();

    expect(
      walk(
        { callStatus: 'ringing' },
        { callStatus: 'ringing', rungOffer: late },
        { callStatus: 'connected' },
      ),
    ).toEqual([null, CALLER, CALLER]);
  });

  test('a call answered with no offer stays with nobody known', () => {
    expect(
      walk({ callStatus: 'ringing' }, { callStatus: 'connected' }),
    ).toEqual([null, null]);
  });

  test('an offer that arrives during a call does not name it', () => {
    expect(
      walk(
        { callStatus: 'ringing', rungOffer: offer() },
        { callStatus: 'connected' },
        {
          callStatus: 'connected',
          answeredOffer: offer({ from: '+15550100124' }),
        },
      ),
    ).toEqual([CALLER, CALLER, CALLER]);
  });

  test('a ring while the last call shows as ended is a new call', () => {
    expect(
      walk(
        { callStatus: 'ringing', rungOffer: offer() },
        { callStatus: 'disconnected' },
        {
          callStatus: 'ringing',
          rungOffer: offer({ conversationUuid: 'CA-2', from: '+15550100124' }),
        },
      ),
    ).toEqual([CALLER, CALLER, '+15550100124']);
  });

  test('a ring that takes the phone from a dial is with its caller', () => {
    expect(
      walk(
        { callStatus: 'connecting', dialedNumber: DIALED },
        { callStatus: 'ringing', rungOffer: offer() },
      ),
    ).toEqual([DIALED, CALLER]);
  });

  test('a dial after a call that rang in is with the number dialed', () => {
    expect(
      walk(
        { callStatus: 'ringing', rungOffer: offer() },
        { callStatus: 'disconnected' },
        { callStatus: 'connecting', dialedNumber: DIALED },
      ),
    ).toEqual([CALLER, CALLER, DIALED]);
  });

  test('asking again without a change gives the same answer', () => {
    expect(
      walk(
        { callStatus: 'ringing', rungOffer: offer() },
        { callStatus: 'connected' },
        { callStatus: 'connected' },
      ),
    ).toEqual([CALLER, CALLER, CALLER]);
  });
});

describe('contactWithNumber', () => {
  function contact(id: string, phoneNumber: string): Contact {
    return { id, name: `Contact ${id}`, phoneNumber, conversations: [] };
  }

  test('takes the contact whose number is the same', () => {
    const morgan = contact('contact-1', CALLER);

    expect(
      contactWithNumber([contact('contact-2', '+15550100124'), morgan], CALLER),
    ).toBe(morgan);
  });

  test('takes no contact whose number only contains it, as a search can return', () => {
    expect(
      contactWithNumber([contact('contact-1', `${CALLER}9`)], CALLER),
    ).toBeNull();
  });

  test('takes no contact for a number written another way', () => {
    expect(
      contactWithNumber([contact('contact-1', CALLER)], '(555) 010-0123'),
    ).toBeNull();
  });

  test('finds nobody in an empty list', () => {
    expect(contactWithNumber([], CALLER)).toBeNull();
  });
});
