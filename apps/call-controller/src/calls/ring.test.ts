import { ANSWER_GRANT } from '@repo/events';
import { describe, expect, test } from 'vitest';
import type { CallState } from './call-state.js';
import {
  ANSWER_HOLD_MS,
  type AnswerGrant,
  admitAnswer,
  admitAnswerLeg,
  afterRingsEnded,
  answerRefusalMessage,
  answerTeammateRing,
  decideAnswer,
  endRings,
  isRingable,
  parseStoredAnswerGrant,
  recordRings,
  ringingUsersOf,
  ringPurposeOf,
  ringsDue,
  ringsUser,
  ringsWithdrawn,
  ringTimeLeft,
  settleRingsOnAnswer,
  waitingSoundOf,
} from './ring.js';

const start = new Date('2026-09-08T12:00:00.000Z');
const secondsIn = (seconds: number) =>
  new Date(start.getTime() + seconds * 1000);

/** An inbound call to a shared line that rings nobody yet. */
function buildState(overrides: Partial<CallState> = {}): CallState {
  return {
    version: 1,
    conversationUuid: 'CAcall1',
    conversationName: 'call-CAcall1',
    direction: 'inbound',
    routingType: 'DEPARTMENT',
    from: '+15555550101',
    to: '+15555550102',
    callerLegUuid: 'CAcall1',
    agentLegs: {},
    pendingAgentLegUuids: [],
    answered: false,
    voicemail: false,
    ending: false,
    createdAt: start.toISOString(),
    ...overrides,
  };
}

/** The call user-1 answered and is talking on, on CAagent1. */
function answeredState(overrides: Partial<CallState> = {}): CallState {
  return buildState({
    answered: true,
    agentLegUuid: 'CAagent1',
    activeAgentUserId: 'user-1',
    agentLegs: { CAagent1: 'user-1' },
    ...overrides,
  });
}

/**
 * The answered call with user-1 handing it to user-2, whose ring the write
 * that took the transfer recorded for thirty seconds from the start.
 */
function transferRingingState(overrides: Partial<CallState> = {}): CallState {
  const state = answeredState({
    held: true,
    pendingTransferToUserId: 'user-2',
    transferInitiatedBy: 'user-1',
    transferOriginLegUuid: 'CAagent1',
    ...overrides,
  });
  recordRings(state, ['user-2'], 30, start);
  return state;
}

/**
 * The answered call with user-1 adding user-2, whose ring the write that
 * took the add recorded for thirty seconds from the start.
 */
function addRingingState(): CallState {
  const state = answeredState({
    addition: {
      id: 'add-1',
      party: { kind: 'teammate', userId: 'user-2' },
      addedBy: 'user-1',
      stage: 'ringing',
    },
  });
  recordRings(state, ['user-2'], 30, start);
  return state;
}

/** The call ringing user-1 and user-2 for thirty seconds from the start. */
function ringingState(overrides: Partial<CallState> = {}): CallState {
  const state = buildState(overrides);
  recordRings(state, ['user-1', 'user-2'], 30, start);
  return state;
}

describe('recordRings', () => {
  test('gives every user a ring that runs out when the ring time is up', () => {
    const state = ringingState();

    expect(state.rings).toEqual({
      'user-1': { until: secondsIn(30).toISOString() },
      'user-2': { until: secondsIn(30).toISOString() },
    });
    expect(ringingUsersOf(state)).toEqual(['user-1', 'user-2']);
    expect(ringTimeLeft(state, 'user-1', secondsIn(10))).toBe(20_000);
    expect(ringTimeLeft(state, 'user-3', secondsIn(10))).toBeUndefined();
  });

  test('adds to the rings already going and leaves their deadlines alone', () => {
    const state = ringingState();

    recordRings(state, ['user-3'], 20, secondsIn(5));

    expect(state.rings).toEqual({
      'user-1': { until: secondsIn(30).toISOString() },
      'user-2': { until: secondsIn(30).toISOString() },
      'user-3': { until: secondsIn(25).toISOString() },
    });
  });
});

describe('isRingable', () => {
  test.each([
    [{}, true],
    [{ answered: true }, false],
    [{ voicemail: true }, false],
    [{ ending: true }, false],
  ] satisfies [Partial<CallState>, boolean][])(
    'a call that is %o can be rung and answered: %s',
    (overrides, expected) => {
      expect(isRingable(buildState(overrides))).toBe(expected);
    },
  );
});

