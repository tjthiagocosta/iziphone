import { Prisma } from '@repo/db';
import type { RegisterDevice } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import { HttpError } from '../infra/index.js';
import { type DeviceRow, fakeDeviceDb } from '../test/fake-device-db.js';
import { forgetDevice, registerDevice } from './device.service.js';

const CALL_TOKEN = 'a1'.repeat(32);
const NOTIFICATION_TOKEN = 'b2'.repeat(32);

const alexPhone = { userId: 'user-1', sessionId: 'session-1' };
const alexTablet = { userId: 'user-1', sessionId: 'session-2' };
const jordanPhone = { userId: 'user-2', sessionId: 'session-3' };

const registration: RegisterDevice = {
  platform: 'IOS',
  callPushToken: CALL_TOKEN,
  notificationToken: NOTIFICATION_TOKEN,
  environment: 'PRODUCTION',
  appId: 'com.example.phone',
  appVersion: '1.4.2',
};

const firstLaunch = new Date('2026-12-03T12:00:00.000Z');
const nextLaunch = new Date('2026-12-03T18:30:00.000Z');

function row(overrides: Partial<DeviceRow> = {}): DeviceRow {
  return {
    id: 'device-old',
    userId: 'user-2',
    sessionId: 'session-3',
    platform: 'IOS',
    callPushToken: 'c3'.repeat(32),
    notificationToken: null,
    environment: 'PRODUCTION',
    appId: 'com.example.phone',
    appVersion: '1.0.0',
    lastRegisteredAt: firstLaunch,
    createdAt: firstLaunch,
    ...overrides,
  };
}

describe('registerDevice', () => {
  test('records the session’s device and answers it without its tokens', async () => {
    const store = fakeDeviceDb();

    const device = await registerDevice(
      store.db,
      alexPhone,
      registration,
      firstLaunch,
    );

    expect(device).toEqual({
      id: 'device-1',
      platform: 'IOS',
      environment: 'PRODUCTION',
      appId: 'com.example.phone',
      appVersion: '1.4.2',
      hasNotificationToken: true,
      lastRegisteredAt: '2026-12-03T12:00:00.000Z',
    });
    expect(JSON.stringify(device)).not.toContain(CALL_TOKEN);
    expect(JSON.stringify(device)).not.toContain(NOTIFICATION_TOKEN);
    expect(store.rows()).toEqual([
      expect.objectContaining({
        userId: 'user-1',
        sessionId: 'session-1',
        callPushToken: CALL_TOKEN,
        notificationToken: NOTIFICATION_TOKEN,
      }),
    ]);
  });

  test('says when the device has no ordinary token', async () => {
    const store = fakeDeviceDb();

    const device = await registerDevice(store.db, alexPhone, {
      ...registration,
      notificationToken: null,
    });

    expect(device.hasNotificationToken).toBe(false);
  });

  test('the same registration twice is one row', async () => {
    const store = fakeDeviceDb();

    const first = await registerDevice(
      store.db,
      alexPhone,
      registration,
      firstLaunch,
    );
    const second = await registerDevice(
      store.db,
      alexPhone,
      registration,
      nextLaunch,
    );

    expect(second.id).toBe(first.id);
    expect(second.lastRegisteredAt).toBe('2026-12-03T18:30:00.000Z');
    expect(store.rows()).toHaveLength(1);
  });

  test('a later registration brings the row up to date', async () => {
    const store = fakeDeviceDb();
    const newToken = 'd4'.repeat(32);

    await registerDevice(store.db, alexPhone, registration, firstLaunch);
    const device = await registerDevice(
      store.db,
      alexPhone,
      {
        ...registration,
        callPushToken: newToken,
        notificationToken: null,
        environment: 'SANDBOX',
        appVersion: '1.5.0',
      },
      nextLaunch,
    );

    expect(device).toMatchObject({
      environment: 'SANDBOX',
      appVersion: '1.5.0',
      hasNotificationToken: false,
    });
    expect(store.rows()).toEqual([
      expect.objectContaining({
        sessionId: 'session-1',
        callPushToken: newToken,
        notificationToken: null,
      }),
    ]);
  });

  test('a token another session holds moves to this one, and that session’s device goes', async () => {
    const store = fakeDeviceDb([
      row({ sessionId: 'session-3', callPushToken: CALL_TOKEN }),
    ]);

    await registerDevice(store.db, alexPhone, registration, nextLaunch);

    expect(store.rows()).toEqual([
      expect.objectContaining({
        userId: 'user-1',
        sessionId: 'session-1',
        callPushToken: CALL_TOKEN,
      }),
    ]);
    expect(store.device.deleteMany).toHaveBeenCalledBefore(store.device.upsert);
  });

  test('so does an ordinary token another session holds', async () => {
    const store = fakeDeviceDb([
      row({ sessionId: 'session-3', notificationToken: NOTIFICATION_TOKEN }),
    ]);

    await registerDevice(store.db, alexPhone, registration);

    expect(store.rows().map((device) => device.sessionId)).toEqual([
      'session-1',
    ]);
  });

  test('leaves the devices of other sessions with other tokens alone', async () => {
    const store = fakeDeviceDb([row({ id: 'device-jordan' })]);

    await registerDevice(store.db, alexPhone, registration);
    await registerDevice(store.db, alexTablet, {
      ...registration,
      callPushToken: 'e5'.repeat(32),
      notificationToken: null,
    });

    expect(store.rows().map((device) => device.sessionId)).toEqual([
      'session-3',
      'session-1',
      'session-2',
    ]);
  });

  test('a registration that lost a race for its token is a 409 that quotes no token', async () => {
    const store = fakeDeviceDb([
      row({ sessionId: jordanPhone.sessionId, callPushToken: CALL_TOKEN }),
    ]);
    // The other registration wrote its row after this one cleared the way.
    store.device.deleteMany.mockResolvedValueOnce({ count: 0 });

    const failure = registerDevice(store.db, alexPhone, registration);

    await expect(failure).rejects.toBeInstanceOf(HttpError);
    await expect(failure).rejects.toMatchObject({ statusCode: 409 });
    await expect(failure).rejects.toSatisfy(
      (error: Error) =>
        !error.message.includes(CALL_TOKEN) &&
        !error.message.includes(NOTIFICATION_TOKEN),
    );
  });
  test('a registration that lost the race leaves the other session’s device in place', async () => {
    const store = fakeDeviceDb([
      row({
        id: 'device-jordan',
        sessionId: jordanPhone.sessionId,
        callPushToken: CALL_TOKEN,
      }),
    ]);
    // Another registration for the same token wrote its row first.
    store.device.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    await expect(
      registerDevice(store.db, alexPhone, registration),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(store.rows()).toEqual([
      expect.objectContaining({
        id: 'device-jordan',
        sessionId: jordanPhone.sessionId,
        callPushToken: CALL_TOKEN,
      }),
    ]);
  });
});

describe('forgetDevice', () => {
  test('removes the session’s device and names it', async () => {
    const store = fakeDeviceDb([
      row({ id: 'device-alex', userId: 'user-1', sessionId: 'session-1' }),
      row({ id: 'device-jordan' }),
    ]);

    await expect(forgetDevice(store.db, 'session-1')).resolves.toBe(
      'device-alex',
    );
    expect(store.rows().map((device) => device.id)).toEqual(['device-jordan']);
  });

  test('is a no-op for a session with no device', async () => {
    const store = fakeDeviceDb([row({ id: 'device-jordan' })]);

    await expect(forgetDevice(store.db, 'session-1')).resolves.toBeNull();
    expect(store.rows()).toHaveLength(1);
  });
});
