import type { PrismaClient } from '@repo/db';
import Fastify, {
  type FastifyInstance,
  type FastifyPluginAsync,
  type FastifyServerOptions,
} from 'fastify';
import type { Redis } from 'ioredis';
import type { Auth, AuthUser, Role } from '../auth/index.js';
import { type ApiConfig, loadApiConfig } from '../config.js';
import { apiErrorHandler } from '../infra/index.js';
import { InMemoryMailer, type Mailer } from '../mail/index.js';
import { InMemoryMediaStore, type MediaStore } from '../media-store/index.js';
import { NotConfiguredPushSender, type PushSender } from '../push/index.js';
import { type PartialFake, partialFake } from './partial-fake.js';

export const defaultAuthUser: AuthUser = {
  id: 'user-1',
  email: 'agent@example.com',
  name: 'Agent One',
  role: 'ADMIN',
  emailVerified: true,
};

/** A complete, fictional configuration for route tests. */
export const testApiConfig: ApiConfig = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL:
    'postgresql://iziphone:not-a-real-password@db.example.com:5432/iziphone',
  BETTER_AUTH_SECRET: 'a-fictional-secret-that-is-long-enough',
  BETTER_AUTH_URL: 'https://api.example.com',
  CORS_ORIGIN: 'https://app.example.com',
  INTERNAL_API_TOKEN: 'a-fictional-internal-token-value',
  WEBHOOK_BASE_URL: 'https://calls.example.com',
  TWILIO_ACCOUNT_SID: 'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  TWILIO_AUTH_TOKEN: 'not-a-real-twilio-token',
  STORAGE_ENDPOINT: 'https://storage.example.com',
  STORAGE_REGION: 'auto',
  STORAGE_BUCKET: 'iziphone-media',
  STORAGE_ACCESS_KEY_ID: 'not-a-real-access-key',
  STORAGE_SECRET_ACCESS_KEY: 'not-a-real-secret-key',
});

interface CreateApiRouteAppOptions {
  config?: Partial<ApiConfig>;
  db?: PartialFake<PrismaClient>;
  redis?: PartialFake<Redis>;
  /** Defaults to an in-memory store, so routes that keep media run unchanged. */
  mediaStore?: Partial<MediaStore>;
  /** Defaults to an in-memory mailer, whose `sent` array the test can read. */
  mailer?: Mailer;
  /** Defaults to a stack with no push key, which rings no phone. */
  pushSender?: PushSender;
  auth?: Partial<Auth>;
  registerOptions?: Record<string, unknown>;
  user?: AuthUser | null;
  /** Off by default; set it to assert on what a route does or does not log. */
  logger?: FastifyServerOptions['logger'];
}

export async function createApiRouteApp(
  plugin: FastifyPluginAsync,
  options: CreateApiRouteAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });
  const user = options.user === undefined ? defaultAuthUser : options.user;

  app.setErrorHandler(apiErrorHandler);
  app.decorate('config', { ...testApiConfig, ...options.config });
  app.decorate('db', partialFake<PrismaClient>(options.db ?? {}));
  app.decorate('redis', partialFake<Redis>(options.redis ?? {}));
  app.decorate(
    'mediaStore',
    (options.mediaStore ?? new InMemoryMediaStore()) as MediaStore,
  );
  app.decorate('mailer', options.mailer ?? new InMemoryMailer());
  app.decorate(
    'pushSender',
    options.pushSender ?? new NotConfiguredPushSender(),
  );
  app.decorate('auth', (options.auth ?? {}) as Auth);
  app.decorate('requireAuth', async (request, reply) => {
    if (!user) {
      // Returns the reply, like the real guard in auth/plugin.ts.
      return reply.status(401).send({
        error: 'Unauthorized',
        message: 'Authentication required',
      });
    }

    request.user = user;
    request.session = {
      session: {
        id: 'session-1',
        userId: user.id,
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
        token: 'token-1',
      },
      user,
    };
  });
  app.decorate('requireRole', (roles: readonly Role[]) => {
    return async (request, reply) => {
      if (!user) {
        return reply.status(401).send({
          error: 'Unauthorized',
          message: 'Authentication required',
        });
      }

      request.user = user;

      if (!roles.includes(user.role)) {
        return reply.status(403).send({
          error: 'Forbidden',
          message: `Required role: ${roles.join(' or ')}`,
        });
      }
    };
  });

  await app.register(plugin, options.registerOptions ?? {});
  await app.ready();

  return app;
}

export function withAuthenticatedUser(
  plugin: FastifyPluginAsync,
  user: AuthUser = defaultAuthUser,
): FastifyPluginAsync {
  return async (fastify) => {
    fastify.addHook('preHandler', async (request) => {
      request.user = user;
    });

    await fastify.register(plugin);
  };
}