describe('decideAnswer', () => {
  test('the first to press is granted the call, which is kept for them', () => {
    const state = ringingState();

    const decision = decideAnswer(state, 'user-1', secondsIn(10));

    const until = new Date(
      secondsIn(10).getTime() + ANSWER_HOLD_MS,
    ).toISOString();
    expect(decision).toEqual({ outcome: 'granted', until });
    expect(state.answering).toEqual({ userId: 'user-1', until });
    // Nobody's ring changes: the others still see the call.
    expect(ringingUsersOf(state)).toEqual(['user-1', 'user-2']);
    expect(state.rings?.['user-1']).toEqual({
      until: secondsIn(30).toISOString(),
    });
  });

  test('whoever presses while the call is kept is told who is answering', () => {
    const state = ringingState();
    decideAnswer(state, 'user-1', secondsIn(10));

    expect(decideAnswer(state, 'user-2', secondsIn(12))).toEqual({
      outcome: 'being-answered',
      answeringUserId: 'user-1',
    });
    expect(state.answering?.userId).toBe('user-1');
  });

  test('the same user pressing again, in another window, is told it is themselves', () => {
    const state = ringingState();
    decideAnswer(state, 'user-1', secondsIn(10));

    expect(decideAnswer(state, 'user-1', secondsIn(11))).toEqual({
      outcome: 'being-answered',
      answeringUserId: 'user-1',
    });
  });

  test('once the call is no longer kept, the next to press is granted it', () => {
    const state = ringingState();
    decideAnswer(state, 'user-1', secondsIn(10));
    const lapsed = new Date(secondsIn(10).getTime() + ANSWER_HOLD_MS);

    const decision = decideAnswer(state, 'user-2', lapsed);

    expect(decision.outcome).toBe('granted');
    expect(state.answering?.userId).toBe('user-2');
  });

  test('an answer pressed as the ring runs out keeps the ring going while the call is kept', () => {
    const state = ringingState();

    const decision = decideAnswer(state, 'user-1', secondsIn(29));

    const until = new Date(
      secondsIn(29).getTime() + ANSWER_HOLD_MS,
    ).toISOString();
    expect(decision).toEqual({ outcome: 'granted', until });
    expect(state.rings?.['user-1']).toEqual({ until });
    // Only theirs: the others' time is up when it was going to be.
    expect(state.rings?.['user-2']).toEqual({
      until: secondsIn(30).toISOString(),
    });
    expect(ringsDue(state, secondsIn(31))).toEqual(['user-2']);
  });

  test('a user the call is not ringing gets nothing, and changes nothing', () => {
    const state = ringingState();

    expect(decideAnswer(state, 'user-3', secondsIn(10))).toEqual({
      outcome: 'gone',
    });
    expect(state.answering).toBeUndefined();
  });

  test.each([
    [{ answered: true }],
    [{ voicemail: true }],
    [{ ending: true }],
  ] satisfies [Partial<CallState>][])(
    'a call that is %o is gone for whoever presses',
    (overrides) => {
      const state = ringingState(overrides);

      expect(decideAnswer(state, 'user-1', secondsIn(10))).toEqual({
        outcome: 'gone',
      });
      expect(state.answering).toBeUndefined();
    },
  );
});

describe('ringsDue', () => {
  test('nobody before the deadline, everybody at it', () => {
    const state = ringingState();

    expect(ringsDue(state, secondsIn(29))).toEqual([]);
    expect(ringsDue(state, secondsIn(30))).toEqual(['user-1', 'user-2']);
  });

  test('nobody on a call that rings nobody', () => {
    expect(ringsDue(buildState(), secondsIn(60))).toEqual([]);
  });
});

