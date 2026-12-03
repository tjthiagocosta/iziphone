import { EventEmitter } from 'node:events';
import type {
  AnswerOfferResponse,
  CallParties,
  CallParty,
  TransferFailureReason,
} from '@repo/dto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { retryDelay } from '../api/retry';
import {
  callControlsOf,
  ENDED_DISPLAY_MS,
  getCallSid,
  OFFER_ANSWER_NOTICE_MS,
  REGISTRATION_BOUND_MS,
  readsRosterBack,
  STEADY_REGISTRATION_MS,
  TelephonySession,
  type TelephonySessionDeps,
  type TelephonyState,
  type VoiceCall,
  type VoiceDevice,
} from './telephony-session';

/** The number of the user's the test calls leave from. */
const line = '+15550100102';

/** The signed-in user, the host of the calls they place. */
const USER_ID = 'user-1';

/** The waits between start attempts, as the shared retry rule sets them. */
const FIRST_WAIT_MS = retryDelay(1);
const LONGEST_WAIT_MS = retryDelay(100);

class FakeCall extends EventEmitter implements VoiceCall {
  parameters: Record<string, string>;
  private muted = false;
  private currentStatus = 'pending';
  /** Twilio connected the call this device placed. */
  accept = vi.fn(() => {
    this.currentStatus = 'open';
    this.emit('accept', this);
  });
  disconnect = vi.fn(() => {
    // Twilio's call does nothing, and says nothing, once it has closed.
    if (this.currentStatus === 'closed') return;
    this.drop();
  });
  mute = vi.fn((shouldMute: boolean) => {
    this.muted = shouldMute;
    this.emit('mute', shouldMute);
  });
  sendDigits = vi.fn();

  constructor(parameters: Record<string, string> = {}) {
    super();
    this.parameters = parameters;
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

class FakeDevice extends EventEmitter implements VoiceDevice {
  token: string;
  nextCall = new FakeCall();
  register = vi.fn(async () => {
    this.emit('registered');
  });
  /** Twilio's device reports going unregistered as it is destroyed, then falls silent. */
  destroy = vi.fn(() => {
    this.emit('unregistered');
    this.removeAllListeners();
  });
  connect = vi.fn(async () => this.nextCall);
  updateToken = vi.fn((token: string) => {
    this.token = token;
  });

  constructor(token: string) {
    super();
    this.token = token;
  }
}

function setup(overrides: Partial<TelephonySessionDeps> = {}) {
  const devices: FakeDevice[] = [];
  const deps: TelephonySessionDeps = {
    requestMicrophone: vi.fn(async () => {}),
    fetchVoiceToken: vi.fn(async () => 'voice-token'),
    createDevice: vi.fn((token: string) => {
      const device = new FakeDevice(token);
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
    requestHangup: vi.fn(async () => {}),
    requestHold: vi.fn(async (_legSid: string, hold: boolean) => hold),
    requestTransfer: vi.fn(async () => ({ conversationUuid: 'CAcall1' })),
    requestTransferCancel: vi.fn(async () => {}),
    requestTransferComplete: vi.fn(async () => {}),
    requestTransferToVoicemail: vi.fn(async () => ({
      conversationUuid: 'CAcall1',
    })),
    requestAskToVoicemail: vi.fn(async () => {}),
    requestCallParties: vi.fn(async () => {
      throw refusal('not-on-call', 'You are not on this call');
    }),
    requestAddParty: vi.fn(async () => {}),
    requestRemoveParty: vi.fn(async () => {}),
    requestResume: vi.fn(async () => {}),
    ...overrides,
  };
  const states: TelephonyState[] = [];
  const session = new TelephonySession(
    deps,
    (state) => states.push(state),
    USER_ID,
  );

  return {
    deps,
    session,
    states,
    /** Every device the session created, oldest first. */
    devices,
    get device() {
      const device = devices[0];
      if (!device) throw new Error('No device was created');
      return device;
    },
    get state() {
      return session.getState();
    },
  };
}

async function startedSession(overrides: Partial<TelephonySessionDeps> = {}) {
  const context = setup(overrides);
  await context.session.start();
  return context;
}

/**
 * Answers an offer the way the softphone does, since nothing rings the
 * device: the controller grants the call, the device places one into it, and
 * Twilio connects it. Resolves to the call the device placed.
 */
async function answeredCall(
  device: FakeDevice,
  session: TelephonySession,
  parameters: Record<string, string> = { CallSid: 'CA_in' },
): Promise<FakeCall> {
  const call = new FakeCall(parameters);
  device.nextCall = call;
  await session.answerOffer('CAconv1');
  call.accept();
  return call;
}

/** A promise the test settles when it chooses, to order what arrives when. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** What the API client throws for a controller refusal. */
function refusal(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** What the API client throws for a server that answered with an error. */
function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

describe('getCallSid', () => {
  test('reads the SID Twilio sets once it answers a call this device placed', () => {
    expect(
      getCallSid({ parameters: { CallSid: 'CA_out' } } as unknown as VoiceCall),
    ).toBe('CA_out');
  });

  test('reads the SID under CallSID as well', () => {
    expect(
      getCallSid({ parameters: { CallSID: 'CA_out' } } as unknown as VoiceCall),
    ).toBe('CA_out');
  });

  test('has none before Twilio assigned one', () => {
    expect(getCallSid({ parameters: {} } as unknown as VoiceCall)).toBeNull();
    expect(getCallSid(null)).toBeNull();
  });
});

describe('readsRosterBack', () => {
  const offer = {
    conversationUuid: 'CAconv1',
    from: '+15550100123',
    to: line,
  };

  test('after the socket connects, for a call connecting or on', () => {
    for (const callStatus of ['connecting', 'connected'] as const) {
      expect(
        readsRosterBack({ cause: 'socket-connected', callStatus, offer: null }),
      ).toBe(true);
    }
    for (const callStatus of [
      'idle',
      'ringing-out',
      'disconnecting',
      'disconnected',
    ] as const) {
      expect(
        readsRosterBack({ cause: 'socket-connected', callStatus, offer: null }),
      ).toBe(false);
    }
  });

  test('once a call connects, only for one a teammate added the user to or asked them first about', () => {
    const connects = (rung: Parameters<typeof readsRosterBack>[0]['offer']) =>
      readsRosterBack({
        cause: 'call-connected',
        callStatus: 'connected',
        offer: rung,
      });

    expect(connects({ ...offer, addedBy: { userId: 'user-8' } })).toBe(true);
    expect(
      connects({
        ...offer,
        transferredBy: { userId: 'user-8', askFirst: true },
      }),
    ).toBe(true);
    expect(connects({ ...offer, transferredBy: { userId: 'user-8' } })).toBe(
      false,
    );
    expect(connects(offer)).toBe(false);
    expect(connects(null)).toBe(false);
    expect(
      readsRosterBack({
        cause: 'call-connected',
        callStatus: 'connecting',
        offer: { ...offer, addedBy: { userId: 'user-8' } },
      }),
    ).toBe(false);
  });
});

describe('TelephonySession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('start', () => {
    test('asks for the microphone, then registers a device with a token', async () => {
      const { session, deps, device, state } = await startedSession();

      expect(deps.requestMicrophone).toHaveBeenCalledOnce();
      expect(deps.createDevice).toHaveBeenCalledWith('voice-token');
      expect(device.register).toHaveBeenCalledOnce();
      expect(state).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
      });
      expect(session.getState()).toBe(state);
    });

    test('reports a denied microphone without creating a device, and does not ask again', async () => {
      const context = setup({
        requestMicrophone: vi.fn(async () => {
          throw new Error('Permission denied');
        }),
      });

      await context.session.start();
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS * 4);

      expect(context.deps.requestMicrophone).toHaveBeenCalledOnce();
      expect(context.deps.fetchVoiceToken).not.toHaveBeenCalled();
      expect(context.deps.createDevice).not.toHaveBeenCalled();
      expect(context.state).toMatchObject({
        deviceStatus: 'error',
        phoneError: 'Permission denied',
      });
    });

    test('tries a token that could not be fetched again, and is ready once it comes', async () => {
      const context = setup({
        fetchVoiceToken: vi
          .fn<() => Promise<string>>()
          .mockRejectedValueOnce(
            httpError(429, 'Rate limit exceeded. Try again in 42 seconds.'),
          )
          .mockResolvedValueOnce('voice-token'),
      });

      await context.session.start();

      // Reads as connecting, not offline, while it waits to try again.
      expect(context.deps.createDevice).not.toHaveBeenCalled();
      expect(context.state).toMatchObject({
        deviceStatus: 'connecting',
        phoneError: 'Rate limit exceeded. Try again in 42 seconds.',
      });

      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(context.deps.createDevice).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
      });
    });

    test.each([
      ['no answer at all', new TypeError('Failed to fetch')],
      ['a timeout', httpError(408, 'Request Timeout')],
      ['a server error', httpError(502, 'Bad Gateway')],
      ['voice not configured yet', httpError(503, 'Voice is not configured')],
    ])('tries again after %s', async (_reason, error) => {
      const context = setup({
        fetchVoiceToken: vi
          .fn<() => Promise<string>>()
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce('voice-token'),
      });

      await context.session.start();
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(context.state.deviceStatus).toBe('ready');
    });

    test('waits as long as a refused token request asks before trying again', async () => {
      const context = setup({
        fetchVoiceToken: vi
          .fn<() => Promise<string>>()
          .mockRejectedValueOnce(
            Object.assign(httpError(429, 'Too many requests'), {
              retryAfterMs: 20_000,
            }),
          )
          .mockResolvedValueOnce('voice-token'),
      });

      await context.session.start();
      await vi.advanceTimersByTimeAsync(19_999);

      expect(context.deps.fetchVoiceToken).toHaveBeenCalledOnce();
      expect(context.state.deviceStatus).toBe('connecting');

      await vi.advanceTimersByTimeAsync(1);

      expect(context.state.deviceStatus).toBe('ready');
    });

