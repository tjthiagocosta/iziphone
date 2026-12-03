import { CallControlRefusalSchema } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  addOfferOf,
  callPartiesOf,
  holdableLegsOf,
  ownLegOf,
  planHangup,
  planTransferFailure,
  planVoicemailHandover,
  REFUSAL_MESSAGES,
  readRoster,
  refuseAddParty,
  refuseHold,
  refuseRemoveParty,
  refuseTransfer,
  refuseTransferCancel,
  refuseTransferCompletion,
  refuseVoicemailTarget,
  remoteLegOf,
  rosterOf,
  settleHold,
  transferFailureReasonOf,
  transferOfferOf,
  transferRefusalOf,
} from './call-control.js';
import { askedLegOf, type CallState, type LegMetadata } from './call-state.js';

const customer = '+15555550123';
const line = '+15555550100';

/** An inbound call user-1 is talking on through CAagent1. */
function connectedCall(overrides: Partial<CallState> = {}): CallState {
  return {
    version: 1,
    conversationUuid: 'CAcall1',
    conversationName: 'call-CAcall1',
    direction: 'inbound',
    routingType: 'DEPARTMENT',
    from: customer,
    to: line,
    departmentId: 'dept-1',
    departmentName: 'Support',
    callerLegUuid: 'CAcall1',
    agentLegUuid: 'CAagent1',
    activeAgentUserId: 'user-1',
    agentLegs: { CAagent1: 'user-1' },
    pendingAgentLegUuids: [],
    answered: true,
    voicemail: false,
    ending: false,
    createdAt: '2026-09-08T12:00:00.000Z',
    ...overrides,
  };
}

function agentLeg(overrides: Partial<LegMetadata> = {}): LegMetadata {
  return {
    conversationUuid: 'CAcall1',
    participantType: 'agent',
    participantId: 'user-1',
    ...overrides,
  };
}

const request = { userId: 'user-1', legUuid: 'CAagent1' };

const transferring = {
  pendingTransferToUserId: 'user-2',
  transferInitiatedBy: 'user-1',
  transferOriginLegUuid: 'CAagent1',
  agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' },
  pendingAgentLegUuids: ['CAleg2'],
};

describe('remoteLegOf', () => {
  test('is the caller of an inbound call and the number dialed on an outbound one', () => {
    expect(remoteLegOf(connectedCall())).toBe('CAcall1');
    expect(
      remoteLegOf(
        connectedCall({
          direction: 'outbound',
          callerLegUuid: undefined,
          externalLegUuid: 'CAexternal1',
        }),
      ),
    ).toBe('CAexternal1');
    expect(
      remoteLegOf(
        connectedCall({ direction: 'outbound', callerLegUuid: undefined }),
      ),
    ).toBeUndefined();
  });
});

describe('who may control a call', () => {
  test('the agent talking on it, through the leg they are talking on', () => {
    expect(refuseHold(connectedCall(), agentLeg(), request)).toBeNull();
  });

  test.each([
    [
      'a leg that belongs to someone else',
      agentLeg({ participantId: 'user-9' }),
    ],
    ['a leg that is not an agent leg', agentLeg({ participantType: 'caller' })],
    ['a leg of another call', agentLeg({ conversationUuid: 'CAother' })],
  ])('not through %s', (_name, leg) => {
    expect(refuseHold(connectedCall(), leg, request)).toBe('not-on-call');
  });

  test('not an agent whose softphone is only ringing for the call', () => {
    const state = connectedCall({
      agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' },
    });

    expect(
      refuseHold(state, agentLeg({ participantId: 'user-2' }), {
        userId: 'user-2',
        legUuid: 'CAleg2',
      }),
    ).toBe('not-on-call');
  });

  test('not the agent who already handed the call over', () => {
    const state = connectedCall({
      agentLegUuid: 'CAleg2',
      activeAgentUserId: 'user-2',
      agentLegs: { CAleg2: 'user-2' },
    });

    expect(refuseHold(state, agentLeg(), request)).toBe('not-on-call');
  });

  test.each([
    ['nobody answered yet', { answered: false }],
    ['it is being hung up', { ending: true }],
    ['the caller is in voicemail', { voicemail: true }],
    ['the other party is gone', { callerLegUuid: undefined }],
  ])('not while %s', (_name, overrides) => {
    expect(refuseHold(connectedCall(overrides), agentLeg(), request)).toBe(
      'not-connected',
    );
  });
});

