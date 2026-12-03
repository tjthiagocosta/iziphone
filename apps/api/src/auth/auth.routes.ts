import type { AuthTokenResponse } from '@repo/dto';
import { REALTIME_TOKEN_TTL_SECONDS, signJWT } from '@repo/events';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { authRateLimit } from '../infra/index.js';
import { authenticatedUser } from './plugin.js';
import { receivesSessionToken } from './session-transport.js';

const HOP_BY_HOP_HEADERS = new Set([
  'accept-encoding',
  'connection',
  'content-length',
  'host',
  'transfer-encoding',
]);

/**
 * Better Auth speaks the Fetch API. Its Node handler does not cooperate with
 * Fastify's body parsing, so the request is rebuilt by hand.
 */
function toFetchRequest(request: FastifyRequest, publicUrl: string): Request {
  const url = new URL(request.raw.url ?? request.url, `${publicUrl}/`);
  const headers = new Headers();

  for (const [key, value] of Object.entries(request.headers)) {
    if (!value || HOP_BY_HOP_HEADERS.has(key)) {
      continue;
    }

    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }

  // Better Auth reads the client address from x-forwarded-for and records it
  // on the session. Fastify has already resolved request.ip against
  // TRUST_PROXY, so pass that instead of whatever the client claimed.
  headers.set('x-forwarded-for', request.ip);

  const method = request.method.toUpperCase();

  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers });
  }

  let body: RequestInit['body'];

  if (typeof request.body === 'string') {
    body = request.body;
  } else if (request.body instanceof Uint8Array) {
    body = request.body;
  } else if (request.body !== undefined && request.body !== null) {
    body = JSON.stringify(request.body);
    headers.set('content-type', 'application/json');
  }

  return new Request(url, { method, headers, body });
}

/**
 * Headers of the auth library's answer that are not passed on as they are:
 * cookies are set one by one below, and which headers a page may read is the
 * CORS plugin's to say, not the library's.
 */
const HELD_BACK_HEADERS = new Set([
  'set-cookie',
  'access-control-expose-headers',
]);

async function forwardResponse(
  response: Response,
  reply: FastifyReply,
  { handOverSessionToken }: { handOverSessionToken: boolean },
) {
  reply.status(response.status);

  response.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (HELD_BACK_HEADERS.has(name)) return;
    if (name === 'set-auth-token' && !handOverSessionToken) return;
    reply.header(key, value);
  });

  const setCookies = response.headers.getSetCookie();

  if (setCookies.length > 0) {
    reply.header('set-cookie', setCookies);
  }

  const responseBody = await response.arrayBuffer();

  if (responseBody.byteLength > 0) {
    return reply.send(Buffer.from(responseBody));
  }

  return reply.send();
}

/**
 * Mounts Better Auth at /api/auth/* (sign-in, sign-out, session) and adds the
 * socket token endpoint the call controller verifies. Sign-up is disabled in
 * `better-auth.ts`, so that path answers a refusal: people get in through an
 * invite link, whose routes are in `access-link.routes.ts`.
 */
export const authRoutes: FastifyPluginAsync = async (fastify) => {
  const { config } = fastify;

  const proxyToBetterAuth = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    try {
      const response = await fastify.auth.handler(
        toFetchRequest(request, config.publicUrl),
      );
      return await forwardResponse(response, reply, {
        handOverSessionToken: receivesSessionToken({
          cookie: request.headers.cookie,
          origin: request.headers.origin,
        }),
      });
    } catch (error) {
      fastify.log.error({ error }, 'Auth handler error');
      return reply.status(500).send({
        error: 'Internal authentication error',
        code: 'AUTH_FAILURE',
      });
    }
  };

  fastify.route({
    method: ['GET', 'HEAD'],
    url: '/api/auth/*',
    handler: proxyToBetterAuth,
  });

  fastify.route({
    method: 'POST',
    url: '/api/auth/*',
    config: authRateLimit,
    handler: proxyToBetterAuth,
  });

  fastify.get(
    '/api/auth/jwt-token',
    { preHandler: [fastify.requireAuth] },
    async (request) => {
      const user = authenticatedUser(request);

      // Short-lived on purpose: the call controller never reads the session,
      // so a sign-out or a removed user reaches it when this runs out.
      const token = await signJWT(
        { sub: user.id, email: user.email, role: user.role },
        config.authSecret,
      );

      return {
        token,
        expiresInSeconds: REALTIME_TOKEN_TTL_SECONDS,
      } satisfies AuthTokenResponse;
    },
  );

  fastify.get(
    '/api/auth/me',
    { preHandler: [fastify.requireAuth] },
    async (request) => {
      return { user: authenticatedUser(request) };
    },
  );
};
