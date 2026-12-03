import { describe, expect, test } from 'vitest';
import { describeStack } from './server-info.js';

describe('describeStack', () => {
  test.each([
    ['a plain address unchanged', 'https://calls.example.com'],
    [
      'the credentials removed',
      'https://operator:not-a-real-secret@calls.example.com',
    ],
    [
      'the query and the fragment removed',
      'https://calls.example.com?token=not-a-real-token#section',
    ],
  ])('publishes %s', (_case, configured) => {
    expect(describeStack(configured).callControllerUrl).toBe(
      'https://calls.example.com',
    );
  });

  test('keeps the port and a path prefix, without a trailing slash', () => {
    expect(
      describeStack('https://user:pw@example.com:8443/calls/?a=1#b')
        .callControllerUrl,
    ).toBe('https://example.com:8443/calls');
  });

  test('says null when the stack was not told the address', () => {
    expect(describeStack(null).callControllerUrl).toBeNull();
  });
});
