/*
 * What `@twilio/voice-sdk` resolves to in a browser test build (see
 * `src/lib/e2e-build.ts`). It runs inside the page, in place of the SDK, and
 * does what a test tells it to through `window.fakeVoice`: register or hang,
 * have Twilio refuse the token, connect a call the app placed. Nothing rings
 * a device: the app answers a call by placing one of its own into it.
 *
 * It implements the session's own `VoiceDevice` and `VoiceCall`, so the type
 * checker says when the app starts using a part of the SDK this does not have.
 */

import type { VoiceCall, VoiceDevice } from '@/lib/telephony/telephony-session';

/** What the page exposes to a test. */
export interface FakeVoice {
  /** Every device the app created, oldest first. */
  devices: Device[];
  /**
   * What happens when the app registers a device: `completes` is a healthy
   * softphone, `hangs` is one whose registration never finishes and reports
   * no error.
   */
  registration: 'completes' | 'hangs';
}

declare global {
  interface Window {
    fakeVoice?: FakeVoice;
  }
}

/** A test may set `window.fakeVoice` before the app loads; otherwise this does. */
function fakeVoice(): FakeVoice {
  window.fakeVoice ??= { devices: [], registration: 'completes' };
  return window.fakeVoice;
}

type Listener = (...args: never[]) => unknown;

/** Who listens to what on one call or one device. */
class Listeners {
  private byEvent = new Map<string, Listener[]>();

  add(event: string, listener: Listener): void {
    this.byEvent.set(event, [...(this.byEvent.get(event) ?? []), listener]);
  }

  tell(event: string, ...args: unknown[]): void {
    for (const listener of this.byEvent.get(event) ?? []) {
      (listener as (...args: unknown[]) => unknown)(...args);
    }
  }

  clear(): void {
    this.byEvent.clear();
  }
}

export class Call implements VoiceCall {
  readonly parameters: Record<string, string>;
  private readonly listeners = new Listeners();
  private state: 'pending' | 'open' | 'closed' = 'pending';
  private muted = false;
  /** The touch tones the app sent on this call, oldest first. */
  readonly digitsSent: string[] = [];

  constructor(parameters: Record<string, string>) {
    this.parameters = parameters;
  }

  on(event: string, listener: Listener): this {
    this.listeners.add(event, listener);
    return this;
  }

  /**
   * Twilio connects a call the app placed. The SDK names the leg then,
   * under `CallSID`.
   */
  connectAs(callSid: string): void {
    this.parameters.CallSID = callSid;
    this.state = 'open';
    this.listeners.tell('accept', this);
  }

  disconnect(): void {
    this.state = 'closed';
    this.listeners.tell('disconnect');
  }

  mute(shouldMute: boolean): void {
    this.muted = shouldMute;
    this.listeners.tell('mute', shouldMute);
  }

  isMuted(): boolean {
    return this.muted;
  }

  sendDigits(digits: string): void {
    this.digitsSent.push(digits);
  }

  status(): string {
    return this.state;
  }
}

export class Device implements VoiceDevice {
  token: string;
  private readonly listeners = new Listeners();
  destroyed = false;
  /** Every call this device carried, oldest first. */
  readonly calls: Call[] = [];

  constructor(token: string) {
    this.token = token;
    fakeVoice().devices.push(this);
  }

  on(event: string, listener: Listener): this {
    this.listeners.add(event, listener);
    return this;
  }

  async register(): Promise<void> {
    this.listeners.tell('registering');
    if (fakeVoice().registration === 'completes') {
      this.listeners.tell('registered');
    }
  }

  /**
   * The SDK ends every call on a device it destroys, reports going
   * unregistered, then falls silent.
   */
  destroy(): void {
    this.destroyed = true;
    for (const call of this.calls) {
      if (call.status() !== 'closed') call.disconnect();
    }
    this.listeners.tell('unregistered');
    this.listeners.clear();
  }

  /** Like the SDK, it carries one call at a time. */
  async connect(options: { params: Record<string, string> }): Promise<Call> {
    if (this.calls.some((call) => call.status() !== 'closed')) {
      throw new Error('A Call is already active');
    }
    const call = new Call(options.params);
    this.calls.push(call);
    return call;
  }

  updateToken(token: string): void {
    this.token = token;
  }

  /*
   * What a test makes Twilio do to this device.
   */

  /** Twilio stops accepting the token, as after a sleep past its lifetime. */
  refuseToken(): void {
    this.listeners.tell('error', {
      code: 20104,
      message: 'AccessTokenExpired',
    });
    this.listeners.tell('registering');
  }

  /**
   * Twilio reports an error that leaves the device registered: one of a
   * call's, or of its signalling, which the SDK raises on the device too.
   */
  reportError(): void {
    this.listeners.tell('error', {
      code: 31005,
      message: 'ConnectionError (31005): Error sent from gateway in HANGUP',
    });
  }
}
