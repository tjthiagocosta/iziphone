import type { PushEnvironment } from '@repo/dto';

/*
 * Pushes to the phones the app is signed in on. Each company that runs a
 * stack publishes its own copy of the app under its own developer account,
 * so each stack holds its own company's push key and talks to the push
 * service itself (decision 0051). A stack without a key rings no phone.
 *
 * A device push token is enough to wake the phone it belongs to. Nothing in
 * this module logs one, returns one or puts one in an error.
 */

/** The company's push key, as the configuration validated it. */
export interface PushConfig {
  /** The key file's text: a PKCS#8 EC P-256 private key in PEM form. */
  key: string;
  /** The key's 10-character id. */
  keyId: string;
  /** The 10-character id of the developer team the key belongs to. */
  teamId: string;
}

/** One push to one device. */
export interface Push {
  /** The device's push token, in hex. Never logged, returned or quoted. */
  deviceToken: string;
  /** The push servers that issued the token; it works on those only. */
  environment: PushEnvironment;
  /** `voip`: wakes the app for a call, even when it is closed. */
  pushType: 'voip';
  /** The app the push is for: its identifier, with `.voip` for a call push. */
  topic: string;
  /** 10: deliver at once. */
  priority: 10;
  /** After this the push service stops trying to deliver it. */
  expiresAt: Date;
  /** The JSON the app receives, already serialized. */
  payload: string;
}

/**
 * What became of one push. `reason` is the push service's word for it, and
 * `apnsId` the id it knows the push by; both are safe to log.
 */
export type PushResult =
  /** The push service took the push. */
  | { outcome: 'accepted'; apnsId: string | null }
  /**
   * The device token is no longer valid: the app was removed, or the phone
   * stopped taking pushes for it. `goneSince` is when the push service
   * confirmed it, when it says.
   */
  | {
      outcome: 'device-gone';
      reason: string;
      apnsId: string | null;
      goneSince: Date | null;
    }
  /** The token is not one for this app, or not for these push servers. */
  | { outcome: 'device-token-invalid'; reason: string; apnsId: string | null }
  /**
   * The stack's own set-up is wrong: the key, its id or the team id, the
   * app's topic, or a request the push service refuses for its form. Every
   * push fails the same way until an operator fixes it.
   */
  | {
      outcome: 'setup-invalid';
      status: number;
      reason: string;
      apnsId: string | null;
    }
  /** A failure that may pass: too many requests, the service's side, a timeout, the connection. */
  | {
      outcome: 'transient';
      status: number | null;
      reason: string;
      apnsId: string | null;
    }
  /** The stack has no push key. */
  | { outcome: 'not-configured' };

export interface PushSender {
  /** False on a stack with no push key: every send answers `not-configured`. */
  readonly configured: boolean;
  /** Never throws and never hangs: a failure is a result. */
  send(push: Push): Promise<PushResult>;
  /** Closes any connection the sender holds. */
  close(): Promise<void>;
}

/** What a stack with no push key uses. */
export class NotConfiguredPushSender implements PushSender {
  readonly configured = false;

  async send(): Promise<PushResult> {
    return { outcome: 'not-configured' };
  }

  async close(): Promise<void> {}
}

/**
 * Keeps every push in memory and answers each with what the test asked for,
 * accepted by default. For tests of the code that sends pushes.
 */
export class InMemoryPushSender implements PushSender {
  readonly configured = true;
  readonly sent: Push[] = [];

  constructor(
    private readonly answer: (push: Push) => PushResult = () => ({
      outcome: 'accepted',
      apnsId: null,
    }),
  ) {}

  async send(push: Push): Promise<PushResult> {
    this.sent.push(push);
    return this.answer(push);
  }

  async close(): Promise<void> {}
}
