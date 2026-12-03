import { EventEmitter } from 'node:events';
import type { AnswerOfferResponse, IncomingCall } from '@repo/dto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  ENDED_DISPLAY_MS,
  TelephonySession,
  type TelephonySessionDeps,
  type VoiceCall,
  type VoiceDevice,
} from './telephony-session';

/*
 * A second call while the user is on one: the answer behind the call on the
 * phone, the call set aside, Resume and End on it. The rest of the session
 * is in `telephony-session.test.ts`.
 */

const USER_ID = 'user-1';
const LINE = '+15550100102';

const firstOffer: IncomingCall = {
  conversationUuid: 'CAconv1',
  from: '+15550100123',
  to: LINE,
};
const secondOffer: IncomingCall = {
  conversationUuid: 'CAconv2',
  from: '+15550100145',
  to: LINE,
};

class FakeCall extends EventEmitter implements VoiceCall {
  parameters: Record<string, string> = {};
  private muted = false;
  private currentStatus = 'pending';
  disconnect = vi.fn(() => {
    if (this.currentStatus === 'closed') return;
    this.drop();
  });
  mute = vi.fn((shouldMute: boolean) => {
    this.muted = shouldMute;
    this.emit('mute', shouldMute);
  });
  sendDigits = vi.fn();

  constructor(private readonly sid: string) {
    super();
  }

  /** Twilio connects the call; the SDK names the leg then. */
  accept(): void {
    this.parameters.CallSid = this.sid;
    this.currentStatus = 'open';
    this.emit('accept', this);
  }

  isMuted(): boolean {
    return this.muted;
  }

  status(): string {
    return this.currentStatus;
  }

  /** The leg ended from elsewhere: the other party, or the controller. */
  drop(): void {
    this.currentStatus = 'closed';
    this.emit('disconnect');
  }
}

/**
 * A device that, as Twilio's does, carries one call at a time: it places
 * the next call the test queued, and refuses while one of its own is open.
 */
class FakeDevice extends EventEmitter implements VoiceDevice {
  register = vi.fn(async () => {
    this.emit('registered');
  });
  destroy = vi.fn(() => {
    this.emit('unregistered');
    this.removeAllListeners();
  });
  connect = vi.fn(async () => {
    if (this.calls.some((call) => call.status() !== 'closed')) {
      throw new Error('A Call is already active');
    }
    const call = this.queue.shift();
    if (!call) throw new Error('The test queued no call to place');
    this.calls.push(call);
    return call;
  });
  updateToken = vi.fn();
  readonly calls: FakeCall[] = [];

  constructor(private readonly queue: FakeCall[]) {
    super();
  }
}

const GRANTED: AnswerOfferResponse = {
  outcome: 'granted',
  grant: 'an-answer-grant',
  expiresInSeconds: 10,
};

async function onACall(overrides: Partial<TelephonySessionDeps> = {}) {
  const devices: FakeDevice[] = [];
  /** The calls the devices place next, in order. */
  const queue: FakeCall[] = [];
  const deps: TelephonySessionDeps = {
    requestMicrophone: vi.fn(async () => {}),
    fetchVoiceToken: vi.fn(async () => 'voice-token'),
    createDevice: vi.fn(() => {
      const device = new FakeDevice(queue);
      devices.push(device);
      return device;
    }),
    requestOutboundGrant: vi.fn(async () => 'a-grant-token'),
    requestAnswerGrant: vi.fn(
      async (): Promise<AnswerOfferResponse> => ({
        outcome: 'granted',
        grant: 'an-answer-grant',
        expiresInSeconds: 10,
      }),
    ),
    requestResume: vi.fn(async () => {}),
    requestHangup: vi.fn(async () => {}),
    requestHold: vi.fn(async (_legSid: string, hold: boolean) => hold),
    requestTransfer: vi.fn(async () => ({ conversationUuid: 'CAconv1' })),
    requestTransferCancel: vi.fn(async () => {}),
    requestTransferComplete: vi.fn(async () => {}),
    requestTransferToVoicemail: vi.fn(async () => ({
      conversationUuid: 'CAconv1',
    })),
    requestAskToVoicemail: vi.fn(async () => {}),
    requestCallParties: vi.fn(async () => {
      throw Object.assign(new Error('You are not on this call'), {
        code: 'not-on-call',
      });
    }),
    requestAddParty: vi.fn(async () => {}),
    requestRemoveParty: vi.fn(async () => {}),
    ...overrides,
  };
  const session = new TelephonySession(deps, () => {}, USER_ID);
  await session.start();

  const first = new FakeCall('CA_first');
  queue.push(first);
  await session.answerOffer(firstOffer.conversationUuid);
  first.accept();

  return {
    deps,
    session,
    devices,
    first,
    get state() {
      return session.getState();
    },
    /** Queues the call the next device to place one places. */
    willPlace(sid: string): FakeCall {
      const call = new FakeCall(sid);
      queue.push(call);
      return call;
    },
  };
}

