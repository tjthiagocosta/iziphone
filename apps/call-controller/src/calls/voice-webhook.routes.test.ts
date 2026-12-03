import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeLogger } from '../test/fake-logger.js';
import { createFakeTelephony } from '../test/fake-telephony.js';
import { createControllerRouteApp } from '../test/route-test-helpers.js';
import { CallFlow, type CallRealtime } from './call-flow.js';
import { type CallState, conversationNameFor } from './call-state.js';
import { recordRings } from './ring.js';
import {
  type VoiceWebhookFlow,
  voiceWebhookRoutes,
} from './voice-webhook.routes.js';

const formHeaders = { 'content-type': 'application/x-www-form-urlencoded' };

function buildFlow() {
  return {
    startOutboundCall: vi.fn(async () => '<Response><Dial/></Response>'),
    joinOfferedCall: vi.fn(
      async () => '<Response><Dial><Conference/></Dial></Response>',
    ),
    acceptInboundCall: vi.fn(async () => '<Response><Dial/></Response>'),
    handleRecordingReady: vi.fn(async () => undefined),
    handleTranscriptionReady: vi.fn(async () => undefined),
    handleConferenceEvent: vi.fn(async () => undefined),
    handleCallStatus: vi.fn(async () => undefined),
  } satisfies VoiceWebhookFlow;
}

const telephony = {
  buildVoicemailCompletionTwiml: () =>
    '<Response><Say>Thank you for your message. Goodbye.</Say></Response>',
};

