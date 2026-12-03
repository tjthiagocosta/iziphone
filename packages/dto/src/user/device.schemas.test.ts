import { describe, expect, test } from 'vitest';
import {
  PUSH_TOKEN_MAX_LENGTH,
  PushTokenSchema,
  RegisterDeviceSchema,
  RegisteredDeviceSchema,
} from './device.schemas.js';

const callPushToken = 'a1'.repeat(32);
const notificationToken = 'b2'.repeat(32);

const registration = {
  platform: 'IOS',
  callPushToken,
  notificationToken,
  environment: 'PRODUCTION',
  appId: 'com.example.phone',
  appVersion: '1.4.2',
};

describe('RegisterDeviceSchema', () => {
  test('takes what the app reports', () => {
    expect(RegisterDeviceSchema.parse(registration)).toEqual(registration);
  });

  test('takes a device that has not allowed ordinary notifications', () => {
    expect(
      RegisterDeviceSchema.parse({ ...registration, notificationToken: null })
        .notificationToken,
    ).toBeNull();
  });

  test('needs the ordinary token said, even when there is none', () => {
    const { notificationToken: _left, ...withoutIt } = registration;

    expect(RegisterDeviceSchema.safeParse(withoutIt).success).toBe(false);
  });

  test('keeps a token in lower case, so one token written two ways is one', () => {
    expect(
      RegisterDeviceSchema.parse({
        ...registration,
        callPushToken: callPushToken.toUpperCase(),
      }).callPushToken,
    ).toBe(callPushToken);
  });

  test.each([
    ['an unknown platform', { platform: 'ANDROID' }],
    ['an unknown environment', { environment: 'STAGING' }],
    ['no call push token', { callPushToken: undefined }],
    ['an app identifier that is not reverse-DNS', { appId: 'phone' }],
    ['an app identifier with spaces', { appId: 'com.example. phone' }],
    ['an app version that does not start with a digit', { appVersion: 'v1' }],
    ['an app version with spaces', { appVersion: '1.0 (12)' }],
    ['an absurdly long app version', { appVersion: `1.${'0'.repeat(40)}` }],
  ])('refuses %s', (_name, change) => {
    expect(
      RegisterDeviceSchema.safeParse({ ...registration, ...change }).success,
    ).toBe(false);
  });

  test('drops what it does not keep, such as a device name', () => {
    const parsed = RegisterDeviceSchema.parse({
      ...registration,
      name: 'Alex’s phone',
      userId: 'user-2',
    });

    expect(parsed).toEqual(registration);
  });
});

describe('PushTokenSchema', () => {
  test('takes tokens well beyond today’s length', () => {
    expect(PushTokenSchema.safeParse('c3'.repeat(100)).success).toBe(true);
    expect(
      PushTokenSchema.safeParse('d'.repeat(PUSH_TOKEN_MAX_LENGTH)).success,
    ).toBe(true);
  });

  test.each([
    ['a token that is not hex', `${'a'.repeat(62)}zz`],
    ['an absurdly long one', 'e'.repeat(PUSH_TOKEN_MAX_LENGTH + 1)],
    ['a token too short to be one', 'abc'],
    ['an empty one', ''],
  ])('refuses %s', (_name, value) => {
    expect(PushTokenSchema.safeParse(value).success).toBe(false);
  });

  test('never repeats the token in its messages', () => {
    const notHex = `${'f'.repeat(62)}zz`;
    const result = PushTokenSchema.safeParse(notHex);

    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain(notHex);
    expect(JSON.stringify(result.error?.issues)).not.toContain(
      notHex.toLowerCase(),
    );
  });
});

describe('RegisteredDeviceSchema', () => {
  test('reads the answer, which carries no token', () => {
    const answer = {
      id: 'device-1',
      platform: 'IOS',
      environment: 'SANDBOX',
      appId: 'com.example.phone',
      appVersion: '1.4.2',
      hasNotificationToken: false,
      lastRegisteredAt: '2026-12-03T12:00:00.000Z',
    };

    expect(RegisteredDeviceSchema.parse(answer)).toEqual(answer);
    expect(Object.keys(RegisteredDeviceSchema.shape)).not.toContain(
      'callPushToken',
    );
    expect(Object.keys(RegisteredDeviceSchema.shape)).not.toContain(
      'notificationToken',
    );
  });
});