/** Answers the second offer behind the first call, and connects it. */
async function onTwoCalls(overrides: Partial<TelephonySessionDeps> = {}) {
  const context = await onACall(overrides);
  const second = context.willPlace('CA_second');
  await context.session.answerOffer(secondOffer.conversationUuid, firstOffer);
  second.accept();
  return { ...context, second };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('answering behind the call on the phone', () => {
  test('names the leg on the phone for the controller to set aside, and holds that call once granted', async () => {
    const { deps, session, state, willPlace } = await onACall();
    willPlace('CA_second');

    await session.answerOffer(secondOffer.conversationUuid, firstOffer);

    expect(deps.requestAnswerGrant).toHaveBeenCalledWith(
      secondOffer.conversationUuid,
      'CA_first',
    );
    expect(session.getState().heldCall).toEqual({
      legSid: 'CA_first',
      dialedNumber: null,
      offer: firstOffer,
      roster: null,
      connectedAt: state.connectedAt,
      status: 'on-hold',
      error: null,
    });
    expect(session.getState().callStatus).toBe('connecting');
  });

  test('places the second call on a device of its own, never registered', async () => {
    const { devices, deps } = await onTwoCalls();

    expect(devices).toHaveLength(2);
    const [registered, own] = devices;
    expect(own?.register).not.toHaveBeenCalled();
    expect(own?.connect).toHaveBeenCalledWith({
      params: { type: 'answer-offer', grant: 'an-answer-grant' },
    });
    expect(registered?.connect).toHaveBeenCalledOnce();
    expect(deps.fetchVoiceToken).toHaveBeenCalledTimes(2);
  });

  test('the second call connects while the first waits on hold', async () => {
    const { state, first } = await onTwoCalls();

    expect(state.callStatus).toBe('connected');
    expect(state.heldCall?.legSid).toBe('CA_first');
    expect(first.disconnect).not.toHaveBeenCalled();
  });

  test('a call with no call on the phone names none', async () => {
    const { deps } = await onACall();

    expect(deps.requestAnswerGrant).toHaveBeenCalledWith(
      firstOffer.conversationUuid,
    );
  });

  test('an answer the controller refused leaves the call on the phone, and the offer says why', async () => {
    const { session, devices, first, deps } = await onACall({
      requestAnswerGrant: vi
        .fn<TelephonySessionDeps['requestAnswerGrant']>()
        .mockResolvedValueOnce(GRANTED)
        .mockResolvedValue({ outcome: 'refused', reason: 'cannot-hold' }),
    });

    await session.answerOffer(secondOffer.conversationUuid, firstOffer);

    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
      offerAnswer: {
        conversationUuid: secondOffer.conversationUuid,
        status: 'refused',
        reason: 'cannot-hold',
      },
    });
    expect(devices).toHaveLength(1);
    expect(first.disconnect).not.toHaveBeenCalled();
    // The controller took its hold back itself.
    expect(deps.requestResume).not.toHaveBeenCalled();
  });

  test('a third call is not asked for while two are on', async () => {
    const { deps, session } = await onTwoCalls();

    await session.answerOffer('CAconv3', secondOffer);

    expect(deps.requestAnswerGrant).toHaveBeenCalledTimes(2);
  });

  test('with only the call set aside, an answer names that one', async () => {
    const { deps, session, second, willPlace } = await onTwoCalls();
    second.drop();
    willPlace('CA_third');

    await session.answerOffer('CAconv3');

    expect(deps.requestAnswerGrant).toHaveBeenLastCalledWith(
      'CAconv3',
      'CA_first',
    );
    expect(session.getState().heldCall?.legSid).toBe('CA_first');
  });
});

