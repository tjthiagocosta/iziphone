import type { IncomingCall } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import {
  CALL_PUSH_MAX_BYTES,
  callPushFor,
  callPushPayload,
  shouldForget,
} from './call-push.js';

const offer: IncomingCall = {
  conversationUuid: 'conv-1',
  from: '+15555550123',
  to: '+15555550100',
  callerId: '+15555550123',
  routingType: 'DEPARTMENT',
  departmentId: 'dept-1',
  departmentName: 'Support',
  userName: 'Alex Rivera',
  metadata: { note: 'kept off the phone' },
};

const offeredAt = '2026-12-03T12:00:00.000Z';

describe('callPushPayload', () => {
  test('carries the offer without its metadata, and what the app needs to show it', () => {
    const payload = callPushPayload(offer, offeredAt);

    expect(JSON.parse(payload ?? 'null')).toEqual({
      type: 'call_offer',
      version: 1,
      offeredAt,
      call: {
        conversationUuid: 'conv-1',
        from: '+15555550123',
        to: '+15555550100',
        callerId: '+15555550123',
        routingType: 'DEPARTMENT',
        departmentId: 'dept-1',
        departmentName: 'Support',
        userName: 'Alex Rivera',
      },
    });
  });

  test('leaves the names out when the whole would be too large', () => {
    const longName = 'S'.repeat(CALL_PUSH_MAX_BYTES);

    const payload = callPushPayload(
      { ...offer, departmentName: longName },
      offeredAt,
    );

    expect(payload).not.toBeNull();
    const call = JSON.parse(payload ?? 'null').call;
    expect(call).not.toHaveProperty('departmentName');
    expect(call).not.toHaveProperty('userName');
    expect(call).toMatchObject({
      from: '+15555550123',
      departmentId: 'dept-1',
    });
  });

  test('counts bytes, not characters', () => {
    // Two bytes a character: under the limit in characters, over it in bytes.
    const wide = 'é'.repeat(CALL_PUSH_MAX_BYTES / 2);

    const payload = callPushPayload({ ...offer, userName: wide }, offeredAt);

    expect(JSON.parse(payload ?? 'null').call).not.toHaveProperty('userName');
  });

  test('is null when even without the names it would be too large', () => {
    const payload = callPushPayload(
      { ...offer, from: '1'.repeat(CALL_PUSH_MAX_BYTES) },
      offeredAt,
    );

    expect(payload).toBeNull();
  });
});

describe('callPushFor', () => {
  test('a VoIP push to the device’s app, on its own servers, for ten seconds', () => {
    const now = new Date('2026-12-03T12:00:00.000Z');

    expect(
      callPushFor(
        {
          id: 'device-1',
          userId: 'user-1',
          callPushToken: 'a1'.repeat(32),
          environment: 'SANDBOX',
          appId: 'com.example.phone',
          lastRegisteredAt: now,
        },
        '{"type":"call_offer"}',
        now,
      ),
    ).toEqual({
      deviceToken: 'a1'.repeat(32),
      environment: 'SANDBOX',
      pushType: 'voip',
      topic: 'com.example.phone.voip',
      priority: 10,
      expiresAt: new Date('2026-12-03T12:00:10.000Z'),
      payload: '{"type":"call_offer"}',
    });
  });
});

describe('shouldForget', () => {
  const registered = new Date('2026-12-03T12:00:00.000Z');
  const device = { lastRegisteredAt: registered };

  test('a device the push service says is gone goes', () => {
    expect(
      shouldForget(device, {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: null,
        goneSince: new Date('2026-12-03T13:00:00.000Z'),
      }),
    ).toBe(true);
  });

  test('one the app registered again after that stays', () => {
    expect(
      shouldForget(device, {
        outcome: 'device-gone',
        reason: 'Unregistered',
        apnsId: null,
        goneSince: new Date('2026-12-03T11:00:00.000Z'),
      }),
    ).toBe(false);
  });

  test('one gone at no stated time goes', () => {
    expect(
      shouldForget(device, {
        outcome: 'device-gone',
        reason: 'ExpiredToken',
        apnsId: null,
        goneSince: null,
      }),
    ).toBe(true);
  });

  test('one whose token is wrong for the app or the servers goes', () => {
    expect(
      shouldForget(device, {
        outcome: 'device-token-invalid',
        reason: 'DeviceTokenNotForTopic',
        apnsId: null,
      }),
    ).toBe(true);
  });

  test.each([
    { outcome: 'accepted', apnsId: null },
    {
      outcome: 'setup-invalid',
      status: 403,
      reason: 'Forbidden',
      apnsId: null,
    },
    { outcome: 'transient', status: 503, reason: 'Shutdown', apnsId: null },
    { outcome: 'not-configured' },
  ] as const)('anything else keeps it: $outcome', (result) => {
    expect(shouldForget(device, result)).toBe(false);
  });
});
