import { describe, expect, test } from 'vitest';
import { callDockOf } from './call-dock';
import type { CallStatus } from './telephony-session';

describe('callDockOf', () => {
  test.each<CallStatus>([
    'connecting',
    'ringing',
    'ringing-out',
    'connected',
    'disconnecting',
    'disconnected',
  ])('shows the call bar while the call is %s', (callStatus) => {
    expect(callDockOf({ callStatus, callError: null })).toBe('call');
  });

  test('a call that has a problem still shows as the call, which says it', () => {
    expect(
      callDockOf({ callStatus: 'connected', callError: '31003: Media issue' }),
    ).toBe('call');
  });

  test('says why a call could not be placed once no call is on', () => {
    expect(
      callDockOf({ callStatus: 'idle', callError: 'The phone is not ready' }),
    ).toBe('failed-call');
  });

  test('shows nothing with no call and nothing to say', () => {
    expect(callDockOf({ callStatus: 'idle', callError: null })).toBe('none');
  });
});