describe('an answer behind the call that does not become a call', () => {
  /** The answer to the second offer comes when the test says. */
  async function answeringBehind(
    overrides: Partial<TelephonySessionDeps> = {},
  ) {
    const grant = Promise.withResolvers<AnswerOfferResponse>();
    const context = await onACall({
      requestAnswerGrant: vi
        .fn<TelephonySessionDeps['requestAnswerGrant']>()
        .mockResolvedValueOnce(GRANTED)
        .mockReturnValueOnce(grant.promise),
      ...overrides,
    });
    const answering = context.session.answerOffer(
      secondOffer.conversationUuid,
      firstOffer,
    );
    return { ...context, grant, answering };
  }

  test('a grant that comes after Decline takes the call set aside for it back, and the call on the phone stays', async () => {
    const { session, deps, devices, first, grant, answering } =
      await answeringBehind();

    session.forgetOfferAnswer(secondOffer.conversationUuid);
    grant.resolve(GRANTED);
    await answering;

    expect(deps.requestResume).toHaveBeenCalledExactlyOnceWith('CA_first');
    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
      offerAnswer: null,
      resumedCall: { legSid: 'CA_first', offer: firstOffer },
    });
    expect(devices).toHaveLength(1);
    expect(first.disconnect).not.toHaveBeenCalled();
    await session.toggleHold();
    expect(deps.requestHold).toHaveBeenCalledWith('CA_first', true);
  });

  test('while the controller is asked to take it back, the call shows on hold, not on the phone', async () => {
    const resume = Promise.withResolvers<void>();
    const { session, grant, answering } = await answeringBehind({
      requestResume: vi.fn(() => resume.promise),
    });

    session.forgetOfferAnswer(secondOffer.conversationUuid);
    grant.resolve(GRANTED);
    await vi.waitFor(() =>
      expect(session.getState().heldCall?.status).toBe('resuming'),
    );

    expect(session.getState()).toMatchObject({
      callStatus: 'idle',
      heldCall: { legSid: 'CA_first', offer: firstOffer, status: 'resuming' },
    });
    resume.resolve();
    await answering;
    expect(session.getState().callStatus).toBe('connected');
  });

  test('an answer that got no reply takes the call on the phone back, and the offer says it failed', async () => {
    const { session, deps, grant, answering } = await answeringBehind();

    grant.reject(new Error('Network error'));
    await answering;

    expect(deps.requestResume).toHaveBeenCalledExactlyOnceWith('CA_first');
    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
      offerAnswer: {
        conversationUuid: secondOffer.conversationUuid,
        status: 'failed',
        message: 'Network error',
      },
    });
  });

  test('a call the controller never set aside stays on the phone, and nothing is said', async () => {
    const { session, grant, answering } = await answeringBehind({
      requestResume: vi.fn(async () => {
        throw Object.assign(new Error('That call is not set aside'), {
          code: 'not-set-aside',
        });
      }),
    });

    session.forgetOfferAnswer(secondOffer.conversationUuid);
    grant.resolve(GRANTED);
    await answering;

    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
      callError: null,
      offerAnswer: null,
    });
  });

  test('a take-back that fails leaves the call on hold, with Resume and why', async () => {
    const { session, deps, grant, answering } = await answeringBehind({
      requestResume: vi
        .fn<TelephonySessionDeps['requestResume']>()
        .mockRejectedValueOnce(new Error('The call controller is unavailable'))
        .mockResolvedValue(undefined),
    });

    session.forgetOfferAnswer(secondOffer.conversationUuid);
    grant.resolve(GRANTED);
    await answering;

    expect(session.getState()).toMatchObject({
      callStatus: 'idle',
      heldCall: {
        legSid: 'CA_first',
        offer: firstOffer,
        status: 'on-hold',
        error: 'The call controller is unavailable',
      },
    });

    await session.resumeHeldCall();

    expect(deps.requestResume).toHaveBeenLastCalledWith('CA_first');
    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
    });
  });

  test('the call on the phone hung up by its other side while the answer is asked about: the answer goes on, alone', async () => {
    const { session, deps, first, grant, answering, willPlace } =
      await answeringBehind();

    first.drop();

    expect(session.getState()).toMatchObject({
      callStatus: 'disconnected',
      offerAnswer: {
        conversationUuid: secondOffer.conversationUuid,
        status: 'asking',
      },
    });
    const second = willPlace('CA_second');
    grant.resolve(GRANTED);
    await answering;
    second.accept();

    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
    });
    expect(deps.requestResume).not.toHaveBeenCalled();
  });
});

