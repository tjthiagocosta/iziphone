import type { PrismaClient } from '@repo/db';
import type { RingPhonesRequest, RingPhonesResponse } from '@repo/dto';
import type { ServiceLogger } from '../infra/index.js';
import type { PushResult, PushSender } from '../push/index.js';
import {
  callPushFor,
  callPushPayload,
  type RingableDevice,
  shouldForget,
} from './call-push.js';
import type { RingablePhones } from './ringable-phones.js';

/*
 * Rings the phones of users the call controller has just offered a call: a
 * call push to every device of theirs whose session has not expired. The
 * push carries the offer, so the app can show the call before it has
 * reached the stack. Nothing here is retried: a ring is worth something only
 * for the few seconds the call rings.
 */

export interface PhoneRingDeps {
  db: Pick<PrismaClient, 'device'>;
  sender: PushSender;
  ringable: Pick<RingablePhones, 'refresh'>;
  log: ServiceLogger;
  now?: () => Date;
}

const NOTHING_RUNG: RingPhonesResponse = { devices: 0, sent: 0 };

/**
 * Sends every push at once and answers when all have settled: how many
 * devices were tried and how many the push service took. One failing does
 * not stop the rest, and no failure is an error to the caller, which has
 * nothing to do about it.
 */
export async function ringPhones(
  deps: PhoneRingDeps,
  request: RingPhonesRequest,
): Promise<RingPhonesResponse> {
  if (!deps.sender.configured) {
    return NOTHING_RUNG;
  }

  const now = deps.now?.() ?? new Date();
  const devices: RingableDevice[] = await deps.db.device.findMany({
    where: {
      userId: { in: request.userIds },
      session: { expiresAt: { gt: now } },
    },
    select: {
      id: true,
      userId: true,
      callPushToken: true,
      environment: true,
      appId: true,
      lastRegisteredAt: true,
    },
  });

  if (devices.length === 0) {
    return NOTHING_RUNG;
  }

  const conversationUuid = request.call.conversationUuid;
  const payload = callPushPayload(request.call, request.offeredAt);

  if (payload === null) {
    deps.log.error(
      { conversationUuid, devices: devices.length },
      'A call push would be larger than the push service takes; no phone was rung',
    );
    return { devices: devices.length, sent: 0 };
  }

  const rung = await Promise.all(
    devices.map(async (device) => {
      const push = callPushFor(device, payload, now);
      return {
        device,
        topic: push.topic,
        result: await sendOne(deps.sender, push),
      };
    }),
  );

  report(deps.log, conversationUuid, rung);
  await forgetDead(deps, rung);

  return {
    devices: devices.length,
    sent: rung.filter(({ result }) => result.outcome === 'accepted').length,
  };
}

interface Rung {
  device: RingableDevice;
  /** The app identifier the push was addressed to; not a secret. */
  topic: string;
  result: PushResult;
}

async function sendOne(
  sender: PushSender,
  push: Parameters<PushSender['send']>[0],
): Promise<PushResult> {
  try {
    return await sender.send(push);
  } catch {
    // A sender promises not to throw. If one does, this device failed, not
    // the ring; the error is not logged because it could quote the push.
    return {
      outcome: 'transient',
      status: null,
      reason: 'SenderError',
      apnsId: null,
    };
  }
}

/**
 * Device ids, user ids, app identifiers, the push service's reason and its
 * id for the push: never a token, and nothing about the caller.
 */
function report(
  log: ServiceLogger,
  conversationUuid: string,
  rung: readonly Rung[],
): void {
  const setup = rung.flatMap(({ topic, result }) =>
    result.outcome === 'setup-invalid' ? [{ topic, ...result }] : [],
  );

  if (setup.length > 0) {
    // Once per ring: every push fails the same way until an operator acts.
    log.error(
      {
        conversationUuid,
        devices: setup.length,
        statuses: [...new Set(setup.map((result) => result.status))],
        reasons: [...new Set(setup.map((result) => result.reason))],
        // One device's wrong app identifier looks like the stack's fault without it.
        topics: [...new Set(setup.map((result) => result.topic))],
        apnsIds: setup.map((result) => result.apnsId),
      },
      'The push service refused the stack’s call pushes; check the push key, its id, the team id and the app identifier',
    );
  }

  for (const { device, result } of rung) {
    if (result.outcome === 'transient') {
      log.warn(
        {
          conversationUuid,
          deviceId: device.id,
          userId: device.userId,
          status: result.status,
          reason: result.reason,
          apnsId: result.apnsId,
        },
        'A call push failed',
      );
    }
  }

  log.info(
    {
      conversationUuid,
      devices: rung.length,
      sent: rung.filter(({ result }) => result.outcome === 'accepted').length,
    },
    'Rang phones for a call offer',
  );
}

/**
 * Removes the devices the push service says can never ring. Only the row as
 * it was read goes: one registered again meanwhile is the app's new word on
 * it. The session is left alone. A failure here is logged and the device is
 * tried again at the next ring.
 */
async function forgetDead(
  deps: PhoneRingDeps,
  rung: readonly Rung[],
): Promise<void> {
  let forgotten = 0;

  for (const { device, result } of rung) {
    if (!shouldForget(device, result)) continue;

    const reason = 'reason' in result ? result.reason : null;

    try {
      const { count } = await deps.db.device.deleteMany({
        where: { id: device.id, lastRegisteredAt: device.lastRegisteredAt },
      });
      forgotten += count;

      if (count > 0) {
        deps.log.info(
          { deviceId: device.id, userId: device.userId, reason },
          'Device removed: the push service says it cannot be rung',
        );
      }
    } catch (error) {
      deps.log.warn(
        { deviceId: device.id, userId: device.userId, reason, err: error },
        'Could not remove a device the push service says cannot be rung',
      );
    }
  }

  if (forgotten === 0) return;

  try {
    await deps.ringable.refresh();
  } catch (error) {
    // The sweep rewrites the set within a refresh interval.
    deps.log.warn(
      { err: error },
      'Could not rewrite the users with a phone that can be rung',
    );
  }
}
