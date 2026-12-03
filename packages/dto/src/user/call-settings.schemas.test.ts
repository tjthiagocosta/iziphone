import { describe, expect, test } from 'vitest';
import {
  CallSettingsSchema,
  UpdateCallSettingsSchema,
} from './call-settings.schemas.js';

describe('UpdateCallSettingsSchema', () => {
  test.each([true, false])('takes call waiting %s', (callWaiting) => {
    expect(UpdateCallSettingsSchema.parse({ callWaiting })).toEqual({
      callWaiting,
    });
  });

  test('needs a yes or no', () => {
    expect(UpdateCallSettingsSchema.safeParse({}).success).toBe(false);
    expect(
      UpdateCallSettingsSchema.safeParse({ callWaiting: 'on' }).success,
    ).toBe(false);
  });

  test('refuses a body that names a user, so nobody sets somebody else’s', () => {
    expect(
      UpdateCallSettingsSchema.safeParse({
        callWaiting: true,
        userId: 'user-2',
      }).success,
    ).toBe(false);
  });
});

describe('CallSettingsSchema', () => {
  test('reads the answer', () => {
    expect(CallSettingsSchema.parse({ callWaiting: false })).toEqual({
      callWaiting: false,
    });
  });
});
