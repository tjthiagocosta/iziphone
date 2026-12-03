import { describe, expect, test } from 'vitest';
import {
  answerRefusalText,
  heldCallView,
  resumeRefusalText,
  type WaitsBehindInput,
  waitsBehindCall,
} from './call-waiting';
import type { HeldCall } from './telephony-session';

const CALLER = '+15550100123';

const held: HeldCall = {
  legSid: 'CA_first',
  dialedNumber: null,
  offer: { conversationUuid: 'CAconv1', from: CALLER, to: '+15550100111' },
  roster: null,
  connectedAt: 1_000,
  status: 'on-hold',
  error: null,
};

describe('waitsBehindCall', () => {
  const hosting: WaitsBehindInput = {
    callStatus: 'connected',
    isEndingCall: false,
    transfer: null,
    addition: null,
    heldCall: null,
    role: 'host',
  };

  test('an offer waits behind a connected call the user hosts with nothing under way on it', () => {
    expect(waitsBehindCall(hosting)).toBe(true);
  });

  test('not behind a call being placed, ended, handed over or added to', () => {
    expect(waitsBehindCall({ ...hosting, callStatus: 'connecting' })).toBe(
      false,
    );
    expect(waitsBehindCall({ ...hosting, isEndingCall: true })).toBe(false);
    expect(
      waitsBehindCall({
        ...hosting,
        transfer: {
          targetUserId: 'user-2',
          targetName: 'Jordan Reyes',
          askFirst: false,
          status: 'ringing',
        },
      }),
    ).toBe(false);
    expect(
      waitsBehindCall({
        ...hosting,
        addition: {
          target: {
            kind: 'number',
            phoneNumber: '+15550100199',
            name: '+15550100199',
          },
          status: 'ringing',
        },
      }),
    ).toBe(false);
  });

  test('not behind a call the user was brought into by a teammate', () => {
    expect(waitsBehindCall({ ...hosting, role: 'added-teammate' })).toBe(false);
    expect(waitsBehindCall({ ...hosting, role: 'asked-teammate' })).toBe(false);
  });

  test('not with a call already set aside: two calls at most', () => {
    expect(waitsBehindCall({ ...hosting, heldCall: held })).toBe(false);
  });
});

describe('heldCallView', () => {
  const view = (
    heldCall: HeldCall | null,
    callStatus: WaitsBehindInput['callStatus'] = 'connected',
    isEndingCall = false,
  ) => heldCallView({ heldCall, callStatus, isEndingCall });

  test('is nothing without a call set aside', () => {
    expect(view(null)).toBeNull();
  });

  test('names the other party by the number dialed, or the offer', () => {
    expect(view(held)?.otherParty).toBe(CALLER);
    expect(
      view({ ...held, dialedNumber: '+15550100199', offer: null })?.otherParty,
    ).toBe('+15550100199');
    expect(view({ ...held, offer: null })?.otherParty).toBeNull();
  });

  test('offers Resume beside a connected call, and alone once the phone is free', () => {
    expect(view(held, 'connected')?.canResume).toBe(true);
    expect(view(held, 'disconnected')?.canResume).toBe(true);
    expect(view(held, 'idle')?.canResume).toBe(true);
  });

  test('holds Resume back while another call is being placed or ended', () => {
    expect(view(held, 'connecting')?.canResume).toBe(false);
    expect(view(held, 'ringing-out')?.canResume).toBe(false);
    expect(view(held, 'disconnecting')?.canResume).toBe(false);
    expect(view(held, 'connected', true)?.canResume).toBe(false);
  });

  test('neither Resume nor End while one of them is under way', () => {
    for (const status of ['resuming', 'ending'] as const) {
      expect(view({ ...held, status })).toMatchObject({
        canResume: false,
        canEnd: false,
      });
    }
    expect(view(held)?.canEnd).toBe(true);
  });

  test('says why the last Resume did not work', () => {
    expect(
      view({ ...held, error: 'You are already on two calls' })?.error,
    ).toBe('You are already on two calls');
  });
});

describe('answerRefusalText', () => {
  test('words every reason an answer behind a call is refused', () => {
    expect(answerRefusalText('on-call-elsewhere')).toBe(
      'You are on a call in another window',
    );
    expect(answerRefusalText('cannot-hold')).toBe(
      'The call you are on cannot be put on hold right now',
    );
    expect(answerRefusalText('two-calls')).toBe('You are already on two calls');
    expect(answerRefusalText('provider-error')).toBe(
      'The call you are on could not be put on hold',
    );
  });
});

describe('resumeRefusalText', () => {
  test('words every refusal of Resume', () => {
    expect(resumeRefusalText('call-set-aside')).toBe(
      'Resume your other call first',
    );
    expect(resumeRefusalText('cannot-hold')).toBe(
      'The call you are on cannot be put on hold right now',
    );
    expect(resumeRefusalText('two-calls')).toBe('You are already on two calls');
    expect(resumeRefusalText('on-call-elsewhere')).toBe(
      'You are on a call in another window',
    );
    expect(resumeRefusalText('provider-error')).toBe(
      'The call could not be taken off hold',
    );
    expect(resumeRefusalText('call-gone')).toBe('The call has already ended');
  });

  test('leaves any other to the controller', () => {
    expect(resumeRefusalText('not-on-call')).toBeNull();
    expect(resumeRefusalText(null)).toBeNull();
  });
});
