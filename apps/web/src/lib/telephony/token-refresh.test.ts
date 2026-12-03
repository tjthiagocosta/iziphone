import { describe, expect, test } from 'vitest';
import { nextTokenRefreshInMs, TOKEN_REFRESH_RETRY_MS } from './token-refresh';

describe('nextTokenRefreshInMs', () => {
  test('renews a token halfway through its life', () => {
    expect(nextTokenRefreshInMs({ renewed: true, expiresInSeconds: 600 })).toBe(
      5 * 60 * 1000,
    );
  });

  test('follows the life the API gives, whatever it is', () => {
    expect(nextTokenRefreshInMs({ renewed: true, expiresInSeconds: 90 })).toBe(
      45_000,
    );
  });

  test('asks again every 30 seconds after a renewal that failed', () => {
    expect(nextTokenRefreshInMs({ renewed: false })).toBe(30_000);
    expect(TOKEN_REFRESH_RETRY_MS).toBe(30_000);
  });
});