describe('endRings', () => {
  test('ends the rings named and leaves the others', () => {
    const state = ringingState();

    expect(endRings(state, ['user-2'])).toEqual({ hangUpLegUuids: [] });

    expect(ringingUsersOf(state)).toEqual(['user-1']);
  });

  test('leaves no empty record behind when the last ring ends', () => {
    const state = ringingState();

    endRings(state, ['user-1', 'user-2']);

    expect(state.rings).toBeUndefined();
  });

  test('stops keeping the call for a user whose ring ended, and forgets the call their softphone placed', () => {
    const state = ringingState();
    decideAnswer(state, 'user-1', secondsIn(10));
    admitAnswerLeg(state, 'user-1', 'CAanswer1');

    expect(endRings(state, ['user-1'])).toEqual({
      hangUpLegUuids: ['CAanswer1'],
    });

    expect(state.answering).toBeUndefined();
    expect(state.agentLegs).toEqual({});
    expect(state.pendingAgentLegUuids).toEqual([]);
  });

  test('keeps the call for the user answering when somebody else’s ring ends', () => {
    const state = ringingState();
    decideAnswer(state, 'user-1', secondsIn(10));
    admitAnswerLeg(state, 'user-1', 'CAanswer1');

    expect(endRings(state, ['user-2'])).toEqual({ hangUpLegUuids: [] });

    expect(state.answering?.userId).toBe('user-1');
    expect(state.agentLegs).toEqual({ CAanswer1: 'user-1' });
    expect(state.pendingAgentLegUuids).toEqual(['CAanswer1']);
  });

  test('changes nothing for a user with no ring', () => {
    const state = ringingState();
    const before = structuredClone(state);

    expect(endRings(state, ['user-3'])).toEqual({ hangUpLegUuids: [] });

    expect(state).toEqual(before);
  });

  test('leaves a leg that is not a ring’s alone: the teammate a transfer rings', () => {
    const state = buildState({
      answered: true,
      agentLegUuid: 'CAleg1',
      activeAgentUserId: 'user-1',
      agentLegs: { CAleg1: 'user-1', CAleg2: 'user-2' },
      pendingAgentLegUuids: ['CAleg2'],
    });

    expect(endRings(state, ['user-2'])).toEqual({ hangUpLegUuids: [] });

    expect(state.agentLegs).toEqual({ CAleg1: 'user-1', CAleg2: 'user-2' });
  });
});

describe('afterRingsEnded', () => {
  test('nothing follows while somebody still rings', () => {
    const state = ringingState();
    endRings(state, ['user-2']);

    expect(afterRingsEnded(state)).toEqual({ next: 'none' });
  });

  test('a ring of everyone that nobody answered goes to voicemail', () => {
    const state = ringingState();
    endRings(state, ['user-1', 'user-2']);

    expect(afterRingsEnded(state)).toEqual({
      next: 'voicemail',
      reason: 'routing-timeout',
    });
  });

  test.each(['FIXED_ORDER', 'ROUND_ROBIN', 'LONGEST_IDLE'] as const)(
    'a ring one at a time (%s) moves its place in the order on, in the same change',
    (ringStrategy) => {
      const state = buildState({
        ringStrategy,
        routingQueue: ['user-1', 'user-2'],
        currentQueueIndex: 0,
      });
      recordRings(state, ['user-1'], 30, start);
      endRings(state, ['user-1']);

      expect(afterRingsEnded(state)).toEqual({ next: 'ring-next' });
      expect(state.currentQueueIndex).toBe(1);
    },
  );

  test('the first ring is over once nobody is left ringing, and not before', () => {
    const state = ringingState({ ringStrategy: 'SIMULTANEOUS' });
    endRings(state, ['user-1']);
    afterRingsEnded(state);
    expect(state.firstRingEnded).toBeUndefined();

    endRings(state, ['user-2']);
    afterRingsEnded(state);
    expect(state.firstRingEnded).toBe(true);
  });

  test.each([
    [{ answered: true }],
    [{ voicemail: true }],
    [{ ending: true }],
  ] satisfies [Partial<CallState>][])(
    'nothing follows on a call that is %o',
    (overrides) => {
      const state = buildState({
        ...overrides,
        ringStrategy: 'FIXED_ORDER',
        currentQueueIndex: 0,
      });

      expect(afterRingsEnded(state)).toEqual({ next: 'none' });
      expect(state.currentQueueIndex).toBe(0);
    },
  );
});

