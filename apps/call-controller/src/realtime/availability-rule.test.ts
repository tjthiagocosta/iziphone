import { describe, expect, test } from 'vitest';
import {
  decideAvailability,
  doNotDisturbInForce,
} from './availability-rule.js';

const free = { sockets: 1, doNotDisturb: false, calls: [] };

describe('decideAvailability', () => {
  test('a connected user with no call and no do not disturb is available', () => {
    expect(decideAvailability(free)).toBe('available');
  });

  test('a user with no connected softphone is offline, whatever else is true', () => {
    expect(
      decideAvailability({ sockets: 0, doNotDisturb: true, calls: ['CA1'] }),
    ).toBe('offline');
  });

  test('do not disturb keeps a connected user from calls', () => {
    expect(decideAvailability({ ...free, doNotDisturb: true })).toBe('dnd');
  });

  test('do not disturb is the reason given for a user who is also on a call', () => {
    expect(
      decideAvailability({ sockets: 2, doNotDisturb: true, calls: ['CA1'] }),
    ).toBe('dnd');
  });

  test('a call claiming the user makes them busy', () => {
    expect(decideAvailability({ ...free, calls: ['CA1'] })).toBe('busy');
  });

  test('the call being offered does not make its own user busy', () => {
    expect(decideAvailability({ ...free, calls: ['CA1'] }, 'CA1')).toBe(
      'available',
    );
  });

  test('another call still makes the user busy for the one being offered', () => {
    expect(decideAvailability({ ...free, calls: ['CA1', 'CA2'] }, 'CA1')).toBe(
      'busy',
    );
  });

  test('the one call a second call may wait behind leaves the user available for it', () => {
    expect(decideAvailability({ ...free, calls: ['CA1'] }, 'CA2', 'CA1')).toBe(
      'available',
    );
    expect(
      decideAvailability({ ...free, calls: ['CA1', 'CA2'] }, 'CA2', 'CA1'),
    ).toBe('available');
  });

  test('a user on two calls is never offered a third', () => {
    expect(
      decideAvailability({ ...free, calls: ['CA1', 'CA3'] }, 'CA2', 'CA1'),
    ).toBe('busy');
  });

  test('a call to wait behind does not get past do not disturb', () => {
    expect(
      decideAvailability(
        { sockets: 1, doNotDisturb: true, calls: ['CA1'] },
        'CA2',
        'CA1',
      ),
    ).toBe('dnd');
  });
});

describe('doNotDisturbInForce', () => {
  const now = Date.parse('2026-12-03T15:00:00.000Z');

  test('a do not disturb that is off holds nothing back', () => {
    expect(doNotDisturbInForce(null, now)).toBe(false);
  });

  test('one with no end holds for as long as it is on', () => {
    expect(doNotDisturbInForce({ endsAt: null }, now)).toBe(true);
  });

  test('one whose end is still to come holds', () => {
    expect(doNotDisturbInForce({ endsAt: now + 1 }, now)).toBe(true);
  });

  test('one whose end has passed no longer holds, though nothing turned it off', () => {
    expect(doNotDisturbInForce({ endsAt: now - 1 }, now)).toBe(false);
  });

  test('one no longer holds at the very moment it ends', () => {
    expect(doNotDisturbInForce({ endsAt: now }, now)).toBe(false);
  });
});
