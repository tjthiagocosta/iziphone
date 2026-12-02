import type { CallParties, CallParty, IncomingCall, Teammate } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  type AddTarget,
  addedNumberOf,
  addedPartyOf,
  addRequestOf,
  type CallControlState,
  callControls,
  callWith,
  newerRoster,
  notJoinedText,
  type PartyNames,
  partyBeingAdded,
  partyName,
  partyNumber,
  peopleOnCall,
  roleOnCall,
  rosterNoticeOf,
  rosterNoticeText,
  showsPeople,
  withdrawsOffer,
  withoutAddedParty,
} from './call-roster';

const CALL = 'CAcall1';
const HOST = 'user-avery';
const JORDAN = 'user-jordan';

const customer: CallParty = {
  role: 'customer',
  phoneNumber: '+15550100123',
  status: 'on-call',
};
const host: CallParty = { role: 'host', userId: HOST, status: 'on-call' };
const jordanRinging: CallParty = {
  role: 'added-teammate',
  userId: JORDAN,
  status: 'ringing',
};
const jordanOnCall: CallParty = { ...jordanRinging, status: 'on-call' };
const numberOnCall: CallParty = {
  role: 'added-number',
  phoneNumber: '+15550100142',
  status: 'on-call',
};

function roster(
  revision: number,
  parties: CallParty[],
  extra: Partial<CallParties> = {},
): CallParties {
  return { conversationUuid: CALL, revision, parties, ...extra };
}

const jordan: AddTarget = {
  kind: 'teammate',
  userId: JORDAN,
  name: 'Jordan Lee',
};
const outsideNumber: AddTarget = {
  kind: 'number',
  phoneNumber: '+15550100142',
  name: '(555) 010-0142',
};

const teammates: Teammate[] = [
  { id: JORDAN, name: 'Jordan Lee', departments: ['Support'] },
  { id: HOST, name: 'Avery Stone', departments: [] },
];

const offer: IncomingCall = {
  conversationUuid: CALL,
  from: '+15550100123',
  to: '+15550100111',
};

describe('newerRoster', () => {
  test('the first roster for the call on screen is shown', () => {
    const first = roster(3, [customer, host, jordanRinging]);
    expect(newerRoster(null, first, CALL)).toBe(first);
  });

  test('a newer roster for the same call replaces the one shown', () => {
    const shown = roster(3, [customer, host, jordanRinging]);
    const next = roster(4, [customer, host, jordanOnCall]);
    expect(newerRoster(shown, next, CALL)).toBe(next);
  });

  test('an older roster, or the same one again, changes nothing', () => {
    const shown = roster(4, [customer, host, jordanOnCall]);
    expect(
      newerRoster(shown, roster(3, [customer, host, jordanRinging]), CALL),
    ).toBeNull();
    expect(newerRoster(shown, roster(4, [customer, host]), CALL)).toBeNull();
  });

  test('a roster for another call changes nothing', () => {
    expect(
      newerRoster(
        null,
        { ...roster(9, [customer, host]), conversationUuid: 'CAother' },
        CALL,
      ),
    ).toBeNull();
  });

  test('nothing is shown while the call on screen is not known', () => {
    expect(newerRoster(null, roster(1, [customer, host]), null)).toBeNull();
  });
});

describe('rosterNoticeOf', () => {
  const ringing = roster(3, [customer, host, jordanRinging]);
  const joined = roster(4, [customer, host, jordanOnCall]);

  test.each([
    ['declined', 'declined'],
    ['no-answer', 'no-answer'],
    ['unavailable', 'unavailable'],
  ] as const)('an add that ended %s names who did not join', (reason, kind) => {
    expect(
      rosterNoticeOf({
        before: ringing,
        after: roster(4, [customer, host], { reason }),
        asked: null,
        removalAsked: false,
      }),
    ).toEqual({ kind, party: jordanRinging });
  });

  test('an add called off says nothing', () => {
    expect(
      rosterNoticeOf({
        before: ringing,
        after: roster(4, [customer, host], { reason: 'cancelled' }),
        asked: null,
        removalAsked: false,
      }),
    ).toBeNull();
  });

  test('a failed add the softphone saw no ring for is named from its request', () => {
    expect(
      rosterNoticeOf({
        before: null,
        after: roster(4, [customer, host], { reason: 'declined' }),
        asked: jordan,
        removalAsked: false,
      }),
    ).toEqual({ kind: 'declined', party: jordanRinging });
  });

  test('a failed add nobody can name says nothing', () => {
    expect(
      rosterNoticeOf({
        before: null,
        after: roster(4, [customer, host], { reason: 'declined' }),
        asked: null,
        removalAsked: false,
      }),
    ).toBeNull();
  });

  test('the added party leaving by themselves is said', () => {
    expect(
      rosterNoticeOf({
        before: joined,
        after: roster(5, [customer, host]),
        asked: null,
        removalAsked: false,
      }),
    ).toEqual({ kind: 'left', party: jordanOnCall });
  });

  test('the added party the user removed goes without a word', () => {
    expect(
      rosterNoticeOf({
        before: joined,
        after: roster(5, [customer, host]),
        asked: null,
        removalAsked: true,
      }),
    ).toBeNull();
  });

  test('the customer leaving is said', () => {
    expect(
      rosterNoticeOf({
        before: joined,
        after: roster(5, [host, jordanOnCall]),
        asked: null,
        removalAsked: false,
      }),
    ).toEqual({ kind: 'left', party: customer });
  });

  test('a ring turning into a join says nothing', () => {
    expect(
      rosterNoticeOf({
        before: ringing,
        after: joined,
        asked: null,
        removalAsked: false,
      }),
    ).toBeNull();
  });
});

