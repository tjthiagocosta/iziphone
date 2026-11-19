import type { FastifyPluginAsync } from 'fastify';
import twilio from 'twilio';
import { createTwilioSignatureValidator } from './twilio/signature-validator.js';
import { createMessageWebhookService } from './webhook.service.js';

export const twilioMessagesWebhookRoutes: FastifyPluginAsync = async (
  fastify,
) => {
  const { config, db, log, mediaStore, redis } = fastify;
  if (!config.checkTwilioSignatures) {
    log.warn(
      'TWILIO_SIGNATURE_CHECK is off: Twilio messaging webhooks are accepted without a signature',
    );
  }
  const validateTwilioSignature = createTwilioSignatureValidator({
    authToken: config.twilio?.authToken ?? null,
    publicUrl: config.publicUrl,
    skipValidation: !config.checkTwilioSignatures,
  });
  const webhookService = createMessageWebhookService({
    db,
    redis,
    mediaStore,
    config,
    log,
  });

  fastify.post(
    '/inbound',
    { preHandler: validateTwilioSignature },
    async (request, reply) => {
      await webhookService.processInboundEvent(request.body);

      reply.type('text/xml');
      return reply.send(new twilio.twiml.MessagingResponse().toString());
    },
  );

  fastify.post(
    '/status',
    { preHandler: validateTwilioSignature },
    async (request, reply) => {
      await webhookService.processStatusEvent(request.body);
      return reply.status(204).send();
    },
  );
};
