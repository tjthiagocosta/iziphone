import type { IncomingCall, PushEnvironment } from '@repo/dto';
import type { Push, PushResult } from '../push/index.js';

/*
 * The rules of a call push, apart from sending it: what it carries, how long
 * it may wait, and what an answer from the push service means for the device.
 */

/** The most a call push may carry, in bytes: the push service refuses more. */
export const CALL_PUSH_MAX_BYTES = 5120;

/**
 * A ring that arrives late is worse than none: the call has moved on. So the
 * push service may try for these few seconds only.
 */
export const CALL_PUSH_LIFETIME_MS = 10_000;

/** What the app receives, enough to show the call by itself. */
export interface CallPushPayload {
  type: 'call_offer';
  version: 1;
  offeredAt: string;
  /** The offer as a connected softphone gets it, without its `metadata`. */
  call: Omit<IncomingCall, 'metadata'>;
}

/** The device fields a call push needs. */
export interface RingableDevice {
  id: string;
  userId: string;
  callPushToken: string;
  environment: PushEnvironment;
  appId: string;
  lastRegisteredAt: Date;
}

/**
 * The payload as sent, or null when even without the names it is larger than
 * the push service takes. `metadata` is always left out: it is an open record
 * and the payload has a size limit. The department's and the user's names go
 * next, because the app can show the call from the numbers alone.
 */
export function callPushPayload(
  call: IncomingCall,
  offeredAt: string,
): string | null {
  const { metadata: _metadata, ...offer } = call;
  const whole = serialize(offeredAt, offer);

  if (fits(whole)) {
    return whole;
  }

  const {
    departmentName: _departmentName,
    userName: _userName,
    ...withoutNames
  } = offer;
  const shorter = serialize(offeredAt, withoutNames);

  return fits(shorter) ? shorter : null;
}

function serialize(offeredAt: string, offer: CallPushPayload['call']): string {
  const payload: CallPushPayload = {
    type: 'call_offer',
    version: 1,
    offeredAt,
    call: offer,
  };
  return JSON.stringify(payload);
}

function fits(payload: string): boolean {
  return Buffer.byteLength(payload, 'utf8') <= CALL_PUSH_MAX_BYTES;
}

/** The push that rings one device. */
export function callPushFor(
  device: RingableDevice,
  payload: string,
  now: Date,
): Push {
  return {
    deviceToken: device.callPushToken,
    environment: device.environment,
    pushType: 'voip',
    topic: `${device.appId}.voip`,
    priority: 10,
    expiresAt: new Date(now.getTime() + CALL_PUSH_LIFETIME_MS),
    payload,
  };
}

/**
 * Whether an answer means the device should go. A token the push service
 * says is gone goes, unless the app registered again after the service
 * confirmed it (a reinstall can bring the same row back to life); with no
 * time given, it goes. A token wrong for the app or the environment goes too:
 * it can never ring, and a row that cannot ring keeps its user looking
 * reachable. The app registers again at its next launch.
 */
export function shouldForget(
  device: Pick<RingableDevice, 'lastRegisteredAt'>,
  result: PushResult,
): boolean {
  switch (result.outcome) {
    case 'device-gone':
      return (
        result.goneSince === null ||
        device.lastRegisteredAt.getTime() <= result.goneSince.getTime()
      );
    case 'device-token-invalid':
      return true;
    default:
      return false;
  }
}