describe('waitingSoundOf', () => {
  test('a caller hears ringing while the first ring is on, and before it is recorded', () => {
    expect(waitingSoundOf(buildState({ ringStrategy: 'SIMULTANEOUS' }))).toBe(
      'ringing',
    );
    expect(waitingSoundOf(ringingState({ ringStrategy: 'FIXED_ORDER' }))).toBe(
      'ringing',
    );
  });

  test('a caller hears ringing while somebody is answering the first ring', () => {
    const state = ringingState({ ringStrategy: 'SIMULTANEOUS' });
    decideAnswer(state, 'user-1', start);

    expect(waitingSoundOf(state)).toBe('ringing');
  });

  test('a caller hears the hold music once the first ring ended and the call moved on', () => {
    const state = buildState({
      ringStrategy: 'ROUND_ROBIN',
      routingQueue: ['user-1', 'user-2'],
      currentQueueIndex: 0,
    });
    recordRings(state, ['user-1'], 30, start);
    endRings(state, ['user-1']);
    afterRingsEnded(state);
    recordRings(state, ['user-2'], 30, secondsIn(30));

    expect(waitingSoundOf(state)).toBe('music');
  });

  test.each([
    ['answered', answeredState({ ringStrategy: 'SIMULTANEOUS' })],
    [
      'in voicemail',
      buildState({ ringStrategy: 'SIMULTANEOUS', voicemail: true }),
    ],
    ['ending', buildState({ ringStrategy: 'SIMULTANEOUS', ending: true })],
    ['one that never rang anybody', buildState()],
    [
      'placed by an agent',
      buildState({ direction: 'outbound', ringStrategy: 'SIMULTANEOUS' }),
    ],
    ['gone', null],
  ] satisfies [string, CallState | null][])(
    'a call that is %s is no longer waiting for an agent: the hold music',
    (_call, state) => {
      expect(waitingSoundOf(state)).toBe('music');
    },
  );
});

describe('ringsWithdrawn', () => {
  test('names the users a change stopped ringing', () => {
    const before = ringingState();
    const changed = structuredClone(before);
    endRings(changed, ['user-2']);

    expect(ringsWithdrawn(before, changed)).toEqual(['user-2']);
  });

  test('names everybody when the change ended the call', () => {
    expect(ringsWithdrawn(ringingState(), null)).toEqual(['user-1', 'user-2']);
  });

  test('names nobody when the rings are the same, or new', () => {
    const before = buildState();

    expect(ringsWithdrawn(before, ringingState())).toEqual([]);
    expect(ringsWithdrawn(ringingState(), ringingState())).toEqual([]);
  });
});

describe('admitAnswer', () => {
  const grant: AnswerGrant = {
    conversationUuid: 'CAcall1',
    userId: 'user-1',
    createdAt: start.toISOString(),
  };

  test('lets the softphone of the user the grant names join', () => {
    expect(admitAnswer(grant, 'client:user-1', secondsIn(2))).toEqual({
      action: 'join',
      grant,
    });
  });

  test('refuses a call with no grant behind its token', () => {
    expect(admitAnswer(null, 'client:user-1', secondsIn(2))).toEqual({
      action: 'refuse',
      reason: 'no-grant',
    });
  });

  test('refuses a grant older than it lasts, whatever the store says', () => {
    expect(
      admitAnswer(grant, 'client:user-1', secondsIn(ANSWER_GRANT.TTL_SECONDS)),
    ).toEqual({ action: 'refuse', reason: 'grant-expired' });
  });

  test.each([['client:user-2'], ['+15555550101'], [undefined]])(
    'refuses a call from %s on a grant that is user-1’s',
    (from) => {
      expect(admitAnswer(grant, from, secondsIn(2))).toEqual({
        action: 'refuse',
        reason: 'wrong-caller',
      });
    },
  );

  test('every refusal has something to say to the agent', () => {
    for (const reason of [
      'no-grant',
      'grant-expired',
      'wrong-caller',
      'no-longer-ringing',
    ] as const) {
      expect(answerRefusalMessage(reason)).toMatch(/\.$/);
    }
  });
});

describe('parseStoredAnswerGrant', () => {
  test('reads back what was stored', () => {
    const grant = {
      conversationUuid: 'CAcall1',
      userId: 'user-1',
      createdAt: start.toISOString(),
    };

    expect(parseStoredAnswerGrant(grant)).toEqual(grant);
  });

  test.each([
    [null],
    ['a string'],
    [{ userId: 'user-1', createdAt: start.toISOString() }],
    [
      {
        conversationUuid: 'CAcall1',
        userId: '',
        createdAt: start.toISOString(),
      },
    ],
    [{ conversationUuid: 'CAcall1', userId: 'user-1', createdAt: 'yesterday' }],
  ])('reads %o as no grant', (value) => {
    expect(parseStoredAnswerGrant(value)).toBeNull();
  });
});

