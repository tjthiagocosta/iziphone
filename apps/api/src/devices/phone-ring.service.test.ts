import type { RingPhonesRequest } from '@repo/dto';
import { describe, expect, test, vi } from 'vitest';
import type { ServiceLogger } from '../infra/index.js';
import {
  InMemoryPushSender,
  NotConfiguredPushSender,
  type Push,
  type PushResult,
  type PushSender,
} from '../push/index.js';
import { type DeviceRow, fakeDeviceDb } from '../test/fake-device-db.js';
import { ringPhones } from './phone-ring.service.js';

const now = new Date('2026-12-03T12:00:00.000Z');
const registered = new Date('2026-12-01T09:00:00.000Z');

function token(seed: string): string {
  return seed.repeat(32);
}

function device(overrides: Partial<DeviceRow>): DeviceRow {
  return {
    id: 'device-1',
    userId: 'user-1',
    sessionId: 'session-1',
    platform: 'IOS',
    callPushToken: token('a1'),
    notificationToken: null,
    environment: 'PRODUCTION',
    appId: 'com.example.phone',
    appVersion: '1.4.2',
    lastRegisteredAt: registered,
    createdAt: registered,
    ...overrides,
  };
}

const alexPhone = device({});
const alexTablet = device({
  id: 'device-2',
  sessionId: 'session-2',
  callPushToken: token('b2'),
  environment: 'SANDBOX',
  appId: 'com.example.phone.beta',
});
const jordanPhone = device({
  id: 'device-3',
  userId: 'user-2',
  sessionId: 'session-3',
  callPushToken: token('c3'),
});
const caseyPhone = device({
  id: 'device-4',
  userId: 'user-3',
  sessionId: 'session-4',
  callPushToken: token('d4'),
});

const request: RingPhonesRequest = {
  userIds: ['user-1', 'user-2'],
  offeredAt: '2026-12-03T11:59:59.500Z',
  call: {
    conversationUuid: 'conv-1',
    from: '+15555550123',
    to: '+15555550100',
    routingType: 'DEPARTMENT',
    departmentId: 'dept-1',
    departmentName: 'Support',
    metadata: { source: 'test' },
  },
};