describe('the device of the second call', () => {
  test('goes when its call ends, and the first call waits for Resume', async () => {
    const { session, devices, second, first } = await onTwoCalls();

    second.drop();
    vi.advanceTimersByTime(ENDED_DISPLAY_MS);

    expect(devices[1]?.destroy).toHaveBeenCalledOnce();
    expect(devices[0]?.destroy).not.toHaveBeenCalled();
    expect(session.getState()).toMatchObject({
      callStatus: 'idle',
      heldCall: { legSid: 'CA_first', status: 'on-hold' },
    });
    expect(first.disconnect).not.toHaveBeenCalled();
  });

  test('goes when it could not place its call, and Resume is still offered on the call set aside', async () => {
    const { session, devices, deps } = await onACall();
    // The grant is never used: the call set aside for it stays aside.
    deps.createDevice = vi.fn(() => {
      const device = new FakeDevice([]);
      device.connect.mockRejectedValue(new Error('The call could not start'));
      devices.push(device);
      return device;
    });

    await session.answerOffer(secondOffer.conversationUuid, firstOffer);

    expect(devices[1]?.destroy).toHaveBeenCalledOnce();
    expect(session.getState()).toMatchObject({
      callStatus: 'idle',
      heldCall: { legSid: 'CA_first', status: 'on-hold' },
      offerAnswer: { status: 'failed', message: 'The call could not start' },
    });

    await session.resumeHeldCall();

    expect(deps.requestResume).toHaveBeenCalledWith('CA_first');
    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
    });
  });

  test('goes when the session is disposed', async () => {
    const { session, devices } = await onTwoCalls();

    session.dispose();

    expect(devices[1]?.destroy).toHaveBeenCalledOnce();
  });

  test('a dial while a call waits set aside on the registered device goes out on a device of its own', async () => {
    const { session, second, devices, willPlace } = await onTwoCalls();
    second.drop();
    vi.advanceTimersByTime(ENDED_DISPLAY_MS);
    willPlace('CA_dialed');

    await session.makeCall('+15550100199', LINE);

    expect(devices).toHaveLength(3);
    expect(devices[2]?.connect).toHaveBeenCalledWith({
      params: { type: 'outbound-pstn', grant: 'a-grant-token' },
    });
  });
});

