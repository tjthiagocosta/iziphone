import { type CachedRouting, signJWT } from '@repo/events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { CallFlow, type CallRealtime, voiceRoutes } from '../calls/index.js';
import { RingOrderStore } from '../routing/index.js';
import { createFakeAvailabilityRedis } from '../test/fake-availability-redis.js';
import { createFakeLogger } from '../test/fake-logger.js';
import { createFakeRingOrderRedis } from '../test/fake-ring-order-redis.js';
import { createFakeTelephony } from '../test/fake-telephony.js';
import {
  createControllerRouteApp,
  testControllerConfig,
} from '../test/route-test-helpers.js';
import { AvailabilityService } from './availability.service.js';
import { AvailabilityStore } from './availability-store.js';
import type { PhoneRinger } from './phone-ringer.js';
import type { RingablePhones } from './ringable-phones.js';
import type { TypedSocketServer } from './socket-server.js';

/*
 * The call flow over the real availability rule, for a user whose only way
 * to be rung is a phone: no softphone of theirs is connected.
 */

const caller = '+15555550101';
const ownNumber = '+15555550102';

const directLine: CachedRouting = {
  type: 'USER',
  userId: 'user-1',
  userName: 'Alex Example',
  userIds: ['user-1'],
  voiceEnabled: true,
  cachedAt: '2026-12-03T12:00:00.000Z',
};

/** Two members rung one at a time, in this order. */
const fixedOrder: CachedRouting = {
  type: 'DEPARTMENT',
  departmentId: 'dept-1',
  departmentName: 'Support',
  userIds: ['user-1', 'user-2'],
  orderedUsers: [
    { userId: 'user-1', order: 0 },
    { userId: 'user-2', order: 1 },
  ],
  settings: {
    timezone: 'UTC',
    is24Hours: true,
    openHoursRoutingType: 'FIXED_ORDER',
    ringDuration: 20,
    closedHoursRoutingType: 'VOICEMAIL',
    closedHoursExternalNumber: null,
    voicemailGreetingUrl: null,
    businessHours: [],
    holidays: [],
  },
  voiceEnabled: true,
  cachedAt: '2026-12-03T12:00:00.000Z',
};

function buildFlow(withPhone: Set<string>, routing = directLine) {
  const fake = createFakeTelephony();
  const availabilityRedis = createFakeAvailabilityRedis();
  const log = createFakeLogger();
  const phoneRinger = {
    ringPhones: vi.fn<PhoneRinger['ringPhones']>(async ({ userIds }) => ({
      devices: userIds.length,
      sent: userIds.length,
    })),
  };
  const to = vi.fn(() => ({ emit: () => true }));
  const availability = new AvailabilityService({
    store: new AvailabilityStore(availabilityRedis.redis),
    presence: {
      socketIdsOf: async () => new Map(),
      addCallParticipants: vi.fn(async () => undefined),
    },
    phones: {
      usersWithPhone: vi.fn<RingablePhones['usersWithPhone']>(
        async (userIds) =>
          new Set(userIds.filter((userId) => withPhone.has(userId))),
      ),
    },
    phoneRinger,
    io: { to } as unknown as Pick<TypedSocketServer, 'to'>,
    log,
  });
  const realtime: CallRealtime = {
    offerCall: (userIds, call, options) =>
      availability.offerCall(userIds, call, options),
    occupy: (conversationUuid, userIds) =>
      availability.occupy(conversationUuid, userIds),
    release: (conversationUuid, userIds) =>
      availability.release(conversationUuid, userIds),
    renew: (conversationUuid, userIds) =>
      availability.renew(conversationUuid, userIds),
    trackCallParticipants: vi.fn(async () => undefined),
    notifyTransferOutcome: vi.fn(async () => undefined),
    notifyCallParties: vi.fn(async () => undefined),
    withdrawOffer: vi.fn(async () => undefined),
  };
  const flow = new CallFlow({
    telephony: fake.telephony,
    routing: {
      lookupByPhone: vi.fn(async () => routing),
      lookupTeammate: vi.fn(async () => 'teammate' as const),
    },
    ringOrders: new RingOrderStore(createFakeRingOrderRedis().redis),
    events: {
      callParticipantStatus: vi.fn(async () => undefined),
      callRecordingReady: vi.fn(async () => undefined),
      callTranscriptionReady: vi.fn(async () => undefined),
      announceCallEnded: vi.fn(async () => undefined),
    },
    realtime,
    log,
    later: vi.fn(),
  });

  return { flow, phoneRinger, to, availability, realtime, ...fake };
}