function logCapture() {
  const lines: { level: string; line: string }[] = [];
  const at =
    (level: string) => (details: object | string, message?: string) => {
      lines.push({
        level,
        line: `${JSON.stringify(details)} ${message ?? ''}`,
      });
    };
  const log: ServiceLogger = {
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
  return { lines, log, text: () => lines.map(({ line }) => line).join('\n') };
}

/** Answers by device token, accepted unless the test says otherwise. */
function senderAnswering(answers: Record<string, PushResult> = {}) {
  return new InMemoryPushSender(
    (push) =>
      answers[push.deviceToken] ?? { outcome: 'accepted', apnsId: null },
  );
}

function setUp(
  options: {
    devices?: DeviceRow[];
    sessionExpiry?: Record<string, Date>;
    sender?: PushSender;
  } = {},
) {
  const store = fakeDeviceDb(
    options.devices ?? [alexPhone, alexTablet, jordanPhone, caseyPhone],
    options.sessionExpiry ? { sessionExpiry: options.sessionExpiry } : {},
  );
  const sender = options.sender ?? senderAnswering();
  const ringable = { refresh: vi.fn(async () => {}) };
  const capture = logCapture();
  const deps = {
    db: store.db,
    sender,
    ringable,
    log: capture.log,
    now: () => now,
  };
  return { store, sender, ringable, capture, deps };
}

function sentTokens(sender: InMemoryPushSender): string[] {
  return sender.sent.map((push) => push.deviceToken).sort();
}

describe('ringPhones', () => {
  test('rings every device of the named users whose session is alive', async () => {
    const sender = senderAnswering();
    const { deps } = setUp({
      sender,
      sessionExpiry: { 'session-2': new Date('2026-12-03T11:59:59.000Z') },
    });

    const answer = await ringPhones(deps, request);

    expect(answer).toEqual({ devices: 2, sent: 2 });
    // Alex's tablet's session has run out; Casey was not offered the call.
    expect(sentTokens(sender)).toEqual([token('a1'), token('c3')]);
  });

  test('sends each a VoIP push carrying the offer, for ten seconds, on the device’s own servers', async () => {
    const sender = senderAnswering();
    const { deps } = setUp({ sender, devices: [alexTablet] });

    await ringPhones(deps, { ...request, userIds: ['user-1'] });

    expect(sender.sent).toEqual<Push[]>([
      {
        deviceToken: token('b2'),
        environment: 'SANDBOX',
        pushType: 'voip',
        topic: 'com.example.phone.beta.voip',
        priority: 10,
        expiresAt: new Date('2026-12-03T12:00:10.000Z'),
        payload: expect.any(String),
      },
    ]);
    expect(JSON.parse(sender.sent[0]?.payload ?? 'null')).toEqual({
      type: 'call_offer',
      version: 1,
      offeredAt: '2026-12-03T11:59:59.500Z',
      call: {
        conversationUuid: 'conv-1',
        from: '+15555550123',
        to: '+15555550100',
        routingType: 'DEPARTMENT',
        departmentId: 'dept-1',
        departmentName: 'Support',
      },
    });
  });

  test('sends without the names when the offer would be too large with them', async () => {
    const sender = senderAnswering();
    const { deps } = setUp({ sender, devices: [alexPhone] });

    await ringPhones(deps, {
      ...request,
      call: { ...request.call, departmentName: 'S'.repeat(6000) },
    });

    const call = JSON.parse(sender.sent[0]?.payload ?? 'null').call;
    expect(call).not.toHaveProperty('departmentName');
    expect(
      Buffer.byteLength(sender.sent[0]?.payload ?? ''),
    ).toBeLessThanOrEqual(5120);
  });

  test('sends nothing when even without the names the offer is too large', async () => {
    const sender = senderAnswering();
    const { deps, capture } = setUp({ sender, devices: [alexPhone] });

    const answer = await ringPhones(deps, {
      ...request,
      call: { ...request.call, from: '1'.repeat(6000) },
    });

    expect(answer).toEqual({ devices: 1, sent: 0 });
    expect(sender.sent).toEqual([]);
    expect(capture.lines.some(({ level }) => level === 'error')).toBe(true);
  });

  test('sends to every device at once, not one after another', async () => {
    const pending: (() => void)[] = [];
    const sender: PushSender = {
      configured: true,
      send: () =>
        new Promise<PushResult>((resolve) => {
          pending.push(() => resolve({ outcome: 'accepted', apnsId: null }));
        }),
      close: async () => {},
    };
    const { deps } = setUp({ sender });

    const ringing = ringPhones(deps, request);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    for (const release of pending) release();

    await expect(ringing).resolves.toEqual({ devices: 3, sent: 3 });
  });

  test('one failure does not stop the others, and the answer counts only what was taken', async () => {
    const sender = new InMemoryPushSender((push) => {
      if (push.deviceToken === token('a1')) {
        throw new Error('sender broke');
      }
      if (push.deviceToken === token('b2')) {
        return {
          outcome: 'transient',
          status: 503,
          reason: 'ServiceUnavailable',
          apnsId: 'apns-2',
        };
      }
      return { outcome: 'accepted', apnsId: 'apns-3' };
    });
    const { deps, capture } = setUp({ sender });

    const answer = await ringPhones(deps, request);

    expect(answer).toEqual({ devices: 3, sent: 1 });
    expect(capture.text()).toContain('ServiceUnavailable');
    expect(capture.text()).toContain('apns-2');
  });

  test('answers zeros without reading the database on a stack with no push key', async () => {
    const { deps, store } = setUp({ sender: new NotConfiguredPushSender() });

    const answer = await ringPhones(deps, request);

    expect(answer).toEqual({ devices: 0, sent: 0 });
    expect(store.device.findMany).not.toHaveBeenCalled();
  });

  test('answers zeros for users with no phone', async () => {
    const sender = senderAnswering();
    const { deps } = setUp({ sender, devices: [caseyPhone] });

    await expect(ringPhones(deps, request)).resolves.toEqual({
      devices: 0,
      sent: 0,
    });
    expect(sender.sent).toEqual([]);
  });

  test('removes a device the push service says is gone, and rewrites the ringable set', async () => {
    const sender = senderAnswering({
      [token('a1')]: {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: 'apns-1',
        goneSince: new Date('2026-12-02T00:00:00.000Z'),
      },
      [token('c3')]: {
        outcome: 'device-gone',
        reason: 'ExpiredToken',
        apnsId: 'apns-3',
        goneSince: null,
      },
    });
    const { deps, store, ringable } = setUp({ sender });

    const answer = await ringPhones(deps, request);

    expect(answer).toEqual({ devices: 3, sent: 1 });
    expect(store.rows().map((row) => row.id)).toEqual(['device-2', 'device-4']);
    expect(ringable.refresh).toHaveBeenCalledTimes(1);
  });

  test('keeps a gone device the app registered again after the push service said so', async () => {
    const sender = senderAnswering({
      [token('a1')]: {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: null,
        goneSince: new Date('2026-11-30T00:00:00.000Z'),
      },
    });
    const { deps, store, ringable } = setUp({ sender, devices: [alexPhone] });

    await ringPhones(deps, request);

    expect(store.rows().map((row) => row.id)).toEqual(['device-1']);
    expect(ringable.refresh).not.toHaveBeenCalled();
  });

  test('removes a device whose token is wrong for the app or the servers', async () => {
    const sender = senderAnswering({
      [token('b2')]: {
        outcome: 'device-token-invalid',
        reason: 'BadDeviceToken',
        apnsId: null,
      },
    });
    const { deps, store } = setUp({ sender });

    await ringPhones(deps, request);

    expect(store.rows().map((row) => row.id)).toEqual([
      'device-1',
      'device-3',
      'device-4',
    ]);
  });

  test('leaves a device registered again while it rang', async () => {
    const registeredAgain = new Date('2026-12-03T12:00:00.200Z');
    let reRegister: () => Promise<unknown> = async () => {};
    const sender = new InMemoryPushSender((push) => {
      // The app registers again between the read and the delete.
      void reRegister();
      return push.deviceToken === token('a1')
        ? {
            outcome: 'device-token-invalid',
            reason: 'BadDeviceToken',
            apnsId: null,
          }
        : { outcome: 'accepted', apnsId: null };
    });
    const { deps, store, ringable } = setUp({ sender, devices: [alexPhone] });
    reRegister = () =>
      store.device.upsert({
        where: { sessionId: 'session-1' },
        create: { ...alexPhone, lastRegisteredAt: registeredAgain },
        update: {
          callPushToken: token('e5'),
          lastRegisteredAt: registeredAgain,
        },
      });

    await ringPhones(deps, request);

    expect(store.rows()).toEqual([
      expect.objectContaining({
        id: 'device-1',
        callPushToken: token('e5'),
        lastRegisteredAt: registeredAgain,
      }),
    ]);
    expect(ringable.refresh).not.toHaveBeenCalled();
  });

  test('answers even when removing a device or rewriting the set fails', async () => {
    const sender = senderAnswering({
      [token('a1')]: {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: null,
        goneSince: null,
      },
      [token('b2')]: {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: null,
        goneSince: null,
      },
    });
    const { deps, store, ringable } = setUp({ sender });
    store.device.deleteMany.mockRejectedValueOnce(new Error('database down'));
    ringable.refresh.mockRejectedValueOnce(new Error('redis down'));

    await expect(ringPhones(deps, request)).resolves.toEqual({
      devices: 3,
      sent: 1,
    });
  });

  test('a set-up failure is logged once at error level, naming the reason', async () => {
    const refused: PushResult = {
      outcome: 'setup-invalid',
      status: 403,
      reason: 'InvalidProviderToken',
      apnsId: null,
    };
    const sender = new InMemoryPushSender(() => refused);
    const { deps, capture, store } = setUp({ sender });

    const answer = await ringPhones(deps, request);

    expect(answer).toEqual({ devices: 3, sent: 0 });
    const errors = capture.lines.filter(({ level }) => level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.line).toContain('InvalidProviderToken');
    // The app identifiers the refused pushes were for, once each.
    expect(errors[0]?.line).toContain(
      '"topics":["com.example.phone.voip","com.example.phone.beta.voip"]',
    );
    // The devices are fine; the stack is not.
    expect(store.rows()).toHaveLength(4);
  });

  test('logs devices, users and the push service’s words, never a token or the caller’s number', async () => {
    const sender = senderAnswering({
      [token('a1')]: {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: 'apns-1',
        goneSince: null,
      },
      [token('b2')]: {
        outcome: 'transient',
        status: null,
        reason: 'Timeout',
        apnsId: 'apns-2',
      },
      [token('c3')]: {
        outcome: 'setup-invalid',
        status: 400,
        reason: 'BadTopic',
        apnsId: 'apns-3',
      },
    });
    const { deps, capture } = setUp({ sender });

    await ringPhones(deps, request);
    const log = capture.text();

    expect(log).toContain('device-1');
    expect(log).toContain('user-1');
    expect(log).toContain('Unregistered');
    expect(log).toContain('apns-2');
    for (const seed of ['a1', 'b2', 'c3', 'd4']) {
      expect(log).not.toContain(token(seed));
    }
    expect(log).not.toContain('+15555550123');
  });
});
