import {
  type AnswerOfferResponse,
  AnswerOfferResponseSchema,
  type CallParties,
  CallPartiesSchema,
  type DoNotDisturb,
  DoNotDisturbDurationSchema,
  type IncomingCall,
  type OwnAvailabilityResponse,
  RingingOffersResponseSchema,
  type UserAvailability,
  VoiceResumeResponseSchema,
  VoiceTransferCompleteResponseSchema,
  VoiceTransferResponseSchema,
} from '@repo/dto';
import { signJWT } from '@repo/events';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeTelephony } from '../test/fake-telephony.js';
import {
  createControllerRouteApp,
  testControllerConfig,
} from '../test/route-test-helpers.js';
import { REFUSAL_MESSAGES } from './call-control.js';
import type {
  CallControlResult,
  HangupOutcome,
  OutboundGrantResult,
} from './call-flow.js';
import type { LegMetadata } from './call-state.js';
import type { TelephonyIdentitySync } from './telephony.service.js';
import { voiceRoutes } from './voice.routes.js';

/** A call user-1 hosts while asking user-2 first, who has answered. */
const roster: CallParties = {
  conversationUuid: 'CAcall1',
  revision: 9,
  parties: [
    { role: 'customer', phoneNumber: '+15555550101', status: 'on-call' },
    { role: 'host', userId: 'user-1', status: 'on-call' },
  ],
  held: true,
  ask: { askedBy: 'user-1', userId: 'user-2', status: 'on-call' },
};

function buildTelephony() {
  return {
    isConfigured: vi.fn(() => true),
    ensureUser: vi.fn<() => Promise<TelephonyIdentitySync>>(
      async () => 'recorded',
    ),
    generateClientJwt: vi.fn(() => 'client-jwt'),
    getLegMetadata: vi.fn<() => Promise<LegMetadata | null>>(async () => null),
    safeHangup: vi.fn(async () => undefined),
  };
}

/** The offer of a call ringing user-1 on a shared line. */
const ringingOffer: IncomingCall = {
  conversationUuid: 'CAcall1',
  from: '+15555550101',
  to: '+15555550102',
};

function buildFlow() {
  return {
    answerOffer: vi.fn<() => Promise<AnswerOfferResponse>>(async () => ({
      outcome: 'granted',
      grant: 'an-answer-grant',
      expiresInSeconds: 10,
    })),
    declineOfferedCall: vi.fn<() => Promise<void>>(async () => undefined),
    ringingOffersOf: vi.fn<() => Promise<IncomingCall[]>>(async () => [
      ringingOffer,
    ]),
    grantOutboundCall: vi.fn<() => Promise<OutboundGrantResult>>(async () => ({
      ok: true,
      grant: 'a-grant-token',
      expiresInSeconds: 60,
    })),
    holdCall: vi.fn<() => Promise<CallControlResult<{ held: boolean }>>>(
      async () => ({ ok: true, conversationUuid: 'CAcall1', held: true }),
    ),
    resumeCall: vi.fn<() => Promise<CallControlResult<{ setAside?: string }>>>(
      async () => ({
        ok: true,
        conversationUuid: 'CAcall1',
        setAside: 'CAcall2',
      }),
    ),
    transferCall: vi.fn<
      () => Promise<CallControlResult<{ targetUserId: string }>>
    >(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
      targetUserId: 'user-2',
    })),
    cancelTransfer: vi.fn<() => Promise<CallControlResult>>(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
    })),
    completeAskedTransfer: vi.fn<
      () => Promise<CallControlResult<{ targetUserId: string }>>
    >(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
      targetUserId: 'user-2',
    })),
    transferToVoicemail: vi.fn<
      () => Promise<CallControlResult<{ targetUserId: string }>>
    >(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
      targetUserId: 'user-2',
    })),
    sendAskToVoicemail: vi.fn<
      () => Promise<CallControlResult<{ targetUserId: string }>>
    >(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
      targetUserId: 'user-2',
    })),
    readCallParties: vi.fn<
      () => Promise<CallControlResult<{ roster: CallParties }>>
    >(async () => ({ ok: true, conversationUuid: 'CAcall1', roster })),
    hangUp: vi.fn<() => Promise<HangupOutcome>>(async () => 'end-call'),
    addParty: vi.fn<() => Promise<CallControlResult>>(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
    })),
    removeParty: vi.fn<() => Promise<CallControlResult>>(async () => ({
      ok: true,
      conversationUuid: 'CAcall1',
    })),
  };
}

const ownAvailability: OwnAvailabilityResponse = {
  availability: { userId: 'user-1', state: 'available', revision: 4 },
  doNotDisturb: false,
  doNotDisturbUntil: null,
};

