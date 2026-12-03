import type { OwnAvailabilityEvent, UserAvailability } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  applyOwnAnswer,
  applyOwnEvent,
  applyOwnSnapshot,
  doNotDisturbEndWording,
  indicatorStatus,
  mergeTeammateAvailability,
  type OwnAvailability,
  teammateChoiceOf,
  transferWaysOf,
} from './availability';

const known: OwnAvailability = {
  doNotDisturb: false,
  doNotDisturbUntil: null,
  revision: 5,
};

const IN_AN_HOUR = '2026-12-03T16:00:00.000Z';

function event(
  state: UserAvailability['state'],
  revision: number,
  doNotDisturbUntil: string | null = null,
): OwnAvailabilityEvent {
  return { userId: 'user-1', state, revision, doNotDisturbUntil };
}

/** What the controller answers about the user, at a revision. */
function snapshot(
  revision: number,
  doNotDisturb: boolean,
  doNotDisturbUntil: string | null = null,
) {
  return {
    availability: {
      userId: 'user-1',
      state: doNotDisturb ? ('dnd' as const) : ('available' as const),
      revision,
    },
    doNotDisturb,
    doNotDisturbUntil,
  };
}

describe('applyOwnEvent', () => {
  test('applies an event newer than what is known', () => {
    expect(applyOwnEvent(known, event('dnd', 6))).toEqual({
      doNotDisturb: true,
      doNotDisturbUntil: null,
      revision: 6,
    });
  });

  test('ignores an event older than what is known', () => {
    expect(applyOwnEvent(known, event('dnd', 4))).toBe(known);
  });

  test('ignores an event at the revision already known', () => {
    expect(applyOwnEvent(known, event('dnd', 5))).toBe(known);
  });

  test('applies the first event when nothing is known yet', () => {
    expect(applyOwnEvent(null, event('busy', 2))).toEqual({
      doNotDisturb: false,
      doNotDisturbUntil: null,
      revision: 2,
    });
  });

  test('keeps do not disturb as it was while the user reads as offline', () => {
    expect(
      applyOwnEvent({ ...known, doNotDisturb: true }, event('offline', 6)),
    ).toEqual({ doNotDisturb: true, doNotDisturbUntil: null, revision: 6 });
  });

  test('learns when do not disturb ends from an event that says it is on', () => {
    expect(applyOwnEvent(known, event('dnd', 6, IN_AN_HOUR))).toEqual({
      doNotDisturb: true,
      doNotDisturbUntil: IN_AN_HOUR,
      revision: 6,
    });
  });

  test('forgets the end once an event says do not disturb is over', () => {
    expect(
      applyOwnEvent(
        { doNotDisturb: true, doNotDisturbUntil: IN_AN_HOUR, revision: 6 },
        event('available', 7),
      ),
    ).toEqual({ doNotDisturb: false, doNotDisturbUntil: null, revision: 7 });
  });

  test('learns nothing from reading as offline when nothing is known', () => {
    expect(applyOwnEvent(null, event('offline', 6))).toBeNull();
  });
});

describe('applyOwnSnapshot', () => {
  test('replaces what is known with a snapshot at least as new', () => {
    expect(applyOwnSnapshot(known, snapshot(5, true))).toEqual({
      doNotDisturb: true,
      doNotDisturbUntil: null,
      revision: 5,
    });
  });

  test('takes when do not disturb ends from a snapshot', () => {
    expect(applyOwnSnapshot(known, snapshot(6, true, IN_AN_HOUR))).toEqual({
      doNotDisturb: true,
      doNotDisturbUntil: IN_AN_HOUR,
      revision: 6,
    });
  });

  test('keeps an event that overtook an older snapshot', () => {
    expect(applyOwnSnapshot(known, snapshot(3, true))).toBe(known);
  });

  test('takes a snapshot when nothing is known, whatever its revision', () => {
    expect(applyOwnSnapshot(null, snapshot(0, false))).toEqual({
      doNotDisturb: false,
      doNotDisturbUntil: null,
      revision: 0,
    });
  });
});