describe('roleOnCall', () => {
  test('before any roster, the user hosts an ordinary call', () => {
    expect(roleOnCall({ roster: null, offer, userId: HOST })).toBe('host');
    expect(roleOnCall({ roster: null, offer: null, userId: HOST })).toBe(
      'host',
    );
  });

  test('before any roster, an offer that added the user makes them the added teammate', () => {
    expect(
      roleOnCall({
        roster: null,
        offer: { ...offer, addedBy: { userId: HOST } },
        userId: JORDAN,
      }),
    ).toBe('added-teammate');
  });

  test('a roster that names the user says which they are', () => {
    expect(
      roleOnCall({
        roster: roster(4, [customer, host, jordanOnCall]),
        offer: null,
        userId: HOST,
      }),
    ).toBe('host');
    expect(
      roleOnCall({
        roster: roster(4, [customer, host, jordanOnCall]),
        offer: { ...offer, addedBy: { userId: HOST } },
        userId: JORDAN,
      }),
    ).toBe('added-teammate');
  });

  test('a roster that names the added teammate as host makes them the host', () => {
    expect(
      roleOnCall({
        roster: roster(7, [
          customer,
          { role: 'host', userId: JORDAN, status: 'on-call' },
        ]),
        offer: { ...offer, addedBy: { userId: HOST } },
        userId: JORDAN,
      }),
    ).toBe('host');
  });
});

describe('peopleOnCall', () => {
  test('an ordinary call has no list', () => {
    expect(peopleOnCall({ roster: null, offer, userId: HOST })).toBeNull();
    expect(
      peopleOnCall({ roster: null, offer: null, userId: HOST }),
    ).toBeNull();
  });

  test('the roster is the list', () => {
    const shown = roster(4, [customer, host, jordanOnCall]);
    expect(peopleOnCall({ roster: shown, offer, userId: HOST })).toBe(
      shown.parties,
    );
  });

  test('an added teammate before any roster knows the customer, the host and themselves', () => {
    expect(
      peopleOnCall({
        roster: null,
        offer: { ...offer, addedBy: { userId: HOST } },
        userId: JORDAN,
      }),
    ).toEqual([customer, host, jordanOnCall]);
  });
});

describe('showsPeople', () => {
  test('is offered while somebody is added, ringing or on the call', () => {
    expect(showsPeople([customer, host, jordanRinging])).toBe(true);
    expect(showsPeople([customer, host, numberOnCall])).toBe(true);
  });

  test('is offered once the customer has left', () => {
    expect(showsPeople([host, jordanOnCall])).toBe(true);
  });

  test('is not offered for an ordinary call, or after an add that did not go through', () => {
    expect(showsPeople(null)).toBe(false);
    expect(showsPeople([customer, host])).toBe(false);
  });
});

describe('callWith', () => {
  test('names everybody on the call but the user, leaving out a ring', () => {
    expect(callWith([customer, host, jordanRinging], HOST)).toEqual([customer]);
    expect(callWith([customer, host, jordanOnCall], HOST)).toEqual([
      customer,
      jordanOnCall,
    ]);
    expect(callWith([customer, host, jordanOnCall], JORDAN)).toEqual([
      customer,
      host,
    ]);
  });

  test('once the customer has left, the call is with the added party', () => {
    expect(callWith([host, jordanOnCall], HOST)).toEqual([jordanOnCall]);
  });
});