describe('refuseHold', () => {
  test('refuses while a transfer is ringing, which holds the call itself', () => {
    expect(refuseHold(connectedCall(transferring), agentLeg(), request)).toBe(
      'transfer-pending',
    );
  });
});

describe('refuseTransfer', () => {
  test('allows a teammate who is not on the call', () => {
    expect(
      refuseTransfer(connectedCall(), agentLeg(), request, 'user-2'),
    ).toBeNull();
  });

  test('refuses a second transfer while one is pending', () => {
    expect(
      refuseTransfer(
        connectedCall(transferring),
        agentLeg(),
        request,
        'user-3',
      ),
    ).toBe('transfer-pending');
  });

  test('refuses a transfer to yourself', () => {
    expect(refuseTransfer(connectedCall(), agentLeg(), request, 'user-1')).toBe(
      'transfer-to-self',
    );
  });

  test('refuses a teammate who has joined the call', () => {
    const state = connectedCall({
      agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' },
    });

    expect(refuseTransfer(state, agentLeg(), request, 'user-2')).toBe(
      'target-on-call',
    );
  });

  test('does not count a call a teammate placed to answer as on the call before it joins', () => {
    const state = connectedCall({
      agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' },
      pendingAgentLegUuids: ['CAleg2'],
    });

    expect(refuseTransfer(state, agentLeg(), request, 'user-2')).toBeNull();
  });

  test('checks who is asking before anything about the target', () => {
    expect(
      refuseTransfer(
        connectedCall(),
        agentLeg({ participantId: 'user-9' }),
        request,
        'user-1',
      ),
    ).toBe('not-on-call');
    expect(
      refuseTransfer(
        connectedCall({ answered: false }),
        agentLeg(),
        request,
        'user-2',
      ),
    ).toBe('not-connected');
  });
});

describe('planVoicemailHandover', () => {
  test('sends the caller of an inbound call, and releases the agent', () => {
    expect(planVoicemailHandover(connectedCall())).toEqual({
      voicemailLegUuid: 'CAcall1',
      releasedLegUuids: ['CAagent1'],
    });
  });

  test('sends the number dialed on an outbound call, and releases the agent', () => {
    expect(
      planVoicemailHandover(
        connectedCall({
          direction: 'outbound',
          callerLegUuid: undefined,
          externalLegUuid: 'CAexternal1',
        }),
      ),
    ).toEqual({
      voicemailLegUuid: 'CAexternal1',
      releasedLegUuids: ['CAagent1'],
    });
  });

  test('releases a teammate an ask is talking to, as well as the agent', () => {
    const plan = planVoicemailHandover(
      connectedCall({
        ...transferring,
        transferAsksFirst: true,
        pendingAgentLegUuids: [],
      }),
    );

    expect(plan?.voicemailLegUuid).toBe('CAcall1');
    expect(plan?.releasedLegUuids.sort()).toEqual(['CAagent1', 'CAleg2']);
  });

  test('is nothing when the other party has no leg to send', () => {
    expect(
      planVoicemailHandover(connectedCall({ callerLegUuid: undefined })),
    ).toBeNull();
  });
});

describe('refuseVoicemailTarget', () => {
  test('a user the transfer picker lists can be left a message', () => {
    expect(refuseVoicemailTarget('teammate')).toBeNull();
  });

  test('anyone else is refused as unknown', () => {
    expect(refuseVoicemailTarget('unknown')).toBe('target-unknown');
  });

  test('while the API cannot be asked, nobody can be, as the provider refusing would', () => {
    expect(refuseVoicemailTarget('unreachable')).toBe('provider-error');
  });
});