describe('resumeHeldCall', () => {
  test('swaps the two: the call on the phone is named for the controller to set aside', async () => {
    const { session, deps } = await onTwoCalls();
    const firstConnectedAt = session.getState().heldCall?.connectedAt;

    await session.resumeHeldCall(secondOffer);

    expect(deps.requestResume).toHaveBeenCalledWith('CA_first', 'CA_second');
    const state = session.getState();
    expect(state.callStatus).toBe('connected');
    expect(state.connectedAt).toBe(firstConnectedAt);
    expect(state.resumedCall?.offer).toEqual(firstOffer);
    expect(state.heldCall).toMatchObject({
      legSid: 'CA_second',
      offer: secondOffer,
      status: 'on-hold',
    });
  });

  test('the controls act on the call brought back', async () => {
    const { session, deps, first, second } = await onTwoCalls();
    await session.resumeHeldCall(secondOffer);

    await session.toggleHold();
    session.sendDigits('5');

    expect(deps.requestHold).toHaveBeenCalledWith('CA_first', true);
    expect(first.sendDigits).toHaveBeenCalledWith('5');
    expect(second.sendDigits).not.toHaveBeenCalled();
  });

  test('swaps back the other way', async () => {
    const { session, deps } = await onTwoCalls();
    await session.resumeHeldCall(secondOffer);

    await session.resumeHeldCall(firstOffer);

    expect(deps.requestResume).toHaveBeenLastCalledWith(
      'CA_second',
      'CA_first',
    );
    expect(session.getState().heldCall?.legSid).toBe('CA_first');
  });

  test('after the call on the phone ended, brings the call set aside back alone, past "Call ended"', async () => {
    const { session, deps, second } = await onTwoCalls();
    second.drop();

    await session.resumeHeldCall();
    vi.advanceTimersByTime(ENDED_DISPLAY_MS);

    expect(deps.requestResume).toHaveBeenCalledWith('CA_first');
    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
      resumedCall: { legSid: 'CA_first' },
    });
  });

  test('a refusal leaves both calls where they were, and the row says why', async () => {
    const { session } = await onTwoCalls({
      requestResume: vi.fn(async () => {
        throw Object.assign(new Error('Not now'), { code: 'two-calls' });
      }),
    });

    await session.resumeHeldCall(secondOffer);

    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: {
        legSid: 'CA_first',
        status: 'on-hold',
        error: 'You are already on two calls',
      },
    });
  });

  test('a failure the controller did not word in a refusal says what it did say', async () => {
    const { session } = await onTwoCalls({
      requestResume: vi.fn(async () => {
        throw new Error('The call controller is unavailable');
      }),
    });

    await session.resumeHeldCall(secondOffer);

    expect(session.getState().heldCall?.error).toBe(
      'The call controller is unavailable',
    );
  });

  test('does nothing while the call on the phone is being ended', async () => {
    const hangup = Promise.withResolvers<void>();
    const { session, deps } = await onTwoCalls({
      requestHangup: vi.fn(() => hangup.promise),
    });
    void session.hangUp();

    await session.resumeHeldCall(secondOffer);

    expect(deps.requestResume).not.toHaveBeenCalled();
    hangup.resolve();
  });
});

describe('endHeldCall', () => {
  test('ends the call set aside and leaves the call on the phone', async () => {
    const { session, deps, first, second } = await onTwoCalls();

    await session.endHeldCall();

    expect(deps.requestHangup).toHaveBeenCalledWith('CA_first');
    expect(first.disconnect).toHaveBeenCalledOnce();
    expect(second.disconnect).not.toHaveBeenCalled();
    expect(session.getState()).toMatchObject({
      callStatus: 'connected',
      heldCall: null,
    });
  });

  test('drops the leg even when the controller could not be asked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { session, first } = await onTwoCalls({
      requestHangup: vi.fn(async () => {
        throw new Error('Network error');
      }),
    });

    await session.endHeldCall();

    expect(first.disconnect).toHaveBeenCalledOnce();
    expect(session.getState().heldCall).toBeNull();
  });
});

test('the other side of the call set aside hanging up takes its row away, and nothing else', async () => {
  const { session, first } = await onTwoCalls();

  first.drop();

  expect(session.getState()).toMatchObject({
    callStatus: 'connected',
    heldCall: null,
  });
});