describe('admitAnswerLeg', () => {
  test('records the softphone’s call as a leg on its way, and keeps the ring', () => {
    const state = ringingState();

    expect(admitAnswerLeg(state, 'user-1', 'CAanswer1')).toBe(true);

    expect(state.agentLegs).toEqual({ CAanswer1: 'user-1' });
    expect(state.pendingAgentLegUuids).toEqual(['CAanswer1']);
    expect(ringingUsersOf(state)).toEqual(['user-1', 'user-2']);
    expect(state.answered).toBe(false);
  });

  test('records a leg asked about twice once', () => {
    const state = ringingState();

    admitAnswerLeg(state, 'user-1', 'CAanswer1');
    admitAnswerLeg(state, 'user-1', 'CAanswer1');

    expect(state.pendingAgentLegUuids).toEqual(['CAanswer1']);
  });

  test('turns away a user the call no longer rings', () => {
    const state = ringingState();
    endRings(state, ['user-1']);

    expect(admitAnswerLeg(state, 'user-1', 'CAanswer1')).toBe(false);

    expect(state.agentLegs).toEqual({});
    expect(state.pendingAgentLegUuids).toEqual([]);
  });

  test.each([
    [{ answered: true }],
    [{ voicemail: true }],
    [{ ending: true }],
  ] satisfies [Partial<CallState>][])(
    'turns a leg away from a call that is %o',
    (overrides) => {
      const state = ringingState(overrides);

      expect(admitAnswerLeg(state, 'user-1', 'CAanswer1')).toBe(false);
      expect(state.agentLegs).toEqual({});
    },
  );
});

describe('settleRingsOnAnswer', () => {
  test('the call rings nobody and is kept for nobody once somebody answered', () => {
    const state = ringingState();
    decideAnswer(state, 'user-1', secondsIn(10));
    admitAnswerLeg(state, 'user-1', 'CAanswer1');

    expect(settleRingsOnAnswer(state, 'CAanswer1')).toEqual({
      losingLegUuids: [],
    });

    expect(state.rings).toBeUndefined();
    expect(state.answering).toBeUndefined();
    expect(state.agentLegs).toEqual({ CAanswer1: 'user-1' });
  });

  test('the calls other softphones placed to answer lost, and are forgotten', () => {
    const state = ringingState();
    admitAnswerLeg(state, 'user-1', 'CAanswer1');
    admitAnswerLeg(state, 'user-2', 'CAanswer2');
    // Joining takes the winner's leg off the list of legs on their way.
    state.pendingAgentLegUuids = ['CAanswer2'];

    expect(settleRingsOnAnswer(state, 'CAanswer1')).toEqual({
      losingLegUuids: ['CAanswer2'],
    });

    expect(state.agentLegs).toEqual({ CAanswer1: 'user-1' });
    expect(state.pendingAgentLegUuids).toEqual([]);
  });
});

describe('ringPurposeOf', () => {
  test('an inbound call nobody answered rings its members for the call itself', () => {
    expect(ringPurposeOf(ringingState(), 'user-1')).toEqual({
      kind: 'incoming',
    });
  });

  test('an answered call rings the teammate a transfer is for, naming who hands it over', () => {
    const state = transferRingingState();

    expect(ringPurposeOf(state, 'user-2')).toEqual({
      kind: 'transfer',
      initiatedBy: 'user-1',
    });
    expect(ringsUser(state, 'user-2')).toBe(true);
    // The agent handing the call over is not rung by it.
    expect(ringsUser(state, 'user-1')).toBe(false);
  });

  test('an answered call rings the teammate being added, naming who adds them', () => {
    const state = addRingingState();

    expect(ringPurposeOf(state, 'user-2')).toEqual({
      kind: 'add',
      addedBy: 'user-1',
    });
    expect(ringsUser(state, 'user-1')).toBe(false);
  });

  test('a ring left on an answered call that nothing is ringing for rings nobody', () => {
    const state = answeredState();
    recordRings(state, ['user-2'], 30, start);

    expect(ringPurposeOf(state, 'user-2')).toBeUndefined();
  });

  test('an outside number being added rings no softphone', () => {
    const state = answeredState({
      addition: {
        id: 'add-1',
        party: { kind: 'number', phoneNumber: '+15555550103' },
        addedBy: 'user-1',
        stage: 'dialing',
      },
    });

    expect(ringsUser(state, 'user-1')).toBe(false);
    expect(ringsUser(state, 'user-2')).toBe(false);
  });

  test.each([[{ ending: true }], [{ voicemail: true }]] satisfies [
    Partial<CallState>,
  ][])(
    'a call that is %o rings nobody, whatever its state still lists',
    (overrides) => {
      expect(ringsUser(transferRingingState(overrides), 'user-2')).toBe(false);
      expect(ringsUser(ringingState(overrides), 'user-1')).toBe(false);
    },
  );

  test('a user with no ring is rung for nothing', () => {
    expect(ringPurposeOf(transferRingingState(), 'user-3')).toBeUndefined();
  });
});

