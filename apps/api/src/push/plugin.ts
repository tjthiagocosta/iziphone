import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { ApnsPushSender } from './apns-sender.js';
import { NotConfiguredPushSender, type PushSender } from './push-sender.js';

declare module 'fastify' {
  interface FastifyInstance {
    pushSender: PushSender;
  }
}

const register: FastifyPluginAsync = async (fastify) => {
  const { push } = fastify.config;

  if (!push) {
    fastify.decorate('pushSender', new NotConfiguredPushSender());
    fastify.log.info(
      'The push key is not configured; no phone is rung for a call',
    );
    return;
  }

  const sender = new ApnsPushSender({ config: push, log: fastify.log });
  fastify.decorate('pushSender', sender);

  fastify.addHook('onClose', async () => {
    await sender.close();
  });
};

export const pushPlugin = fp(register, {
  name: 'push',
});
