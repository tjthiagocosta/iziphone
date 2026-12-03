import { describe, expect, test } from 'vitest';
import { ApiLocationSchema, ServerInfoSchema } from './server-info.schemas.js';

const today = {
  product: 'iziphone',
  apiVersion: 1,
  features: [],
  callControllerUrl: 'https://calls.example.com',
};

describe('ServerInfoSchema', () => {
  test('accepts the answer a stack gives today', () => {
    expect(ServerInfoSchema.parse(today)).toEqual(today);
  });

  test('accepts a stack that was not told where its call controller is', () => {
    expect(
      ServerInfoSchema.parse({ ...today, callControllerUrl: null }),
    ).toEqual({ ...today, callControllerUrl: null });
  });

  test('reads a newer stack without failing on what it added', () => {
    expect(
      ServerInfoSchema.parse({
        ...today,
        apiVersion: 2,
        features: ['a-feature-this-client-never-heard-of'],
        somethingNew: true,
      }),
    ).toEqual({
      ...today,
      apiVersion: 2,
      features: ['a-feature-this-client-never-heard-of'],
    });
  });

  test.each([
    ['another product', { ...today, product: 'another-phone' }],
    ['a fractional version', { ...today, apiVersion: 1.5 }],
    ['version zero', { ...today, apiVersion: 0 }],
    ['an empty feature name', { ...today, features: [''] }],
    ['an address that is not a URL', { ...today, callControllerUrl: 'calls' }],
  ])('refuses %s', (_case, value) => {
    expect(ServerInfoSchema.safeParse(value).success).toBe(false);
  });
});

describe('ApiLocationSchema', () => {
  test('accepts the address of the API', () => {
    expect(
      ApiLocationSchema.parse({ apiUrl: 'https://api.example.com' }),
    ).toEqual({ apiUrl: 'https://api.example.com' });
  });

  test.each([{}, { apiUrl: 'api.example.com' }, { apiUrl: null }])(
    'refuses %j',
    (value) => {
      expect(ApiLocationSchema.safeParse(value).success).toBe(false);
    },
  );
});
