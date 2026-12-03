import formbody from '@fastify/formbody';
import type { FastifyPluginAsync } from 'fastify';
import twilio from 'twilio';
import { z } from 'zod';
import { createTwilioSignatureValidator } from '../infra/index.js';

/**
 * What a caller hears when the call controller could not answer the call.
 * Twilio asks for it only after the voice URL failed, so it says nothing that
 * would need the controller, the database or Redis, and ends the call.
 */
export function buildVoiceFallbackTwiml(): string {
  const response = new twilio.twiml.VoiceResponse();
  response.say(
    { voice: 'alice' },
    'We cannot take your call right now. Please try again in a few minutes.',
  );
  response.hangup();
  return response.toString();
}

/**
 * The fields of Twilio's fallback request worth a log line. Parsing keeps
 * only these, so the caller's and the line's numbers never reach the log.
 */
const VoiceFallbackRequestSchema = z.object({
  CallSid: z.string().optional(),
  ErrorCode: z.string().optional(),
  ErrorUrl: z.string().optional(),
});

/**
 * The one voice webhook the API serves: every number's voice fallback. It
 * lives here, not in the call controller, because the controller failing is
 * what makes Twilio ask for it. It needs nothing but this process.
 */
export const voiceFallbackRoutes: FastifyPluginAsync = async (fastify) => {
  const { config } = fastify;
  // Twilio posts form bodies, and its signature covers the parsed fields.
  // Only the webhook routes accept one.
  await fastify.register(formbody);
  if (!config.checkTwilioSignatures) {
    fastify.log.warn(
      'TWILIO_SIGNATURE_CHECK is off: the Twilio voice fallback is accepted without a signature',
    );
  }
  const validateTwilioSignature = createTwilioSignatureValidator({
    authToken: config.twilio?.authToken ?? null,
    publicUrl: config.publicUrl,
    skipValidation: !config.checkTwilioSignatures,
  });

  fastify.post(
    '/webhooks/twilio/fallback/voice',
    { preHandler: validateTwilioSignature },
    async (request, reply) => {
      const parsed = VoiceFallbackRequestSchema.safeParse(request.body);
      // A body that does not parse still gets the message: the caller is on
      // the line, and the log line is all that is lost.
      const fields = parsed.success ? parsed.data : {};
      request.log.warn(
        {
          callSid: fields.CallSid ?? null,
          errorCode: fields.ErrorCode ?? null,
          errorUrl: fields.ErrorUrl ?? null,
        },
        'Twilio asked for the voice fallback: a voice webhook failed',
      );

      return reply.type('text/xml').send(buildVoiceFallbackTwiml());
    },
  );
};
