import { hkdfSync } from 'node:crypto';
import { RoleSchema } from '@repo/dto';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

/*
 * The realtime token: what the API issues from a user's session for the call
 * controller, which never reads sessions. The controller verifies it on
 * Socket.IO handshakes and refreshes, and on its voice routes. It is short on
 * purpose: access taken away in the API reaches the controller when the token
 * runs out, and nothing else carries it there.
 */

export const JWT_ALGORITHM = 'HS256';
export const REALTIME_TOKEN_TTL_SECONDS = 10 * 60;
/** Who issues the token and who it is for; a token naming others is refused. */
export const REALTIME_TOKEN_ISSUER = 'iziphone-api';
export const REALTIME_TOKEN_AUDIENCE = 'iziphone-call-controller';

/*
 * The services share the auth secret, which also signs sessions. The token is
 * signed with a key derived from it for this one use, so a token can never be
 * mistaken for anything else the secret signs, nor the other way round.
 */
const SIGNING_KEY_LABEL = 'iziphone realtime token signing key';

export const JwtClaimsSchema = z.object({
  /** The user id. */
  sub: z.string().min(1),
  email: z.string().min(1),
  role: RoleSchema,
  iat: z.number().int(),
  exp: z.number().int(),
});

export type JwtClaims = z.infer<typeof JwtClaimsSchema>;
export type JwtUserClaims = Pick<JwtClaims, 'sub' | 'email' | 'role'>;

function signingKey(secret: string): Uint8Array {
  if (secret.length === 0) {
    throw new Error('JWT secret must not be empty');
  }
  return new Uint8Array(
    hkdfSync('sha256', secret, new Uint8Array(0), SIGNING_KEY_LABEL, 32),
  );
}

/** A realtime token for this user, good for `REALTIME_TOKEN_TTL_SECONDS`. */
export async function signJWT(
  claims: JwtUserClaims,
  secret: string,
): Promise<string> {
  return new SignJWT({ email: claims.email, role: claims.role })
    .setSubject(claims.sub)
    .setIssuer(REALTIME_TOKEN_ISSUER)
    .setAudience(REALTIME_TOKEN_AUDIENCE)
    .setProtectedHeader({ alg: JWT_ALGORITHM })
    .setIssuedAt()
    .setExpirationTime(`${REALTIME_TOKEN_TTL_SECONDS}s`)
    .sign(signingKey(secret));
}

/**
 * Verify signature, algorithm, issuer, audience and expiry, then validate the
 * claim shape. Rejects with a `jose` error for a bad or expired token and a
 * `ZodError` for a token that verifies but carries unexpected claims.
 */
export async function verifyJWT(
  token: string,
  secret: string,
): Promise<JwtClaims> {
  const { payload } = await jwtVerify(token, signingKey(secret), {
    algorithms: [JWT_ALGORITHM],
    issuer: REALTIME_TOKEN_ISSUER,
    audience: REALTIME_TOKEN_AUDIENCE,
  });
  return JwtClaimsSchema.parse(payload);
}