/** The voice routes over the real flow, and what signs a user's requests. */
async function routesOver(context: ReturnType<typeof buildFlow>) {
  const app = await createControllerRouteApp(voiceRoutes, {
    registerOptions: {
      telephony: context.telephony,
      flow: context.flow,
      availability: context.availability,
    },
  });
  const tokenOf = (userId: string) =>
    signJWT(
      { sub: userId, email: `${userId}@example.com`, role: 'AGENT' },
      testControllerConfig.authSecret,
    );
  return { app, tokenOf };
}

describe('a call to a user whose only way to be rung is a phone', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  test('rings them through the API, and is answered through the grant', async () => {
    const { flow, phoneRinger, telephony, twilio, to } = buildFlow(
      new Set(['user-1']),
    );

    const twiml = await flow.acceptInboundCall({
      callSid: 'CAcall1',
      from: caller,
      to: ownNumber,
    });

    expect(twiml).toContain('<Conference');
    expect(to).not.toHaveBeenCalled();
    expect(phoneRinger.ringPhones).toHaveBeenCalledExactlyOnceWith({
      userIds: ['user-1'],
      offeredAt: expect.any(String),
      call: expect.objectContaining({ conversationUuid: 'CAcall1' }),
    });
    const state = await telephony.getCallState('CAcall1');
    expect(Object.keys(state?.rings ?? {})).toEqual(['user-1']);
    await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([
      expect.objectContaining({ conversationUuid: 'CAcall1' }),
    ]);

    const answer = await flow.answerOffer('CAcall1', 'user-1');
    if (answer.outcome !== 'granted') {
      throw new Error(`The answer was not granted: ${answer.outcome}`);
    }
    const legUuid = twilio.placeCall();
    await expect(
      flow.joinOfferedCall({
        callSid: legUuid,
        from: 'client:user-1',
        grant: answer.grant,
      }),
    ).resolves.toContain('<Conference');
  });

  test('without a phone either, the caller goes to their voicemail and nothing is rung', async () => {
    const { flow, phoneRinger } = buildFlow(new Set());

    const twiml = await flow.acceptInboundCall({
      callSid: 'CAcall1',
      from: caller,
      to: ownNumber,
    });

    expect(twiml).not.toContain('<Conference');
    expect(twiml).toContain('The person you are calling is unavailable');
    expect(phoneRinger.ringPhones).not.toHaveBeenCalled();
  });

  test('declining over HTTP moves a fixed-order call on at once, and past the last member to voicemail', async () => {
    const context = buildFlow(new Set(['user-1', 'user-2']), fixedOrder);
    const { flow, phoneRinger, telephony, twilio, realtime } = context;
    const { app, tokenOf } = await routesOver(context);
    const decline = async (userId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/voice/offers/CAcall1/decline',
        headers: { authorization: `Bearer ${await tokenOf(userId)}` },
      });

    await flow.acceptInboundCall({
      callSid: 'CAcall1',
      from: caller,
      to: ownNumber,
    });
    expect(phoneRinger.ringPhones).toHaveBeenLastCalledWith(
      expect.objectContaining({ userIds: ['user-1'] }),
    );

    expect((await decline('user-1')).statusCode).toBe(204);

    // Their ring is over on every device of theirs, and nobody else's is.
    expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
      ['user-1'],
      'CAcall1',
    );
    const state = await telephony.getCallState('CAcall1');
    expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
    expect(phoneRinger.ringPhones).toHaveBeenLastCalledWith(
      expect.objectContaining({ userIds: ['user-2'] }),
    );
    expect(twilio.redirects()).toHaveLength(0);
    // Declining again, once the call no longer rings them, changes nothing.
    expect((await decline('user-1')).statusCode).toBe(204);
    expect(phoneRinger.ringPhones).toHaveBeenCalledTimes(2);
    expect(realtime.withdrawOffer).toHaveBeenCalledOnce();

    expect((await decline('user-2')).statusCode).toBe(204);
    expect(twilio.redirects()).toHaveLength(1);
    await app.close();
  });
});