describe('partyBeingAdded', () => {
  test('is the request until a roster says', () => {
    expect(
      partyBeingAdded(null, { target: jordan, status: 'requesting' }),
    ).toEqual(jordanRinging);
  });

  test('is the ringing party of the roster', () => {
    expect(
      partyBeingAdded(roster(3, [customer, host, jordanRinging]), null),
    ).toEqual(jordanRinging);
  });

  test('is nobody once they joined, or when nobody is being added', () => {
    expect(
      partyBeingAdded(roster(4, [customer, host, jordanOnCall]), null),
    ).toBeNull();
    expect(partyBeingAdded(roster(4, [customer, host]), null)).toBeNull();
    expect(partyBeingAdded(null, null)).toBeNull();
  });
});

describe('addedPartyOf and addedNumberOf', () => {
  test('find the added party, ringing or on the call', () => {
    expect(addedPartyOf(roster(3, [customer, host, jordanRinging]))).toEqual(
      jordanRinging,
    );
    expect(addedPartyOf(roster(3, [customer, host]))).toBeNull();
    expect(addedPartyOf(null)).toBeNull();
  });

  test('find an added number on the call or in the add being asked for', () => {
    expect(addedNumberOf([customer, host, numberOnCall], null, null)).toBe(
      '+15550100142',
    );
    expect(
      addedNumberOf(
        null,
        {
          role: 'added-number',
          phoneNumber: '+15550100142',
          status: 'ringing',
        },
        null,
      ),
    ).toBe('+15550100142');
    expect(
      addedNumberOf([customer, host, jordanOnCall], null, null),
    ).toBeNull();
  });

  test('keep the number a notice is about once the roster has dropped it', () => {
    expect(
      addedNumberOf([customer, host], null, {
        kind: 'declined',
        party: { ...numberOnCall, status: 'ringing' },
      }),
    ).toBe('+15550100142');
    expect(
      addedNumberOf([customer, host], null, {
        kind: 'left',
        party: numberOnCall,
      }),
    ).toBe('+15550100142');
    // The customer leaving is about the customer, whose contact is looked up apart.
    expect(
      addedNumberOf([host, jordanOnCall], null, {
        kind: 'left',
        party: customer,
      }),
    ).toBeNull();
  });
});

describe('withoutAddedParty', () => {
  test('drops the added party and keeps the call and revision', () => {
    expect(
      withoutAddedParty(roster(4, [customer, host, jordanOnCall])),
    ).toEqual(roster(4, [customer, host]));
    expect(withoutAddedParty(null)).toBeNull();
  });

  test('leaves a roster no newer than any that follows', () => {
    const stripped = withoutAddedParty(
      roster(4, [customer, host, jordanOnCall]),
    );
    const next = roster(5, [customer, host, jordanRinging]);
    expect(newerRoster(stripped, next, CALL)).toBe(next);
  });
});

describe('addRequestOf', () => {
  test('asks for a teammate by id and a number by its number', () => {
    expect(addRequestOf(jordan)).toEqual({ userId: JORDAN });
    expect(addRequestOf(outsideNumber)).toEqual({
      phoneNumber: '+15550100142',
    });
  });
});

describe('callControls', () => {
  const connected: CallControlState = {
    isConnected: true,
    isOnHold: false,
    isHoldPending: false,
    isTransferring: false,
    roster: null,
    addition: null,
    isRemovingParty: false,
  };

  test('an ordinary connected call can be held, transferred and added to', () => {
    expect(callControls(connected)).toEqual({
      canHold: true,
      canTransfer: true,
      canAdd: true,
      canRemoveParty: false,
    });
  });

  test('nothing is possible before the call connects', () => {
    expect(callControls({ ...connected, isConnected: false })).toEqual({
      canHold: false,
      canTransfer: false,
      canAdd: false,
      canRemoveParty: false,
    });
  });

  test('while an add is asked for, nothing else is, and it cannot be called off yet', () => {
    expect(
      callControls({
        ...connected,
        addition: { target: jordan, status: 'requesting' },
      }),
    ).toEqual({
      canHold: false,
      canTransfer: false,
      canAdd: false,
      canRemoveParty: false,
    });
  });

  test('while the added party rings, it can be called off and nothing else', () => {
    const expected = {
      canHold: false,
      canTransfer: false,
      canAdd: false,
      canRemoveParty: true,
    };
    expect(
      callControls({
        ...connected,
        addition: { target: jordan, status: 'ringing' },
      }),
    ).toEqual(expected);
    expect(
      callControls({
        ...connected,
        roster: roster(3, [customer, host, jordanRinging]),
      }),
    ).toEqual(expected);
  });

  test('with a party on the call, hold and remove are possible, transfer and add are not', () => {
    expect(
      callControls({
        ...connected,
        roster: roster(4, [customer, host, jordanOnCall]),
      }),
    ).toEqual({
      canHold: true,
      canTransfer: false,
      canAdd: false,
      canRemoveParty: true,
    });
  });

  test('a call on hold can be resumed and transferred, but nobody is added to it', () => {
    expect(callControls({ ...connected, isOnHold: true })).toEqual({
      canHold: true,
      canTransfer: true,
      canAdd: false,
      canRemoveParty: false,
    });
  });

  test('nothing waits on a hold being asked or a transfer ringing', () => {
    for (const state of [
      { ...connected, isHoldPending: true },
      { ...connected, isTransferring: true },
    ]) {
      expect(callControls(state)).toMatchObject({
        canHold: false,
        canTransfer: false,
        canAdd: false,
      });
    }
  });

  test('a removal in flight is not asked again, and nobody is added meanwhile', () => {
    expect(
      callControls({
        ...connected,
        roster: roster(4, [customer, host, jordanOnCall]),
        isRemovingParty: true,
      }),
    ).toMatchObject({ canAdd: false, canRemoveParty: false });
  });

  test('a roster after a failed add leaves the call as it was', () => {
    expect(
      callControls({
        ...connected,
        roster: roster(4, [customer, host], { reason: 'declined' }),
      }),
    ).toEqual({
      canHold: true,
      canTransfer: true,
      canAdd: true,
      canRemoveParty: false,
    });
  });
});

