import { describe, expect, test } from 'vitest';
import {
  longestIdleQueue,
  memberOrderFingerprint,
  type Rotation,
  ringsOneAtATime,
  roundRobinQueue,
  takeRoundRobinTurn,
} from './ring-order.js';

const members = ['user-a', 'user-b', 'user-c'];

/** The starts of `calls` calls in a row, from the rotation `stored`. */
function startsOf(
  calls: number,
  memberOrder: readonly string[],
  stored: Rotation | null = null,
): { starts: number[]; rotation: Rotation | null } {
  const starts: number[] = [];
  let rotation = stored;
  for (let call = 0; call < calls; call += 1) {
    const turn = takeRoundRobinTurn(rotation, memberOrder);
    starts.push(turn.start);
    rotation = turn.rotation;
  }
  return { starts, rotation };
}

describe('ringsOneAtATime', () => {
  test('every order but ringing everyone rings one member at a time', () => {
    expect(ringsOneAtATime('FIXED_ORDER')).toBe(true);
    expect(ringsOneAtATime('ROUND_ROBIN')).toBe(true);
    expect(ringsOneAtATime('LONGEST_IDLE')).toBe(true);
    expect(ringsOneAtATime('SIMULTANEOUS')).toBe(false);
    expect(ringsOneAtATime(undefined)).toBe(false);
  });
});

describe('takeRoundRobinTurn', () => {
  test('the first call starts with the first member', () => {
    expect(takeRoundRobinTurn(null, members)).toEqual({
      start: 0,
      rotation: { members: memberOrderFingerprint(members), next: 1 },
    });
  });

  test('each call starts one member further on, and the rotation wraps round', () => {
    expect(startsOf(7, members).starts).toEqual([0, 1, 2, 0, 1, 2, 0]);
  });

  test.each([
    ['a member is added', [...members, 'user-d']],
    ['a member is removed', ['user-a', 'user-c']],
    ['the members are reordered', ['user-b', 'user-a', 'user-c']],
  ])('starts again from the first member when %s', (_change, changed) => {
    const { rotation } = startsOf(2, members);

    expect(startsOf(2, changed, rotation).starts).toEqual([0, 1]);
  });

  test('a member switched inactive or active does not move it: activity is not in the member order', () => {
    // The rotation runs over the whole member order whoever is active, so an
    // activity change leaves the order it is given, and the turn, alone.
    const { rotation } = startsOf(2, members);

    expect(takeRoundRobinTurn(rotation, members).start).toBe(2);
  });

  test('a rotation that points past a smaller order wraps into it', () => {
    const order = ['user-a', 'user-b'];
    const stored = { members: memberOrderFingerprint(order), next: 5 };

    expect(takeRoundRobinTurn(stored, order)).toMatchObject({
      start: 1,
      rotation: { next: 0 },
    });
  });

  test('a department with no members starts nowhere and keeps no place', () => {
    expect(takeRoundRobinTurn(null, [])).toMatchObject({
      start: 0,
      rotation: { next: 0 },
    });
  });
});

describe('roundRobinQueue', () => {
  test('rings from the start on down the order, wrapping round, each member once', () => {
    expect(roundRobinQueue(members, members, 0)).toEqual([
      'user-a',
      'user-b',
      'user-c',
    ]);
    expect(roundRobinQueue(members, members, 1)).toEqual([
      'user-b',
      'user-c',
      'user-a',
    ]);
    expect(roundRobinQueue(members, members, 2)).toEqual([
      'user-c',
      'user-a',
      'user-b',
    ]);
  });

  test('leaves out the members the call may not ring, without moving the start', () => {
    // user-b is inactive: the second call still starts at rank 2, and goes
    // on to the next member who may be rung.
    expect(roundRobinQueue(members, ['user-a', 'user-c'], 1)).toEqual([
      'user-c',
      'user-a',
    ]);
  });

  test('rings a member once however the order names them', () => {
    expect(roundRobinQueue(['user-a', 'user-a', 'user-b'], members, 0)).toEqual(
      ['user-a', 'user-b'],
    );
  });
});

describe('longestIdleQueue', () => {
  test('rings whoever ended their last call the earliest first', () => {
    const ends = new Map([
      ['user-a', 3000],
      ['user-b', 1000],
      ['user-c', 2000],
    ]);

    expect(longestIdleQueue(members, ends)).toEqual([
      'user-b',
      'user-c',
      'user-a',
    ]);
  });

  test('a member with no call on record counts as idle the longest', () => {
    const ends = new Map([['user-a', 1000]]);

    expect(longestIdleQueue(['user-a', 'user-b'], ends)).toEqual([
      'user-b',
      'user-a',
    ]);
  });

  test('members who tie keep the member order between them, with or without a call', () => {
    expect(
      longestIdleQueue(
        ['user-c', 'user-a', 'user-b', 'user-d'],
        new Map([
          ['user-a', 5000],
          ['user-b', 5000],
        ]),
      ),
    ).toEqual(['user-c', 'user-d', 'user-a', 'user-b']);
  });

  test('the member order is otherwise ignored', () => {
    const ends = new Map([
      ['user-a', 3000],
      ['user-b', 2000],
      ['user-c', 1000],
    ]);

    expect(longestIdleQueue(members, ends)).toEqual([
      'user-c',
      'user-b',
      'user-a',
    ]);
    expect(longestIdleQueue([...members].reverse(), ends)).toEqual([
      'user-c',
      'user-b',
      'user-a',
    ]);
  });

  test('rings a member once, and nobody it was not given', () => {
    expect(
      longestIdleQueue(['user-a', 'user-a'], new Map([['user-z', 1]])),
    ).toEqual(['user-a']);
  });
});
