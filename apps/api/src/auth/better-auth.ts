import type { PrismaClient } from '@repo/db';
import bcrypt from 'bcryptjs';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { bearer } from 'better-auth/plugins/bearer';

export interface AuthOptions {
  db: PrismaClient;
  secret: string;
  /** Public URL of the API; Better Auth builds its callback URLs on it. */
  baseURL: string;
  /** Browser origins allowed to call the auth endpoints. */
  trustedOrigins: string[];
  secureCookies: boolean;
}

/** The one cost factor in the system; the access-link flow hashes with it too. */
export const BCRYPT_ROUNDS = 12;
/**
 * How long a session lasts from its last use (to within a day: a session is
 * renewed when it is used `SESSION_REFRESH_SECONDS` or more after its last
 * renewal). The library's `expiresIn` sets a new session's expiry, the expiry
 * a renewal writes, and the cookie's Max-Age alike. It is long because a
 * phone that is not opened for weeks must stay signed in, or it cannot be
 * rung. The clock is not what ends a session nobody wants any more: a
 * sign-out, a revocation from `/api/sessions`, a password set through an
 * access link, and removing the user do, at once, since every request reads
 * the session from the database.
 */
const SESSION_LIFETIME_SINCE_LAST_USE_SECONDS = 60 * 60 * 24 * 180;
const SESSION_REFRESH_SECONDS = 60 * 60 * 24;
const COOKIE_PREFIX = 'iziphone';

/**
 * The names the session cookie goes by. Production adds the `__Secure-`
 * prefix, so anything that looks for the cookie has to know both.
 */
export const SESSION_COOKIE_NAMES = [
  `${COOKIE_PREFIX}.session_token`,
  `__Secure-${COOKIE_PREFIX}.session_token`,
] as const;

/**
 * Email and password sessions backed by Postgres. No social providers.
 * Sessions are read from the database on every request so that revoking
 * one takes effect immediately. A browser carries its session in a cookie;
 * any other client carries the same session in an `Authorization: Bearer`
 * header.
 */
export function createAuth(options: AuthOptions) {
  return betterAuth({
    database: prismaAdapter(options.db, { provider: 'postgresql' }),
    secret: options.secret,
    baseURL: options.baseURL,
    trustedOrigins: options.trustedOrigins,

    emailAndPassword: {
      enabled: true,
      /*
       * Every deployment is one company's own phone system, run by its admin.
       * Nobody arrives by registering: an admin invites them, and the invite
       * link is what sets the first password. Leaving this open would hand a
       * stranger a session, a voice token and the customer's Twilio bill.
       */
      disableSignUp: true,
      requireEmailVerification: false,
      password: {
        hash: (password) => bcrypt.hash(password, BCRYPT_ROUNDS),
        verify: ({ password, hash }) => bcrypt.compare(password, hash),
      },
    },

    session: {
      expiresIn: SESSION_LIFETIME_SINCE_LAST_USE_SECONDS,
      updateAge: SESSION_REFRESH_SECONDS,
    },

    // Better Auth buckets by the x-forwarded-for header, which any client can
    // set, so its limiter hands an attacker a fresh bucket per request while
    // putting every header-less client into one shared bucket. The Fastify
    // limiter covers /api/auth/* instead (see infra/rate-limit.ts) and buckets
    // by request.ip, which is derived from TRUST_PROXY.
    rateLimit: { enabled: false },

    user: {
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'AGENT',
          input: false,
        },
      },
    },

    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      useSecureCookies: options.secureCookies,
    },

    plugins: [
      /*
       * The session for a client that is not a browser: a sign-in also
       * answers with the signed session token in `set-auth-token`, and that
       * value in an `Authorization: Bearer` header opens the very session the
       * cookie would, with its expiry and its revocation. Only the signed
       * form is accepted, so the raw token read off a session row is not a
       * credential on its own.
       */
      bearer({ requireSignature: true }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