describe('applyOwnAnswer', () => {
  test('takes the answer to the user switching do not disturb, after the controller began its revisions again', () => {
    const beforeTheRestart: OwnAvailability = {
      doNotDisturb: false,
      doNotDisturbUntil: null,
      revision: 57,
    };

    const own = applyOwnAnswer(snapshot(1, true));

    expect(own).toEqual({
      doNotDisturb: true,
      doNotDisturbUntil: null,
      revision: 1,
    });
    // What follows the answer counts from its revision, not from the old one.
    expect(applyOwnEvent(own, event('available', 2))).toEqual({
      doNotDisturb: false,
      doNotDisturbUntil: null,
      revision: 2,
    });
    expect(applyOwnEvent(beforeTheRestart, event('available', 2))).toBe(
      beforeTheRestart,
    );
  });
});

describe('doNotDisturbEndWording', () => {
  const now = new Date(2026, 11, 3, 9, 30);

  test('a do not disturb with no end lasts until the user turns it off', () => {
    expect(doNotDisturbEndWording(null, now)).toBe('until you turn it off');
  });

  test('an end later today is its time alone', () => {
    expect(
      doNotDisturbEndWording(new Date(2026, 11, 3, 15, 45).toISOString(), now),
    ).toBe('until 3:45 PM');
  });

  test('an end on another day this week names the day', () => {
    expect(
      doNotDisturbEndWording(new Date(2026, 11, 4, 9, 30).toISOString(), now),
    ).toBe('until Fri 9:30 AM');
    expect(
      doNotDisturbEndWording(new Date(2026, 11, 9, 0, 5).toISOString(), now),
    ).toBe('until Wed 12:05 AM');
  });

  test("an end a week off names the date, since it falls on today's weekday", () => {
    expect(
      doNotDisturbEndWording(new Date(2026, 11, 10, 9, 30).toISOString(), now),
    ).toBe('until Thu, Dec 10, 9:30 AM');
  });
});

describe('mergeTeammateAvailability', () => {
  test('keeps the newer word on each teammate', () => {
    const current = new Map([
      ['user-2', { userId: 'user-2', state: 'busy', revision: 7 } as const],
      ['user-3', { userId: 'user-3', state: 'busy', revision: 2 } as const],
    ]);

    const merged = mergeTeammateAvailability(current, [
      { userId: 'user-2', state: 'available', revision: 6 },
      { userId: 'user-3', state: 'available', revision: 3 },
      { userId: 'user-4', state: 'dnd', revision: 1 },
    ]);

    expect(Object.fromEntries(merged)).toEqual({
      'user-2': { userId: 'user-2', state: 'busy', revision: 7 },
      'user-3': { userId: 'user-3', state: 'available', revision: 3 },
      'user-4': { userId: 'user-4', state: 'dnd', revision: 1 },
    });
  });
});

describe('teammateChoiceOf', () => {
  test.each([
    ['busy', 'On a call'],
    ['dnd', 'Do not disturb'],
    ['offline', 'Offline'],
  ] as const)(
    'a teammate who is %s cannot be picked, and says why',
    (state, reason) => {
      expect(teammateChoiceOf(state)).toEqual({ selectable: false, reason });
    },
  );

  test('an available teammate can be picked', () => {
    expect(teammateChoiceOf('available')).toEqual({
      selectable: true,
      reason: null,
    });
  });

  test('a teammate not known yet can be picked; the controller has the last word', () => {
    expect(teammateChoiceOf(undefined)).toEqual({
      selectable: true,
      reason: null,
    });
  });
});

describe('transferWaysOf', () => {
  test.each(['busy', 'dnd', 'offline'] as const)(
    'a teammate who is %s can only be sent the call to their voicemail',
    (state) => {
      expect(transferWaysOf(state)).toEqual(['voicemail']);
    },
  );

  test('an available teammate can be handed the call any of the three ways', () => {
    expect(transferWaysOf('available')).toEqual([
      'transfer-now',
      'ask-first',
      'voicemail',
    ]);
  });

  test('a teammate not known yet can be rung; the controller has the last word', () => {
    expect(transferWaysOf(undefined)).toEqual([
      'transfer-now',
      'ask-first',
      'voicemail',
    ]);
  });
});

describe('indicatorStatus', () => {
  test('shows do not disturb on a phone that is online', () => {
    expect(indicatorStatus('online', true)).toBe('dnd');
  });

  test('shows the connection while it is not up, do not disturb or not', () => {
    expect(indicatorStatus('connecting', true)).toBe('connecting');
    expect(indicatorStatus('offline', null)).toBe('offline');
  });

  test('shows online when do not disturb is off or not known', () => {
    expect(indicatorStatus('online', false)).toBe('online');
    expect(indicatorStatus('online', null)).toBe('online');
  });
});
