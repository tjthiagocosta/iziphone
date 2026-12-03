import { hkdfSync } from 'node:crypto';
import { errors, SignJWT } from 'jose';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ZodError } from 'zod';
import {
  REALTIME_TOKEN_AUDIENCE,
  REALTIME_TOKEN_ISSUER,
  REALTIME_TOKEN_TTL_SECONDS,
  signJWT,
  verifyJWT,
} from './jwt.js';

const secret = 'test-secret-that-is-long-enough';
const claims = {
  sub: 'user-1',
  email: 'ada@example.com',
  role: 'AGENT',
} as const;

/** The key a token is signed with, derived from the secret as the services derive it. */
const derivedKey = new Uint8Array(
  hkdfSync(
    'sha256',
    secret,
    new Uint8Array(0),
    'iziphone realtime token signing key',
    32,
  ),
);

/** A token signed by hand, to say what `signJWT` never would. */
function handMade(
  key: Uint8Array,
  claimed: { issuer?: string; audience?: string },
): Promise<string> {
  let token = new SignJWT({ email: claims.email, role: claims.role })
    .setSubject(claims.sub)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m');
  if (claimed.issuer !== undefined) token = token.setIssuer(claimed.issuer);
  if (claimed.audience !== undefined) {
    token = token.setAudience(claimed.audience);
  }
  return token.sign(key);
}

const rightNames = {
  issuer: REALTIME_TOKEN_ISSUER,
  audience: REALTIME_TOKEN_AUDIENCE,
};

describe('signJWT / verifyJWT', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('round-trips the user claims', async () => {
    const token = await signJWT(claims, secret);

    const verified = await verifyJWT(token, secret);

    expect(verified).toMatchObject(claims);
    expect(verified.exp).toBeGreaterThan(verified.iat);
  });

  test('a token is good for ten minutes and no longer', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-03T12:00:00.000Z') });
    const token = await signJWT(claims, secret);

    vi.advanceTimersByTime(REALTIME_TOKEN_TTL_SECONDS * 1000 - 1000);
    const verified = await verifyJWT(token, secret);
    expect(verified.exp - verified.iat).toBe(10 * 60);

    vi.advanceTimersByTime(1000);
    await expect(verifyJWT(token, secret)).rejects.toBeInstanceOf(
      errors.JWTExpired,
    );
  });

  test('accepts a hand-made token that names the issuer and audience', async () => {
    const token = await handMade(derivedKey, rightNames);

    await expect(verifyJWT(token, secret)).resolves.toMatchObject(claims);
  });

  test.each([
    ['no issuer', { audience: REALTIME_TOKEN_AUDIENCE }],
    ['another issuer', { ...rightNames, issuer: 'someone-else' }],
    ['no audience', { issuer: REALTIME_TOKEN_ISSUER }],
    ['another audience', { ...rightNames, audience: 'someone-else' }],
  ])('rejects a token with %s', async (_name, claimed) => {
    const token = await handMade(derivedKey, claimed);

    await expect(verifyJWT(token, secret)).rejects.toBeInstanceOf(
      errors.JWTClaimValidationFailed,
    );
  });

  test('rejects a token that never expires', async () => {
    const token = await new SignJWT({ email: claims.email, role: claims.role })
      .setSubject(claims.sub)
      .setIssuer(REALTIME_TOKEN_ISSUER)
      .setAudience(REALTIME_TOKEN_AUDIENCE)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .sign(derivedKey);

    await expect(verifyJWT(token, secret)).rejects.toBeInstanceOf(ZodError);
  });

  test('rejects a token signed with the raw secret rather than the key derived from it', async () => {
    const token = await handMade(new TextEncoder().encode(secret), rightNames);

    await expect(verifyJWT(token, secret)).rejects.toBeInstanceOf(
      errors.JWSSignatureVerificationFailed,
    );
  });

  test('rejects a token signed with another secret', async () => {
    const token = await signJWT(claims, 'someone-elses-secret');

    await expect(verifyJWT(token, secret)).rejects.toBeInstanceOf(
      errors.JWSSignatureVerificationFailed,
    );
  });

  test('rejects a token whose claims do not match the contract', async () => {
    const token = await signJWT({ ...claims, role: 'ROOT' as 'AGENT' }, secret);

    await expect(verifyJWT(token, secret)).rejects.toBeInstanceOf(ZodError);
  });

  test('refuses to work with an empty secret', async () => {
    await expect(signJWT(claims, '')).rejects.toThrow(/secret/);
    await expect(verifyJWT('a.b.c', '')).rejects.toThrow(/secret/);
  });
});