describe.each([
  ['a transfer', transferRingingState],
  ['an add', addRingingState],
])('the ring of the teammate for %s', (_for, ringing) => {
  test('is recorded with its deadline', () => {
    const state = ringing();

    expect(state.rings).toEqual({
      'user-2': { until: secondsIn(30).toISOString() },
    });
    expect(ringsDue(state, secondsIn(29))).toEqual([]);
    expect(ringsDue(state, secondsIn(30))).toEqual(['user-2']);
  });

  test('grants the teammate’s Answer and keeps the call for them', () => {
    const state = ringing();

    expect(decideAnswer(state, 'user-2', secondsIn(10))).toEqual({
      outcome: 'granted',
      until: new Date(secondsIn(10).getTime() + ANSWER_HOLD_MS).toISOString(),
    });
    expect(state.answering?.userId).toBe('user-2');
  });

  test('tells the teammate’s second window that the first is answering', () => {
    const state = ringing();
    decideAnswer(state, 'user-2', secondsIn(10));

    expect(decideAnswer(state, 'user-2', secondsIn(11))).toEqual({
      outcome: 'being-answered',
      answeringUserId: 'user-2',
    });
  });

  test('grants nothing to anybody else', () => {
    const state = ringing();

    expect(decideAnswer(state, 'user-1', secondsIn(10))).toEqual({
      outcome: 'gone',
    });
    expect(decideAnswer(state, 'user-3', secondsIn(10))).toEqual({
      outcome: 'gone',
    });
    expect(state.answering).toBeUndefined();
  });

  test('admits the call the teammate’s softphone placed as a leg on its way', () => {
    const state = ringing();

    expect(admitAnswerLeg(state, 'user-2', 'CAanswer2')).toBe(true);
    expect(admitAnswerLeg(state, 'user-1', 'CAanswer1')).toBe(false);

    expect(state.agentLegs).toEqual({
      CAagent1: 'user-1',
      CAanswer2: 'user-2',
    });
    expect(state.pendingAgentLegUuids).toEqual(['CAanswer2']);
  });

  test('ends when the teammate joins, and the call another window of theirs placed lost', () => {
    const state = ringing();
    decideAnswer(state, 'user-2', secondsIn(10));
    admitAnswerLeg(state, 'user-2', 'CAanswer2');
    admitAnswerLeg(state, 'user-2', 'CAanswer3');

    expect(answerTeammateRing(state, 'user-2', 'CAanswer2')).toEqual({
      losingLegUuids: ['CAanswer3'],
    });

    expect(state.rings).toBeUndefined();
    expect(state.answering).toBeUndefined();
    expect(state.pendingAgentLegUuids).toEqual([]);
    expect(state.agentLegs).toEqual({
      CAagent1: 'user-1',
      CAanswer2: 'user-2',
    });
  });

  test('ended while an Answer is under way gives back the call that has not joined, to hang up', () => {
    const state = ringing();
    decideAnswer(state, 'user-2', secondsIn(10));
    admitAnswerLeg(state, 'user-2', 'CAanswer2');

    expect(endRings(state, ['user-2'])).toEqual({
      hangUpLegUuids: ['CAanswer2'],
    });

    expect(state.rings).toBeUndefined();
    expect(state.answering).toBeUndefined();
    expect(state.agentLegs).toEqual({ CAagent1: 'user-1' });
    expect(ringsWithdrawn(ringing(), state)).toEqual(['user-2']);
  });

  test('is withdrawn from the teammate when the call ends', () => {
    expect(ringsWithdrawn(ringing(), null)).toEqual(['user-2']);
  });
});