describe('refuseTransfer for a transfer to voicemail', () => {
  test('has no rule about the teammate’s availability: nobody is rung', () => {
    // The pure refusals know nothing of do not disturb, presence or other
    // calls; those are the offer's, which a transfer to voicemail never makes.
    expect(
      refuseTransfer(connectedCall(), agentLeg(), request, 'user-2'),
    ).toBeNull();
  });

  test('refuses yourself, a teammate on the call, and a transfer under way', () => {
    expect(refuseTransfer(connectedCall(), agentLeg(), request, 'user-1')).toBe(
      'transfer-to-self',
    );
    expect(
      refuseTransfer(
        connectedCall({ agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' } }),
        agentLeg(),
        request,
        'user-2',
      ),
    ).toBe('target-on-call');
    expect(
      refuseTransfer(
        connectedCall(transferring),
        agentLeg(),
        request,
        'user-3',
      ),
    ).toBe('transfer-pending');
  });

  test('refuses while a party added to the call rings or is on it', () => {
    const add = {
      id: 'add-1',
      addedBy: 'user-1',
      party: { kind: 'teammate', userId: 'user-3' },
      legUuid: 'CAleg3',
    } as const;
    expect(
      refuseTransfer(
        connectedCall({ addition: { ...add, stage: 'ringing' } }),
        agentLeg(),
        request,
        'user-2',
      ),
    ).toBe('party-ringing');
    expect(
      refuseTransfer(
        connectedCall({
          addition: {
            ...add,
            stage: 'joined',
            joinedAt: '2026-09-08T12:01:00.000Z',
          },
        }),
        agentLeg(),
        request,
        'user-2',
      ),
    ).toBe('party-on-call');
  });
});

describe('refuseTransferCancel', () => {
  test('allows the agent who started the pending transfer', () => {
    expect(
      refuseTransferCancel(connectedCall(transferring), agentLeg(), request),
    ).toBeNull();
  });

  test('refuses when nothing is pending', () => {
    expect(refuseTransferCancel(connectedCall(), agentLeg(), request)).toBe(
      'no-transfer-pending',
    );
  });

  test('refuses the teammate it is ringing', () => {
    expect(
      refuseTransferCancel(
        connectedCall(transferring),
        agentLeg({ participantId: 'user-2' }),
        { userId: 'user-2', legUuid: 'CAleg2' },
      ),
    ).toBe('not-on-call');
  });
});

describe('planHangup', () => {
  test('ends the call for the agent talking on it', () => {
    expect(planHangup(connectedCall(), request)).toBe('end-call');
  });

  test('ends an outbound call the agent hangs up before it is answered', () => {
    const state = connectedCall({
      direction: 'outbound',
      answered: false,
      callerLegUuid: undefined,
    });

    expect(planHangup(state, request)).toBe('end-call');
  });

  test('releases only the agent who leaves while their transfer rings', () => {
    expect(planHangup(connectedCall(transferring), request)).toBe(
      'release-leg',
    );
  });

  test('is a decline when the teammate hangs up their ringing leg', () => {
    expect(
      planHangup(connectedCall(transferring), {
        userId: 'user-2',
        legUuid: 'CAleg2',
      }),
    ).toBe('decline-offer');
  });

  test('releases only the leg of an agent who already handed the call over', () => {
    const state = connectedCall({
      agentLegUuid: 'CAleg2',
      activeAgentUserId: 'user-2',
      agentLegs: { CAleg2: 'user-2' },
    });

    expect(planHangup(state, request)).toBe('release-leg');
    expect(planHangup(state, { userId: 'user-2', legUuid: 'CAleg2' })).toBe(
      'end-call',
    );
  });

  test('is a decline when an agent the call is ringing hangs up before anybody answered', () => {
    const state = connectedCall({
      agentLegUuid: undefined,
      activeAgentUserId: undefined,
      agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' },
      pendingAgentLegUuids: ['CAagent1', 'CAleg2'],
      answered: false,
    });

    expect(planHangup(state, request)).toBe('decline-offer');
  });

  test('is a decline, not the end of the message, when a ring that lost to voicemail hangs up', () => {
    const state = connectedCall({
      agentLegUuid: undefined,
      activeAgentUserId: undefined,
      pendingAgentLegUuids: ['CAagent1'],
      answered: false,
      voicemail: true,
    });

    expect(planHangup(state, request)).toBe('decline-offer');
  });

  test('keeps ending a call that is already ending', () => {
    expect(
      planHangup(connectedCall({ ...transferring, ending: true }), request),
    ).toBe('end-call');
  });
});

describe('ownLegOf', () => {
  test('is the leg the agent is talking on', () => {
    const state = connectedCall({
      agentLegs: { CAlost: 'user-1', CAagent1: 'user-1' },
    });

    expect(ownLegOf(state, 'user-1')).toBe('CAagent1');
  });

  test('is a ring of theirs, or the leg they handed the call over from', () => {
    const state = connectedCall(transferring);
    const handedOver = connectedCall({
      agentLegUuid: 'CAleg2',
      activeAgentUserId: 'user-2',
      agentLegs: { CAagent1: 'user-1', CAleg2: 'user-2' },
    });

    expect(ownLegOf(state, 'user-2')).toBe('CAleg2');
    expect(ownLegOf(handedOver, 'user-1')).toBe('CAagent1');
  });

  test('is the leg that joined the call rather than a ring of theirs that lost', () => {
    const state = connectedCall({
      agentLegUuid: 'CAleg2',
      activeAgentUserId: 'user-2',
      agentLegs: { CAlost: 'user-1', CAagent1: 'user-1', CAleg2: 'user-2' },
      pendingAgentLegUuids: ['CAlost'],
    });

    expect(ownLegOf(state, 'user-1')).toBe('CAagent1');
  });

  test('is nothing for a user with no leg on the call', () => {
    expect(ownLegOf(connectedCall(), 'user-9')).toBeUndefined();
    // Named as the agent talking, but their leg is gone.
    expect(
      ownLegOf(
        connectedCall({ agentLegUuid: undefined, agentLegs: {} }),
        'user-1',
      ),
    ).toBeUndefined();
  });
});

describe('planTransferFailure', () => {
  test('returns the other party to the agent who is still on the call', () => {
    expect(planTransferFailure(connectedCall(transferring))).toBe(
      'return-to-agent',
    );
  });

  test('sends a caller to voicemail when the transferring agent has left', () => {
    const state = connectedCall({
      ...transferring,
      agentLegUuid: undefined,
      transferOriginLegUuid: undefined,
      agentLegs: { CAleg2: 'user-2' },
    });

    expect(planTransferFailure(state)).toBe('voicemail');
  });

  test('ends an outbound call when the transferring agent has left', () => {
    const state = connectedCall({
      ...transferring,
      direction: 'outbound',
      callerLegUuid: undefined,
      externalLegUuid: 'CAexternal1',
      agentLegUuid: undefined,
      transferOriginLegUuid: undefined,
    });

    expect(planTransferFailure(state)).toBe('end-call');
  });
});

describe('transferFailureReasonOf', () => {
  test.each([
    ['busy', 'declined'],
    ['no-answer', 'no-answer'],
    ['canceled', 'unavailable'],
    ['failed', 'unavailable'],
    ['completed', 'unavailable'],
  ] as const)('%s reads as %s', (status, reason) => {
    expect(transferFailureReasonOf(status)).toBe(reason);
  });
});

describe('transferOfferOf', () => {
  test('shows the caller of an inbound call and who hands it over, as the ring itself', () => {
    expect(transferOfferOf(connectedCall(), 'user-1')).toEqual({
      conversationUuid: 'CAcall1',
      from: customer,
      to: line,
      callerId: customer,
      routingType: 'DEPARTMENT',
      departmentId: 'dept-1',
      departmentName: 'Support',
      transferredBy: { userId: 'user-1' },
      metadata: { provider: 'twilio' },
    });
  });

  test('shows the number dialed as the caller of an outbound call', () => {
    const offer = transferOfferOf(
      connectedCall({
        direction: 'outbound',
        routingType: 'OUTBOUND',
        from: line,
        to: customer,
        departmentId: undefined,
        departmentName: undefined,
      }),
      'user-1',
    );

    expect(offer).toMatchObject({
      from: customer,
      callerId: customer,
      to: line,
      transferredBy: { userId: 'user-1' },
    });
    expect(offer.routingType).toBeUndefined();
  });
});

describe('transferRefusalOf', () => {
  test.each([
    ['busy', 'target-busy'],
    ['dnd', 'target-dnd'],
    ['offline', 'target-offline'],
  ] as const)('refuses a teammate who is %s with %s', (reason, refusal) => {
    expect(transferRefusalOf(reason)).toBe(refusal);
  });
});

describe('with a party added to the call', () => {
  const teammate = { kind: 'teammate', userId: 'user-2' } as const;
  const number = { kind: 'number', phoneNumber: '+15555550103' } as const;
  const add = { id: 'add-1', addedBy: 'user-1' };
  const ringing = {
    ...add,
    party: teammate,
    stage: 'ringing',
    legUuid: 'CAleg2',
  } as const;
  const joined = {
    ...add,
    party: teammate,
    stage: 'joined',
    legUuid: 'CAleg2',
    joinedAt: '2026-09-08T12:01:00.000Z',
  } as const;
  const addedLeg = agentLeg({ participantId: 'user-2' });
  const addedRequest = { userId: 'user-2', legUuid: 'CAleg2' };

  describe('refuseAddParty', () => {
    test('allows the agent on a connected call to add a teammate or a number', () => {
      expect(
        refuseAddParty(connectedCall(), agentLeg(), request, teammate),
      ).toBeNull();
      expect(
        refuseAddParty(connectedCall(), agentLeg(), request, number),
      ).toBeNull();
    });

    test('refuses anybody but the agent talking on the call, and a call nobody answered', () => {
      expect(
        refuseAddParty(
          connectedCall({ addition: joined }),
          addedLeg,
          addedRequest,
          number,
        ),
      ).toBe('not-on-call');
      expect(
        refuseAddParty(
          connectedCall({ answered: false }),
          agentLeg(),
          request,
          number,
        ),
      ).toBe('not-connected');
    });

    test.each([
      ['a transfer rings', { ...transferring }, 'transfer-pending'],
      ['a party rings', { addition: ringing }, 'party-ringing'],
      [
        'a party is dialed',
        { addition: { ...add, party: number, stage: 'dialing' } },
        'party-ringing',
      ],
      ['a party is on the call', { addition: joined }, 'party-on-call'],
      ['the caller is on hold', { held: true }, 'call-on-hold'],
    ] as const)('refuses while %s', (_while, overrides, refusal) => {
      expect(
        refuseAddParty(connectedCall(overrides), agentLeg(), request, {
          kind: 'teammate',
          userId: 'user-3',
        }),
      ).toBe(refusal);
    });

    test('refuses the agent themselves and a teammate who joined the call', () => {
      expect(
        refuseAddParty(connectedCall(), agentLeg(), request, {
          kind: 'teammate',
          userId: 'user-1',
        }),
      ).toBe('add-to-self');
      expect(
        refuseAddParty(
          connectedCall({ agentLegs: { CAagent1: 'user-1', CAold: 'user-2' } }),
          agentLeg(),
          request,
          teammate,
        ),
      ).toBe('target-on-call');
    });

    test('does not count a call a teammate placed to answer as on the call before it joins', () => {
      expect(
        refuseAddParty(
          connectedCall({
            agentLegs: { CAagent1: 'user-1', CAlost: 'user-2' },
            pendingAgentLegUuids: ['CAlost'],
          }),
          agentLeg(),
          request,
          teammate,
        ),
      ).toBeNull();
    });

    test('refuses the number already on the call and the line it is on, on either direction', () => {
      const inbound = connectedCall();
      const outbound = connectedCall({
        direction: 'outbound',
        from: line,
        to: customer,
        callerLegUuid: undefined,
        externalLegUuid: 'CAexternal1',
      });
      for (const call of [inbound, outbound]) {
        expect(
          refuseAddParty(call, agentLeg(), request, {
            kind: 'number',
            phoneNumber: customer,
          }),
        ).toBe('number-on-call');
        expect(
          refuseAddParty(call, agentLeg(), request, {
            kind: 'number',
            phoneNumber: line,
          }),
        ).toBe('number-is-line');
      }
    });
  });

  describe('refuseRemoveParty', () => {
    test('allows the agent while a party rings or is on the call', () => {
      for (const addition of [ringing, joined]) {
        expect(
          refuseRemoveParty(connectedCall({ addition }), agentLeg(), request),
        ).toBeNull();
      }
    });

    test('refuses the added party, a call with nobody added and a call that is ending', () => {
      expect(
        refuseRemoveParty(
          connectedCall({ addition: joined }),
          addedLeg,
          addedRequest,
        ),
      ).toBe('not-on-call');
      expect(refuseRemoveParty(connectedCall(), agentLeg(), request)).toBe(
        'no-party',
      );
      expect(
        refuseRemoveParty(
          connectedCall({ addition: joined, ending: true }),
          agentLeg(),
          request,
        ),
      ).toBe('not-connected');
    });

    test('refuses a call the agent set aside for another', () => {
      expect(
        refuseRemoveParty(
          connectedCall({ addition: joined, hostAside: true }),
          agentLeg(),
          request,
        ),
      ).toBe('call-set-aside');
    });
  });

  test('a hold is refused while the party rings and allowed once they are on the call', () => {
    expect(
      refuseHold(connectedCall({ addition: ringing }), agentLeg(), request),
    ).toBe('party-ringing');
    expect(
      refuseHold(connectedCall({ addition: joined }), agentLeg(), request),
    ).toBeNull();
  });

  test('a hold is allowed with only the added party left on the call', () => {
    expect(
      refuseHold(
        connectedCall({ addition: joined, callerLegUuid: undefined }),
        agentLeg(),
        request,
      ),
    ).toBeNull();
  });

  test('a transfer is refused while the party rings or is on the call', () => {
    expect(
      refuseTransfer(
        connectedCall({ addition: ringing }),
        agentLeg(),
        request,
        'user-3',
      ),
    ).toBe('party-ringing');
    expect(
      refuseTransfer(
        connectedCall({ addition: joined }),
        agentLeg(),
        request,
        'user-3',
      ),
    ).toBe('party-on-call');
  });

  describe('planHangup and ownLegOf', () => {
    test('the added teammate’s leg is theirs at every stage', () => {
      expect(ownLegOf(connectedCall({ addition: ringing }), 'user-2')).toBe(
        'CAleg2',
      );
      expect(ownLegOf(connectedCall({ addition: joined }), 'user-2')).toBe(
        'CAleg2',
      );
    });

    test('a teammate still ringing declines; one on the call leaves alone; the agent ends it', () => {
      expect(
        planHangup(connectedCall({ addition: ringing }), addedRequest),
      ).toBe('decline-offer');
      expect(
        planHangup(connectedCall({ addition: joined }), addedRequest),
      ).toBe('release-leg');
      expect(planHangup(connectedCall({ addition: joined }), request)).toBe(
        'end-call',
      );
    });
  });

  test('holdableLegsOf is the other party and a party on the call, never one ringing', () => {
    expect(holdableLegsOf(connectedCall({ addition: ringing }))).toEqual([
      'CAcall1',
    ]);
    expect(holdableLegsOf(connectedCall({ addition: joined }))).toEqual([
      'CAcall1',
      'CAleg2',
    ]);
    expect(
      holdableLegsOf(
        connectedCall({ addition: joined, callerLegUuid: undefined }),
      ),
    ).toEqual(['CAleg2']);
  });

  test('addOfferOf shows the call in progress and who is adding the teammate, as the ring itself', () => {
    expect(addOfferOf(connectedCall(), 'user-1')).toEqual({
      conversationUuid: 'CAcall1',
      from: customer,
      to: line,
      callerId: customer,
      routingType: 'DEPARTMENT',
      departmentId: 'dept-1',
      departmentName: 'Support',
      addedBy: { userId: 'user-1' },
      metadata: { provider: 'twilio' },
    });
  });

  describe('callPartiesOf', () => {
    test('names the customer, the agent hosting the call and the party, ringing until they join', () => {
      expect(callPartiesOf(connectedCall({ addition: ringing }))).toEqual([
        { role: 'customer', phoneNumber: customer, status: 'on-call' },
        { role: 'host', userId: 'user-1', status: 'on-call' },
        { role: 'added-teammate', userId: 'user-2', status: 'ringing' },
      ]);
      expect(
        callPartiesOf(
          connectedCall({
            addition: { ...joined, party: number },
          }),
        ),
      ).toContainEqual({
        role: 'added-number',
        phoneNumber: '+15555550103',
        status: 'on-call',
      });
    });

    test('leaves out the customer once they have left', () => {
      expect(
        callPartiesOf(
          connectedCall({ addition: joined, callerLegUuid: undefined }),
        ),
      ).toEqual([
        { role: 'host', userId: 'user-1', status: 'on-call' },
        { role: 'added-teammate', userId: 'user-2', status: 'on-call' },
      ]);
    });
  });
});

describe('a transfer that asks the teammate first', () => {
  const asking = { ...transferring, transferAsksFirst: true, held: true };
  /** The teammate answered on CAleg2 and talks to user-1. */
  const talking = { ...asking, pendingAgentLegUuids: [] };
  const teammate = { userId: 'user-2', legUuid: 'CAleg2' };
  const teammateLeg = agentLeg({ participantId: 'user-2' });

  describe('askedLegOf', () => {
    test('is the teammate’s leg once they answered, and nothing while it rings', () => {
      expect(askedLegOf(connectedCall(talking))).toBe('CAleg2');
      expect(askedLegOf(connectedCall(asking))).toBeUndefined();
    });

    test('is nothing for a blind transfer, or once the teammate has the call', () => {
      expect(
        askedLegOf(
          connectedCall({ ...transferring, pendingAgentLegUuids: [] }),
        ),
      ).toBeUndefined();
      expect(
        askedLegOf(
          connectedCall({
            ...talking,
            agentLegUuid: 'CAleg2',
            activeAgentUserId: 'user-2',
          }),
        ),
      ).toBeUndefined();
    });
  });

  describe('refuseTransferCompletion', () => {
    test('allows the agent who asked, once the teammate answered', () => {
      expect(
        refuseTransferCompletion(connectedCall(talking), agentLeg(), request),
      ).toBeNull();
    });

    test('refuses while the teammate rings, and for a blind transfer', () => {
      for (const state of [asking, transferring]) {
        expect(
          refuseTransferCompletion(connectedCall(state), agentLeg(), request),
        ).toBe('transfer-ringing');
      }
    });

    test('refuses when nothing is pending, or somebody else started it', () => {
      expect(
        refuseTransferCompletion(connectedCall(), agentLeg(), request),
      ).toBe('no-transfer-pending');
      expect(
        refuseTransferCompletion(
          connectedCall({ ...talking, transferInitiatedBy: 'user-3' }),
          agentLeg(),
          request,
        ),
      ).toBe('no-transfer-pending');
    });

    test('refuses the teammate', () => {
      expect(
        refuseTransferCompletion(connectedCall(talking), teammateLeg, teammate),
      ).toBe('not-on-call');
    });
  });

  describe('planHangup', () => {
    test('the teammate who answered takes only their own leg off', () => {
      expect(planHangup(connectedCall(talking), teammate)).toBe('release-leg');
    });

    test('the teammate still ringing declines, as on a blind transfer', () => {
      expect(planHangup(connectedCall(asking), teammate)).toBe('decline-offer');
    });

    test('the agent who asked takes only their own leg off', () => {
      for (const state of [asking, talking]) {
        expect(planHangup(connectedCall(state), request)).toBe('release-leg');
      }
    });
  });

  describe('transferOfferOf', () => {
    test('says the teammate is being asked, and by whom; the caller is still the caller', () => {
      expect(transferOfferOf(connectedCall(asking), 'user-1')).toMatchObject({
        from: customer,
        callerId: customer,
        transferredBy: { userId: 'user-1', askFirst: true },
      });
    });
  });

  describe('rosterOf', () => {
    test('names the agent as host, with the ask and the hold beside the parties', () => {
      expect(rosterOf(connectedCall({ ...talking, version: 7 }))).toEqual({
        conversationUuid: 'CAcall1',
        revision: 7,
        parties: [
          { role: 'customer', phoneNumber: customer, status: 'on-call' },
          { role: 'host', userId: 'user-1', status: 'on-call' },
        ],
        held: true,
        ask: { askedBy: 'user-1', userId: 'user-2', status: 'on-call' },
      });
      expect(rosterOf(connectedCall(asking)).ask).toEqual({
        askedBy: 'user-1',
        userId: 'user-2',
        status: 'ringing',
      });
    });

    test('has no ask for a blind transfer, and no hold for a call nobody is holding', () => {
      const roster = rosterOf(connectedCall(), 'declined');

      expect(roster).toEqual({
        conversationUuid: 'CAcall1',
        revision: 1,
        parties: [
          { role: 'customer', phoneNumber: customer, status: 'on-call' },
          { role: 'host', userId: 'user-1', status: 'on-call' },
        ],
        reason: 'declined',
      });
      expect('held' in roster).toBe(false);
      expect('ask' in rosterOf(connectedCall(transferring))).toBe(false);
    });
  });

  describe('readRoster', () => {
    test('the agent and the teammate they talk to read the call’s roster', () => {
      const state = connectedCall(talking);

      for (const [leg, who] of [
        [agentLeg(), request],
        [teammateLeg, teammate],
      ] as const) {
        expect(readRoster(state, leg, who)).toEqual({
          ok: true,
          roster: rosterOf(state),
        });
      }
    });

    test('a teammate still ringing, one naming somebody else’s leg, and anybody else are refused', () => {
      const refused = { ok: false, refusal: 'not-on-call' };

      expect(readRoster(connectedCall(asking), teammateLeg, teammate)).toEqual(
        refused,
      );
      expect(
        readRoster(connectedCall(talking), agentLeg(), {
          userId: 'user-2',
          legUuid: 'CAagent1',
        }),
      ).toEqual(refused);
      expect(
        readRoster(
          connectedCall(talking),
          agentLeg({ participantId: 'user-3' }),
          { userId: 'user-3', legUuid: 'CAleg3' },
        ),
      ).toEqual(refused);
    });

    test('a teammate added to the call reads it once they joined', () => {
      const added = {
        id: 'add-1',
        party: { kind: 'teammate', userId: 'user-2' },
        addedBy: 'user-1',
      } as const;
      const joined = connectedCall({
        addition: {
          ...added,
          stage: 'joined',
          legUuid: 'CAleg2',
          joinedAt: '2026-09-08T12:01:00.000Z',
        },
      });
      const ringing = connectedCall({
        addition: { ...added, stage: 'ringing', legUuid: 'CAleg2' },
      });

      expect(readRoster(joined, teammateLeg, teammate)).toMatchObject({
        ok: true,
      });
      expect(readRoster(ringing, teammateLeg, teammate)).toEqual({
        ok: false,
        refusal: 'not-on-call',
      });
    });
  });
});

describe('settleHold', () => {
  const error = new Error('Twilio is unavailable');

  test('a hold that reached everybody is a hold', () => {
    expect(
      settleHold(true, [
        { legUuid: 'CAcall1', answer: 'held' },
        { legUuid: 'CAleg2', answer: 'held' },
      ]),
    ).toEqual({ kind: 'settled', held: true, undoLegUuids: [] });
  });

  test('a hold that reached only some is undone for them and fails', () => {
    expect(
      settleHold(true, [
        { legUuid: 'CAcall1', answer: 'held' },
        { legUuid: 'CAleg2', answer: 'failed', error },
      ]),
    ).toEqual({ kind: 'failed', error, undoLegUuids: ['CAcall1'] });
  });

  test('a hold Twilio answered as no hold for one leg is undone for the other', () => {
    expect(
      settleHold(true, [
        { legUuid: 'CAcall1', answer: 'held' },
        { legUuid: 'CAleg2', answer: 'resumed' },
      ]),
    ).toEqual({ kind: 'settled', held: false, undoLegUuids: ['CAcall1'] });
  });

  test('a resume that brought anybody back is a resume', () => {
    expect(
      settleHold(false, [
        { legUuid: 'CAcall1', answer: 'resumed' },
        { legUuid: 'CAleg2', answer: 'failed', error },
      ]),
    ).toEqual({ kind: 'settled', held: false, undoLegUuids: [] });
  });

  test('a resume that brought nobody back fails', () => {
    expect(
      settleHold(false, [{ legUuid: 'CAcall1', answer: 'failed', error }]),
    ).toEqual({ kind: 'failed', error, undoLegUuids: [] });
  });

  test('a leg Twilio no longer has is left out, and nobody left means the call is gone', () => {
    expect(
      settleHold(true, [
        { legUuid: 'CAcall1', answer: 'gone' },
        { legUuid: 'CAleg2', answer: 'held' },
      ]),
    ).toEqual({ kind: 'settled', held: true, undoLegUuids: [] });
    expect(settleHold(true, [{ legUuid: 'CAcall1', answer: 'gone' }])).toEqual({
      kind: 'gone',
    });
  });
});

describe('REFUSAL_MESSAGES', () => {
  test('has a sentence for every refusal the contract names', () => {
    expect(Object.keys(REFUSAL_MESSAGES).sort()).toEqual(
      [...CallControlRefusalSchema.options].sort(),
    );
  });
});
