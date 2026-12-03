import { describe, expect, test } from 'vitest';
import {
  type CallState,
  conversationNameFor,
  type LegMetadata,
} from './call-state.js';
import {
  callsUserIsOn,
  markAside,
  maySetAside,
  planAnswerBeside,
  planResume,
  refuseResume,
  waitingBehindFor,
} from './call-waiting.js';

/** An inbound call user-1 answered on CAleg1; the caller is on the call's own sid. */
function talking(
  conversationUuid = 'CAcall1',
  overrides: Partial<CallState> = {},
): CallState {
  const agentLegUuid = `${conversationUuid}-agent`;
  return {
    version: 3,
    conversationUuid,
    conversationName: conversationNameFor(conversationUuid),
    direction: 'inbound',
    routingType: 'DEPARTMENT',
    from: '+15555550101',
    to: '+15555550102',
    callerLegUuid: conversationUuid,
    activeAgentUserId: 'user-1',
    agentLegUuid,
    agentLegs: { [agentLegUuid]: 'user-1' },
    pendingAgentLegUuids: [],
    answered: true,
    voicemail: false,
    ending: false,
    createdAt: '2026-09-08T12:00:00.000Z',
    ...overrides,
  };
}

/** An inbound call still ringing these users, with nobody on it yet. */
function ringing(conversationUuid: string, userIds: string[]): CallState {
  return {
    ...talking(conversationUuid),
    activeAgentUserId: undefined,
    agentLegUuid: undefined,
    agentLegs: {},
    answered: false,
    rings: Object.fromEntries(
      userIds.map((userId) => [userId, { until: '2026-09-08T12:01:00.000Z' }]),
    ),
  };
}

const agentLeg = (conversationUuid = 'CAcall1'): LegMetadata => ({
  conversationUuid,
  participantType: 'agent',
  participantId: 'user-1',
});

describe('maySetAside', () => {
  test('the agent talking on a connected call may set it aside', () => {
    expect(maySetAside(talking(), 'user-1')).toBe(true);
  });

  test('so may they a call they already set aside', () => {
    expect(
      maySetAside(
        talking('CAcall1', { held: true, hostAside: true }),
        'user-1',
      ),
    ).toBe(true);
  });

  test('somebody who is not talking on the call may not', () => {
    expect(maySetAside(talking(), 'user-2')).toBe(false);
    expect(
      maySetAside(talking('CAcall1', { agentLegUuid: undefined }), 'user-1'),
    ).toBe(false);
  });

  test.each([
    ['not answered', { answered: false }],
    ['ending', { ending: true }],
    ['in voicemail', { voicemail: true }],
    ['with nobody to hold', { callerLegUuid: undefined }],
    ['while a transfer rings', { pendingTransferToUserId: 'user-2' }],
    ['once handed over', { transferOriginLegUuid: 'CAcall1-agent' }],
  ] satisfies Array<[string, Partial<CallState>]>)(
    'a call %s may not be set aside',
    (_case, overrides) => {
      expect(maySetAside(talking('CAcall1', overrides), 'user-1')).toBe(false);
    },
  );

  test('a call adding somebody may not be set aside until they are on it', () => {
    const adding = talking('CAcall1', {
      addition: {
        id: 'add-1',
        addedBy: 'user-1',
        party: { kind: 'teammate', userId: 'user-2' },
        stage: 'ringing',
      },
    });
    const added = talking('CAcall1', {
      addition: {
        id: 'add-1',
        addedBy: 'user-1',
        party: { kind: 'teammate', userId: 'user-2' },
        stage: 'joined',
        legUuid: 'CAadded',
        joinedAt: '2026-09-08T12:00:30.000Z',
      },
    });

    expect(maySetAside(adding, 'user-1')).toBe(false);
    expect(maySetAside(added, 'user-1')).toBe(true);
  });
});

describe('waitingBehindFor', () => {
  test('names, for each user on one call they could set aside, that call', () => {
    const waiting = waitingBehindFor(
      ['user-1', 'user-2', 'user-3'],
      [
        talking('CAcall1'),
        talking('CAcall2', {
          activeAgentUserId: 'user-2',
          agentLegs: { 'CAcall2-agent': 'user-2' },
        }),
        ringing('CAnew', ['user-3']),
      ],
      'CAnew',
    );

    expect(waiting).toEqual(
      new Map([
        ['user-1', 'CAcall1'],
        ['user-2', 'CAcall2'],
      ]),
    );
  });

  test('leaves out a user on two calls', () => {
    expect(
      waitingBehindFor(
        ['user-1'],
        [
          talking('CAcall1', { hostAside: true, held: true }),
          talking('CAcall2'),
        ],
        'CAnew',
      ).size,
    ).toBe(0);
  });

  test('leaves out a user whose one call they cannot set aside', () => {
    expect(
      waitingBehindFor(
        ['user-1'],
        [talking('CAcall1', { pendingTransferToUserId: 'user-2' })],
        'CAnew',
      ).size,
    ).toBe(0);
  });

  test('leaves out a user another call is ringing', () => {
    expect(
      waitingBehindFor(['user-1'], [ringing('CAother', ['user-1'])], 'CAnew')
        .size,
    ).toBe(0);
  });

  test('may name a call the user already set aside', () => {
    expect(
      waitingBehindFor(
        ['user-1'],
        [talking('CAcall1', { hostAside: true, held: true })],
        'CAnew',
      ),
    ).toEqual(new Map([['user-1', 'CAcall1']]));
  });
});