describe('withdrawsOffer', () => {
  const addOffer = { ...offer, addedBy: { userId: HOST } };

  test('a roster for the call that does not have the user withdraws their add offer', () => {
    expect(
      withdrawsOffer(
        addOffer,
        roster(4, [customer, host], { reason: 'cancelled' }),
        JORDAN,
      ),
    ).toBe(true);
  });

  test('a roster that has the user keeps it', () => {
    expect(
      withdrawsOffer(
        addOffer,
        roster(4, [customer, host, jordanOnCall]),
        JORDAN,
      ),
    ).toBe(false);
  });

  test('a roster for another call, or an offer that is not an add, is left alone', () => {
    expect(
      withdrawsOffer(
        addOffer,
        { ...roster(4, [customer, host]), conversationUuid: 'CAother' },
        JORDAN,
      ),
    ).toBe(false);
    expect(withdrawsOffer(offer, roster(4, [customer, host]), JORDAN)).toBe(
      false,
    );
  });
});

describe('naming the people on a call', () => {
  const names: PartyNames = {
    userId: HOST,
    teammates,
    customerName: null,
    addedNumberName: null,
  };

  test('the user is "You", a teammate is named from the directory', () => {
    expect(partyName(host, names)).toBe('You');
    expect(partyName(jordanOnCall, names)).toBe('Jordan Lee');
    expect(partyName(jordanOnCall, { ...names, teammates: [] })).toBe(
      'A teammate',
    );
  });

  test('a number is named by its contact, or shown as the number', () => {
    expect(partyName(customer, names)).toBe('(555) 010-0123');
    expect(partyName(customer, { ...names, customerName: 'Pat Doe' })).toBe(
      'Pat Doe',
    );
    expect(partyName(numberOnCall, names)).toBe('(555) 010-0142');
    expect(
      partyName(numberOnCall, { ...names, addedNumberName: 'Riley Shaw' }),
    ).toBe('Riley Shaw');
  });

  test('a teammate has no number under their name', () => {
    expect(partyNumber(jordanOnCall)).toBeNull();
    expect(partyNumber(customer)).toBe('(555) 010-0123');
  });

  test.each([
    ['declined', 'Jordan Lee declined the call'],
    ['no-answer', 'Jordan Lee did not answer'],
    ['unavailable', 'Jordan Lee could not be reached'],
    ['left', 'Jordan Lee left the call'],
  ] as const)('a notice that the party %s reads "%s"', (kind, text) => {
    expect(rosterNoticeText({ kind, party: jordanOnCall }, names)).toBe(text);
  });

  test('the customer leaving is said by their name', () => {
    expect(
      rosterNoticeText(
        { kind: 'left', party: customer },
        { ...names, customerName: 'Pat Doe' },
      ),
    ).toBe('Pat Doe left the call');
  });

  test('nobody is told that they themselves left', () => {
    expect(
      rosterNoticeText(
        { kind: 'left', party: jordanOnCall },
        { ...names, userId: JORDAN },
      ),
    ).toBeNull();
  });

  test('a transfer and an add that did not go through say it the same way', () => {
    expect(notJoinedText('declined', 'Morgan Reyes')).toBe(
      'Morgan Reyes declined the call',
    );
    expect(notJoinedText(undefined, 'Morgan Reyes')).toBe(
      'Morgan Reyes could not be reached',
    );
    expect(notJoinedText('cancelled', 'Morgan Reyes')).toBeNull();
  });
});