    test('waits twice as long after each failure, up to a cap', async () => {
      const attemptedAt: number[] = [];
      const context = setup({
        fetchVoiceToken: vi.fn(async (): Promise<string> => {
          attemptedAt.push(Date.now());
          throw httpError(503, 'Service Unavailable');
        }),
      });

      await context.session.start();
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS * 4);

      const waits = attemptedAt
        .slice(1)
        .map((at, i) => at - (attemptedAt[i] ?? Number.NaN));
      expect(waits.slice(0, 7)).toEqual([
        FIRST_WAIT_MS,
        FIRST_WAIT_MS * 2,
        FIRST_WAIT_MS * 4,
        FIRST_WAIT_MS * 8,
        FIRST_WAIT_MS * 16,
        LONGEST_WAIT_MS,
        LONGEST_WAIT_MS,
      ]);
    });

    test.each([
      ['a user who is signed out', httpError(401, 'Unauthorized')],
      ['a refusal', httpError(403, 'Forbidden')],
      [
        'an answer it cannot read',
        httpError(200, 'The server answered with an unexpected shape'),
      ],
    ])('does not try again after %s', async (_reason, error) => {
      const context = setup({
        fetchVoiceToken: vi.fn(async (): Promise<string> => {
          throw error;
        }),
      });

      await context.session.start();
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS * 4);

      expect(context.deps.fetchVoiceToken).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'error',
        phoneError: error.message,
      });
    });

    test('drops a device that could not register and registers a new one', async () => {
      const devices: FakeDevice[] = [];
      const context = setup({
        createDevice: vi.fn((token: string) => {
          const device = new FakeDevice(token);
          if (devices.length === 0) {
            // Twilio rejects with no reason once the device went unregistered.
            device.register.mockRejectedValueOnce(undefined);
          }
          devices.push(device);
          return device;
        }),
      });

      await context.session.start();

      expect(devices[0]?.destroy).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'connecting',
        phoneError: 'The phone could not start',
      });

      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(devices).toHaveLength(2);
      expect(devices[1]?.register).toHaveBeenCalledOnce();
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('does not try again when the browser cannot run the phone', async () => {
      const context = setup({
        createDevice: vi.fn((): VoiceDevice => {
          throw new Error('31100: WebRTC is not supported');
        }),
      });

      await context.session.start();
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS * 4);

      expect(context.deps.fetchVoiceToken).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'error',
        phoneError: '31100: WebRTC is not supported',
      });
    });

    test('stops trying once disposed', async () => {
      const context = setup({
        fetchVoiceToken: vi.fn(async (): Promise<string> => {
          throw new TypeError('Failed to fetch');
        }),
      });
      await context.session.start();

      context.session.dispose();
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS * 4);

      expect(context.deps.fetchVoiceToken).toHaveBeenCalledOnce();
    });

    test('follows the device through its registration events', async () => {
      const { device, state: _, session } = await startedSession();

      device.emit('unregistered');
      expect(session.getState().deviceStatus).toBe('offline');

      device.emit('registering');
      expect(session.getState().deviceStatus).toBe('connecting');

      device.emit('registered');
      expect(session.getState().deviceStatus).toBe('ready');
    });

    test.each([
      ['a signalling error', { code: 31005, message: 'Connection error' }],
      ['an error without a code', new Error('Something went wrong')],
    ])(
      'stays ready after %s that leaves the device registered',
      async (_reason, error) => {
        const { device, session } = await startedSession();

        device.emit('error', error);

        expect(session.getState()).toMatchObject({
          deviceStatus: 'ready',
          phoneError: null,
        });
      },
    );

    test('says nothing of an error on the device about the call on it', async () => {
      const { device, session } = await startedSession();
      const call = await answeredCall(device, session);

      device.emit('error', new Error('31003: Media issue'), call);

      expect(session.getState()).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
        callStatus: 'connected',
        callError: null,
      });
    });

    test('renews the token when the device warns it will expire', async () => {
      const { device, deps } = await startedSession();
      vi.mocked(deps.fetchVoiceToken).mockResolvedValueOnce('fresh-token');

      device.emit('tokenWillExpire');
      await vi.runAllTimersAsync();

      expect(device.updateToken).toHaveBeenCalledWith('fresh-token');
    });

    test('a token renewal that failed leaves a device that is still registered ready', async () => {
      const { device, deps, session } = await startedSession();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(deps.fetchVoiceToken).mockRejectedValueOnce(
        new Error('Session expired'),
      );

      device.emit('tokenWillExpire');
      await vi.runAllTimersAsync();

      expect(device.updateToken).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
      });
    });
  });

  describe('a device that fails after it started', () => {
    /** What Twilio's device reports once its token has run out. */
    function tokenExpired(): Error {
      return Object.assign(
        new Error(
          'AccessTokenExpired (20104): Access Token expired or expiration date invalid',
        ),
        { code: 20104 },
      );
    }

    /** A device that announces it is registering and never gets there. */
    function stuckRegistering(device: FakeDevice): void {
      device.register.mockImplementationOnce(() => {
        device.emit('registering');
        return new Promise<void>(() => {});
      });
    }

    test('is replaced, with a new token, once Twilio refuses its token', async () => {
      const context = await startedSession();
      const first = context.device;
      vi.mocked(context.deps.fetchVoiceToken).mockResolvedValueOnce(
        'fresh-token',
      );

      first.emit('error', tokenExpired());

      expect(first.destroy).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'connecting',
        phoneError: tokenExpired().message,
      });

      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(context.devices).toHaveLength(2);
      expect(context.devices[1]?.token).toBe('fresh-token');
      expect(context.devices[1]?.register).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
      });
    });

    test('a token refused after the computer slept is replaced, whatever the late renewal did', async () => {
      const context = await startedSession();
      const first = context.device;

      // On waking, the late warning renews the token on a device that has
      // already lost its connection, which then reports the old one expired
      // and goes back to registering for good.
      first.emit('tokenWillExpire');
      await vi.advanceTimersByTimeAsync(0);
      first.emit('error', tokenExpired());
      first.emit('registering');
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(first.updateToken).toHaveBeenCalledOnce();
      expect(first.destroy).toHaveBeenCalledOnce();
      expect(context.devices).toHaveLength(2);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('a device stuck registering past the bound is replaced', async () => {
      const context = await startedSession();
      const first = context.device;

      first.emit('registering');
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS - 1);
      expect(first.destroy).not.toHaveBeenCalled();
      expect(context.state.deviceStatus).toBe('connecting');

      await vi.advanceTimersByTimeAsync(1);
      expect(first.destroy).toHaveBeenCalledOnce();
      expect(context.state).toMatchObject({
        deviceStatus: 'connecting',
        phoneError: 'The phone took too long to connect',
      });

      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);
      expect(context.devices).toHaveLength(2);
      expect(context.state).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
      });
    });

    test('a device that lost its connection and stays unregistered is replaced', async () => {
      const context = await startedSession();
      const first = context.device;

      first.emit('unregistered');
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS + FIRST_WAIT_MS);

      expect(first.destroy).toHaveBeenCalledOnce();
      expect(context.devices).toHaveLength(2);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('a first registration that never completes is replaced', async () => {
      const devices: FakeDevice[] = [];
      const context = setup({
        createDevice: vi.fn((token: string) => {
          const device = new FakeDevice(token);
          if (devices.length === 0) {
            stuckRegistering(device);
          }
          devices.push(device);
          return device;
        }),
      });

      // Not awaited: the first registration never settles.
      void context.session.start();
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS + FIRST_WAIT_MS);

      expect(devices[0]?.destroy).toHaveBeenCalledOnce();
      expect(devices).toHaveLength(2);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('a device Twilio reconnects within the bound is kept', async () => {
      const context = await startedSession();
      const first = context.device;

      first.emit('unregistered');
      first.emit('registering');
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS - 1);
      first.emit('registered');
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS * 4);

      expect(first.destroy).not.toHaveBeenCalled();
      expect(context.devices).toHaveLength(1);
      expect(context.state).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
      });
    });

    test('an error the device recovers from by itself does not replace it', async () => {
      const context = await startedSession();
      const first = context.device;

      first.emit('error', new Error('31005: Connection lost'));
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS * 4);

      expect(first.destroy).not.toHaveBeenCalled();
      expect(context.devices).toHaveLength(1);
    });

    test('a token that cannot be fetched while replacing is tried again with backoff', async () => {
      const context = await startedSession();
      const attemptedAt: number[] = [];
      vi.mocked(context.deps.fetchVoiceToken).mockImplementation(async () => {
        attemptedAt.push(Date.now());
        if (attemptedAt.length < 3) {
          throw httpError(429, 'Rate limit exceeded. Try again in 20 seconds.');
        }
        return 'fresh-token';
      });

      context.device.emit('error', tokenExpired());
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS * 7);

      const waits = attemptedAt
        .slice(1)
        .map((at, i) => at - (attemptedAt[i] ?? Number.NaN));
      expect(waits).toEqual([FIRST_WAIT_MS * 2, FIRST_WAIT_MS * 4]);
      expect(context.devices).toHaveLength(2);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('a device that fails again soon after registering waits longer each time, up to a cap', async () => {
      const context = await startedSession();
      const createdAt: number[] = [];
      vi.mocked(context.deps.createDevice).mockImplementation((token) => {
        createdAt.push(Date.now());
        const device = new FakeDevice(token);
        context.devices.push(device);
        // Registers, then has its token refused at once, as one minted with
        // a key Twilio does not accept would.
        device.register.mockImplementation(async () => {
          device.emit('registered');
          device.emit('error', tokenExpired());
        });
        return device;
      });

      context.device.emit('error', tokenExpired());
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS * 4);

      const waits = createdAt
        .slice(1)
        .map((at, i) => at - (createdAt[i] ?? Number.NaN));
      expect(waits.slice(0, 6)).toEqual([
        FIRST_WAIT_MS * 2,
        FIRST_WAIT_MS * 4,
        FIRST_WAIT_MS * 8,
        FIRST_WAIT_MS * 16,
        LONGEST_WAIT_MS,
        LONGEST_WAIT_MS,
      ]);
    });

    test('a device that stayed registered long enough is replaced after the shortest wait again', async () => {
      const context = await startedSession();

      context.device.emit('error', tokenExpired());
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);
      const second = context.devices[1];
      if (!second) throw new Error('No second device');
      await vi.advanceTimersByTimeAsync(STEADY_REGISTRATION_MS);

      second.emit('error', tokenExpired());
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(context.devices).toHaveLength(3);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('never ends a connected call: the device is replaced once the call is over', async () => {
      const context = await startedSession();
      const first = context.device;
      const call = await answeredCall(first, context.session);

      first.emit('error', tokenExpired());
      first.emit('registering');
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS * 4);

      expect(first.destroy).not.toHaveBeenCalled();
      expect(call.disconnect).not.toHaveBeenCalled();
      expect(context.devices).toHaveLength(1);
      expect(context.state.callStatus).toBe('connected');

      call.drop();
      expect(first.destroy).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      expect(context.devices).toHaveLength(2);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('a device that replaced one held for a call still has to register in time', async () => {
      const context = await startedSession();
      const first = context.device;
      vi.mocked(context.deps.createDevice).mockImplementation((token) => {
        const device = new FakeDevice(token);
        if (context.devices.length === 1) {
          // Hangs without a word: no error, never registered.
          stuckRegistering(device);
        }
        context.devices.push(device);
        return device;
      });
      const call = await answeredCall(first, context.session);

      first.emit('error', tokenExpired());
      first.emit('registering');
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);
      call.drop();
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);

      const second = context.devices[1];
      if (!second) throw new Error('No second device');
      expect(context.state.deviceStatus).toBe('connecting');

      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS - 1);
      expect(second.destroy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1 + FIRST_WAIT_MS * 2);
      expect(second.destroy).toHaveBeenCalledOnce();
      expect(context.devices).toHaveLength(3);
      expect(context.state.deviceStatus).toBe('ready');
    });

    test('never replaces a device a call is being dialed through', async () => {
      const grant = deferred<string>();
      const context = await startedSession({
        requestOutboundGrant: vi.fn(() => grant.promise),
      });
      const first = context.device;

      const dialing = context.session.makeCall('+15550100123', line);
      first.emit('error', tokenExpired());
      await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS);
      expect(first.destroy).not.toHaveBeenCalled();

      grant.resolve('a-grant-token');
      await dialing;
      expect(first.connect).toHaveBeenCalledOnce();
      expect(first.destroy).not.toHaveBeenCalled();

      first.nextCall.drop();
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);
      expect(first.destroy).toHaveBeenCalledOnce();
      expect(context.devices).toHaveLength(2);
    });

    test('a dial refused while the device waits to be replaced lets it be replaced', async () => {
      const grant = deferred<string>();
      const context = await startedSession({
        requestOutboundGrant: vi.fn(() => grant.promise),
      });
      const first = context.device;

      const dialing = context.session.makeCall('+15550100123', line);
      first.emit('error', tokenExpired());
      grant.reject(
        refusal('line-not-allowed', 'You may not call from this line'),
      );
      await dialing;

      expect(first.destroy).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);
      expect(context.devices).toHaveLength(2);
    });

    test('what a device reports as it is destroyed is ignored', async () => {
      const context = await startedSession();
      const before = context.states.length;

      context.device.emit('error', tokenExpired());
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS * 4);

      // It reports going unregistered, which is not the phone going offline.
      expect(
        context.states.slice(before).map((state) => state.deviceStatus),
      ).toEqual(['error', 'connecting', 'connecting', 'ready']);
      expect(context.devices).toHaveLength(2);
    });

    test('stops watching the device once disposed', async () => {
      const context = await startedSession();
      context.device.emit('registering');

      context.session.dispose();
      await vi.advanceTimersByTimeAsync(REGISTRATION_BOUND_MS * 4);

      expect(context.devices).toHaveLength(1);
      expect(context.deps.fetchVoiceToken).toHaveBeenCalledOnce();
    });
  });

  describe('outgoing calls', () => {
    test('asks for a grant to call from the chosen line, dials on it, and connects when Twilio accepts', async () => {
      const { device, session, deps } = await startedSession();
      const call = device.nextCall;

      await session.makeCall('+15550100199', line);

      expect(deps.requestOutboundGrant).toHaveBeenCalledWith(
        '+15550100199',
        line,
      );
      // The grant is all Twilio is told: the number and the line are its.
      expect(device.connect).toHaveBeenCalledWith({
        params: { type: 'outbound-pstn', grant: 'a-grant-token' },
      });
      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: '+15550100199',
      });

      call.emit('ringing');
      expect(session.getState().callStatus).toBe('ringing-out');

      call.accept();
      expect(session.getState().callStatus).toBe('connected');
    });

    test('shows the call as connecting while the grant is asked for', async () => {
      const { device, session, deps } = await startedSession();
      const grant = deferred<string>();
      vi.mocked(deps.requestOutboundGrant).mockReturnValueOnce(grant.promise);

      const dialing = session.makeCall('+15550100199', line);

      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: '+15550100199',
      });
      expect(device.connect).not.toHaveBeenCalled();

      grant.resolve('a-grant-token');
      await dialing;
      expect(device.connect).toHaveBeenCalledOnce();
    });

    test('a refused grant ends the attempt with the reason the controller gave, and dials nothing', async () => {
      const { device, session, deps } = await startedSession();
      vi.mocked(deps.requestOutboundGrant).mockRejectedValueOnce(
        refusal(
          'line-not-allowed',
          'You are not allowed to call from that number',
        ),
      );

      await session.makeCall('+15550100199', line);

      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: '+15550100199',
        callError: 'You are not allowed to call from that number',
      });
    });

    test('a grant that could not be asked for reads as a call that could not start', async () => {
      const { device, session, deps } = await startedSession();
      vi.mocked(deps.requestOutboundGrant).mockRejectedValueOnce(new Error(''));

      await session.makeCall('+15550100199', line);

      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        callError: 'The call could not be started',
      });
    });

    test('a second dial while the grant is asked for is refused; one grant, one call', async () => {
      const { device, session, deps } = await startedSession();
      const grant = deferred<string>();
      vi.mocked(deps.requestOutboundGrant).mockReturnValueOnce(grant.promise);

      const first = session.makeCall('+15550100199', line);
      await session.makeCall('+15550100198', line);

      expect(session.getState()).toMatchObject({
        dialedNumber: '+15550100199',
        callError: 'A call is already in progress',
      });

      grant.resolve('a-grant-token');
      await first;
      expect(deps.requestOutboundGrant).toHaveBeenCalledOnce();
      expect(device.connect).toHaveBeenCalledOnce();
    });

    test('an offer answered while the grant is asked for is not taken: the dial keeps the phone', async () => {
      const { device, session, deps } = await startedSession();
      const grant = deferred<string>();
      vi.mocked(deps.requestOutboundGrant).mockReturnValueOnce(grant.promise);

      const dialing = session.makeCall('+15550100199', line);
      await session.answerOffer('CAconv1');
      grant.resolve('a-grant-token');
      await dialing;

      expect(deps.requestAnswerGrant).not.toHaveBeenCalled();
      expect(device.connect).toHaveBeenCalledOnce();
      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: '+15550100199',
        offerAnswer: null,
      });
    });

    test('refuses to dial before the device is ready', async () => {
      const { session, deps } = setup();

      await session.makeCall('+15550100199', line);

      expect(deps.createDevice).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: '+15550100199',
        callError: 'The phone is not ready',
      });
    });

    test('never asks for a call that has no line to leave from', async () => {
      const { device, session, deps } = await startedSession();

      await session.makeCall('+15550100199', '');

      expect(deps.requestOutboundGrant).not.toHaveBeenCalled();
      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: '+15550100199',
        callError: 'Choose a number to call from',
      });
    });

    test('reports a call the device could not start', async () => {
      const { device, session } = await startedSession();
      device.connect.mockRejectedValueOnce(
        new Error('31002: Connection failed'),
      );

      await session.makeCall('+15550100199', line);

      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: '+15550100199',
        callError: '31002: Connection failed',
      });
    });

    test('asks the controller to end the call, then drops the leg', async () => {
      const { device, session, deps } = await startedSession();
      const call = device.nextCall;
      call.parameters.CallSID = 'CA_out';
      await session.makeCall('+15550100199', line);
      call.accept();

      await session.hangUp();

      expect(deps.requestHangup).toHaveBeenCalledWith('CA_out');
      expect(call.disconnect).toHaveBeenCalledOnce();
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        isEndingCall: false,
      });
    });

    test('drops the leg even when the controller cannot be reached', async () => {
      const { device, session, deps } = await startedSession();
      const call = device.nextCall;
      call.parameters.CallSID = 'CA_out';
      vi.mocked(deps.requestHangup).mockRejectedValueOnce(
        new Error('Request failed with status 502'),
      );
      await session.makeCall('+15550100199', line);
      call.accept();

      await session.hangUp();

      expect(call.disconnect).toHaveBeenCalledOnce();
      expect(session.getState().callError).toBe(
        'Request failed with status 502',
      );
    });

    test('drops a leg Twilio has not named yet without asking the controller', async () => {
      const { device, session, deps } = await startedSession();
      const call = device.nextCall;
      await session.makeCall('+15550100199', line);

      await session.hangUp();

      expect(deps.requestHangup).not.toHaveBeenCalled();
      expect(call.disconnect).toHaveBeenCalledOnce();
    });

    test('ignores a second hangup while one is in flight', async () => {
      const { device, session, deps } = await startedSession();
      const call = device.nextCall;
      call.parameters.CallSID = 'CA_out';
      let release: () => void = () => {};
      vi.mocked(deps.requestHangup).mockImplementationOnce(
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      await session.makeCall('+15550100199', line);
      call.accept();

      const first = session.hangUp();
      await session.hangUp();
      release();
      await first;

      expect(deps.requestHangup).toHaveBeenCalledOnce();
      expect(call.disconnect).toHaveBeenCalledOnce();
    });

    describe('when the leg drops before the controller answers', () => {
      async function endingCall() {
        const answer = deferred<void>();
        const context = await startedSession({
          requestHangup: vi.fn(() => answer.promise),
        });
        const call = context.device.nextCall;
        call.parameters.CallSID = 'CA_out';
        await context.session.makeCall('+15550100199', line);
        call.accept();

        const ending = context.session.hangUp();
        // The controller ended the leg, and Twilio said so first.
        call.drop();
        return { ...context, call, answer, ending };
      }

      test('the call ends, then clears, as one hung up the slower way', async () => {
        const { session, answer, ending } = await endingCall();

        answer.resolve();
        await ending;

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          isEndingCall: false,
        });
        vi.advanceTimersByTime(ENDED_DISPLAY_MS);
        expect(session.getState()).toMatchObject({
          callStatus: 'idle',
          dialedNumber: null,
        });
      });

      test('a controller that then fails says so while the call shows as ended', async () => {
        const { session, answer, ending } = await endingCall();

        answer.reject(new Error('Request failed with status 502'));
        await ending;

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          callError: 'Request failed with status 502',
        });
      });

      test('a failure that comes once the call has left the screen is not shown', async () => {
        const { session, answer, ending } = await endingCall();
        vi.advanceTimersByTime(ENDED_DISPLAY_MS);

        answer.reject(new Error('Request failed with status 502'));
        await ending;

        expect(session.getState()).toMatchObject({
          callStatus: 'idle',
          callError: null,
        });
      });

      test.each(['ended the call', 'failed'])(
        'a controller that %s once the next call is being answered leaves that call alone',
        async (outcome) => {
          const { device, session, answer, ending } = await endingCall();
          const next = new FakeCall({ CallSid: 'CA_in' });
          device.nextCall = next;
          await session.answerOffer('CAconv1');

          if (outcome === 'failed') {
            answer.reject(new Error('Request failed with status 502'));
          } else {
            answer.resolve();
          }
          await ending;

          expect(next.disconnect).not.toHaveBeenCalled();
          expect(session.getState()).toMatchObject({
            callStatus: 'connecting',
            dialedNumber: null,
            callError: null,
          });
          next.accept();
          expect(session.getState().callStatus).toBe('connected');
        },
      );
    });
  });

  describe("the phone's problem and the call's", () => {
    test("a refused token is the phone's, not the call's", async () => {
      const { device, session } = await startedSession();
      await answeredCall(device, session);

      device.emit(
        'error',
        Object.assign(new Error('AccessTokenExpired'), { code: 20104 }),
      );

      expect(session.getState()).toMatchObject({
        deviceStatus: 'error',
        phoneError: 'AccessTokenExpired',
        callStatus: 'connected',
        callError: null,
      });
    });

    test("a call's error is not the phone's, and goes when the call leaves the screen", async () => {
      const { device, session } = await startedSession();
      const call = device.nextCall;
      await session.makeCall('+15550100199', line);
      call.accept();

      call.emit('error', new Error('31003: Media issue'));
      expect(session.getState()).toMatchObject({
        deviceStatus: 'ready',
        phoneError: null,
        callError: '31003: Media issue',
      });

      call.disconnect();
      expect(session.getState().callError).toBe('31003: Media issue');
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: null,
        callError: null,
      });
    });

    test('an error from a call that has left the screen is not said of the next one', async () => {
      const { device, session } = await startedSession();
      const first = device.nextCall;
      await session.makeCall('+15550100199', line);
      first.accept();
      first.disconnect();
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);

      first.emit('error', new Error('31003: Media issue'));
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        callError: null,
      });

      await answeredCall(device, session);
      first.emit('error', new Error('31003: Media issue'));

      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        callError: null,
      });
    });

    test('a call that was not placed keeps its number and reason until dismissed', async () => {
      const { session, deps } = await startedSession();
      vi.mocked(deps.requestOutboundGrant).mockRejectedValueOnce(
        refusal(
          'line-not-allowed',
          'You are not allowed to call from that number',
        ),
      );
      await session.makeCall('+15550100199', line);

      vi.advanceTimersByTime(ENDED_DISPLAY_MS * 10);
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: '+15550100199',
        callError: 'You are not allowed to call from that number',
      });

      session.dismissCallError();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: null,
        callError: null,
      });
    });

    test('a call that was not placed gives way to the next offer answered', async () => {
      const { session } = await startedSession();
      await session.makeCall('+15550100199', '');

      await session.answerOffer('CAconv1');

      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: null,
        callError: null,
      });
    });

    test('a call that was not placed gives way to the next one placed', async () => {
      const { session } = await startedSession();
      await session.makeCall('+15550100199', '');

      await session.makeCall('+15550100198', line);

      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: '+15550100198',
        callError: null,
      });
    });

    test('a dial refused during a call is said on that call, which keeps its number', async () => {
      const { device, session } = await startedSession();
      const call = device.nextCall;
      await session.makeCall('+15550100199', line);
      call.accept();

      await session.makeCall('+15550100198', line);

      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        dialedNumber: '+15550100199',
        callError: 'A call is already in progress',
      });
    });

    test('a dial refused while a call shows as ended takes its place', async () => {
      const { device, session } = await startedSession();
      const call = await answeredCall(device, session);
      call.drop();
      expect(session.getState().callStatus).toBe('disconnected');

      await session.makeCall('+15550100199', '');
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);

      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        dialedNumber: '+15550100199',
        callError: 'Choose a number to call from',
      });
    });

    test('dismissing leaves a call on screen alone', async () => {
      const { device, session } = await startedSession();
      const call = device.nextCall;
      await session.makeCall('+15550100199', line);
      call.accept();
      call.emit('error', new Error('31003: Media issue'));

      session.dismissCallError();

      expect(session.getState()).toMatchObject({
        dialedNumber: '+15550100199',
        callError: '31003: Media issue',
      });
    });
  });

  describe('during a call', () => {
    async function connectedCall() {
      const context = await startedSession();
      const call = context.device.nextCall;
      await context.session.makeCall('+15550100199', line);
      call.accept();
      return { ...context, call };
    }

    test('mutes and unmutes through the call', async () => {
      const { session, call } = await connectedCall();

      session.toggleMute();
      expect(call.mute).toHaveBeenLastCalledWith(true);
      expect(session.getState().isMuted).toBe(true);

      session.toggleMute();
      expect(call.mute).toHaveBeenLastCalledWith(false);
      expect(session.getState().isMuted).toBe(false);
    });

    test('sends keypad digits to the call', async () => {
      const { session, call } = await connectedCall();

      session.sendDigits('1#');

      expect(call.sendDigits).toHaveBeenCalledWith('1#');
    });

    test('does nothing with digits or mute when no call is connected', async () => {
      const { session, device } = await startedSession();
      const call = new FakeCall({ CallSid: 'CA_in' });
      device.nextCall = call;
      // Answered, and still joining.
      await session.answerOffer('CAconv1');

      session.toggleMute();
      session.sendDigits('1');

      expect(call.mute).not.toHaveBeenCalled();
      expect(call.sendDigits).not.toHaveBeenCalled();
    });

    test('keeps the error of a call that stays up and ends one that closed', async () => {
      const { session, call } = await connectedCall();

      call.emit('error', new Error('31003: Media issue'));
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        callError: '31003: Media issue',
      });

      call.disconnect();
      expect(session.getState().callStatus).toBe('disconnected');
    });
  });

  describe('holding a call', () => {
    async function connectedCall(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await startedSession(overrides);
      const call = context.device.nextCall;
      call.parameters = { CallSID: 'CAleg1' };
      await context.session.makeCall('+15555550123', line);
      call.accept();
      return { ...context, call };
    }

    test('asks the controller, and shows the hold once it answers', async () => {
      const answer = deferred<boolean>();
      const { session, deps } = await connectedCall({
        requestHold: vi.fn(() => answer.promise),
      });

      const holding = session.toggleHold();
      expect(deps.requestHold).toHaveBeenCalledWith('CAleg1', true);
      expect(session.getState()).toMatchObject({
        isOnHold: false,
        isHoldPending: true,
      });

      answer.resolve(true);
      await holding;
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        isOnHold: true,
        isHoldPending: false,
      });
    });

    test('takes a held call off hold', async () => {
      const { session, deps } = await connectedCall();

      await session.toggleHold();
      await session.toggleHold();

      expect(deps.requestHold).toHaveBeenLastCalledWith('CAleg1', false);
      expect(session.getState().isOnHold).toBe(false);
    });

    test('a second press while the first is in flight asks nothing more', async () => {
      const answer = deferred<boolean>();
      const { session, deps } = await connectedCall({
        requestHold: vi.fn(() => answer.promise),
      });

      const first = session.toggleHold();
      const second = session.toggleHold();
      answer.resolve(true);
      await Promise.all([first, second]);

      expect(deps.requestHold).toHaveBeenCalledOnce();
      expect(session.getState().isOnHold).toBe(true);
    });

    test('shows what the controller says, not what was pressed', async () => {
      const { session } = await connectedCall({
        requestHold: vi.fn(async () => false),
      });

      await session.toggleHold();

      expect(session.getState().isOnHold).toBe(false);
    });

    test('reports a hold that failed, leaves the call as it was and can try again', async () => {
      const requestHold = vi
        .fn<TelephonySessionDeps['requestHold']>()
        .mockRejectedValueOnce(
          refusal('provider-error', 'The phone provider refused'),
        )
        .mockResolvedValueOnce(true);
      const { session } = await connectedCall({ requestHold });

      await session.toggleHold();
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        isOnHold: false,
        isHoldPending: false,
        callError: 'The phone provider refused',
      });

      await session.toggleHold();
      expect(session.getState()).toMatchObject({
        isOnHold: true,
        callError: null,
      });
    });

    test('reports a resume that failed and keeps the call held', async () => {
      const requestHold = vi
        .fn<TelephonySessionDeps['requestHold']>()
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce('unreachable');
      const { session } = await connectedCall({ requestHold });

      await session.toggleHold();
      await session.toggleHold();

      expect(session.getState()).toMatchObject({
        isOnHold: true,
        isHoldPending: false,
        callError: 'The call could not be taken off hold',
      });
    });

    test('does nothing while the call is still joining', async () => {
      const { session, deps } = await startedSession();
      await session.answerOffer('CAconv1');

      await session.toggleHold();

      expect(deps.requestHold).not.toHaveBeenCalled();
      expect(session.getState().isHoldPending).toBe(false);
    });

    test('hold and mute do not touch each other', async () => {
      const { session } = await connectedCall();

      session.toggleMute();
      await session.toggleHold();
      expect(session.getState()).toMatchObject({
        isMuted: true,
        isOnHold: true,
      });

      session.toggleMute();
      expect(session.getState()).toMatchObject({
        isMuted: false,
        isOnHold: true,
      });

      await session.toggleHold();
      session.toggleMute();
      expect(session.getState()).toMatchObject({
        isMuted: true,
        isOnHold: false,
      });
    });

    test('hanging up a held call ends it like any other', async () => {
      const { session, deps, call } = await connectedCall();
      await session.toggleHold();

      await session.hangUp();

      expect(deps.requestHangup).toHaveBeenCalledWith('CAleg1');
      expect(call.disconnect).toHaveBeenCalledOnce();
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'ended',
        isOnHold: false,
      });
    });

    test('the held party hanging up ends the call and the hold with it', async () => {
      const { session, call } = await connectedCall();
      await session.toggleHold();

      call.emit('disconnect');

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        isOnHold: false,
        isHoldPending: false,
      });
    });

    test('an answer that comes after the call ended changes nothing', async () => {
      const answer = deferred<boolean>();
      const { session, call } = await connectedCall({
        requestHold: vi.fn(() => answer.promise),
      });

      const holding = session.toggleHold();
      call.emit('disconnect');
      answer.resolve(true);
      await holding;

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        isOnHold: false,
        isHoldPending: false,
      });
    });
  });

  describe('transferring a call', () => {
    const morgan = { id: 'user-9', name: 'Morgan Reyes' };
    const avery = { id: 'user-8', name: 'Avery Stone' };
    const answered = {
      conversationUuid: 'CAcall1',
      targetUserId: 'user-9',
      status: 'completed',
    } as const;
    const failed = {
      conversationUuid: 'CAcall1',
      targetUserId: 'user-9',
      status: 'failed',
    } as const;

    async function connectedCall(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await startedSession(overrides);
      const call = context.device.nextCall;
      call.parameters = { CallSID: 'CAleg1' };
      await context.session.makeCall('+15555550123', line);
      call.accept();
      return { ...context, call };
    }

    /** Morgan's softphone is ringing for the call. */
    async function transferringCall(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await connectedCall(overrides);
      await context.session.transferTo(morgan);
      return context;
    }

    test('shows the transfer while the controller rings the teammate', async () => {
      const answer = deferred<{ conversationUuid: string }>();
      const { session, deps } = await connectedCall({
        requestTransfer: vi.fn(() => answer.promise),
      });

      const transferring = session.transferTo(morgan);
      expect(deps.requestTransfer).toHaveBeenCalledWith(
        'CAleg1',
        'user-9',
        false,
      );
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        isOnHold: false,
        transfer: {
          targetUserId: 'user-9',
          targetName: 'Morgan Reyes',
          askFirst: false,
          status: 'requesting',
        },
      });

      answer.resolve({ conversationUuid: 'CAcall1' });
      await transferring;
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        isOnHold: true,
        transfer: { targetUserId: 'user-9', status: 'ringing' },
      });
    });

    test('a leg released after the teammate answered reads as transferred, not ended', async () => {
      const { session, call } = await transferringCall();

      session.applyTransferOutcome(answered);
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        transfer: { status: 'answered' },
      });

      call.emit('disconnect');
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'transferred',
        transfer: null,
        isOnHold: false,
      });

      vi.advanceTimersByTime(ENDED_DISPLAY_MS);
      expect(session.getState().callStatus).toBe('idle');
    });

    test('the call after a transferred one ends as ended', async () => {
      const { session, device, call } = await transferringCall();
      session.applyTransferOutcome(answered);
      call.emit('disconnect');
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);

      const next = new FakeCall({ CallSID: 'CAleg7' });
      device.nextCall = next;
      await session.makeCall('+15555550123', line);
      next.accept();
      next.emit('disconnect');

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'ended',
      });
    });

    test('an outcome that arrives after the leg dropped still reads as transferred', async () => {
      const { session, call } = await transferringCall();

      call.emit('disconnect');
      expect(session.getState().endReason).toBe('ended');

      vi.advanceTimersByTime(ENDED_DISPLAY_MS - 100);
      session.applyTransferOutcome(answered);
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'transferred',
      });

      // "Call transferred" gets its own moment on screen.
      vi.advanceTimersByTime(ENDED_DISPLAY_MS - 100);
      expect(session.getState().callStatus).toBe('disconnected');
      vi.advanceTimersByTime(100);
      expect(session.getState().callStatus).toBe('idle');
    });

    test('an outcome that arrives once the call has left the screen is ignored', async () => {
      const { session, call, states } = await transferringCall();
      call.emit('disconnect');
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);
      const reported = states.length;

      session.applyTransferOutcome(answered);
      session.applyTransferOutcome(failed);

      expect(states).toHaveLength(reported);
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        endReason: 'ended',
      });
    });

    test.each([
      ['declined', 'Morgan Reyes declined the call'],
      ['no-answer', 'Morgan Reyes did not answer'],
      ['unavailable', 'Morgan Reyes could not be reached'],
      [undefined, 'Morgan Reyes could not be reached'],
    ] as const)(
      'a transfer that failed as %s brings the call back and says why',
      async (reason, notice) => {
        const { session } = await transferringCall();

        session.applyTransferOutcome({ ...failed, reason });

        expect(session.getState()).toMatchObject({
          callStatus: 'connected',
          transfer: null,
          isOnHold: false,
          notice,
        });
      },
    );

    test('the next hold or transfer clears what the last transfer said', async () => {
      const { session } = await transferringCall();
      session.applyTransferOutcome({ ...failed, reason: 'declined' });

      await session.toggleHold();

      expect(session.getState()).toMatchObject({
        isOnHold: true,
        notice: null,
      });
    });

    test('a failure that overtakes the controller answer is not undone by it', async () => {
      const answer = deferred<{ conversationUuid: string }>();
      const { session } = await connectedCall({
        requestTransfer: vi.fn(() => answer.promise),
      });
      const transferring = session.transferTo(morgan);

      session.applyTransferOutcome({ ...failed, reason: 'declined' });
      answer.resolve({ conversationUuid: 'CAcall1' });
      await transferring;

      expect(session.getState()).toMatchObject({
        transfer: null,
        isOnHold: false,
        notice: 'Morgan Reyes declined the call',
      });
    });

    test('a refusal that follows the outcome does not replace what it said', async () => {
      const answer = deferred<{ conversationUuid: string }>();
      const { session } = await connectedCall({
        requestTransfer: vi.fn(() => answer.promise),
      });
      const transferring = session.transferTo(morgan);

      session.applyTransferOutcome({ ...failed, reason: 'declined' });
      answer.reject(
        refusal('no-transfer-pending', 'No transfer is ringing for this call'),
      );
      await transferring;

      expect(session.getState()).toMatchObject({
        transfer: null,
        notice: 'Morgan Reyes declined the call',
      });
    });

    test.each([
      [
        'target-offline',
        'That teammate is not online',
        'Morgan Reyes is not online',
      ],
      [
        'target-on-call',
        'That teammate is already on the call',
        'Morgan Reyes is already on this call',
      ],
      [
        'target-busy',
        'That teammate is on another call',
        'Morgan Reyes is on another call',
      ],
      [
        'target-dnd',
        'That teammate does not want to be disturbed',
        'Morgan Reyes does not want to be disturbed',
      ],
      [
        'not-connected',
        'The call is not connected',
        'The call is not connected',
      ],
    ])(
      'a transfer refused as %s says so with the teammate named',
      async (code, message, notice) => {
        const { session } = await connectedCall({
          requestTransfer: vi.fn(async () => {
            throw refusal(code, message);
          }),
        });

        await session.transferTo(morgan);

        expect(session.getState()).toMatchObject({
          callStatus: 'connected',
          transfer: null,
          notice,
        });
      },
    );

    test('a refused transfer leaves a call that was held on hold', async () => {
      const { session } = await connectedCall({
        requestTransfer: vi.fn(async () => {
          throw refusal('target-offline', 'That teammate is not online');
        }),
      });
      await session.toggleHold();

      await session.transferTo(morgan);

      expect(session.getState()).toMatchObject({
        isOnHold: true,
        transfer: null,
      });
    });

    test('a refusal from a controller that had already touched the hold ends the hold here too', async () => {
      const { session } = await connectedCall({
        requestTransfer: vi.fn(async () => {
          throw refusal(
            'provider-error',
            'The phone provider did not accept the request',
          );
        }),
      });
      await session.toggleHold();

      await session.transferTo(morgan);
      // The failed outcome comes second and finds the attempt settled.
      session.applyTransferOutcome({ ...failed, reason: 'unavailable' });

      expect(session.getState()).toMatchObject({
        isOnHold: false,
        transfer: null,
        notice: 'The phone provider did not accept the request',
      });
    });

    test('a refusal that comes before the outcome leaves it to the outcome to say why', async () => {
      const { session } = await connectedCall({
        requestTransfer: vi.fn(async () => {
          throw refusal(
            'no-transfer-pending',
            'No transfer is ringing for this call',
          );
        }),
      });

      await session.transferTo(morgan);
      expect(session.getState()).toMatchObject({
        transfer: null,
        isOnHold: false,
        notice: 'Morgan Reyes could not be reached',
      });

      session.applyTransferOutcome({ ...failed, reason: 'declined' });
      expect(session.getState()).toMatchObject({
        transfer: null,
        notice: 'Morgan Reyes declined the call',
      });
    });

    describe('when the controller answer was lost', () => {
      const unconfirmed =
        'The transfer could not be confirmed. Cancel it to take the call back.';

      async function unconfirmedTransfer(
        overrides: Partial<TelephonySessionDeps> = {},
      ) {
        const context = await connectedCall({
          requestTransfer: vi.fn(async () => {
            throw new Error('Failed to fetch');
          }),
          ...overrides,
        });
        await context.session.transferTo(morgan);
        return context;
      }

      test('the transfer stays on screen, where it can be called off', async () => {
        const { session } = await unconfirmedTransfer();

        expect(session.getState()).toMatchObject({
          callStatus: 'connected',
          transfer: { targetUserId: 'user-9', status: 'ringing' },
          callError: unconfirmed,
        });
      });

      test('a server error leaves it open as well', async () => {
        const { session } = await unconfirmedTransfer({
          requestTransfer: vi.fn(async () => {
            throw Object.assign(new Error('Internal Server Error'), {
              status: 500,
            });
          }),
        });

        expect(session.getState()).toMatchObject({
          transfer: { status: 'ringing' },
          callError: unconfirmed,
        });
      });

      test('an answer that turns the request down without a reason settles it', async () => {
        const { session } = await connectedCall({
          requestTransfer: vi.fn(async () => {
            throw Object.assign(new Error('The session has expired'), {
              status: 401,
            });
          }),
        });

        await session.transferTo(morgan);
        expect(session.getState()).toMatchObject({
          transfer: null,
          notice: 'The session has expired',
          callError: null,
        });

        // Nothing is left waiting for an outcome.
        session.applyTransferOutcome({ ...failed, reason: 'declined' });
        expect(session.getState().notice).toBe('The session has expired');
      });

      test('the teammate answering hands the call over', async () => {
        const { session, call } = await unconfirmedTransfer();

        session.applyTransferOutcome(answered);
        expect(session.getState()).toMatchObject({
          transfer: { status: 'answered' },
          callError: null,
        });

        call.emit('disconnect');
        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('the transfer failing says why in place of the warning', async () => {
        const { session } = await unconfirmedTransfer();

        session.applyTransferOutcome({ ...failed, reason: 'no-answer' });

        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: false,
          notice: 'Morgan Reyes did not answer',
          callError: null,
        });
      });

      test('cancelling calls off a transfer that did go through', async () => {
        const { session, deps } = await unconfirmedTransfer();

        await session.cancelTransfer();

        expect(deps.requestTransferCancel).toHaveBeenCalledWith('CAleg1');
        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: false,
          callError: null,
        });
      });

      test('cancelling one that never began leaves a held call on hold', async () => {
        const { session } = await connectedCall({
          requestTransfer: vi.fn(async () => {
            throw 'offline';
          }),
          requestTransferCancel: vi.fn(async () => {
            throw refusal(
              'no-transfer-pending',
              'No transfer is ringing for this call',
            );
          }),
        });
        await session.toggleHold();
        await session.transferTo(morgan);

        await session.cancelTransfer();

        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: true,
          callError: null,
        });
      });
    });

    test('an outcome for another teammate or another call is not this one', async () => {
      const { session } = await transferringCall();

      session.applyTransferOutcome({ ...failed, targetUserId: 'user-8' });
      session.applyTransferOutcome({
        ...answered,
        conversationUuid: 'CAother',
      });

      expect(session.getState()).toMatchObject({
        transfer: { targetUserId: 'user-9', status: 'ringing' },
        isOnHold: true,
      });
    });

    test('an outcome delivered twice does not settle the transfer that came next', async () => {
      const { session } = await transferringCall();
      session.applyTransferOutcome({ ...failed, reason: 'no-answer' });
      await session.transferTo(avery);

      session.applyTransferOutcome({ ...failed, reason: 'no-answer' });

      expect(session.getState()).toMatchObject({
        transfer: { targetUserId: 'user-8', status: 'ringing' },
        notice: null,
      });
    });

    test('one transfer at a time, and no hold while it rings', async () => {
      const { session, deps } = await transferringCall();

      await session.transferTo(avery);
      await session.toggleHold();

      expect(deps.requestTransfer).toHaveBeenCalledOnce();
      expect(deps.requestHold).not.toHaveBeenCalled();
      expect(session.getState().transfer).toMatchObject({
        targetUserId: 'user-9',
      });
    });

    test('does nothing when no call is connected', async () => {
      const { session, deps } = await startedSession();

      await session.transferTo(morgan);
      await session.cancelTransfer();

      expect(deps.requestTransfer).not.toHaveBeenCalled();
      expect(deps.requestTransferCancel).not.toHaveBeenCalled();
      expect(session.getState().transfer).toBeNull();
    });

    test('cancelling gives the call back', async () => {
      const answer = deferred<void>();
      const { session, deps } = await transferringCall({
        requestTransferCancel: vi.fn(() => answer.promise),
      });

      const cancelling = session.cancelTransfer();
      expect(deps.requestTransferCancel).toHaveBeenCalledWith('CAleg1');
      expect(session.getState().transfer).toMatchObject({
        status: 'cancelling',
      });

      answer.resolve();
      await cancelling;
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        transfer: null,
        isOnHold: false,
        notice: null,
      });
    });

    test('a transfer the controller has not confirmed yet cannot be cancelled', async () => {
      const answer = deferred<{ conversationUuid: string }>();
      const { session, deps } = await connectedCall({
        requestTransfer: vi.fn(() => answer.promise),
      });
      const transferring = session.transferTo(morgan);

      await session.cancelTransfer();
      expect(deps.requestTransferCancel).not.toHaveBeenCalled();
      expect(session.getState().transfer).toMatchObject({
        status: 'requesting',
      });

      answer.resolve({ conversationUuid: 'CAcall1' });
      await transferring;
      await session.cancelTransfer();
      expect(deps.requestTransferCancel).toHaveBeenCalledOnce();
    });

    test('a second cancel while one is in flight asks nothing more', async () => {
      const answer = deferred<void>();
      const { session, deps } = await transferringCall({
        requestTransferCancel: vi.fn(() => answer.promise),
      });

      const first = session.cancelTransfer();
      const second = session.cancelTransfer();
      answer.resolve();
      await Promise.all([first, second]);

      expect(deps.requestTransferCancel).toHaveBeenCalledOnce();
    });

    test('the cancelled outcome and the controller answer settle it once, in either order', async () => {
      const answer = deferred<void>();
      const { session, states } = await transferringCall({
        requestTransferCancel: vi.fn(() => answer.promise),
      });
      const cancelling = session.cancelTransfer();

      session.applyTransferOutcome({ ...failed, reason: 'cancelled' });
      expect(session.getState()).toMatchObject({
        transfer: null,
        isOnHold: false,
        notice: null,
      });
      const reported = states.length;

      answer.resolve();
      await cancelling;
      expect(states).toHaveLength(reported);
    });

    test('a cancel that did not get through goes back to ringing and says so', async () => {
      const { session } = await transferringCall({
        requestTransferCancel: vi.fn(async () => {
          throw new Error('Failed to fetch');
        }),
      });

      await session.cancelTransfer();

      expect(session.getState()).toMatchObject({
        transfer: { targetUserId: 'user-9', status: 'ringing' },
        isOnHold: true,
        callError: 'Failed to fetch',
      });
    });

    test('a cancel that found nothing ringing leaves it to the outcome to say what happened', async () => {
      const { session, call } = await transferringCall({
        requestTransferCancel: vi.fn(async () => {
          throw refusal(
            'no-transfer-pending',
            'No transfer is ringing for this call',
          );
        }),
      });

      await session.cancelTransfer();
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        transfer: null,
        isOnHold: false,
        callError: null,
      });

      session.applyTransferOutcome(answered);
      call.emit('disconnect');
      expect(session.getState().endReason).toBe('transferred');
    });

    test('an answered transfer can no longer be cancelled', async () => {
      const { session, deps } = await transferringCall();
      session.applyTransferOutcome(answered);

      await session.cancelTransfer();

      expect(deps.requestTransferCancel).not.toHaveBeenCalled();
    });

    test('hanging up while the teammate rings leaves the transfer to go on', async () => {
      const { session, deps } = await transferringCall();

      await session.hangUp();
      expect(deps.requestHangup).toHaveBeenCalledWith('CAleg1');
      expect(deps.requestTransferCancel).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'ended',
        transfer: null,
      });

      session.applyTransferOutcome(answered);
      expect(session.getState().endReason).toBe('transferred');
    });

    test('a transfer that fails after the user left has nobody to tell', async () => {
      const { session, states } = await transferringCall();
      await session.hangUp();
      const reported = states.length;

      session.applyTransferOutcome({ ...failed, reason: 'no-answer' });

      expect(states).toHaveLength(reported);
      expect(session.getState().notice).toBeNull();
    });

    test('an outcome from the last call does not mark the next one', async () => {
      const { session, device, call } = await transferringCall();
      call.emit('disconnect');

      // Dialling again before "Call ended" left the screen.
      const next = new FakeCall({ CallSID: 'CAleg7' });
      device.nextCall = next;
      await session.makeCall('+15555550123', line);
      next.accept();

      session.applyTransferOutcome(answered);
      next.emit('disconnect');

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'ended',
      });
    });

    test('the controller answer for a call that has ended changes nothing', async () => {
      const answer = deferred<{ conversationUuid: string }>();
      const { session, call } = await connectedCall({
        requestTransfer: vi.fn(() => answer.promise),
      });
      const transferring = session.transferTo(morgan);

      call.emit('disconnect');
      answer.resolve({ conversationUuid: 'CAcall1' });
      await transferring;

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        isOnHold: false,
        transfer: null,
      });
    });

    describe("sending the other party to a teammate's voicemail", () => {
      test('asks for it by the leg and the teammate, and says so while it is asked', async () => {
        const answer = deferred<{ conversationUuid: string }>();
        const { session, deps } = await connectedCall({
          requestTransferToVoicemail: vi.fn(() => answer.promise),
        });

        const sending = session.sendToVoicemail(morgan);
        expect(deps.requestTransferToVoicemail).toHaveBeenCalledWith(
          'CAleg1',
          'user-9',
        );
        expect(deps.requestTransfer).not.toHaveBeenCalled();
        expect(session.getState()).toMatchObject({
          callStatus: 'connected',
          isOnHold: false,
          transfer: {
            targetUserId: 'user-9',
            targetName: 'Morgan Reyes',
            askFirst: false,
            toVoicemail: true,
            status: 'requesting',
          },
        });
        // Nothing rings, so there is nothing to call off, and one at a time.
        expect(callControlsOf(session.getState())).toMatchObject({
          canCancelTransfer: false,
          canTransfer: false,
          canHold: false,
        });
        await session.sendToVoicemail(morgan);
        expect(deps.requestTransferToVoicemail).toHaveBeenCalledOnce();

        answer.resolve({ conversationUuid: 'CAcall1' });
        await sending;
      });

      test('once the controller answers, the leg released reads as transferred', async () => {
        const { session, call } = await connectedCall();

        await session.sendToVoicemail(morgan);
        expect(session.getState().transfer).toMatchObject({
          toVoicemail: true,
          status: 'answered',
        });

        call.drop();
        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('the completed outcome before the answer settles it once', async () => {
        const answer = deferred<{ conversationUuid: string }>();
        const { session, call } = await connectedCall({
          requestTransferToVoicemail: vi.fn(() => answer.promise),
        });
        const sending = session.sendToVoicemail(morgan);

        session.applyTransferOutcome(answered);
        answer.resolve({ conversationUuid: 'CAcall1' });
        await sending;
        call.drop();

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('a leg released before the answer still reads as transferred once it comes', async () => {
        const answer = deferred<{ conversationUuid: string }>();
        const { session, call } = await connectedCall({
          requestTransferToVoicemail: vi.fn(() => answer.promise),
        });
        const sending = session.sendToVoicemail(morgan);

        call.drop();
        expect(session.getState().endReason).toBe('ended');
        answer.resolve({ conversationUuid: 'CAcall1' });
        await sending;

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test.each([
        [
          'target-unknown',
          'Nobody here by that id can take a call',
          'Morgan Reyes is no longer on the team',
        ],
        [
          'target-on-call',
          'That teammate is already on the call',
          'Morgan Reyes is already on this call',
        ],
        [
          'transfer-to-self',
          'You cannot transfer a call to yourself',
          'You cannot transfer a call to yourself',
        ],
        [
          'provider-error',
          'The phone provider did not accept the request',
          'The phone provider did not accept the request',
        ],
      ])(
        'a refusal as %s leaves the call with the user and says why',
        async (code, message, notice) => {
          const { session } = await connectedCall({
            requestTransferToVoicemail: vi.fn(async () => {
              throw refusal(code, message);
            }),
          });
          await session.toggleHold();

          await session.sendToVoicemail(morgan);

          expect(session.getState()).toMatchObject({
            callStatus: 'connected',
            transfer: null,
            // Nobody was rung, so the controller did not touch the hold.
            isOnHold: true,
            notice,
          });
          expect(callControlsOf(session.getState()).canTransfer).toBe(true);
          // A refused attempt has no outcome to wait for.
          session.applyTransferOutcome(answered);
          expect(session.getState().transfer).toBeNull();
        },
      );

      test('after a provider refusal the controller ends the call, and the leg going reads as ended', async () => {
        const { session, call } = await connectedCall({
          requestTransferToVoicemail: vi.fn(async () => {
            throw refusal(
              'provider-error',
              'The phone provider did not accept the request',
            );
          }),
        });

        await session.sendToVoicemail(morgan);
        call.drop();

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'ended',
          notice: null,
        });
      });

      test('an answer that does not say is unconfirmed, and the outcome settles it if the call went', async () => {
        const { session, call } = await connectedCall({
          requestTransferToVoicemail: vi.fn(async () => {
            throw new Error('Failed to fetch');
          }),
        });

        await session.sendToVoicemail(morgan);
        expect(session.getState()).toMatchObject({
          callStatus: 'connected',
          transfer: null,
          notice: null,
          callError:
            'Sending the call to voicemail could not be confirmed. If you are still on the call, try again.',
        });
        // Nothing rings, so there is nothing to cancel; it can be sent again.
        expect(callControlsOf(session.getState())).toMatchObject({
          canCancelTransfer: false,
          canTransfer: true,
        });

        session.applyTransferOutcome(answered);
        call.drop();
        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('does nothing while another transfer is under way', async () => {
        const { session, deps } = await transferringCall();

        await session.sendToVoicemail(avery);

        expect(deps.requestTransferToVoicemail).not.toHaveBeenCalled();
        expect(session.getState().transfer).toMatchObject({
          targetUserId: 'user-9',
          status: 'ringing',
        });
      });
    });
  });

  describe('asking the teammate first', () => {
    const morgan = { id: 'user-9', name: 'Morgan Reyes' };
    const customer = {
      role: 'customer',
      phoneNumber: '+15550100123',
      status: 'on-call',
    } as const;
    const host = { role: 'host', userId: USER_ID, status: 'on-call' } as const;
    const completed = {
      conversationUuid: 'CAleg1',
      targetUserId: 'user-9',
      status: 'completed',
    } as const;
    const failed = {
      conversationUuid: 'CAleg1',
      targetUserId: 'user-9',
      status: 'failed',
    } as const;

    /** A roster for the call this device placed, whose conversation is its leg. */
    function roster(revision: number, extra: Partial<CallParties> = {}) {
      return {
        conversationUuid: 'CAleg1',
        revision,
        parties: [customer, host],
        ...extra,
      } satisfies CallParties;
    }

    function askRoster(revision: number, status: 'ringing' | 'on-call') {
      return roster(revision, {
        held: true,
        ask: { askedBy: USER_ID, userId: 'user-9', status },
      });
    }

    async function connectedCall(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await startedSession({
        requestTransfer: vi.fn(async () => ({ conversationUuid: 'CAleg1' })),
        ...overrides,
      });
      const call = context.device.nextCall;
      call.parameters = { CallSID: 'CAleg1' };
      await context.session.makeCall('+15550100123', line);
      call.accept();
      return { ...context, call };
    }

    /** Morgan rings, and the controller has said so. */
    async function askingMorgan(overrides: Partial<TelephonySessionDeps> = {}) {
      const context = await connectedCall(overrides);
      await context.session.transferTo(morgan, { askFirst: true });
      context.session.applyCallParties(askRoster(2, 'ringing'), null);
      return context;
    }

    /** Morgan answered and talks to the user while the customer waits. */
    async function talkingToMorgan(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await askingMorgan(overrides);
      context.session.applyCallParties(askRoster(3, 'on-call'), null);
      return context;
    }

    test('asks with askFirst and shows the ask ringing, the customer on hold', async () => {
      const { session, deps } = await connectedCall();

      await session.transferTo(morgan, { askFirst: true });

      expect(deps.requestTransfer).toHaveBeenCalledWith(
        'CAleg1',
        'user-9',
        true,
      );
      expect(session.getState()).toMatchObject({
        isOnHold: true,
        transfer: {
          targetUserId: 'user-9',
          targetName: 'Morgan Reyes',
          askFirst: true,
          status: 'ringing',
        },
      });
    });

    test('an ask refused is worded as a transfer refused', async () => {
      const { session } = await connectedCall({
        requestTransfer: vi.fn(async () => {
          throw refusal('target-busy', 'That teammate is on another call');
        }),
      });

      await session.transferTo(morgan, { askFirst: true });

      expect(session.getState()).toMatchObject({
        transfer: null,
        notice: 'Morgan Reyes is on another call',
      });
    });

    test.each([
      ['declined', 'Morgan Reyes declined the call'],
      ['no-answer', 'Morgan Reyes did not answer'],
      ['unavailable', 'Morgan Reyes could not be reached'],
      ['left', 'Morgan Reyes left the call'],
    ] as const)(
      'an ask that ended %s gives the call back and says why',
      async (reason, notice) => {
        const { session } = await talkingToMorgan();

        session.applyTransferOutcome({ ...failed, reason });

        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: false,
          notice,
        });
      },
    );

    test('is not completed before the teammate is on the line', async () => {
      const { session, deps } = await askingMorgan();

      await session.completeTransfer();

      expect(deps.requestTransferComplete).not.toHaveBeenCalled();
      expect(session.getState().transfer?.status).toBe('ringing');
    });

    test('a blind transfer is never completed from here', async () => {
      const { session, deps } = await connectedCall();
      await session.transferTo(morgan);
      session.applyCallParties(askRoster(3, 'on-call'), null);

      await session.completeTransfer();

      expect(deps.requestTransferComplete).not.toHaveBeenCalled();
    });

    test('completing hands the call over once the controller answers', async () => {
      const answer = deferred<void>();
      const { session, deps, call } = await talkingToMorgan({
        requestTransferComplete: vi.fn(() => answer.promise),
      });

      const completing = session.completeTransfer();
      expect(deps.requestTransferComplete).toHaveBeenCalledWith('CAleg1');
      expect(session.getState().transfer?.status).toBe('completing');

      answer.resolve();
      await completing;
      expect(session.getState().transfer?.status).toBe('answered');

      call.emit('disconnect');
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'transferred',
      });
    });

    test('the completed outcome and the answer settle it once, in either order', async () => {
      const answer = deferred<void>();
      const { session, states, call } = await talkingToMorgan({
        requestTransferComplete: vi.fn(() => answer.promise),
      });
      const completing = session.completeTransfer();

      session.applyTransferOutcome(completed);
      expect(session.getState().transfer?.status).toBe('answered');
      const reported = states.length;

      answer.resolve();
      await completing;
      expect(states).toHaveLength(reported);

      call.emit('disconnect');
      expect(session.getState().endReason).toBe('transferred');
    });

    test('while a complete is out, neither it nor a cancel is asked again', async () => {
      const answer = deferred<void>();
      const { session, deps } = await talkingToMorgan({
        requestTransferComplete: vi.fn(() => answer.promise),
      });

      const first = session.completeTransfer();
      await session.completeTransfer();
      await session.cancelTransfer();
      answer.resolve();
      await first;

      expect(deps.requestTransferComplete).toHaveBeenCalledOnce();
      expect(deps.requestTransferCancel).not.toHaveBeenCalled();
    });

    test('a complete that found the ask over clears it, and the outcome says why', async () => {
      const { session } = await talkingToMorgan({
        requestTransferComplete: vi.fn(async () => {
          throw refusal(
            'no-transfer-pending',
            'No transfer is pending for this call',
          );
        }),
      });

      await session.completeTransfer();
      expect(session.getState()).toMatchObject({
        transfer: null,
        isOnHold: false,
        callError: null,
        notice: null,
      });

      session.applyTransferOutcome({ ...failed, reason: 'left' });
      expect(session.getState().notice).toBe('Morgan Reyes left the call');
    });

    test.each([
      [
        refusal('transfer-ringing', 'The teammate has not answered yet'),
        'The teammate has not answered yet',
      ],
      [
        refusal('not-connected', 'The call is not connected'),
        'The call is not connected',
      ],
      [httpError(403, 'Forbidden'), 'Forbidden'],
    ])(
      'a complete turned down says why and leaves the ask as it was (%s)',
      async (error, callError) => {
        const { session, deps } = await talkingToMorgan({
          requestTransferComplete: vi.fn(async () => {
            throw error;
          }),
        });

        await session.completeTransfer();

        expect(session.getState()).toMatchObject({
          transfer: { askFirst: true, status: 'ringing' },
          isOnHold: true,
          callError,
        });
        // Still the user's to complete or call off.
        await session.cancelTransfer();
        expect(deps.requestTransferCancel).toHaveBeenCalledOnce();
      },
    );

    test.each([new Error('Failed to fetch'), httpError(502, 'Bad Gateway')])(
      'a complete with no answer that says says it could not be confirmed (%s)',
      async (error) => {
        const { session } = await talkingToMorgan({
          requestTransferComplete: vi.fn(async () => {
            throw error;
          }),
        });

        await session.completeTransfer();

        expect(session.getState()).toMatchObject({
          transfer: { status: 'ringing' },
          callError:
            'The transfer could not be confirmed. Complete it again, or cancel it to take the call back.',
        });
      },
    );

    test('the answer to a complete for a call that ended meanwhile still marks it transferred', async () => {
      const answer = deferred<void>();
      const { session, call } = await talkingToMorgan({
        requestTransferComplete: vi.fn(() => answer.promise),
      });
      const completing = session.completeTransfer();

      call.emit('disconnect');
      expect(session.getState().endReason).toBe('ended');
      answer.resolve();
      await completing;

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'transferred',
      });
    });

    test('a refusal of a complete for a call that ended meanwhile changes nothing', async () => {
      const answer = deferred<void>();
      const { session, call, states } = await talkingToMorgan({
        requestTransferComplete: vi.fn(() => answer.promise),
      });
      const completing = session.completeTransfer();

      call.emit('disconnect');
      const reported = states.length;
      answer.reject(refusal('call-gone', 'The call has ended'));
      await completing;

      expect(states).toHaveLength(reported);
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        callError: null,
      });
    });

    test('cancelling while the two talk takes the call back with nothing said', async () => {
      const { session, deps } = await talkingToMorgan();

      await session.cancelTransfer();

      expect(deps.requestTransferCancel).toHaveBeenCalledWith('CAleg1');
      expect(session.getState()).toMatchObject({
        transfer: null,
        isOnHold: false,
        notice: null,
        callError: null,
      });
      session.applyTransferOutcome({ ...failed, reason: 'cancelled' });
      expect(session.getState().notice).toBeNull();
    });

    test('asking the same teammate again after a cancel whose roster was missed starts with them ringing', async () => {
      const { session, deps } = await talkingToMorgan();
      await session.cancelTransfer();
      // The roster with no ask that followed the cancel never arrived.

      await session.transferTo(morgan, { askFirst: true });

      const state = session.getState();
      expect(state.transfer).toMatchObject({
        askFirst: true,
        status: 'ringing',
      });
      expect(state.roster?.ask).toBeUndefined();
      expect(callControlsOf(state)).toMatchObject({
        offersComplete: false,
        canCompleteTransfer: false,
        canCancelTransfer: true,
      });
      await session.completeTransfer();
      expect(deps.requestTransferComplete).not.toHaveBeenCalled();

      // The new ask's own roster says when Morgan is on the line.
      session.applyCallParties(askRoster(5, 'on-call'), null);
      expect(callControlsOf(session.getState())).toMatchObject({
        offersComplete: true,
        canCompleteTransfer: true,
      });
    });

    describe("sending the other party to the asked teammate's voicemail", () => {
      test('is not offered while the ask still rings, nor on a blind transfer', async () => {
        const ringing = await askingMorgan();
        await ringing.session.sendAskToVoicemail();
        expect(ringing.deps.requestAskToVoicemail).not.toHaveBeenCalled();

        const blind = await connectedCall();
        await blind.session.transferTo(morgan);
        blind.session.applyCallParties(askRoster(3, 'on-call'), null);
        await blind.session.sendAskToVoicemail();
        expect(blind.deps.requestAskToVoicemail).not.toHaveBeenCalled();
      });

      test('asks for it by the leg, says so while it is out, and the leg released reads as transferred', async () => {
        const answer = deferred<void>();
        const { session, deps, call } = await talkingToMorgan({
          requestAskToVoicemail: vi.fn(() => answer.promise),
        });

        const sending = session.sendAskToVoicemail();
        expect(deps.requestAskToVoicemail).toHaveBeenCalledWith('CAleg1');
        expect(deps.requestTransferComplete).not.toHaveBeenCalled();
        expect(session.getState().transfer).toMatchObject({
          askFirst: true,
          toVoicemail: true,
          status: 'completing',
        });
        // Neither it, Complete nor Cancel can be pressed again meanwhile.
        expect(callControlsOf(session.getState())).toMatchObject({
          offersComplete: true,
          canCompleteTransfer: false,
          canCancelTransfer: false,
        });
        await session.sendAskToVoicemail();
        await session.completeTransfer();
        expect(deps.requestAskToVoicemail).toHaveBeenCalledOnce();
        expect(deps.requestTransferComplete).not.toHaveBeenCalled();

        answer.resolve();
        await sending;
        session.applyTransferOutcome(completed);
        call.drop();
        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('the completed outcome alone marks the call transferred', async () => {
        const answer = deferred<void>();
        const { session, call } = await talkingToMorgan({
          requestAskToVoicemail: vi.fn(() => answer.promise),
        });
        void session.sendAskToVoicemail();

        session.applyTransferOutcome(completed);
        call.drop();

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('a refusal saying the ask is over clears it, and the outcome says why', async () => {
        const { session } = await talkingToMorgan({
          requestAskToVoicemail: vi.fn(async () => {
            throw refusal(
              'no-transfer-pending',
              'No transfer is pending for this call',
            );
          }),
        });

        await session.sendAskToVoicemail();
        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: false,
          callError: null,
        });

        session.applyTransferOutcome({ ...failed, reason: 'left' });
        expect(session.getState().notice).toBe('Morgan Reyes left the call');
      });

      test.each([
        [
          refusal('transfer-ringing', 'The teammate has not answered yet'),
          'The teammate has not answered yet',
        ],
        [
          refusal(
            'provider-error',
            'The phone provider did not accept the request',
          ),
          'The phone provider did not accept the request',
        ],
      ])(
        'any other refusal says why and leaves the ask as it was (%s)',
        async (error, callError) => {
          const { session } = await talkingToMorgan({
            requestAskToVoicemail: vi.fn(async () => {
              throw error;
            }),
          });

          await session.sendAskToVoicemail();

          expect(session.getState()).toMatchObject({
            transfer: { askFirst: true, status: 'ringing' },
            isOnHold: true,
            callError,
          });
          expect(session.getState().transfer?.toVoicemail).toBeUndefined();
        },
      );

      test('an answer that does not say leaves the ask, says it is unconfirmed, and waits for the outcome', async () => {
        const { session, call } = await talkingToMorgan({
          requestAskToVoicemail: vi.fn(async () => {
            throw new Error('Failed to fetch');
          }),
        });

        await session.sendAskToVoicemail();
        expect(session.getState()).toMatchObject({
          transfer: { askFirst: true, status: 'ringing' },
          isOnHold: true,
          callError:
            'Sending the call to voicemail could not be confirmed. Send it again, or cancel it to take the call back.',
        });

        // The other party was on their way after all.
        session.applyTransferOutcome(completed);
        call.drop();
        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'transferred',
        });
      });

      test('a picked teammate after a cancel whose roster was missed starts with no ask shown', async () => {
        const { session, deps } = await talkingToMorgan();
        await session.cancelTransfer();
        // The roster with no ask that followed the cancel never arrived.
        expect(session.getState().roster?.ask).toBeDefined();

        await session.sendToVoicemail(morgan);

        expect(deps.requestTransferToVoicemail).toHaveBeenCalledWith(
          'CAleg1',
          'user-9',
        );
        const state = session.getState();
        expect(state.roster?.ask).toBeUndefined();
        expect(callControlsOf(state).offersComplete).toBe(false);
      });

      test('after a provider refusal the controller ends the call, and the leg going reads as ended', async () => {
        const { session, call } = await talkingToMorgan({
          requestAskToVoicemail: vi.fn(async () => {
            throw refusal(
              'provider-error',
              'The phone provider did not accept the request',
            );
          }),
        });

        await session.sendAskToVoicemail();
        call.drop();

        expect(session.getState()).toMatchObject({
          callStatus: 'disconnected',
          endReason: 'ended',
        });
      });
    });

    test('hanging up while the two talk reads as transferred once the outcome says so', async () => {
      const { session, deps } = await talkingToMorgan();

      await session.hangUp();
      expect(deps.requestHangup).toHaveBeenCalledWith('CAleg1');
      session.applyTransferOutcome(completed);

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'transferred',
      });
    });

    describe('when the outcome was missed', () => {
      test('a roster with no ask after one with it settles the ask quietly, held as it says', async () => {
        const { session } = await talkingToMorgan();

        session.applyCallParties(roster(4), null);

        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: false,
          notice: null,
          rosterNotice: null,
          callError: null,
        });
        // The call is the user's again.
        await session.toggleHold();
        expect(session.getState().isOnHold).toBe(true);
      });

      test('a settling roster that says the customer is held is believed', async () => {
        const { session } = await talkingToMorgan();

        session.applyCallParties(roster(4, { held: true }), null);

        expect(session.getState()).toMatchObject({
          transfer: null,
          isOnHold: true,
        });
      });

      test('a roster with no ask before any with it settles nothing', async () => {
        const { session } = await connectedCall();
        await session.transferTo(morgan, { askFirst: true });

        session.applyCallParties(roster(1), null);

        expect(session.getState()).toMatchObject({
          transfer: { askFirst: true, status: 'ringing' },
          isOnHold: true,
        });
      });

      test('an older roster with the ask does not bring it back', async () => {
        const { session, states } = await talkingToMorgan();
        session.applyCallParties(roster(4), null);
        const reported = states.length;

        session.applyCallParties(askRoster(3, 'on-call'), null);

        expect(states).toHaveLength(reported);
        expect(session.getState().transfer).toBeNull();
      });
    });

    test("a roster's hold does not undo the user's own on an ordinary call", async () => {
      const { session } = await connectedCall();
      await session.toggleHold();

      session.applyCallParties(roster(5), null);
      expect(session.getState().isOnHold).toBe(true);

      await session.toggleHold();
      session.applyCallParties(roster(6, { held: true }), null);
      expect(session.getState().isOnHold).toBe(false);
    });

    test('nothing about an ask outlives its call', async () => {
      const { session, device, call, deps } = await talkingToMorgan();
      call.emit('disconnect');
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);

      const next = new FakeCall({ CallSID: 'CAleg7' });
      device.nextCall = next;
      await session.makeCall('+15550100123', line);
      next.accept();

      expect(session.getState()).toMatchObject({
        transfer: null,
        roster: null,
        isOnHold: false,
      });
      await session.transferTo(morgan);
      expect(deps.requestTransfer).toHaveBeenCalledTimes(2);
    });
  });

  describe('being the teammate asked first', () => {
    const offer = {
      conversationUuid: 'CAconv1',
      from: '+15550100123',
      to: line,
      transferredBy: { userId: 'user-8', askFirst: true },
    };
    const customer = {
      role: 'customer',
      phoneNumber: '+15550100123',
      status: 'on-call',
    } as const;
    const avery = {
      role: 'host',
      userId: 'user-8',
      status: 'on-call',
    } as const;
    const me = { role: 'host', userId: USER_ID, status: 'on-call' } as const;

    async function talkingToAvery() {
      const context = await startedSession();
      const call = await answeredCall(context.device, context.session);
      context.session.applyCallParties(
        {
          conversationUuid: 'CAconv1',
          revision: 3,
          parties: [customer, avery],
          held: true,
          ask: { askedBy: 'user-8', userId: USER_ID, status: 'on-call' },
        },
        offer,
      );
      return { ...context, call };
    }

    test("the ask's roster does not put the teammate's own hold on", async () => {
      const { session } = await talkingToAvery();

      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        isOnHold: false,
        rosterNotice: null,
      });
    });

    test('the roster that hands them the call tells them who did, and holds as it says', async () => {
      const { session } = await talkingToAvery();

      session.applyCallParties(
        {
          conversationUuid: 'CAconv1',
          revision: 5,
          parties: [customer, me],
          held: true,
        },
        offer,
      );

      expect(session.getState()).toMatchObject({
        isOnHold: true,
        notice: null,
        rosterNotice: { kind: 'handed-over', party: { userId: 'user-8' } },
      });
      // The hold is theirs now.
      await session.toggleHold();
      expect(session.getState().isOnHold).toBe(false);
    });

    test('a handover with the customer off hold leaves them off', async () => {
      const { session } = await talkingToAvery();

      session.applyCallParties(
        { conversationUuid: 'CAconv1', revision: 5, parties: [customer, me] },
        offer,
      );

      expect(session.getState()).toMatchObject({
        isOnHold: false,
        rosterNotice: { kind: 'handed-over' },
      });
    });

    test('a handover with no roster before it still names who handed it over', async () => {
      const { device, session } = await startedSession();
      await answeredCall(device, session);

      session.applyCallParties(
        { conversationUuid: 'CAconv1', revision: 6, parties: [customer, me] },
        offer,
      );

      expect(session.getState().rosterNotice).toEqual({
        kind: 'handed-over',
        party: { role: 'host', userId: 'user-8', status: 'on-call' },
      });
    });

    test('the failed outcome they are also sent leaves their call alone', async () => {
      const { session, states } = await talkingToAvery();
      const reported = states.length;

      session.applyTransferOutcome({
        conversationUuid: 'CAconv1',
        targetUserId: USER_ID,
        status: 'failed',
        reason: 'cancelled',
      });

      expect(states).toHaveLength(reported);
    });

    test('sent to their voicemail by the agent who asked, their leg going reads as ended', async () => {
      const { session, call } = await talkingToAvery();

      session.applyTransferOutcome({
        conversationUuid: 'CAconv1',
        targetUserId: USER_ID,
        status: 'failed',
        reason: 'left',
      });
      call.drop();

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        endReason: 'ended',
        notice: null,
      });
    });
  });

  describe('being the teammate added', () => {
    const offer = {
      conversationUuid: 'CAconv1',
      from: '+15550100123',
      to: line,
      addedBy: { userId: 'user-8' },
    };
    const parties = [
      { role: 'customer', phoneNumber: '+15550100123', status: 'on-call' },
      { role: 'host', userId: 'user-8', status: 'on-call' },
      { role: 'added-teammate', userId: USER_ID, status: 'on-call' },
    ] satisfies CallParty[];

    function roster(revision: number, held?: boolean): CallParties {
      return {
        conversationUuid: 'CAconv1',
        revision,
        parties,
        ...(held ? { held } : {}),
      };
    }

    async function addedToCall() {
      const context = await startedSession();
      await answeredCall(context.device, context.session);
      context.session.applyCallParties(roster(3), offer);
      return context;
    }

    test('is on hold while the host holds the call, and off it once the host resumes', async () => {
      const { session } = await addedToCall();
      expect(session.getState().isOnHold).toBe(false);

      session.applyCallParties(roster(4, true), offer);
      expect(session.getState().isOnHold).toBe(true);

      session.applyCallParties(roster(5), offer);
      expect(session.getState().isOnHold).toBe(false);
    });

    test('a roster older than the one shown does not put the hold back', async () => {
      const { session } = await addedToCall();
      session.applyCallParties(roster(5), offer);

      session.applyCallParties(roster(4, true), offer);

      expect(session.getState()).toMatchObject({
        isOnHold: false,
        roster: { revision: 5 },
      });
    });

    test('joining a call the host holds, the first roster puts them on hold', async () => {
      const { device, session } = await startedSession();
      await answeredCall(device, session);

      session.applyCallParties(roster(6, true), offer);

      expect(session.getState().isOnHold).toBe(true);
    });
  });

  describe('reading a roster back', () => {
    const customer = {
      role: 'customer',
      phoneNumber: '+15550100123',
      status: 'on-call',
    } as const;
    const host = { role: 'host', userId: USER_ID, status: 'on-call' } as const;

    async function connectedCall(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await startedSession(overrides);
      const call = context.device.nextCall;
      call.parameters = { CallSID: 'CAleg1' };
      await context.session.makeCall('+15550100123', line);
      call.accept();
      return { ...context, call };
    }

    test('reads the roster of the leg and shows it as an event would be', async () => {
      const read = {
        conversationUuid: 'CAleg1',
        revision: 4,
        parties: [
          customer,
          host,
          { role: 'added-teammate', userId: 'user-9', status: 'on-call' },
        ],
      } satisfies CallParties;
      const { session, deps } = await connectedCall({
        requestCallParties: vi.fn(async () => read),
      });

      await session.readCallParties(null);

      expect(deps.requestCallParties).toHaveBeenCalledWith('CAleg1');
      expect(session.getState().roster).toBe(read);
    });

    test('a read older than the roster shown changes nothing', async () => {
      const { session, states } = await connectedCall({
        requestCallParties: vi.fn(async () => ({
          conversationUuid: 'CAleg1',
          revision: 2,
          parties: [customer, host],
        })),
      });
      session.applyCallParties(
        { conversationUuid: 'CAleg1', revision: 3, parties: [customer, host] },
        null,
      );
      const reported = states.length;

      await session.readCallParties(null);

      expect(states).toHaveLength(reported);
      expect(session.getState().roster?.revision).toBe(3);
    });

    test.each([
      refusal('not-on-call', 'You are not on this call'),
      new Error('Failed to fetch'),
    ])(
      'a read that did not work changes and says nothing (%s)',
      async (error) => {
        const { session, states } = await connectedCall({
          requestCallParties: vi.fn(async () => {
            throw error;
          }),
        });
        const reported = states.length;

        await session.readCallParties(null);

        expect(states).toHaveLength(reported);
      },
    );

    test('a read answered after its call ended changes nothing', async () => {
      const answer = deferred<CallParties>();
      const { session, call, states } = await connectedCall({
        requestCallParties: vi.fn(() => answer.promise),
      });
      const reading = session.readCallParties(null);

      call.emit('disconnect');
      const reported = states.length;
      answer.resolve({
        conversationUuid: 'CAleg1',
        revision: 4,
        parties: [customer, host],
      });
      await reading;

      expect(states).toHaveLength(reported);
      expect(session.getState().roster).toBeNull();
    });

    test('with no call on screen nothing is read', async () => {
      const { session, deps } = await startedSession();

      await session.readCallParties(null);

      expect(deps.requestCallParties).not.toHaveBeenCalled();
    });
  });

  describe('adding somebody to a call', () => {
    const jordan = {
      kind: 'teammate',
      userId: 'user-9',
      name: 'Jordan Lee',
    } as const;
    const outsideNumber = {
      kind: 'number',
      phoneNumber: '+15550100142',
      name: '(555) 010-0142',
    } as const;
    const customer = {
      role: 'customer',
      phoneNumber: '+15555550123',
      status: 'on-call',
    } as const;
    const host = { role: 'host', userId: 'user-1', status: 'on-call' } as const;
    const jordanRinging = {
      role: 'added-teammate',
      userId: 'user-9',
      status: 'ringing',
    } as const;
    const jordanOnCall = { ...jordanRinging, status: 'on-call' } as const;

    /** A roster for the call this device placed, whose conversation is its leg. */
    function roster(
      revision: number,
      parties: CallParty[],
      reason?: TransferFailureReason,
    ): CallParties {
      return {
        conversationUuid: 'CAleg1',
        revision,
        parties,
        ...(reason ? { reason } : {}),
      };
    }

    async function connectedCall(
      overrides: Partial<TelephonySessionDeps> = {},
    ) {
      const context = await startedSession(overrides);
      const call = context.device.nextCall;
      call.parameters = { CallSID: 'CAleg1' };
      await context.session.makeCall('+15555550123', line);
      call.accept();
      return { ...context, call };
    }

    /** Jordan's softphone rings for the call, as the controller said. */
    async function addingJordan(overrides: Partial<TelephonySessionDeps> = {}) {
      const context = await connectedCall(overrides);
      await context.session.addParty(jordan);
      context.session.applyCallParties(
        roster(1, [customer, host, jordanRinging]),
        null,
      );
      return context;
    }

    /** Jordan answered and is on the call. */
    async function withJordan(overrides: Partial<TelephonySessionDeps> = {}) {
      const context = await addingJordan(overrides);
      context.session.applyCallParties(
        roster(2, [customer, host, jordanOnCall]),
        null,
      );
      return context;
    }

    test('asks for the teammate by id and shows them ringing until a roster says', async () => {
      const answer = deferred<void>();
      const { session, deps } = await connectedCall({
        requestAddParty: vi.fn(() => answer.promise),
      });

      const adding = session.addParty(jordan);
      expect(deps.requestAddParty).toHaveBeenCalledWith('CAleg1', {
        userId: 'user-9',
      });
      expect(session.getState()).toMatchObject({
        addition: { target: jordan, status: 'requesting' },
        isOnHold: false,
      });

      answer.resolve();
      await adding;
      expect(session.getState().addition).toEqual({
        target: jordan,
        status: 'ringing',
      });
    });

    test('asks for a number by the number', async () => {
      const { session, deps } = await connectedCall();

      await session.addParty(outsideNumber);

      expect(deps.requestAddParty).toHaveBeenCalledWith('CAleg1', {
        phoneNumber: '+15550100142',
      });
    });

    test('the first roster takes over from the request, whichever arrives first', async () => {
      const answer = deferred<void>();
      const { session } = await connectedCall({
        requestAddParty: vi.fn(() => answer.promise),
      });
      const adding = session.addParty(jordan);

      // The controller sends the ringing roster before it answers.
      const ringing = roster(1, [customer, host, jordanRinging]);
      session.applyCallParties(ringing, null);
      answer.resolve();
      await adding;

      expect(session.getState()).toMatchObject({
        roster: ringing,
        addition: null,
      });
    });

    test('a read-back with nobody added, while the add is still asked for, leaves the add and its refusal alone', async () => {
      const answer = deferred<void>();
      const { session } = await connectedCall({
        requestAddParty: vi.fn(() => answer.promise),
      });
      const adding = session.addParty(jordan);

      // The socket came back meanwhile, and the controller answered the read
      // with the call as it was before the add.
      const before = roster(1, [customer, host]);
      session.applyCallParties(before, null);
      expect(session.getState()).toMatchObject({
        roster: before,
        addition: { target: jordan, status: 'requesting' },
      });
      expect(callControlsOf(session.getState())).toMatchObject({
        canAdd: false,
        canHold: false,
      });

      answer.reject(refusal('target-busy', 'That teammate is on another call'));
      await adding;
      expect(session.getState()).toMatchObject({
        addition: null,
        callError: 'Jordan Lee is on another call',
      });
    });

    test('a read-back with nobody added, once the add is confirmed ringing, says it is over', async () => {
      const { session } = await connectedCall();
      await session.addParty(jordan);
      expect(session.getState().addition?.status).toBe('ringing');

      session.applyCallParties(roster(3, [customer, host]), null);

      expect(session.getState().addition).toBeNull();
    });

    test('a teammate who joins is on the roster, and nothing is said', async () => {
      const { session } = await withJordan();

      expect(session.getState()).toMatchObject({
        roster: { revision: 2 },
        addition: null,
        rosterNotice: null,
      });
    });

    test('an older roster, or one for another call, changes nothing', async () => {
      const { session, states } = await withJordan();
      const reported = states.length;

      session.applyCallParties(
        roster(1, [customer, host, jordanRinging]),
        null,
      );
      session.applyCallParties(
        { ...roster(9, [customer, host]), conversationUuid: 'CAother' },
        null,
      );

      expect(states).toHaveLength(reported);
      expect(session.getState().roster?.revision).toBe(2);
    });

    test('a roster for a call answered from an offer is matched by the conversation it was offered under', async () => {
      const { device, session } = await startedSession();
      await answeredCall(device, session);
      const incoming = {
        ...roster(1, [customer, host, jordanRinging]),
        conversationUuid: 'CAconv1',
      };

      const offer = { from: '+15550100123', to: line };
      session.applyCallParties(incoming, {
        ...offer,
        conversationUuid: 'CAother',
      });
      expect(session.getState().roster).toBeNull();

      session.applyCallParties(incoming, {
        ...offer,
        conversationUuid: 'CAconv1',
      });
      expect(session.getState().roster).toBe(incoming);
    });

    test.each([
      ['declined', 'declined'],
      ['no-answer', 'no-answer'],
      ['unavailable', 'unavailable'],
    ] as const)(
      'an add that ended %s says so, and the call can take another',
      async (reason, kind) => {
        const { session } = await addingJordan();

        session.applyCallParties(roster(2, [customer, host], reason), null);

        expect(session.getState()).toMatchObject({
          addition: null,
          rosterNotice: { kind, party: jordanRinging },
        });
        await session.addParty(outsideNumber);
        expect(session.getState().addition?.target).toEqual(outsideNumber);
      },
    );

    test('the added party leaving by themselves is said', async () => {
      const { session } = await withJordan();

      session.applyCallParties(roster(3, [customer, host]), null);

      expect(session.getState().rosterNotice).toEqual({
        kind: 'left',
        party: jordanOnCall,
      });
    });

    test('the customer leaving is said, and the call goes on', async () => {
      const { session } = await withJordan();

      session.applyCallParties(roster(3, [host, jordanOnCall]), null);

      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        rosterNotice: { kind: 'left', party: customer },
      });
    });

    describe('a refused add', () => {
      test.each([
        ['target-offline', 'Jordan Lee is not online'],
        ['target-on-call', 'Jordan Lee is already on this call'],
        ['target-busy', 'Jordan Lee is on another call'],
        ['target-dnd', 'Jordan Lee does not want to be disturbed'],
      ])('as %s names the teammate', async (code, words) => {
        const { session } = await connectedCall({
          requestAddParty: vi.fn(async () => {
            throw refusal(code, 'That teammate cannot take it');
          }),
        });

        await session.addParty(jordan);

        expect(session.getState()).toMatchObject({
          addition: null,
          callError: words,
          isOnHold: false,
        });
      });

      test('for any other reason says what the controller said', async () => {
        const { session } = await connectedCall({
          requestAddParty: vi.fn(async () => {
            throw refusal('party-on-call', 'Somebody is already added');
          }),
        });

        await session.addParty(outsideNumber);

        expect(session.getState()).toMatchObject({
          addition: null,
          callError: 'Somebody is already added',
        });
      });

      test('with a client error and no words gets words of its own', async () => {
        const { session } = await connectedCall({
          requestAddParty: vi.fn(async () => {
            throw httpError(400, '');
          }),
        });

        await session.addParty(outsideNumber);

        expect(session.getState()).toMatchObject({
          addition: null,
          callError: '(555) 010-0142 could not be added',
        });
      });

      test.each([
        ['no answer', () => new Error('Failed to fetch')],
        ['a server error', () => httpError(500, 'Internal Server Error')],
      ])('with %s stays where it can be called off', async (_kind, failure) => {
        const { session } = await connectedCall({
          requestAddParty: vi.fn(async () => {
            throw failure();
          }),
        });

        await session.addParty(jordan);

        expect(session.getState()).toMatchObject({
          addition: { target: jordan, status: 'ringing' },
          callError:
            'Adding Jordan Lee could not be confirmed. Cancel it if they should not ring.',
        });
        expect(session.getState()).toMatchObject({ isRemovingParty: false });
      });

      test('an unconfirmed add is settled by the roster that follows', async () => {
        const { session } = await connectedCall({
          requestAddParty: vi.fn(async () => {
            throw new Error('Failed to fetch');
          }),
        });
        await session.addParty(jordan);

        session.applyCallParties(
          roster(1, [customer, host, jordanRinging]),
          null,
        );

        expect(session.getState()).toMatchObject({
          addition: null,
          callError: null,
          roster: { revision: 1 },
        });
      });
    });

    test('a second press while an add is being asked does nothing', async () => {
      const answer = deferred<void>();
      const { session, deps } = await connectedCall({
        requestAddParty: vi.fn(() => answer.promise),
      });

      const adding = session.addParty(jordan);
      await session.addParty(outsideNumber);
      answer.resolve();
      await adding;

      expect(deps.requestAddParty).toHaveBeenCalledOnce();
    });

    test('nobody is added to a call on hold', async () => {
      const { session, deps } = await connectedCall();
      await session.toggleHold();
      await session.addParty(jordan);
      expect(deps.requestAddParty).not.toHaveBeenCalled();
    });

    test('while somebody is added, the call is not held or transferred, and nobody else is added', async () => {
      const { session, deps } = await addingJordan();

      await session.toggleHold();
      await session.transferTo({ id: 'user-8', name: 'Avery Stone' });
      await session.addParty(outsideNumber);

      expect(deps.requestHold).not.toHaveBeenCalled();
      expect(deps.requestTransfer).not.toHaveBeenCalled();
      expect(deps.requestAddParty).toHaveBeenCalledOnce();
    });

    test('with the added party on the call, the call can be held but not transferred', async () => {
      const { session, deps } = await withJordan();

      await session.transferTo({ id: 'user-8', name: 'Avery Stone' });
      await session.toggleHold();

      expect(deps.requestTransfer).not.toHaveBeenCalled();
      expect(deps.requestHold).toHaveBeenCalledWith('CAleg1', true);
    });

    test('the answer to an add for a call that has ended changes nothing', async () => {
      const answer = deferred<void>();
      const { session, call } = await connectedCall({
        requestAddParty: vi.fn(() => answer.promise),
      });
      const adding = session.addParty(jordan);

      call.emit('disconnect');
      answer.resolve();
      await adding;

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        addition: null,
        callError: null,
      });
    });

    test('a refusal for a call that has ended says nothing', async () => {
      const answer = deferred<void>();
      const { session, call } = await connectedCall({
        requestAddParty: vi.fn(() => answer.promise),
      });
      const adding = session.addParty(jordan);

      call.emit('disconnect');
      answer.reject(refusal('target-busy', 'That teammate is on another call'));
      await adding;

      expect(session.getState()).toMatchObject({
        addition: null,
        callError: null,
      });
    });

    describe('taking them off', () => {
      test('calls off a ring, and the cancel that follows says nothing', async () => {
        const { session, deps } = await addingJordan();

        await session.removeParty();
        expect(deps.requestRemoveParty).toHaveBeenCalledWith('CAleg1');
        session.applyCallParties(
          roster(2, [customer, host], 'cancelled'),
          null,
        );

        expect(session.getState()).toMatchObject({
          addition: null,
          isRemovingParty: false,
          rosterNotice: null,
        });
      });

      test('removes them from the call without saying they left', async () => {
        const { session } = await withJordan();

        await session.removeParty();
        session.applyCallParties(roster(3, [customer, host]), null);

        expect(session.getState()).toMatchObject({
          rosterNotice: null,
          callError: null,
        });
      });

      test('a removal asked twice is sent once', async () => {
        const answer = deferred<void>();
        const { session, deps } = await withJordan({
          requestRemoveParty: vi.fn(() => answer.promise),
        });

        const removing = session.removeParty();
        expect(session.getState().isRemovingParty).toBe(true);
        await session.removeParty();
        answer.resolve();
        await removing;

        expect(deps.requestRemoveParty).toHaveBeenCalledOnce();
      });

      test('an add whose answer was lost can be called off before any roster', async () => {
        const { session, deps } = await connectedCall({
          requestAddParty: vi.fn(async () => {
            throw new Error('Failed to fetch');
          }),
        });
        await session.addParty(jordan);

        await session.removeParty();

        expect(deps.requestRemoveParty).toHaveBeenCalledOnce();
        expect(session.getState().addition).toBeNull();
      });

      test('somebody already gone is no failure', async () => {
        const { session } = await addingJordan({
          requestRemoveParty: vi.fn(async () => {
            throw refusal('no-party', 'Nobody is added to this call');
          }),
        });

        await session.removeParty();

        expect(session.getState()).toMatchObject({
          isRemovingParty: false,
          callError: null,
          addition: null,
        });
      });

      test('a removal turned down says so, and they leaving later is said', async () => {
        const { session } = await withJordan({
          requestRemoveParty: vi.fn(async () => {
            throw refusal('not-connected', 'The call is not connected');
          }),
        });

        await session.removeParty();
        expect(session.getState()).toMatchObject({
          isRemovingParty: false,
          callError: 'The call is not connected',
        });

        session.applyCallParties(roster(3, [customer, host]), null);
        expect(session.getState().rosterNotice).toEqual({
          kind: 'left',
          party: jordanOnCall,
        });
      });

      test('a removal with no answer gets words of its own, and the roster after it settles them and says nothing', async () => {
        const { session } = await withJordan({
          requestRemoveParty: vi.fn(async () => {
            throw new Error('');
          }),
        });

        await session.removeParty();
        expect(session.getState().callError).toBe(
          'They could not be taken off the call',
        );

        session.applyCallParties(roster(3, [customer, host]), null);
        expect(session.getState()).toMatchObject({
          rosterNotice: null,
          callError: null,
        });
      });

      test('a party whose leaving was missed is dropped when the controller says nobody is added', async () => {
        const { session, deps } = await withJordan({
          requestRemoveParty: vi.fn(async () => {
            throw refusal('no-party', 'Nobody is added to this call');
          }),
        });

        // The roster that took Jordan off never arrived.
        await session.removeParty();

        const state = session.getState();
        expect(state).toMatchObject({
          roster: { conversationUuid: 'CAleg1', revision: 2 },
          addition: null,
          isRemovingParty: false,
          callError: null,
          rosterNotice: null,
          notice: null,
        });
        expect(state.roster?.parties).toEqual([customer, host]);
        await session.transferTo({ id: 'user-8', name: 'Avery Stone' });
        expect(deps.requestTransfer).toHaveBeenCalledOnce();
      });

      test('after a missed leaving was cleared, a party can be added again', async () => {
        const { session, deps } = await withJordan({
          requestRemoveParty: vi.fn(async () => {
            throw refusal('no-party', 'Nobody is added to this call');
          }),
        });
        await session.removeParty();

        await session.addParty(outsideNumber);

        expect(deps.requestAddParty).toHaveBeenCalledTimes(2);
        expect(session.getState().addition?.target).toEqual(outsideNumber);
      });

      test('a ring that could not be called off says so', async () => {
        const { session } = await addingJordan({
          requestRemoveParty: vi.fn(async () => {
            throw httpError(500, '');
          }),
        });

        await session.removeParty();

        expect(session.getState().callError).toBe(
          'The add could not be called off',
        );
      });
    });

    test('who was on the call is forgotten when it ends', async () => {
      const { session, call, device } = await withJordan();
      session.applyCallParties(roster(3, [host, jordanOnCall]), null);

      call.emit('disconnect');
      expect(session.getState()).toMatchObject({
        roster: null,
        addition: null,
        isRemovingParty: false,
        rosterNotice: null,
      });

      // The next call from the same leg id starts as an ordinary call.
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);
      const next = new FakeCall({ CallSID: 'CAleg1' });
      device.nextCall = next;
      await session.makeCall('+15555550123', line);
      next.accept();
      expect(session.getState().roster).toBeNull();
      session.applyCallParties(
        roster(1, [customer, host, jordanRinging]),
        null,
      );
      expect(session.getState().roster?.revision).toBe(1);
    });

    test('a roster that arrives after the call ended changes nothing', async () => {
      const { session, call, states } = await withJordan();
      call.emit('disconnect');
      const reported = states.length;

      session.applyCallParties(roster(3, [customer, host]), null);

      expect(states).toHaveLength(reported);
    });
  });

  describe('answering a call that rings by its offer', () => {
    const offered = 'CAconv1';
    const granted: AnswerOfferResponse = {
      outcome: 'granted',
      grant: 'an-answer-grant',
      expiresInSeconds: 10,
    };

    test('asks the controller for the call, joins it on the grant, and connects when Twilio accepts', async () => {
      const { device, session, deps } = await startedSession();
      const call = device.nextCall;

      await session.answerOffer(offered);

      expect(deps.requestAnswerGrant).toHaveBeenCalledWith(offered);
      // The grant is all Twilio is told: which call it answers is the grant's.
      expect(device.connect).toHaveBeenCalledWith({
        params: { type: 'answer-offer', grant: 'an-answer-grant' },
      });
      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: null,
        offerAnswer: { conversationUuid: offered, status: 'joining' },
      });

      call.accept();
      expect(session.getState()).toMatchObject({
        callStatus: 'connected',
        offerAnswer: null,
      });
    });

    test('keeps the phone free while the controller is asked, so the offer stays up', async () => {
      const { device, session, deps } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);

      const answering = session.answerOffer(offered);

      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        offerAnswer: { conversationUuid: offered, status: 'asking' },
      });
      expect(device.connect).not.toHaveBeenCalled();

      answer.resolve(granted);
      await answering;
      expect(device.connect).toHaveBeenCalledOnce();
    });

    describe('when the device fails while the controller is asked', () => {
      /** What Twilio's device reports once its token has run out. */
      const tokenExpired = () =>
        Object.assign(new Error('AccessTokenExpired (20104)'), { code: 20104 });

      test('the answer joins through it, and it is replaced once that call ends', async () => {
        const context = await startedSession();
        const { device, session, deps } = context;
        const call = device.nextCall;
        const answer = deferred<AnswerOfferResponse>();
        vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);

        const answering = session.answerOffer(offered);
        device.emit('error', tokenExpired());
        expect(device.destroy).not.toHaveBeenCalled();

        answer.resolve(granted);
        await answering;
        expect(device.connect).toHaveBeenCalledOnce();
        call.accept();
        expect(session.getState().callStatus).toBe('connected');
        expect(device.destroy).not.toHaveBeenCalled();

        call.drop();
        expect(device.destroy).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(FIRST_WAIT_MS);
        expect(context.devices).toHaveLength(2);
        expect(session.getState().deviceStatus).toBe('ready');
      });

      test('it is replaced as soon as the answer comes to nothing', async () => {
        const { device, session, deps } = await startedSession();
        const answer = deferred<AnswerOfferResponse>();
        vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);

        const answering = session.answerOffer(offered);
        device.emit('error', tokenExpired());
        answer.resolve({ outcome: 'gone' });
        await answering;

        expect(device.connect).not.toHaveBeenCalled();
        expect(device.destroy).toHaveBeenCalledOnce();
      });

      test('it is replaced as soon as the user declines, without waiting for the controller', async () => {
        const { device, session, deps } = await startedSession();
        const answer = deferred<AnswerOfferResponse>();
        vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);

        const answering = session.answerOffer(offered);
        device.emit('error', tokenExpired());
        session.forgetOfferAnswer(offered);
        expect(device.destroy).toHaveBeenCalledOnce();

        answer.resolve(granted);
        await answering;
        expect(device.connect).not.toHaveBeenCalled();
      });
    });

    test('a call placed to join rings nobody, so it never reads as ringing out', async () => {
      const { device, session } = await startedSession();
      const call = device.nextCall;
      await session.answerOffer(offered);

      call.emit('ringing');

      expect(session.getState().callStatus).toBe('connecting');
    });

    test('a call dialed after one that joined still reads as ringing out', async () => {
      const { device, session } = await startedSession();
      const joined = device.nextCall;
      await session.answerOffer(offered);
      joined.accept();
      joined.drop();
      const dialed = new FakeCall();
      device.nextCall = dialed;

      await session.makeCall('+15550100199', line);
      dialed.emit('ringing');

      expect(session.getState().callStatus).toBe('ringing-out');
    });

    test('says who is answering when somebody pressed first, and places no call', async () => {
      const { device, session, deps } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockResolvedValueOnce({
        outcome: 'being-answered',
        answeringUserId: 'user-2',
      });

      await session.answerOffer(offered);

      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        offerAnswer: {
          conversationUuid: offered,
          status: 'being-answered',
          answeringUserId: 'user-2',
        },
      });
    });

    test('what an answer came to is said for a while, then forgotten', async () => {
      const { session, deps } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockResolvedValueOnce({
        outcome: 'being-answered',
        answeringUserId: 'user-2',
      });
      await session.answerOffer(offered);

      vi.advanceTimersByTime(OFFER_ANSWER_NOTICE_MS - 1);
      expect(session.getState().offerAnswer).not.toBeNull();

      vi.advanceTimersByTime(1);
      expect(session.getState().offerAnswer).toBeNull();
    });

    test('pressing again after being told somebody is answering asks again', async () => {
      const { device, session, deps } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockResolvedValueOnce({
        outcome: 'being-answered',
        answeringUserId: 'user-2',
      });
      await session.answerOffer(offered);

      await session.answerOffer(offered);

      expect(deps.requestAnswerGrant).toHaveBeenCalledTimes(2);
      expect(device.connect).toHaveBeenCalledOnce();
      // The first answer's notice running out does not take the second away.
      vi.advanceTimersByTime(OFFER_ANSWER_NOTICE_MS);
      expect(session.getState().offerAnswer).toEqual({
        conversationUuid: offered,
        status: 'joining',
      });
    });

    test('a call that no longer rings the user is reported gone', async () => {
      const { device, session, deps } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockResolvedValueOnce({
        outcome: 'gone',
      });

      await session.answerOffer(offered);

      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState().offerAnswer).toEqual({
        conversationUuid: offered,
        status: 'gone',
      });
    });

    test('a phone that is not ready says so and asks the controller for nothing', async () => {
      const { session, deps } = setup();

      await session.answerOffer(offered);

      expect(deps.requestAnswerGrant).not.toHaveBeenCalled();
      expect(session.getState().offerAnswer).toEqual({
        conversationUuid: offered,
        status: 'phone-not-ready',
      });
    });

    test('a second press while the first is asked about asks once', async () => {
      const { session, deps } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);

      const first = session.answerOffer(offered);
      await session.answerOffer(offered);

      expect(deps.requestAnswerGrant).toHaveBeenCalledOnce();
      answer.resolve({ outcome: 'gone' });
      await first;
    });

    test('a controller that could not be asked leaves the phone free and says why', async () => {
      const { device, session, deps } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockRejectedValueOnce(
        httpError(503, 'The call service is unavailable'),
      );

      await session.answerOffer(offered);

      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        callError: null,
        offerAnswer: {
          conversationUuid: offered,
          status: 'failed',
          message: 'The call service is unavailable',
        },
      });
    });

    test('a device that could not place the call frees the phone and says why', async () => {
      const { device, session } = await startedSession();
      device.connect.mockRejectedValueOnce(new Error('No microphone'));

      await session.answerOffer(offered);

      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        offerAnswer: {
          conversationUuid: offered,
          status: 'failed',
          message: 'No microphone',
        },
      });
    });

    test('a call dialed meanwhile keeps the phone, and the grant is not used', async () => {
      const { device, session, deps } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);
      const answering = session.answerOffer(offered);

      await session.makeCall('+15550100199', line);
      answer.resolve(granted);
      await answering;

      expect(device.connect).toHaveBeenCalledOnce();
      expect(device.connect).toHaveBeenCalledWith({
        params: { type: 'outbound-pstn', grant: 'a-grant-token' },
      });
      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: '+15550100199',
        offerAnswer: null,
      });
    });

    test('an offer answered while the last call shows as ended replaces it', async () => {
      const { device, session } = await startedSession();
      const first = await answeredCall(device, session);
      first.drop();
      expect(session.getState().callStatus).toBe('disconnected');

      const second = new FakeCall({ CallSid: 'CA_2' });
      device.nextCall = second;
      await session.answerOffer('CAconv2');
      vi.advanceTimersByTime(ENDED_DISPLAY_MS);

      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: null,
      });
    });

    test('is ignored while a call is on the phone', async () => {
      const { device, session, deps } = await startedSession();
      await session.makeCall('+15550100199', line);
      device.nextCall.accept();

      await session.answerOffer(offered);

      expect(deps.requestAnswerGrant).not.toHaveBeenCalled();
      expect(session.getState().offerAnswer).toBeNull();
    });

    test('a join that ends before it connects ends like any call', async () => {
      const { device, session } = await startedSession();
      const call = device.nextCall;
      await session.answerOffer(offered);

      call.drop();

      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        offerAnswer: null,
      });
    });

    test('hanging up while joining drops the call the device placed, and asks the controller nothing', async () => {
      const { device, session, deps } = await startedSession();
      // Twilio names the leg as soon as its signalling answers, before the
      // call has joined anything.
      const call = new FakeCall({ CallSid: 'CA_joining' });
      device.nextCall = call;
      await session.answerOffer(offered);

      await session.hangUp();

      // To the controller the call still rings the user: the caller of
      // this declines the offer, and a hangup of a leg it has not recorded
      // as joined would be refused.
      expect(deps.requestHangup).not.toHaveBeenCalled();
      expect(call.disconnect).toHaveBeenCalledOnce();
      expect(session.getState()).toMatchObject({
        callStatus: 'disconnected',
        callError: null,
      });
    });

    test('hanging up a call that joined asks the controller, as for any call', async () => {
      const { device, session, deps } = await startedSession();
      const call = new FakeCall({ CallSid: 'CA_joined' });
      device.nextCall = call;
      await session.answerOffer(offered);
      call.accept();

      await session.hangUp();

      expect(deps.requestHangup).toHaveBeenCalledWith('CA_joined');
    });

    test('a controller that fails late leaves alone a call dialed meanwhile', async () => {
      const { device, session, deps } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);
      const answering = session.answerOffer(offered);
      const grant = deferred<string>();
      vi.mocked(deps.requestOutboundGrant).mockReturnValueOnce(grant.promise);
      const dialing = session.makeCall('+15550100199', line);

      answer.reject(httpError(503, 'The call service is unavailable'));
      await answering;

      expect(session.getState()).toMatchObject({
        callStatus: 'connecting',
        dialedNumber: '+15550100199',
        offerAnswer: null,
      });
      grant.resolve('a-grant-token');
      await dialing;
      expect(device.connect).toHaveBeenCalledWith({
        params: { type: 'outbound-pstn', grant: 'a-grant-token' },
      });
    });

    test('an answer forgotten while the controller is asked places no call, whatever comes back', async () => {
      const { device, session, deps } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);
      const answering = session.answerOffer(offered);

      session.forgetOfferAnswer(offered);
      expect(session.getState().offerAnswer).toBeNull();
      answer.resolve(granted);
      await answering;

      expect(device.connect).not.toHaveBeenCalled();
      expect(session.getState()).toMatchObject({
        callStatus: 'idle',
        offerAnswer: null,
      });
    });

    test('an answer forgotten while the controller is asked says nothing when asking fails', async () => {
      const { session, deps } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);
      const answering = session.answerOffer(offered);

      session.forgetOfferAnswer(offered);
      answer.reject(httpError(503, 'The call service is unavailable'));
      await answering;

      expect(session.getState().offerAnswer).toBeNull();
    });

    test('forgetting takes away what an answer came to before its time is up', async () => {
      const { session, deps } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockResolvedValueOnce({
        outcome: 'gone',
      });
      await session.answerOffer(offered);

      session.forgetOfferAnswer(offered);

      expect(session.getState().offerAnswer).toBeNull();
    });

    test('forgetting leaves alone the answer to another call, and a call being placed', async () => {
      const { device, session } = await startedSession();
      await session.answerOffer(offered);

      session.forgetOfferAnswer('CAconv2');
      session.forgetOfferAnswer(offered);

      expect(session.getState().offerAnswer).toEqual({
        conversationUuid: offered,
        status: 'joining',
      });
      device.nextCall.accept();
      expect(session.getState().callStatus).toBe('connected');
    });

    test('places no call when disposed while the controller is asked', async () => {
      const { device, session, deps, states } = await startedSession();
      const answer = deferred<AnswerOfferResponse>();
      vi.mocked(deps.requestAnswerGrant).mockReturnValueOnce(answer.promise);
      const answering = session.answerOffer(offered);
      const reported = states.length;

      session.dispose();
      answer.resolve(granted);
      await answering;

      expect(device.connect).not.toHaveBeenCalled();
      expect(states).toHaveLength(reported);
    });

    test('a notice still showing is not reported after dispose', async () => {
      const { session, deps, states } = await startedSession();
      vi.mocked(deps.requestAnswerGrant).mockResolvedValueOnce({
        outcome: 'gone',
      });
      await session.answerOffer(offered);
      const reported = states.length;

      session.dispose();
      vi.advanceTimersByTime(OFFER_ANSWER_NOTICE_MS);

      expect(states).toHaveLength(reported);
    });
  });

  describe('dispose', () => {
    test('destroys the device and stops reporting', async () => {
      const { session, device, states } = await startedSession();
      const reported = states.length;

      session.dispose();
      device.emit('unregistered');

      expect(device.destroy).toHaveBeenCalledOnce();
      expect(states).toHaveLength(reported);
    });

    test('does not create a device when disposed while starting', async () => {
      let resolveMicrophone: () => void = () => {};
      const context = setup({
        requestMicrophone: vi.fn(
          () => new Promise<void>((resolve) => (resolveMicrophone = resolve)),
        ),
      });

      const starting = context.session.start();
      context.session.dispose();
      resolveMicrophone();
      await starting;

      expect(context.deps.createDevice).not.toHaveBeenCalled();
    });
  });
});