describe('callsUserIsOn', () => {
  test('counts the calls the user talks on or has joined, not those ringing them or ending', () => {
    const joinedAsAdded = talking('CAadded', {
      activeAgentUserId: 'user-2',
      agentLegUuid: 'CAadded-agent',
      agentLegs: { 'CAadded-agent': 'user-2' },
      addition: {
        id: 'add-1',
        addedBy: 'user-2',
        party: { kind: 'teammate', userId: 'user-1' },
        stage: 'joined',
        legUuid: 'CAadded-teammate',
        joinedAt: '2026-09-08T12:00:30.000Z',
      },
    });

    const calls = callsUserIsOn(
      'user-1',
      [
        talking('CAcall1'),
        joinedAsAdded,
        ringing('CAringing', ['user-1']),
        talking('CAending', { ending: true }),
        talking('CAnew'),
      ],
      'CAnew',
    );

    expect(calls.map((call) => call.conversationUuid)).toEqual([
      'CAcall1',
      'CAadded',
    ]);
  });
});

describe('planAnswerBeside', () => {
  test('on no other call, the answer is a plain one', () => {
    expect(planAnswerBeside('user-1', [], undefined)).toEqual({
      kind: 'alone',
    });
  });

  test('sets aside the one call the window names by its own leg', () => {
    const call = talking();

    expect(planAnswerBeside('user-1', [call], 'CAcall1-agent')).toEqual({
      kind: 'set-aside',
      call,
      already: false,
    });
  });

  test('a call already set aside is only named', () => {
    const call = talking('CAcall1', { hostAside: true, held: true });

    expect(planAnswerBeside('user-1', [call], 'CAcall1-agent')).toEqual({
      kind: 'set-aside',
      call,
      already: true,
    });
  });

  test('refuses a window that does not name the call, so both stay in one window', () => {
    expect(planAnswerBeside('user-1', [talking()], undefined)).toEqual({
      kind: 'refuse',
      reason: 'on-call-elsewhere',
    });
    expect(planAnswerBeside('user-1', [talking()], 'CAsomething')).toEqual({
      kind: 'refuse',
      reason: 'on-call-elsewhere',
    });
  });

  test('refuses while the other call cannot be set aside', () => {
    expect(
      planAnswerBeside(
        'user-1',
        [talking('CAcall1', { pendingTransferToUserId: 'user-2' })],
        'CAcall1-agent',
      ),
    ).toEqual({ kind: 'refuse', reason: 'cannot-hold' });
  });

  test('never takes a third call', () => {
    expect(
      planAnswerBeside(
        'user-1',
        [talking('CAcall1', { hostAside: true }), talking('CAcall2')],
        'CAcall2-agent',
      ),
    ).toEqual({ kind: 'refuse', reason: 'two-calls' });
  });
});

describe('planResume', () => {
  test('sets aside the call the agent talks on, which the window names', () => {
    const active = talking('CAcall2');

    expect(planResume('user-1', [active], 'CAcall2-agent')).toEqual({
      kind: 'set-aside',
      call: active,
      already: false,
    });
  });

  test('with no other call, or the other set aside too, only brings the call back', () => {
    expect(planResume('user-1', [], undefined)).toEqual({ kind: 'alone' });
    expect(
      planResume(
        'user-1',
        [talking('CAcall2', { hostAside: true, held: true })],
        undefined,
      ),
    ).toEqual({ kind: 'alone' });
  });

  test('refuses when the call the agent talks on is not named', () => {
    expect(planResume('user-1', [talking('CAcall2')], undefined)).toEqual({
      kind: 'refuse',
      reason: 'on-call-elsewhere',
    });
  });
});

describe('refuseResume', () => {
  const request = { userId: 'user-1', legUuid: 'CAcall1-agent' };

  test('lets the agent bring back a call they set aside', () => {
    expect(
      refuseResume(
        talking('CAcall1', { hostAside: true, held: true }),
        agentLeg(),
        request,
      ),
    ).toBeNull();
  });

  test('refuses a call that is not set aside', () => {
    expect(
      refuseResume(talking('CAcall1', { held: true }), agentLeg(), request),
    ).toBe('not-set-aside');
  });

  test('refuses anybody but the agent on the call, through their own leg', () => {
    const aside = talking('CAcall1', { hostAside: true, held: true });

    expect(
      refuseResume(aside, agentLeg(), {
        userId: 'user-2',
        legUuid: 'CAcall1-agent',
      }),
    ).toBe('not-on-call');
    expect(
      refuseResume(aside, agentLeg(), { userId: 'user-1', legUuid: 'CAother' }),
    ).toBe('not-on-call');
  });

  test('refuses a call that is ending', () => {
    expect(
      refuseResume(
        talking('CAcall1', { hostAside: true, ending: true }),
        agentLeg(),
        request,
      ),
    ).toBe('not-connected');
  });
});

describe('markAside', () => {
  test('marks a call the agent may set aside, and clears it again', () => {
    const draft = talking('CAcall1', { held: true });

    expect(markAside(draft, 'user-1', true)).toBe(true);
    expect(draft.hostAside).toBe(true);
    expect(markAside(draft, 'user-1', false)).toBe(true);
    expect(draft.hostAside).toBeUndefined();
  });

  test('does not mark a call a transfer reached first', () => {
    const draft = talking('CAcall1', { pendingTransferToUserId: 'user-2' });

    expect(markAside(draft, 'user-1', true)).toBe(false);
    expect(draft.hostAside).toBeUndefined();
  });

  test('only the agent still on the call brings it back', () => {
    const draft = talking('CAcall1', { hostAside: true, held: true });

    expect(markAside(draft, 'user-2', false)).toBe(false);
    expect(draft.hostAside).toBe(true);
  });
});