describe('voiceWebhookRoutes', () => {
  let app: FastifyInstance;
  let flow: ReturnType<typeof buildFlow>;

  beforeEach(async () => {
    flow = buildFlow();
    app = await createControllerRouteApp(voiceWebhookRoutes, {
      config: { checkTwilioSignatures: false },
      registerOptions: { flow, telephony },
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (url: string, payload: string) =>
    app.inject({ method: 'POST', url, headers: formHeaders, payload });

  describe('inbound', () => {
    test('rejects a payload without a CallSid', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'From=%2B15555550101&To=%2B15555550102',
      );

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'Invalid webhook payload' });
      expect(flow.acceptInboundCall).not.toHaveBeenCalled();
    });

    test('rejects an inbound call without both numbers', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAcall1&From=%2B15555550101',
      );

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'Inbound call payload is incomplete',
      });
    });

    test('answers an inbound call with the TwiML the flow decides on', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAcall1&From=%2B15555550101&To=%2B15555550102',
      );

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/xml');
      expect(response.body).toBe('<Response><Dial/></Response>');
      expect(flow.acceptInboundCall).toHaveBeenCalledWith({
        callSid: 'CAcall1',
        from: '+15555550101',
        to: '+15555550102',
      });
    });

    test('starts an outbound call from the softphone on the grant it carries', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAagent1&From=client%3Auser-1&type=outbound-pstn&grant=a-grant-token',
      );

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/xml');
      expect(flow.startOutboundCall).toHaveBeenCalledWith({
        callSid: 'CAagent1',
        from: 'client:user-1',
        grant: 'a-grant-token',
      });
    });

    test('starts an outbound call although Twilio sends its To and Called empty', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAagent1&From=client%3Auser-1&Caller=client%3Auser-1&To=&Called=&Direction=inbound&type=outbound-pstn&grant=a-grant-token',
      );

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/xml');
      expect(flow.acceptInboundCall).not.toHaveBeenCalled();
      expect(flow.startOutboundCall).toHaveBeenCalledWith({
        callSid: 'CAagent1',
        from: 'client:user-1',
        grant: 'a-grant-token',
      });
    });

    test('accepts an inbound call whose optional fields arrive empty', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAcall1&From=%2B15555550101&To=%2B15555550102&type=&grant=',
      );

      expect(response.statusCode).toBe(200);
      expect(flow.acceptInboundCall).toHaveBeenCalledWith({
        callSid: 'CAcall1',
        from: '+15555550101',
        to: '+15555550102',
      });
    });

    test.each([
      ['From', 'From=&To=%2B15555550102'],
      ['To', 'From=%2B15555550101&To='],
    ])(
      'rejects an inbound call whose %s arrives empty',
      async (_name, numbers) => {
        const response = await post(
          '/webhooks/twilio/voice/inbound',
          `CallSid=CAcall1&${numbers}`,
        );

        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({
          error: 'Inbound call payload is incomplete',
        });
        expect(flow.acceptInboundCall).not.toHaveBeenCalled();
      },
    );

    test('reads nothing but the grant from the call: whom to dial, from where and who is calling are its', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAagent1&From=client%3Auser-1&type=outbound-pstn&grant=a-grant-token&to=%2B15555550199&line=%2B15555550102&userId=user-2',
      );

      expect(response.statusCode).toBe(200);
      expect(flow.startOutboundCall).toHaveBeenCalledWith({
        callSid: 'CAagent1',
        from: 'client:user-1',
        grant: 'a-grant-token',
      });
    });

    test.each([
      ['no grant', 'From=client%3Auser-1', { from: 'client:user-1' }],
      ['no caller', 'grant=a-grant-token', { grant: 'a-grant-token' }],
      [
        'a caller that is not a softphone',
        'From=%2B15555550101&grant=a-grant-token',
        { from: '+15555550101', grant: 'a-grant-token' },
      ],
    ])(
      'leaves an outbound call with %s to the flow, which refuses it out loud',
      async (_name, fields, expected) => {
        const response = await post(
          '/webhooks/twilio/voice/inbound',
          `CallSid=CAagent1&type=outbound-pstn&${fields}`,
        );

        expect(response.statusCode).toBe(200);
        expect(flow.startOutboundCall).toHaveBeenCalledWith({
          callSid: 'CAagent1',
          from: undefined,
          grant: undefined,
          ...expected,
        });
      },
    );
  });

  describe('a softphone answering an offered call', () => {
    test('hands the call and the grant it carries to the flow, and answers with its TwiML', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAanswer1&From=client%3Auser-1&Caller=client%3Auser-1&To=&Called=&Direction=inbound&type=answer-offer&grant=an-answer-grant',
      );

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/xml');
      expect(response.body).toBe(
        '<Response><Dial><Conference/></Dial></Response>',
      );
      expect(flow.joinOfferedCall).toHaveBeenCalledExactlyOnceWith({
        callSid: 'CAanswer1',
        from: 'client:user-1',
        grant: 'an-answer-grant',
      });
      expect(flow.acceptInboundCall).not.toHaveBeenCalled();
      expect(flow.startOutboundCall).not.toHaveBeenCalled();
    });

    test('reads nothing but the grant from the call: which call and who answers are its', async () => {
      await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAanswer1&From=client%3Auser-1&type=answer-offer&grant=an-answer-grant&conversationUuid=CAcall2&userId=user-2',
      );

      expect(flow.joinOfferedCall).toHaveBeenCalledExactlyOnceWith({
        callSid: 'CAanswer1',
        from: 'client:user-1',
        grant: 'an-answer-grant',
      });
    });

    test('leaves a call with no grant to the flow, which refuses it out loud', async () => {
      const response = await post(
        '/webhooks/twilio/voice/inbound',
        'CallSid=CAanswer1&From=client%3Auser-1&type=answer-offer',
      );

      expect(response.statusCode).toBe(200);
      expect(flow.joinOfferedCall).toHaveBeenCalledExactlyOnceWith({
        callSid: 'CAanswer1',
        from: 'client:user-1',
        grant: undefined,
      });
    });

    test('requires a Twilio signature like every other call', async () => {
      const signed = await createControllerRouteApp(voiceWebhookRoutes, {
        registerOptions: { flow, telephony },
      });

      const response = await signed.inject({
        method: 'POST',
        url: '/webhooks/twilio/voice/inbound',
        headers: formHeaders,
        payload:
          'CallSid=CAanswer1&From=client%3Auser-1&type=answer-offer&grant=an-answer-grant',
      });

      expect(response.statusCode).toBe(403);
      expect(flow.joinOfferedCall).not.toHaveBeenCalled();
      await signed.close();
    });
  });

  describe('a teammate answering the ring of an answered call', () => {
    /** The call user-1 answered and is talking on, on CAagent1. */
    function answeredCall(overrides: Partial<CallState>): CallState {
      return {
        version: 1,
        conversationUuid: 'CAcall1',
        conversationName: conversationNameFor('CAcall1'),
        direction: 'inbound',
        routingType: 'DEPARTMENT',
        from: '+15555550101',
        to: '+15555550102',
        callerLegUuid: 'CAcall1',
        agentLegUuid: 'CAagent1',
        activeAgentUserId: 'user-1',
        agentLegs: { CAagent1: 'user-1' },
        pendingAgentLegUuids: [],
        answered: true,
        voicemail: false,
        ending: false,
        createdAt: new Date().toISOString(),
        ...overrides,
      };
    }

    const rings: Array<[string, Partial<CallState>]> = [
      [
        'a transfer',
        {
          held: true,
          pendingTransferToUserId: 'user-2',
          transferInitiatedBy: 'user-1',
          transferOriginLegUuid: 'CAagent1',
        },
      ],
      [
        'an ask',
        {
          held: true,
          pendingTransferToUserId: 'user-2',
          transferInitiatedBy: 'user-1',
          transferOriginLegUuid: 'CAagent1',
          transferAsksFirst: true,
        },
      ],
      [
        'an add',
        {
          addition: {
            id: 'add-1',
            party: { kind: 'teammate', userId: 'user-2' },
            addedBy: 'user-1',
            stage: 'ringing',
          },
        },
      ],
    ];

    /** The real flow over a fake Twilio, ringing user-2 for this call. */
    async function ringingTeammate(overrides: Partial<CallState>) {
      const fake = createFakeTelephony();
      const state = answeredCall(overrides);
      recordRings(state, ['user-2'], 30, new Date());
      await fake.telephony.createCallState(state);
      const realtime: CallRealtime = {
        offerCall: vi.fn(async (userIds: string[]) => ({
          offered: userIds,
          refused: [],
        })),
        occupy: vi.fn(async () => undefined),
        release: vi.fn(async () => undefined),
        renew: vi.fn(async () => undefined),
        trackCallParticipants: vi.fn(async () => undefined),
        notifyTransferOutcome: vi.fn(async () => undefined),
        notifyCallParties: vi.fn(async () => undefined),
        withdrawOffer: vi.fn(async () => undefined),
      };
      const realFlow = new CallFlow({
        telephony: fake.telephony,
        routing: { lookupByPhone: vi.fn(async () => null) },
        events: {
          callParticipantStatus: vi.fn(async () => undefined),
          callRecordingReady: vi.fn(async () => undefined),
          callTranscriptionReady: vi.fn(async () => undefined),
          announceCallEnded: vi.fn(async () => undefined),
        },
        realtime,
        log: createFakeLogger(),
        later: vi.fn(),
      });
      const routes = await createControllerRouteApp(voiceWebhookRoutes, {
        config: { checkTwilioSignatures: false },
        registerOptions: { flow: realFlow, telephony: fake.telephony },
      });
      return { ...fake, flow: realFlow, routes };
    }

    async function grantOf(flow: CallFlow, userId: string): Promise<string> {
      const answer = await flow.answerOffer('CAcall1', userId);
      if (answer.outcome !== 'granted') {
        throw new Error(`The answer was not granted: ${answer.outcome}`);
      }
      return answer.grant;
    }

    test.each(rings)(
      'joins the teammate rung for %s to the conference, as a leg on its way',
      async (_for, overrides) => {
        const {
          flow: realFlow,
          routes,
          telephony: calls,
        } = await ringingTeammate(overrides);
        const grant = await grantOf(realFlow, 'user-2');

        const response = await routes.inject({
          method: 'POST',
          url: '/webhooks/twilio/voice/inbound',
          headers: formHeaders,
          payload: `CallSid=CAanswer2&From=client%3Auser-2&type=answer-offer&grant=${grant}`,
        });

        expect(response.statusCode).toBe(200);
        expect(response.body).toContain('<Conference');
        expect(response.body).toContain(conversationNameFor('CAcall1'));
        await expect(calls.getCallState('CAcall1')).resolves.toMatchObject({
          agentLegs: { CAagent1: 'user-1', CAanswer2: 'user-2' },
          pendingAgentLegUuids: ['CAanswer2'],
        });
        await routes.close();
      },
    );

    test.each(rings)(
      'turns away the teammate whose ring for %s ended before their call arrived',
      async (_for, overrides) => {
        const {
          flow: realFlow,
          routes,
          telephony: calls,
        } = await ringingTeammate(overrides);
        const grant = await grantOf(realFlow, 'user-2');
        await realFlow.declineOfferedCall('CAcall1', 'user-2');

        const response = await routes.inject({
          method: 'POST',
          url: '/webhooks/twilio/voice/inbound',
          headers: formHeaders,
          payload: `CallSid=CAanswer2&From=client%3Auser-2&type=answer-offer&grant=${grant}`,
        });

        expect(response.statusCode).toBe(200);
        expect(response.body).toContain('<Hangup');
        expect(response.body).not.toContain('<Conference');
        const state = await calls.getCallState('CAcall1');
        expect(state?.agentLegs).toEqual({ CAagent1: 'user-1' });
        expect(state?.pendingAgentLegUuids).toEqual([]);
        await routes.close();
      },
    );
  });

  describe('status', () => {
    test('ignores callbacks it cannot tie to a call', async () => {
      const response = await post(
        '/webhooks/twilio/voice/status',
        'CallSid=CAleg1&RecordingStatus=in-progress',
      );

      expect(response.statusCode).toBe(204);
      expect(flow.handleCallStatus).not.toHaveBeenCalled();
      expect(flow.handleRecordingReady).not.toHaveBeenCalled();
    });

    test('treats a status callback without a conversation as the leg that started the call', async () => {
      const response = await post(
        '/webhooks/twilio/voice/status',
        'CallSid=CAcall1&CallStatus=completed&CallDuration=42',
      );

      expect(response.statusCode).toBe(204);
      expect(flow.handleCallStatus).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        participantLabel: undefined,
        status: 'completed',
        duration: 42,
      });
    });

    test('hands a completed voicemail recording to the flow', async () => {
      const response = await post(
        '/webhooks/twilio/voice/status?conversationUuid=CAcall1&context=closed-hours',
        'RecordingStatus=completed&RecordingUrl=https%3A%2F%2Fapi.twilio.example.com%2FRE1&RecordingDuration=18',
      );

      expect(response.statusCode).toBe(204);
      expect(flow.handleRecordingReady).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://api.twilio.example.com/RE1',
        duration: 18,
        context: 'closed-hours',
      });
    });

    test('hands a transcription to the flow', async () => {
      await post(
        '/webhooks/twilio/voice/status?conversationUuid=CAcall1&context=closed-hours',
        'TranscriptionStatus=completed&TranscriptionText=Call%20me%20back',
      );

      expect(flow.handleTranscriptionReady).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        transcript: 'Call me back',
        recordingUrl: undefined,
        context: 'closed-hours',
      });
    });

    test('reads the conversation from the conference name of a conference event', async () => {
      await post(
        '/webhooks/twilio/voice/status',
        'FriendlyName=call-CAcall1&ConferenceSid=CFconf1&StatusCallbackEvent=participant-join&CallSid=CAleg1&ParticipantLabel=agent%7Cuser-1%7Cnonce',
      );

      expect(flow.handleConferenceEvent).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        conferenceSid: 'CFconf1',
        event: 'participant-join',
        legUuid: 'CAleg1',
        participantLabel: 'agent|user-1|nonce',
        duration: undefined,
      });
    });

    test('hands a leg status change to the flow', async () => {
      await post(
        '/webhooks/twilio/voice/status?conversationUuid=CAcall1&source=participant',
        'CallSid=CAleg1&CallStatus=no-answer&CallDuration=0',
      );

      expect(flow.handleCallStatus).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        participantLabel: undefined,
        status: 'no-answer',
        duration: 0,
      });
    });

    test('reads a field that arrives empty as absent', async () => {
      const response = await post(
        '/webhooks/twilio/voice/status?conversationUuid=CAcall1',
        'CallSid=CAleg1&CallStatus=ringing&CallDuration=&ParticipantLabel=',
      );

      expect(response.statusCode).toBe(204);
      expect(flow.handleCallStatus).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        participantLabel: undefined,
        status: 'ringing',
        duration: undefined,
      });
    });

    test('treats a duration that is not a number as unknown', async () => {
      await post(
        '/webhooks/twilio/voice/status?conversationUuid=CAcall1',
        'CallSid=CAleg1&CallStatus=completed&CallDuration=abc',
      );

      expect(flow.handleCallStatus).toHaveBeenCalledWith(
        expect.objectContaining({ duration: undefined }),
      );
    });
  });

  test('closes a voicemail with a goodbye', async () => {
    const response = await post(
      '/webhooks/twilio/voice/voicemail/completed?conversationUuid=CAcall1',
      'RecordingUrl=https%3A%2F%2Fapi.twilio.example.com%2FRE1',
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/xml');
    expect(response.body).toContain('Thank you for your message');
  });

  test('requires a Twilio signature unless the check is turned off, even in development', async () => {
    const development = await createControllerRouteApp(voiceWebhookRoutes, {
      config: { nodeEnv: 'development' },
      registerOptions: { flow, telephony },
    });

    const response = await development.inject({
      method: 'POST',
      url: '/webhooks/twilio/voice/inbound',
      headers: formHeaders,
      payload: 'CallSid=CAcall1&From=%2B15555550101&To=%2B15555550102',
    });

    expect(response.statusCode).toBe(403);
    expect(flow.acceptInboundCall).not.toHaveBeenCalled();
    await development.close();
  });
});