function buildAvailability() {
  return {
    availabilityOf: vi.fn(async (userIds: string[]) =>
      userIds.map(
        (userId): UserAvailability => ({
          userId,
          state: 'busy',
          revision: 2,
        }),
      ),
    ),
    ownAvailability: vi.fn(async () => ownAvailability),
    setDoNotDisturb: vi.fn(
      async (
        _userId: string,
        request: DoNotDisturb,
      ): Promise<OwnAvailabilityResponse> => ({
        availability: {
          userId: 'user-1',
          state: request.doNotDisturb ? 'dnd' : 'available',
          revision: 5,
        },
        doNotDisturb: request.doNotDisturb,
        doNotDisturbUntil:
          request.doNotDisturb && request.duration
            ? '2026-12-03T16:00:00.000Z'
            : null,
      }),
    ),
  };
}

describe('voiceRoutes', () => {
  let app: FastifyInstance;
  let telephony: ReturnType<typeof buildTelephony>;
  let flow: ReturnType<typeof buildFlow>;
  let availability: ReturnType<typeof buildAvailability>;
  let authorization: string;

  beforeEach(async () => {
    telephony = buildTelephony();
    flow = buildFlow();
    availability = buildAvailability();
    app = await createControllerRouteApp(voiceRoutes, {
      registerOptions: { telephony, flow, availability },
    });
    const token = await signJWT(
      { sub: 'user-1', email: 'agent@example.com', role: 'AGENT' },
      testControllerConfig.authSecret,
    );
    authorization = `Bearer ${token}`;
  });

  afterEach(async () => {
    await app.close();
  });

  describe('GET /api/voice/jwt', () => {
    test('requires a bearer token', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/jwt',
      });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: 'Unauthorized',
        message: 'Bearer token required',
      });
    });

    test('rejects a token signed with another secret', async () => {
      const token = await signJWT(
        { sub: 'user-1', email: 'agent@example.com', role: 'AGENT' },
        'a-different-secret-that-is-long-enough',
      );

      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/jwt',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: 'Unauthorized',
        message: 'Invalid token',
      });
    });

    test('issues a Twilio client token to the authenticated user', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/jwt',
        headers: { authorization },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        jwt: 'client-jwt',
        identity: 'user-1',
        provider: 'twilio',
      });
      expect(telephony.ensureUser).toHaveBeenCalledWith('user-1');
      expect(telephony.generateClientJwt).toHaveBeenCalledWith('user-1');
    });

    describe('as the API answers about the user', () => {
      const fetchMock = vi.fn<typeof fetch>();
      let withTelephony: FastifyInstance;

      beforeEach(async () => {
        vi.stubGlobal('fetch', fetchMock);
        withTelephony = await createControllerRouteApp(voiceRoutes, {
          registerOptions: {
            telephony: createFakeTelephony().telephony,
            flow,
            availability,
          },
        });
      });

      afterEach(async () => {
        await withTelephony.close();
      });

      const askForTheToken = () =>
        withTelephony.inject({
          method: 'GET',
          url: '/api/voice/jwt',
          headers: { authorization },
        });

      test('refuses with 403 when the API has no such user', async () => {
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ error: 'User not found' }), {
            status: 404,
          }),
        );

        const response = await askForTheToken();

        expect(response.statusCode).toBe(403);
      });

      test.each([
        ['records the user', () => new Response('{}', { status: 200 })],
        ['fails', () => new Response(null, { status: 500 })],
        ['is unavailable', () => new Response(null, { status: 503 })],
        [
          'is not what answered: a 404 for an unknown route',
          () =>
            new Response(
              JSON.stringify({
                message:
                  'Route POST:/internal/users/user-1/telephony not found',
                error: 'Not Found',
                statusCode: 404,
              }),
              { status: 404 },
            ),
        ],
        [
          'is not what answered: a 404 that is not JSON',
          () => new Response('<html>Not Found</html>', { status: 404 }),
        ],
      ])('issues the token when the API %s', async (_name, answer) => {
        fetchMock.mockImplementation(async () => answer());

        const response = await askForTheToken();

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          identity: 'user-1',
          jwt: expect.any(String),
        });
      });

      test('issues the token when the API cannot be reached', async () => {
        fetchMock.mockRejectedValue(new TypeError('fetch failed'));

        const response = await askForTheToken();

        expect(response.statusCode).toBe(200);
      });
    });

    test('answers 503 while Twilio is not configured', async () => {
      telephony.isConfigured.mockReturnValue(false);

      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/jwt',
        headers: { authorization },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'Voice is not configured' });
    });
  });

  describe('POST /api/voice/outbound-grants', () => {
    const ask = (payload: object, headers = { authorization }) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/outbound-grants',
        headers,
        payload,
      });

    test('requires a bearer token', async () => {
      const response = await ask(
        { to: '+15555550199', fromNumber: '+15555550102' },
        {} as { authorization: string },
      );

      expect(response.statusCode).toBe(401);
      expect(flow.grantOutboundCall).not.toHaveBeenCalled();
    });

    test('grants the authenticated user a call to the number, as typed, from the line', async () => {
      const response = await ask({
        to: '(555) 555-0199',
        fromNumber: '+15555550102',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        grant: 'a-grant-token',
        expiresInSeconds: 60,
      });
      // The user is the token's, whatever the body says.
      expect(flow.grantOutboundCall).toHaveBeenCalledWith({
        userId: 'user-1',
        to: '+15555550199',
        fromNumber: '+15555550102',
      });
    });

    test('is not told who is asking by the body', async () => {
      await ask({
        to: '+15555550199',
        fromNumber: '+15555550102',
        userId: 'user-2',
      });

      expect(flow.grantOutboundCall).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1' }),
      );
    });

    test.each([
      ['no line', { to: '+15555550199' }],
      [
        'a line that is not E.164',
        { to: '+15555550199', fromNumber: 'user-1' },
      ],
      ['no number', { fromNumber: '+15555550102' }],
      [
        'a number that cannot be dialed',
        { to: '12', fromNumber: '+15555550102' },
      ],
    ])('answers 400 to a request with %s', async (_name, payload) => {
      const response = await ask(payload);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'Bad Request',
        message: 'to and fromNumber must be phone numbers',
      });
      expect(flow.grantOutboundCall).not.toHaveBeenCalled();
    });

    test.each([
      ['line-not-allowed', 403, 'You are not allowed to call from that number'],
      [
        'line-unavailable',
        409,
        'The number you are calling from is not available',
      ],
      [
        'line-without-voice',
        409,
        'The number you are calling from cannot place calls',
      ],
    ] as const)(
      'answers a refusal (%s) with its status, sentence and code',
      async (refusal, status, message) => {
        flow.grantOutboundCall.mockResolvedValue({ ok: false, refusal });

        const response = await ask({
          to: '+15555550199',
          fromNumber: '+15555550102',
        });

        expect(response.statusCode).toBe(status);
        expect(response.json()).toEqual({
          error: 'Refused',
          message,
          code: refusal,
        });
      },
    );
  });

  describe('GET /api/voice/offers', () => {
    const read = (headers: Record<string, string> = { authorization }) =>
      app.inject({ method: 'GET', url: '/api/voice/offers', headers });

    test('requires a bearer token', async () => {
      const response = await read({});

      expect(response.statusCode).toBe(401);
      expect(flow.ringingOffersOf).not.toHaveBeenCalled();
    });

    test('answers the calls ringing the caller of the request, and nobody else’s', async () => {
      const response = await read();

      expect(response.statusCode).toBe(200);
      expect(RingingOffersResponseSchema.parse(response.json())).toEqual({
        offers: [ringingOffer],
      });
      expect(flow.ringingOffersOf).toHaveBeenCalledExactlyOnceWith('user-1');
    });

    test('answers an empty list when nothing rings them', async () => {
      flow.ringingOffersOf.mockResolvedValue([]);

      const response = await read();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ offers: [] });
    });
  });

  describe('POST /api/voice/offers/:conversationUuid/answer', () => {
    const answer = (
      headers: Record<string, string> = { authorization },
      payload: Record<string, string> = {},
    ) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/offers/CAcall1/answer',
        headers,
        payload,
      });

    test('requires a bearer token', async () => {
      const response = await answer({});

      expect(response.statusCode).toBe(401);
      expect(flow.answerOffer).not.toHaveBeenCalled();
    });

    test('rejects a token signed with another secret', async () => {
      const forged = await signJWT(
        { sub: 'user-1', email: 'agent@example.com', role: 'AGENT' },
        'another-secret-that-is-long-enough-000',
      );

      const response = await answer({ authorization: `Bearer ${forged}` });

      expect(response.statusCode).toBe(401);
      expect(flow.answerOffer).not.toHaveBeenCalled();
    });

    test('answers the grant the flow gave the caller of the request', async () => {
      const response = await answer();

      expect(response.statusCode).toBe(200);
      expect(AnswerOfferResponseSchema.parse(response.json())).toEqual({
        outcome: 'granted',
        grant: 'an-answer-grant',
        expiresInSeconds: 10,
      });
      expect(flow.answerOffer).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
        undefined,
      );
    });

    test('is not told who is answering by the body', async () => {
      await answer({ authorization }, { userId: 'user-2' });

      expect(flow.answerOffer).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
        undefined,
      );
    });

    test.each([
      [{ outcome: 'being-answered', answeringUserId: 'user-2' }],
      [{ outcome: 'gone' }],
    ] satisfies [AnswerOfferResponse][])(
      'answers 200 with %o: it is an answer the softphone words, not a failure',
      async (outcome) => {
        flow.answerOffer.mockResolvedValue(outcome);

        const response = await answer();

        expect(response.statusCode).toBe(200);
        expect(AnswerOfferResponseSchema.parse(response.json())).toEqual(
          outcome,
        );
      },
    );

    test('passes on the leg of the call the window sets aside', async () => {
      await answer({ authorization }, { setAside: 'CAleg1' });

      expect(flow.answerOffer).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
        'CAleg1',
      );
    });

    test('answers 400 to a call to set aside that names nothing', async () => {
      const response = await answer({ authorization }, { setAside: '' });

      expect(response.statusCode).toBe(400);
      expect(flow.answerOffer).not.toHaveBeenCalled();
    });

    test('answers 200 with a refusal to answer behind another call', async () => {
      flow.answerOffer.mockResolvedValue({
        outcome: 'refused',
        reason: 'on-call-elsewhere',
      });

      const response = await answer();

      expect(response.statusCode).toBe(200);
      expect(AnswerOfferResponseSchema.parse(response.json())).toEqual({
        outcome: 'refused',
        reason: 'on-call-elsewhere',
      });
    });
  });

  describe('POST /api/voice/offers/:conversationUuid/decline', () => {
    const decline = (
      conversationUuid = 'CAcall1',
      headers: Record<string, string> = { authorization },
      payload: Record<string, string> = {},
    ) =>
      app.inject({
        method: 'POST',
        url: `/api/voice/offers/${conversationUuid}/decline`,
        headers,
        payload,
      });

    test('requires a bearer token', async () => {
      const response = await decline('CAcall1', {});

      expect(response.statusCode).toBe(401);
      expect(flow.declineOfferedCall).not.toHaveBeenCalled();
    });

    test("declines the call for the caller of the request, as the socket's call_reject does", async () => {
      const response = await decline();

      expect(response.statusCode).toBe(204);
      expect(response.body).toBe('');
      expect(flow.declineOfferedCall).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
      );
    });

    test('takes a request with no body and no content type', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/voice/offers/CAcall1/decline',
        headers: { authorization },
      });

      expect(response.statusCode).toBe(204);
      expect(flow.declineOfferedCall).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
      );
    });

    test('is not told whose ring it is by the body', async () => {
      await decline('CAcall1', { authorization }, { userId: 'user-2' });

      expect(flow.declineOfferedCall).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
      );
    });

    test('answers 204 for a call that does not ring them, or no longer exists', async () => {
      const response = await decline('CAnothing');

      expect(response.statusCode).toBe(204);
      expect(flow.declineOfferedCall).toHaveBeenCalledExactlyOnceWith(
        'CAnothing',
        'user-1',
      );
    });

    test('answers 400 to a path that names no call', async () => {
      const response = await decline('');

      expect(response.statusCode).toBe(400);
      expect(flow.declineOfferedCall).not.toHaveBeenCalled();
    });

    test('answers 500 when the decline could not be carried out, so the client can try again', async () => {
      flow.declineOfferedCall.mockRejectedValue(new Error('Redis is away'));

      const response = await decline();

      expect(response.statusCode).toBe(500);
    });
  });

  describe('POST /api/voice/calls/:legUuid/hangup', () => {
    const hangup = (legUuid: string) =>
      app.inject({
        method: 'POST',
        url: `/api/voice/calls/${legUuid}/hangup`,
        headers: { authorization },
      });
    const ownLeg: LegMetadata = {
      conversationUuid: 'CAcall1',
      participantType: 'agent',
      participantId: 'user-1',
    };
    const callerLeg: LegMetadata = {
      conversationUuid: 'CAcall1',
      participantType: 'caller',
      participantId: '+15555550101',
    };

    test('answers 404 for a leg it does not know', async () => {
      const response = await hangup('CAunknown');

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'Call leg not found' });
      expect(flow.hangUp).not.toHaveBeenCalled();
    });

    test.each(['end-call', 'release-leg', 'decline-offer'] as const)(
      'asks the flow to hang up for the user on their own leg (%s)',
      async (outcome) => {
        telephony.getLegMetadata.mockResolvedValue(ownLeg);
        flow.hangUp.mockResolvedValue(outcome);

        const response = await hangup('CAleg1');

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
          success: true,
          legUuid: 'CAleg1',
          conversationUuid: 'CAcall1',
        });
        expect(flow.hangUp).toHaveBeenCalledExactlyOnceWith(
          'CAcall1',
          'user-1',
          'CAleg1',
        );
        // What is hung up is the flow's to decide, never the route's.
        expect(telephony.safeHangup).not.toHaveBeenCalled();
      },
    );

    test('names no leg to the flow when the leg asked by is not the user’s own', async () => {
      telephony.getLegMetadata.mockResolvedValue(callerLeg);
      flow.hangUp.mockResolvedValue('end-call');

      const response = await hangup('CAcall1');

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        legUuid: 'CAcall1',
        conversationUuid: 'CAcall1',
      });
      expect(flow.hangUp).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        'user-1',
        undefined,
      );
    });

    test('refuses a user with no leg on the call', async () => {
      telephony.getLegMetadata.mockResolvedValue({
        ...ownLeg,
        participantId: 'user-2',
      });
      flow.hangUp.mockResolvedValue('not-on-call');

      const response = await hangup('CAleg2');

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: 'Forbidden' });
      expect(telephony.safeHangup).not.toHaveBeenCalled();
    });

    test('hangs a leg up directly when its call is already gone', async () => {
      telephony.getLegMetadata.mockResolvedValue(ownLeg);
      flow.hangUp.mockResolvedValue('call-gone');

      const response = await hangup('CAleg1');

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true, legUuid: 'CAleg1' });
      expect(telephony.safeHangup).toHaveBeenCalledExactlyOnceWith('CAleg1');
    });

    test('refuses a leg of somebody else whose call is already gone', async () => {
      telephony.getLegMetadata.mockResolvedValue(callerLeg);
      flow.hangUp.mockResolvedValue('call-gone');

      const response = await hangup('CAcall1');

      expect(response.statusCode).toBe(403);
      expect(telephony.safeHangup).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['hold', { hold: true }],
    ['transfer', { targetUserId: 'user-2' }],
    ['transfer/cancel', undefined],
  ] as const)('POST /api/voice/calls/:legUuid/%s', (action, payload) => {
    const control = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `/api/voice/calls/CAleg1/${action}`,
        headers,
        payload,
      });

    test('requires a bearer token', async () => {
      const response = await control({});

      expect(response.statusCode).toBe(401);
      expect(flow.holdCall).not.toHaveBeenCalled();
      expect(flow.transferCall).not.toHaveBeenCalled();
      expect(flow.cancelTransfer).not.toHaveBeenCalled();
    });

    test('rejects a token signed with another secret', async () => {
      const token = await signJWT(
        { sub: 'user-1', email: 'agent@example.com', role: 'AGENT' },
        'a-different-secret-that-is-long-enough',
      );

      const response = await control({ authorization: `Bearer ${token}` });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: 'Unauthorized',
        message: 'Invalid token',
      });
      expect(flow.holdCall).not.toHaveBeenCalled();
      expect(flow.transferCall).not.toHaveBeenCalled();
      expect(flow.cancelTransfer).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/voice/calls/:legUuid/hold', () => {
    const hold = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/hold',
        headers: { authorization },
        payload: payload as Record<string, unknown>,
      });

    test('holds the call for the caller of the request, by their own leg', async () => {
      const response = await hold({ hold: true });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        held: true,
      });
      expect(flow.holdCall).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        true,
      );
    });

    test('answers with what happened, not with what was asked', async () => {
      flow.holdCall.mockResolvedValue({
        ok: true,
        conversationUuid: 'CAcall1',
        held: false,
      });

      const response = await hold({ hold: false });

      expect(response.json()).toMatchObject({ held: false });
      expect(flow.holdCall).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        false,
      );
    });

    test.each([
      ['no body', undefined],
      ['a hold that is not a boolean', { hold: 'yes' }],
    ])('answers 400 to %s', async (_name, payload) => {
      const response = await hold(payload);

      expect(response.statusCode).toBe(400);
      expect(flow.holdCall).not.toHaveBeenCalled();
    });

    test.each([
      ['leg-not-found', 404, 'That call is not known here'],
      ['not-on-call', 403, 'Only the agent on the call can do that'],
      ['not-connected', 409, 'The call is not connected'],
      ['transfer-pending', 409, 'A transfer is already ringing for this call'],
      ['call-gone', 409, 'The call has already ended'],
      ['provider-error', 502, 'The phone provider did not accept the request'],
    ] as const)('refuses with %s as %i', async (refusal, status, message) => {
      flow.holdCall.mockResolvedValue({ ok: false, refusal });

      const response = await hold({ hold: true });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        error: 'Refused',
        message,
        code: refusal,
      });
    });
  });

  describe('POST /api/voice/calls/:legUuid/resume', () => {
    const resume = (payload?: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/resume',
        headers: { authorization },
        ...(payload ? { payload } : {}),
      });

    test('brings the call back for the caller of the request, setting aside the call the window names', async () => {
      const response = await resume({ setAside: 'CAleg2' });

      expect(response.statusCode).toBe(200);
      expect(VoiceResumeResponseSchema.parse(response.json())).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        setAside: 'CAcall2',
      });
      expect(flow.resumeCall).toHaveBeenCalledExactlyOnceWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        'CAleg2',
      );
    });

    test('takes no body when there is no other call to set aside', async () => {
      flow.resumeCall.mockResolvedValue({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      const response = await resume();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
      });
      expect(flow.resumeCall).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        undefined,
      );
    });

    test('answers 400 to a call to set aside that is not a leg', async () => {
      const response = await resume({ setAside: 42 });

      expect(response.statusCode).toBe(400);
      expect(flow.resumeCall).not.toHaveBeenCalled();
    });

    test.each([
      ['not-on-call', 403, 'Only the agent on the call can do that'],
      ['not-set-aside', 409, 'This call is not waiting to be resumed'],
      ['on-call-elsewhere', 409, 'You are on a call in another window'],
      ['cannot-hold', 409, 'Your other call cannot be put on hold right now'],
      ['two-calls', 409, 'You are already on two calls'],
      ['provider-error', 502, 'The phone provider did not accept the request'],
    ] as const)('refuses with %s as %i', async (refusal, status, message) => {
      flow.resumeCall.mockResolvedValue({ ok: false, refusal });

      const response = await resume();

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        error: 'Refused',
        message,
        code: refusal,
      });
    });
  });

  describe('POST /api/voice/calls/:legUuid/transfer', () => {
    const transfer = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/transfer',
        headers: { authorization },
        payload: payload as Record<string, unknown>,
      });

    test('starts the transfer for the caller of the request, by their own leg', async () => {
      const response = await transfer({ targetUserId: 'user-2' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      expect(flow.transferCall).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        'user-2',
        false,
      );
    });

    test('asks the teammate first when the body says so', async () => {
      const response = await transfer({
        targetUserId: 'user-2',
        askFirst: true,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      expect(flow.transferCall).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        'user-2',
        true,
      );
    });

    test.each([
      ['no body', undefined],
      ['an empty target', { targetUserId: '' }],
      [
        'an askFirst that is not a boolean',
        { targetUserId: 'user-2', askFirst: 'yes' },
      ],
      [
        'a toVoicemail that is not a boolean',
        { targetUserId: 'user-2', toVoicemail: 'yes' },
      ],
      [
        'asking first and sending to voicemail at once',
        { targetUserId: 'user-2', askFirst: true, toVoicemail: true },
      ],
    ])('answers 400 to %s', async (_name, payload) => {
      const response = await transfer(payload);

      expect(response.statusCode).toBe(400);
      expect(flow.transferCall).not.toHaveBeenCalled();
      expect(flow.transferToVoicemail).not.toHaveBeenCalled();
    });

    test('sends the other party to the teammate’s voicemail when the body says so', async () => {
      const response = await transfer({
        targetUserId: 'user-2',
        toVoicemail: true,
      });

      expect(response.statusCode).toBe(200);
      expect(VoiceTransferResponseSchema.parse(response.json())).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      expect(flow.transferToVoicemail).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        'user-2',
      );
      expect(flow.transferCall).not.toHaveBeenCalled();
    });

    test('a toVoicemail of false is a blind transfer', async () => {
      await transfer({ targetUserId: 'user-2', toVoicemail: false });

      expect(flow.transferCall).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        'user-2',
        false,
      );
      expect(flow.transferToVoicemail).not.toHaveBeenCalled();
    });

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['not-connected', 409],
      ['transfer-pending', 409],
      ['transfer-to-self', 409],
      ['target-on-call', 409],
      ['party-ringing', 409],
      ['party-on-call', 409],
      ['call-gone', 409],
      ['target-unknown', 409],
      ['provider-error', 502],
    ] as const)(
      'refuses a transfer to voicemail with %s as %i',
      async (refusal, status) => {
        flow.transferToVoicemail.mockResolvedValue({ ok: false, refusal });

        const response = await transfer({
          targetUserId: 'user-2',
          toVoicemail: true,
        });

        expect(response.statusCode).toBe(status);
        expect(response.json()).toEqual({
          error: 'Refused',
          message: REFUSAL_MESSAGES[refusal],
          code: refusal,
        });
      },
    );

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['not-connected', 409],
      ['transfer-pending', 409],
      ['transfer-to-self', 409],
      ['target-on-call', 409],
      ['target-busy', 409],
      ['target-dnd', 409],
      ['target-offline', 409],
      ['no-transfer-pending', 409],
      ['call-gone', 409],
      ['provider-error', 502],
    ] as const)('refuses with %s as %i', async (refusal, status) => {
      flow.transferCall.mockResolvedValue({ ok: false, refusal });

      const response = await transfer({ targetUserId: 'user-2' });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({
        error: 'Refused',
        code: refusal,
      });
    });
  });

  describe('POST /api/voice/calls/:legUuid/transfer/cancel', () => {
    const cancel = () =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/transfer/cancel',
        headers: { authorization },
      });

    test('cancels the transfer for the caller of the request', async () => {
      const response = await cancel();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
      });
      expect(flow.cancelTransfer).toHaveBeenCalledWith({
        userId: 'user-1',
        legUuid: 'CAleg1',
      });
    });

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['no-transfer-pending', 409],
    ] as const)('refuses with %s as %i', async (refusal, status) => {
      flow.cancelTransfer.mockResolvedValue({ ok: false, refusal });

      const response = await cancel();

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({ code: refusal });
    });
  });

  describe('POST /api/voice/calls/:legUuid/transfer/complete', () => {
    const complete = (headers: Record<string, string> = { authorization }) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/transfer/complete',
        headers,
      });

    test('hands the call over for the caller of the request, by their own leg', async () => {
      const response = await complete();

      expect(response.statusCode).toBe(200);
      expect(
        VoiceTransferCompleteResponseSchema.parse(response.json()),
      ).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      expect(flow.completeAskedTransfer).toHaveBeenCalledWith({
        userId: 'user-1',
        legUuid: 'CAleg1',
      });
    });

    test('requires a bearer token', async () => {
      const response = await complete({});

      expect(response.statusCode).toBe(401);
      expect(flow.completeAskedTransfer).not.toHaveBeenCalled();
    });

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['not-connected', 409],
      ['no-transfer-pending', 409],
      ['transfer-ringing', 409],
      ['call-gone', 409],
    ] as const)('refuses with %s as %i', async (refusal, status) => {
      flow.completeAskedTransfer.mockResolvedValue({ ok: false, refusal });

      const response = await complete();

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        error: 'Refused',
        message: REFUSAL_MESSAGES[refusal],
        code: refusal,
      });
    });
  });

  describe('POST /api/voice/calls/:legUuid/transfer/voicemail', () => {
    const sendToVoicemail = (
      headers: Record<string, string> = { authorization },
    ) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/transfer/voicemail',
        headers,
      });

    test('sends the other party to the asked teammate’s voicemail, by the asker’s own leg', async () => {
      const response = await sendToVoicemail();

      expect(response.statusCode).toBe(200);
      expect(VoiceTransferResponseSchema.parse(response.json())).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      expect(flow.sendAskToVoicemail).toHaveBeenCalledWith({
        userId: 'user-1',
        legUuid: 'CAleg1',
      });
    });

    test('requires a bearer token', async () => {
      const response = await sendToVoicemail({});

      expect(response.statusCode).toBe(401);
      expect(flow.sendAskToVoicemail).not.toHaveBeenCalled();
    });

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['not-connected', 409],
      ['no-transfer-pending', 409],
      ['transfer-ringing', 409],
      ['call-gone', 409],
    ] as const)('refuses with %s as %i', async (refusal, status) => {
      flow.sendAskToVoicemail.mockResolvedValue({ ok: false, refusal });

      const response = await sendToVoicemail();

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({
        error: 'Refused',
        message: REFUSAL_MESSAGES[refusal],
        code: refusal,
      });
    });
  });

  describe('GET /api/voice/calls/:legUuid/parties', () => {
    const read = (headers: Record<string, string> = { authorization }) =>
      app.inject({
        method: 'GET',
        url: '/api/voice/calls/CAleg2/parties',
        headers,
      });

    test('answers the roster the flow read for the caller of the request, by their own leg', async () => {
      const response = await read();

      expect(response.statusCode).toBe(200);
      expect(CallPartiesSchema.parse(response.json())).toEqual(roster);
      expect(flow.readCallParties).toHaveBeenCalledWith({
        userId: 'user-1',
        legUuid: 'CAleg2',
      });
    });

    test('requires a bearer token', async () => {
      const response = await read({});

      expect(response.statusCode).toBe(401);
      expect(flow.readCallParties).not.toHaveBeenCalled();
    });

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['call-gone', 409],
    ] as const)('refuses with %s as %i', async (refusal, status) => {
      flow.readCallParties.mockResolvedValue({ ok: false, refusal });

      const response = await read();

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({
        error: 'Refused',
        code: refusal,
      });
    });
  });

  describe('POST /api/voice/calls/:legUuid/party', () => {
    const add = (payload: unknown, headers = { authorization }) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/party',
        headers,
        payload: payload as Record<string, unknown>,
      });

    test('requires a bearer token', async () => {
      const response = await add(
        { userId: 'user-2' },
        {} as { authorization: string },
      );

      expect(response.statusCode).toBe(401);
      expect(flow.addParty).not.toHaveBeenCalled();
    });

    test('adds a teammate for the caller of the request, by their own leg', async () => {
      const response = await add({ userId: 'user-2' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
      });
      expect(flow.addParty).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        { kind: 'teammate', userId: 'user-2' },
      );
    });

    test('adds a number as typed, in the form the provider dials', async () => {
      const response = await add({ phoneNumber: '(555) 555-0103' });

      expect(response.statusCode).toBe(200);
      expect(flow.addParty).toHaveBeenCalledWith(
        { userId: 'user-1', legUuid: 'CAleg1' },
        { kind: 'number', phoneNumber: '+15555550103' },
      );
    });

    test.each([
      ['no body', undefined],
      [
        'both a teammate and a number',
        { userId: 'user-2', phoneNumber: '+15555550103' },
      ],
      ['neither', {}],
      ['an empty teammate', { userId: '' }],
      ['a number that cannot be dialed', { phoneNumber: '12' }],
    ])('answers 400 to %s', async (_name, payload) => {
      const response = await add(payload);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'Bad Request',
        message: 'Name either a userId or a phoneNumber',
      });
      expect(flow.addParty).not.toHaveBeenCalled();
    });

    test.each([
      ['leg-not-found', 404],
      ['not-on-call', 403],
      ['not-connected', 409],
      ['transfer-pending', 409],
      ['party-ringing', 409],
      ['party-on-call', 409],
      ['call-on-hold', 409],
      ['add-to-self', 409],
      ['target-on-call', 409],
      ['target-busy', 409],
      ['target-dnd', 409],
      ['target-offline', 409],
      ['number-on-call', 409],
      ['number-is-line', 409],
      ['no-party', 409],
      ['call-gone', 409],
      ['provider-error', 502],
    ] as const)('refuses with %s as %i', async (refusal, status) => {
      flow.addParty.mockResolvedValue({ ok: false, refusal });

      const response = await add({ userId: 'user-2' });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({
        error: 'Refused',
        code: refusal,
      });
    });
  });

  describe('POST /api/voice/calls/:legUuid/party/remove', () => {
    const remove = (headers: Record<string, string> = { authorization }) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/calls/CAleg1/party/remove',
        headers,
      });

    test('requires a bearer token', async () => {
      const response = await remove({});

      expect(response.statusCode).toBe(401);
      expect(flow.removeParty).not.toHaveBeenCalled();
    });

    test('takes the party off the call for the caller of the request', async () => {
      const response = await remove();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        success: true,
        conversationUuid: 'CAcall1',
      });
      expect(flow.removeParty).toHaveBeenCalledWith({
        userId: 'user-1',
        legUuid: 'CAleg1',
      });
    });

    test.each([
      ['not-on-call', 403, 'Only the agent on the call can do that'],
      ['no-party', 409, undefined],
      ['call-gone', 409, undefined],
    ] as const)('refuses with %s as %i', async (refusal, status, message) => {
      flow.removeParty.mockResolvedValue({ ok: false, refusal });

      const response = await remove();

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({
        code: refusal,
        ...(message ? { message } : {}),
      });
    });
  });

  describe('availability', () => {
    test('requires a bearer token', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/availability?userIds=user-2',
      });

      expect(response.statusCode).toBe(401);
      expect(availability.availabilityOf).not.toHaveBeenCalled();
    });

    test('reports where each teammate stands, once each', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/availability?userIds=user-2,user-3,user-2',
        headers: { authorization },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        users: [
          { userId: 'user-2', state: 'busy', revision: 2 },
          { userId: 'user-3', state: 'busy', revision: 2 },
        ],
      });
      expect(availability.availabilityOf).toHaveBeenCalledWith([
        'user-2',
        'user-3',
      ]);
    });

    test.each([
      ['no list', ''],
      ['an empty list', '?userIds=,'],
      [
        'too many teammates',
        `?userIds=${Array.from({ length: 201 }, (_, index) => `user-${index}`).join(',')}`,
      ],
    ])('answers 400 to %s', async (_name, query) => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/voice/availability${query}`,
        headers: { authorization },
      });

      expect(response.statusCode).toBe(400);
      expect(availability.availabilityOf).not.toHaveBeenCalled();
    });

    test('reports the asking user their own availability and do not disturb', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/voice/availability/me',
        headers: { authorization },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(ownAvailability);
      expect(availability.ownAvailability).toHaveBeenCalledWith('user-1');
    });

    test('turns do not disturb on for the asking user only', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/voice/availability/me/do-not-disturb',
        headers: { authorization },
        payload: { doNotDisturb: true, userId: 'user-2' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        availability: { userId: 'user-1', state: 'dnd', revision: 5 },
        doNotDisturb: true,
        doNotDisturbUntil: null,
      });
      expect(availability.setDoNotDisturb).toHaveBeenCalledExactlyOnceWith(
        'user-1',
        { doNotDisturb: true },
      );
    });

    test('turns do not disturb off', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/voice/availability/me/do-not-disturb',
        headers: { authorization },
        payload: { doNotDisturb: false },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ doNotDisturb: false });
      expect(availability.setDoNotDisturb).toHaveBeenCalledExactlyOnceWith(
        'user-1',
        { doNotDisturb: false },
      );
    });

    test.each(DoNotDisturbDurationSchema.options)(
      'turns do not disturb on for %s',
      async (duration) => {
        const response = await app.inject({
          method: 'PUT',
          url: '/api/voice/availability/me/do-not-disturb',
          headers: { authorization },
          payload: { doNotDisturb: true, duration },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          doNotDisturb: true,
          doNotDisturbUntil: '2026-12-03T16:00:00.000Z',
        });
        expect(availability.setDoNotDisturb).toHaveBeenCalledExactlyOnceWith(
          'user-1',
          { doNotDisturb: true, duration },
        );
      },
    );

    test.each([
      ['a duration not offered', '45m'],
      ['a number of minutes', 90],
      ['a moment', '2026-12-03T16:00:00.000Z'],
    ])('answers 400 to do not disturb for %s', async (_name, duration) => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/voice/availability/me/do-not-disturb',
        headers: { authorization },
        payload: { doNotDisturb: true, duration },
      });

      expect(response.statusCode).toBe(400);
      expect(availability.setDoNotDisturb).not.toHaveBeenCalled();
    });

    test('answers 400 to turning do not disturb off with a duration not offered', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/voice/availability/me/do-not-disturb',
        headers: { authorization },
        payload: { doNotDisturb: false, duration: 'bogus' },
      });

      expect(response.statusCode).toBe(400);
      expect(availability.setDoNotDisturb).not.toHaveBeenCalled();
    });

    test('turns do not disturb off when an offered duration comes with it, ignoring it', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/voice/availability/me/do-not-disturb',
        headers: { authorization },
        payload: { doNotDisturb: false, duration: '1h' },
      });

      expect(response.statusCode).toBe(200);
      expect(availability.setDoNotDisturb).toHaveBeenCalledExactlyOnceWith(
        'user-1',
        { doNotDisturb: false },
      );
    });

    test('answers 400 to a do not disturb that is not a boolean', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/voice/availability/me/do-not-disturb',
        headers: { authorization },
        payload: { doNotDisturb: 'yes' },
      });

      expect(response.statusCode).toBe(400);
      expect(availability.setDoNotDisturb).not.toHaveBeenCalled();
    });
  });
});
