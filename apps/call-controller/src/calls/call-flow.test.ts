import type { IncomingCall } from '@repo/dto';
import {
  AVAILABILITY,
  type CachedRouting,
  type CachedRoutingSettings,
  type EventChannel,
  readEvents,
  TELEPHONY,
} from '@repo/events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RingOrderStore, type TeammateLookup } from '../routing/index.js';
import { e164 } from '../test/e164.js';
import { createFakeLogger } from '../test/fake-logger.js';
import { createFakeRingOrderRedis } from '../test/fake-ring-order-redis.js';
import {
  type CallStateWriteRun,
  createFakeTelephony,
} from '../test/fake-telephony.js';
import { testControllerConfig } from '../test/route-test-helpers.js';
import type { CallEventPublisher } from './call-events.js';
import {
  CallFlow,
  type CallOffer,
  type CallRealtime,
  RECONCILE_CONCURRENCY,
} from './call-flow.js';
import { startClaimRenewal } from './claim-renewal.js';

const caller = '+15555550101';
const businessNumber = '+15555550102';
/** The same number, as the line an agent calls out from. */
const line = e164(businessNumber);
const customer = e164('+15555550199');

const settings: CachedRoutingSettings = {
  timezone: 'UTC',
  is24Hours: true,
  openHoursRoutingType: 'SIMULTANEOUS',
  ringDuration: 20,
  closedHoursRoutingType: 'VOICEMAIL',
  closedHoursExternalNumber: null,
  voicemailGreetingUrl: null,
  businessHours: [],
  holidays: [],
};

const department: CachedRouting = {
  type: 'DEPARTMENT',
  departmentId: 'dept-1',
  departmentName: 'Support',
  userIds: ['user-1', 'user-2'],
  orderedUsers: [
    { userId: 'user-1', order: 0 },
    { userId: 'user-2', order: 1 },
  ],
  settings,
  voiceEnabled: true,
  cachedAt: '2026-09-08T12:00:00.000Z',
};

const directLine: CachedRouting = {
  type: 'USER',
  userId: 'user-1',
  userName: 'Alex Example',
  userIds: ['user-1'],
  voiceEnabled: true,
  cachedAt: '2026-09-08T12:00:00.000Z',
};

/**
 * The realtime layer as the flow sees it: who is online, who turned on do
 * not disturb and which calls claim whom, decided the way the controller's
 * availability rule decides it.
 */
function createFakeRealtime(online: Set<string>) {
  const doNotDisturb = new Set<string>();
  const claims = new Map<string, Set<string>>();
  const claimsOn = (userId: string) => {
    const calls = claims.get(userId) ?? new Set<string>();
    claims.set(userId, calls);
    return calls;
  };

  const realtime = {
    offerCall: vi.fn(
      async (userIds: string[], call: IncomingCall): Promise<CallOffer> => {
        const offer: CallOffer = { offered: [], refused: [] };
        for (const userId of new Set(userIds)) {
          const otherCalls = [...claimsOn(userId)].filter(
            (claimed) => claimed !== call.conversationUuid,
          );
          const reason = !online.has(userId)
            ? 'offline'
            : doNotDisturb.has(userId)
              ? 'dnd'
              : otherCalls.length > 0
                ? 'busy'
                : null;
          if (reason) {
            offer.refused.push({ userId, reason });
          } else {
            claimsOn(userId).add(call.conversationUuid);
            offer.offered.push(userId);
          }
        }
        return offer;
      },
    ),
    occupy: vi.fn(async (conversationUuid: string, userIds: string[]) => {
      for (const userId of userIds) claimsOn(userId).add(conversationUuid);
    }),
    release: vi.fn(async (conversationUuid: string, userIds: string[]) => {
      for (const userId of userIds) claimsOn(userId).delete(conversationUuid);
    }),
    // A renewal claims its users whether or not they still hold a claim.
    renew: vi.fn(async (conversationUuid: string, userIds: string[]) => {
      for (const userId of userIds) claimsOn(userId).add(conversationUuid);
    }),
    trackCallParticipants: vi.fn(async () => undefined),
    notifyTransferOutcome: vi.fn(async () => undefined),
    notifyCallParties: vi.fn<CallRealtime['notifyCallParties']>(
      async () => undefined,
    ),
    withdrawOffer: vi.fn(
      async (_userIds: string[], _conversationUuid: string) => undefined,
    ),
  };

  return {
    realtime,
    doNotDisturb,
    /** The calls claiming a user right now. */
    claimsOf: (userId: string) => [...claimsOn(userId)],
    /** Another call takes the user, as a call on another line would. */
    occupyElsewhere: (userId: string, conversationUuid = 'CAelsewhere') =>
      claimsOn(userId).add(conversationUuid),
    /** Every claim runs out, as when nothing renewed them for a lifetime. */
    lapseClaims: () => claims.clear(),
  };
}

function buildFlow(
  options: { routing?: CachedRouting | null; online?: string[] } = {},
) {
  const fake = createFakeTelephony();
  const online = new Set(options.online ?? ['user-1', 'user-2']);
  /*
   * What the flow reported, one mock per kind of event. The events a write
   * of the call's state appended reach their mock from the fake stream, read
   * back as the API reads it, the moment the write takes; the rest are the
   * publisher's own appends, and `announceCallEnded` its notice to the
   * softphones.
   */
  const events = {
    callIncoming: vi.fn<(event: unknown) => void>(),
    callStarted: vi.fn<(event: unknown) => void>(),
    callEnded: vi.fn<(event: unknown) => void>(),
    callMissed: vi.fn<(event: unknown) => void>(),
    callTransferred: vi.fn<(event: unknown) => void>(),
    callPartyAdded: vi.fn<(event: unknown) => void>(),
    callSentToVoicemail: vi.fn<(event: unknown) => void>(),
    callHeld: vi.fn<(event: unknown) => void>(),
    callResumed: vi.fn<(event: unknown) => void>(),
    callParticipantStatus: vi.fn(async (_event: unknown) => undefined),
    callRecordingReady: vi.fn(async (_event: unknown) => undefined),
    callTranscriptionReady: vi.fn(async (_event: unknown) => undefined),
    announceCallEnded: vi.fn(async (_event: unknown) => undefined),
  };
  const reportedBy: Record<
    EventChannel,
    ((event: unknown) => unknown) | undefined
  > = {
    'call:incoming': events.callIncoming,
    'call:started': events.callStarted,
    'call:ended': events.callEnded,
    'call:missed': events.callMissed,
    'call:transferred': events.callTransferred,
    'call:party-added': events.callPartyAdded,
    'call:sent-to-voicemail': events.callSentToVoicemail,
    'call:held': events.callHeld,
    'call:resumed': events.callResumed,
    'call:participant-status': events.callParticipantStatus,
    'call:recording-ready': undefined,
    'call:transcription-ready': undefined,
    'call:conversation-migrated': undefined,
  };
  let readUpTo = '0-0';
  fake.afterEveryCallStateWrite(async () => {
    const entries = await readEvents(fake.redis, readUpTo, {
      count: 100,
      blockMs: 1,
    });
    for (const entry of entries) {
      readUpTo = entry.id;
      if (!entry.ok) {
        throw new Error(
          `The flow appended an unreadable event: ${entry.reason}`,
        );
      }
      const { timestamp: _stamped, ...event } = entry.event;
      const report = reportedBy[entry.channel];
      if (!report) {
        throw new Error(`No write should append ${entry.channel}`);
      }
      await report(event);
    }
  });
  const publisher = {
    callParticipantStatus: events.callParticipantStatus,
    callRecordingReady: events.callRecordingReady,
    callTranscriptionReady: events.callTranscriptionReady,
    announceCallEnded: events.announceCallEnded,
  } satisfies CallEventPublisher;
  const { realtime, doNotDisturb, claimsOf, occupyElsewhere, lapseClaims } =
    createFakeRealtime(online);
  const routing = {
    lookupByPhone: vi.fn(async () =>
      options.routing === undefined ? department : options.routing,
    ),
    // Every user a test names is one the transfer picker would list.
    lookupTeammate: vi.fn(
      async (_userId: string): Promise<TeammateLookup> => 'teammate',
    ),
  };
  const log = createFakeLogger();
  // The checks the flow set for later, which no test waits for: a test moves
  // the clock and asks for the rings that are due.
  const later = vi.fn<(delayMs: number, work: () => void) => void>();
  const ringOrderRedis = createFakeRingOrderRedis();
  const ringOrders = new RingOrderStore(ringOrderRedis.redis);
  const flow = new CallFlow({
    telephony: fake.telephony,
    routing,
    ringOrders,
    events: publisher,
    realtime,
    log,
    later,
  });

  return {
    flow,
    later,
    events,
    realtime,
    routing,
    online,
    doNotDisturb,
    claimsOf,
    occupyElsewhere,
    lapseClaims,
    log,
    ringOrders,
    /** Redis's clock, as the ring orders read it. */
    ringOrderClock: ringOrderRedis.clock,
    ...fake,
  };
}

/** The writes of a call's state that carried an event on `channel`. */
function writesCarrying(
  writes: readonly CallStateWriteRun[],
  channel: EventChannel,
): CallStateWriteRun[] {
  return writes.filter((write) => write.channels.includes(channel));
}

/** Let background work started by a webhook handler settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The grant the softphone obtains before it dials, as user-1 from the line. */
async function grantFor(
  flow: CallFlow,
  request: { userId?: string; fromNumber?: typeof line } = {},
): Promise<string> {
  const result = await flow.grantOutboundCall({
    userId: request.userId ?? 'user-1',
    to: customer,
    fromNumber: request.fromNumber ?? line,
  });
  if (!result.ok) {
    throw new Error(`The grant was refused: ${result.refusal}`);
  }
  return result.grant;
}

/** User-1 dials the customer from CAagent1 on a grant they just obtained. */
async function dialOut(flow: CallFlow): Promise<string> {
  return flow.startOutboundCall({
    callSid: 'CAagent1',
    from: 'client:user-1',
    grant: await grantFor(flow),
  });
}

type FlowContext = ReturnType<typeof buildFlow>;

/**
 * A user the call rings presses Answer and their softphone places its call,
 * which Twilio asks about. Resolves to that call's sid, the next in the fake
 * Twilio's sequence, and the TwiML it was answered with. The leg has not
 * joined yet: `joins` is what answers the call.
 */
async function picksUp(
  { flow, twilio }: Pick<FlowContext, 'flow' | 'twilio'>,
  userId: string,
  conversationUuid = 'CAcall1',
): Promise<{ legUuid: string; twiml: string }> {
  const answer = await flow.answerOffer(conversationUuid, userId);
  if (answer.outcome !== 'granted') {
    throw new Error(`The answer was not granted: ${answer.outcome}`);
  }
  const legUuid = twilio.placeCall();
  const twiml = await flow.joinOfferedCall({
    callSid: legUuid,
    from: `client:${userId}`,
    grant: answer.grant,
  });
  return { legUuid, twiml };
}

/** Twilio reports that a user's leg joined the call's conference. */
async function joins(
  { flow }: Pick<FlowContext, 'flow'>,
  userId: string,
  legUuid: string,
  conversationUuid = 'CAcall1',
): Promise<void> {
  await flow.handleConferenceEvent({
    conversationUuid,
    conferenceSid: 'CFconference1',
    event: 'participant-join',
    legUuid,
    participantLabel: `agent|${userId}|nonce`,
  });
}

/** A user the call rings answers it: their softphone's call joins. */
async function answers(
  context: Pick<FlowContext, 'flow' | 'twilio'>,
  userId: string,
  conversationUuid = 'CAcall1',
): Promise<string> {
  const { legUuid } = await picksUp(context, userId, conversationUuid);
  await joins(context, userId, legUuid, conversationUuid);
  return legUuid;
}

/** An inbound call that user-1 answered on CAleg1; the caller is CAcall1. */
async function answeredCall() {
  const context = buildFlow({ online: ['user-1'] });
  await context.flow.acceptInboundCall({
    callSid: 'CAcall1',
    from: caller,
    to: businessNumber,
  });
  await answers(context, 'user-1');
  return context;
}

/** A call user-1 placed from CAagent1 that the number answered on CAleg1. */
async function answeredOutboundCall() {
  const context = buildFlow({ online: ['user-1', 'user-2'] });
  await dialOut(context.flow);
  await settle();
  await context.flow.handleConferenceEvent({
    conversationUuid: 'CAagent1',
    conferenceSid: 'CFconference1',
    event: 'participant-join',
    legUuid: 'CAleg1',
    participantLabel: 'external|%2B15555550199|nonce',
  });
  return context;
}

/**
 * Holds the controller's clock still from here on; the function it returns
 * moves it on by that many seconds. How long a call was talked on is read
 * from this clock, never from the duration Twilio reports.
 */
function holdTheClock(): (seconds: number) => void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-03-20T10:00:00.000Z'));
  return (seconds) => vi.setSystemTime(Date.now() + seconds * 1000);
}

/**
 * Every ring going runs out: the clock passes its deadline, and the check
 * the flow set for it comes round. Holds the clock from then on.
 */
async function ringsRunOut(flow: CallFlow): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000);
  await flow.endRingsDue();
}

const agent = { userId: 'user-1', legUuid: 'CAleg1' };

/**
 * The answered call, with user-2 online and a transfer to them ringing by its
 * offer. The call user-2's softphone places to answer it will be CAleg2.
 */
async function transferringCall() {
  const context = await answeredCall();
  context.online.add('user-2');
  await expect(context.flow.transferCall(agent, 'user-2')).resolves.toEqual({
    ok: true,
    conversationUuid: 'CAcall1',
    targetUserId: 'user-2',
  });
  return context;
}

describe('CallFlow', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('inbound calls', () => {
    test('a number without routing goes straight to voicemail', async () => {
      const { flow, events, telephony } = buildFlow({ routing: null });

      const twiml = await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      expect(twiml).toContain('This number is not configured');
      expect(events.callIncoming).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        from: caller,
        to: businessNumber,
        direction: 'inbound',
        callerLegUuid: 'CAcall1',
      });
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
        callerLegUuid: 'CAcall1',
      });
      await expect(telephony.getLegMetadata('CAcall1')).resolves.toEqual({
        conversationUuid: 'CAcall1',
        participantType: 'caller',
        participantId: caller,
      });
    });

    test('rings every online agent of the department and parks the caller in the conference', async () => {
      const { flow, events, realtime, twilio, telephony } = buildFlow();

      const twiml = await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      expect(twiml).toContain('<Conference');
      expect(realtime.offerCall).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({
          conversationUuid: 'CAcall1',
          from: caller,
          routingType: 'DEPARTMENT',
          departmentName: 'Support',
        }),
      );
      // The offer is the ring: nobody is called to be rung.
      expect(realtime.offerCall).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
      );
      expect(twilio.created).toEqual([]);
      expect(events.callIncoming).toHaveBeenCalledWith(
        expect.objectContaining({ departmentId: 'dept-1' }),
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        ringStrategy: 'SIMULTANEOUS',
        ringDuration: 20,
        departmentName: 'Support',
        agentLegs: {},
        pendingAgentLegUuids: [],
      });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-1', 'user-2']);
    });

    test('a ring lasts as long as the line says, and a check is set for when it runs out', async () => {
      const advance = holdTheClock();
      const { flow, later, telephony, twilio } = buildFlow();

      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      const state = await telephony.getCallState('CAcall1');
      expect(state?.rings).toEqual({
        'user-1': { until: '2026-03-20T10:00:20.000Z' },
        'user-2': { until: '2026-03-20T10:00:20.000Z' },
      });
      expect(later).toHaveBeenCalledOnce();
      const [delayMs, check] = later.mock.calls[0] ?? [];
      expect(delayMs).toBeGreaterThanOrEqual(20_000);
      expect(delayMs).toBeLessThan(21_000);

      // The check itself, at its time, is what ends the ring.
      advance(20);
      check?.();
      await settle();
      expect(twilio.redirects()).toHaveLength(1);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
      });
    });

    test('a line that says nothing rings for thirty seconds', async () => {
      holdTheClock();
      const { flow, telephony } = buildFlow({ routing: directLine });

      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      const state = await telephony.getCallState('CAcall1');
      expect(state?.rings).toEqual({
        'user-1': { until: '2026-03-20T10:00:30.000Z' },
      });
    });

    test('goes to voicemail and reports a missed call when nobody is online', async () => {
      const { flow, events, twilio } = buildFlow({ online: [] });

      const twiml = await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      expect(twiml).toContain('Nobody is available');
      expect(twilio.created).toHaveLength(0);
      expect(events.callMissed).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        from: caller,
        to: businessNumber,
        departmentId: 'dept-1',
        userId: undefined,
        reason: 'voicemail',
      });
    });

    test('a fixed-order department rings the first online user only', async () => {
      const { flow, twilio, telephony } = buildFlow({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
        online: ['user-2'],
      });

      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      expect(twilio.created).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        routingQueue: ['user-1', 'user-2'],
        currentQueueIndex: 1,
      });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
    });

    test('a closed department forwards to its external number', async () => {
      const { flow, twilio } = buildFlow({
        routing: {
          ...department,
          settings: {
            ...settings,
            is24Hours: false,
            closedHoursRoutingType: 'EXTERNAL_NUMBER',
            closedHoursExternalNumber: '+15555550199',
          },
        },
      });

      const twiml = await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await settle();

      expect(twiml).toContain('<Conference');
      expect(twilio.created).toEqual([
        expect.objectContaining({
          to: '+15555550199',
          from: businessNumber,
          timeout: 20,
        }),
      ]);
    });

    test('a forwarded call starts when the outside number answers, naming no agent, and only once', async () => {
      const clock = holdTheClock();
      const { flow, events, telephony } = buildFlow({
        routing: {
          ...department,
          settings: {
            ...settings,
            is24Hours: false,
            closedHoursRoutingType: 'EXTERNAL_NUMBER',
            closedHoursExternalNumber: '+15555550199',
          },
        },
      });
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await settle();
      // Rung for 8 seconds before the number answered: not talk time.
      clock(8);
      const answeredAt = new Date().toISOString();

      const join = {
        conversationUuid: 'CAcall1',
        conferenceSid: 'CFconference1',
        event: 'participant-join',
        legUuid: 'CAleg1',
        participantLabel: 'external|%2B15555550199|nonce',
      };
      await flow.handleConferenceEvent(join);
      clock(3);
      // Twilio reports the join again.
      await flow.handleConferenceEvent(join);

      expect(events.callStarted).toHaveBeenCalledExactlyOnceWith({
        conversationUuid: 'CAcall1',
        from: caller,
        to: businessNumber,
        departmentId: 'dept-1',
        direction: 'inbound',
        externalLegUuid: 'CAleg1',
      });
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        answered: true,
        answeredAt,
        externalLegUuid: 'CAleg1',
      });
      expect(events.callMissed).not.toHaveBeenCalled();
    });

    test('sends the caller to voicemail when the forward cannot be dialed', async () => {
      const { flow, twilio, events } = buildFlow({
        routing: {
          ...department,
          settings: {
            ...settings,
            is24Hours: false,
            closedHoursRoutingType: 'EXTERNAL_NUMBER',
            closedHoursExternalNumber: '+15555550199',
          },
        },
      });
      twilio.failWith('+15555550199', new Error('Twilio rejected the dial'));

      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await settle();

      expect(twilio.redirects()).toEqual([
        expect.objectContaining({ legUuid: 'CAcall1' }),
      ]);
      expect(events.callMissed).toHaveBeenCalled();
    });
  });

  describe('while ringing', () => {
    async function ringingCall(options: Parameters<typeof buildFlow>[0] = {}) {
      const context = buildFlow(options);
      await context.flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      return context;
    }

    test('a softphone that connects in the middle of a ring is told the call rings its user', async () => {
      const { flow } = await ringingCall();

      await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([
        expect.objectContaining({
          conversationUuid: 'CAcall1',
          from: caller,
          to: businessNumber,
        }),
      ]);
      // Nobody is told of a call that does not ring them.
      await expect(flow.ringingOffersOf('user-9')).resolves.toEqual([]);
    });

    test('a call stops being read back as ringing a user who declined, and once it is answered', async () => {
      const context = await ringingCall();
      const { flow } = context;

      await flow.declineOfferedCall('CAcall1', 'user-1');
      await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([]);
      await expect(flow.ringingOffersOf('user-2')).resolves.toHaveLength(1);

      await answers(context, 'user-2');
      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([]);
    });

    test('a ring past its deadline is not read back, even before the check that ends it', async () => {
      const advance = holdTheClock();
      const { flow, telephony } = await ringingCall();

      advance(19);
      await expect(flow.ringingOffersOf('user-1')).resolves.toHaveLength(1);

      // The ring's twenty seconds are up; nothing has ended it yet.
      advance(1);
      await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        rings: { 'user-1': expect.anything() },
      });
    });

    test('the first agent to join has the call, and it stops ringing everybody', async () => {
      const context = await ringingCall();
      const { events, twilio, telephony, realtime } = context;

      const legUuid = await answers(context, 'user-2');

      expect(legUuid).toBe('CAleg1');
      expect(events.callStarted).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        from: caller,
        to: businessNumber,
        userId: 'user-2',
        departmentId: 'dept-1',
        direction: 'inbound',
        agentLegUuid: 'CAleg1',
        externalLegUuid: undefined,
      });
      // Nobody else had a leg to hang up: their softphones are told instead.
      expect(twilio.hangups()).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-1', 'user-2'],
        'CAcall1',
      );
      expect(events.callParticipantStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          legUuid: 'CAleg1',
          status: 'answered',
          eventType: 'DIAL_ANSWERED',
        }),
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        answered: true,
        activeAgentUserId: 'user-2',
        agentLegUuid: 'CAleg1',
        agentLegs: { CAleg1: 'user-2' },
        pendingAgentLegUuids: [],
        conferenceSid: 'CFconference1',
      });
      expect(state?.rings).toBeUndefined();
      expect(state?.answering).toBeUndefined();
    });

    test('the softphone that answers is put into the call’s conference, and its leg waits to join', async () => {
      const context = await ringingCall();
      const { telephony, events } = context;

      const { legUuid, twiml } = await picksUp(context, 'user-1');

      expect(twiml).toContain('<Conference');
      expect(twiml).toContain('call-CAcall1');
      await expect(telephony.getLegMetadata(legUuid)).resolves.toEqual({
        conversationUuid: 'CAcall1',
        participantType: 'agent',
        participantId: 'user-1',
      });
      // Placing the call answers nothing yet; joining does.
      expect(events.callStarted).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        answered: false,
        agentLegs: { [legUuid]: 'user-1' },
        pendingAgentLegUuids: [legUuid],
      });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-1', 'user-2']);
    });

    test('whoever presses Answer second is told who is answering, until the first one’s time is up', async () => {
      const advance = holdTheClock();
      const context = await ringingCall();
      const { flow } = context;

      await expect(
        flow.answerOffer('CAcall1', 'user-1'),
      ).resolves.toMatchObject({ outcome: 'granted', expiresInSeconds: 10 });
      await expect(flow.answerOffer('CAcall1', 'user-2')).resolves.toEqual({
        outcome: 'being-answered',
        answeringUserId: 'user-1',
      });
      // The same user, from another window.
      await expect(flow.answerOffer('CAcall1', 'user-1')).resolves.toEqual({
        outcome: 'being-answered',
        answeringUserId: 'user-1',
      });

      // The first softphone never made it: the call is there to answer again.
      advance(6);
      await expect(
        flow.answerOffer('CAcall1', 'user-2'),
      ).resolves.toMatchObject({ outcome: 'granted' });
    });

    test('an Answer from somebody the call does not ring is told it is gone', async () => {
      const context = await ringingCall({ online: ['user-1'] });
      const { flow, telephony } = context;

      await expect(flow.answerOffer('CAcall1', 'user-2')).resolves.toEqual({
        outcome: 'gone',
      });
      await expect(flow.answerOffer('CAcall1', 'user-9')).resolves.toEqual({
        outcome: 'gone',
      });
      await expect(flow.answerOffer('CAnothing', 'user-1')).resolves.toEqual({
        outcome: 'gone',
      });
      await expect(
        telephony.getCallState('CAcall1'),
      ).resolves.not.toHaveProperty('answering');

      await answers(context, 'user-1');
      await expect(flow.answerOffer('CAcall1', 'user-1')).resolves.toEqual({
        outcome: 'gone',
      });
    });

    test('a softphone still joining when somebody else answers is hung up, and turned away if it joins after all', async () => {
      const advance = holdTheClock();
      const context = await ringingCall();
      const { twilio, telephony, events } = context;

      const slow = await picksUp(context, 'user-1');
      advance(6);
      const quick = await picksUp(context, 'user-2');
      await joins(context, 'user-2', quick.legUuid);

      expect(twilio.hangups()).toEqual([slow.legUuid]);
      await expect(telephony.getLegMetadata(slow.legUuid)).resolves.toBeNull();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-2',
        agentLegs: { [quick.legUuid]: 'user-2' },
        pendingAgentLegUuids: [],
      });

      await joins(context, 'user-1', slow.legUuid);

      expect(twilio.hangups()).toEqual([slow.legUuid, slow.legUuid]);
      expect(events.callStarted).toHaveBeenCalledOnce();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-2',
        agentLegUuid: quick.legUuid,
      });
    });

    test('the same agent answering from two windows is on the call once', async () => {
      const advance = holdTheClock();
      const context = await ringingCall({ online: ['user-1'] });
      const { twilio, telephony } = context;

      const first = await picksUp(context, 'user-1');
      advance(6);
      const second = await picksUp(context, 'user-1');
      await joins(context, 'user-1', first.legUuid);
      await joins(context, 'user-1', second.legUuid);

      expect(twilio.hangups()).toEqual([second.legUuid, second.legUuid]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        agentLegUuid: first.legUuid,
        agentLegs: { [first.legUuid]: 'user-1' },
      });
    });

    test.each([
      { refused: 'with no grant', grant: undefined, from: 'client:user-1' },
      {
        refused: 'with a grant nobody issued',
        grant: 'made-up',
        from: 'client:user-1',
      },
    ])(
      'a call placed to answer $refused is turned away out loud',
      async ({ grant, from }) => {
        const { flow, telephony, log } = await ringingCall();

        const twiml = await flow.joinOfferedCall({
          callSid: 'CAleg1',
          from,
          grant,
        });

        expect(twiml).toContain('The call was not answered');
        expect(twiml).toContain('<Hangup');
        expect(twiml).not.toContain('<Conference');
        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({ reason: 'no-grant' }),
          'Refused a call placed to answer an offered call',
        );
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          agentLegs: {},
        });
      },
    );

    test('an answer grant serves one call, and only from the softphone it was given to', async () => {
      const { flow, twilio, telephony } = await ringingCall();

      const stolen = await flow.answerOffer('CAcall1', 'user-1');
      if (stolen.outcome !== 'granted') throw new Error('not granted');
      await expect(
        flow.joinOfferedCall({
          callSid: twilio.placeCall(),
          from: 'client:user-2',
          grant: stolen.grant,
        }),
      ).resolves.toContain('did not come from the softphone');
      // Taken back by the attempt, so it is spent for its owner too.
      await expect(
        flow.joinOfferedCall({
          callSid: twilio.placeCall(),
          from: 'client:user-1',
          grant: stolen.grant,
        }),
      ).resolves.toContain('The call was not answered');
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        agentLegs: {},
      });
    });

    test('a softphone whose call arrives after its ring is over is told the call is no longer ringing', async () => {
      const context = await ringingCall();
      const { flow, twilio, telephony } = context;

      const advance = holdTheClock();
      const answer = await flow.answerOffer('CAcall1', 'user-1');
      if (answer.outcome !== 'granted') throw new Error('not granted');
      // Their softphone is slow; the call stops being kept for them.
      advance(7);
      await answers(context, 'user-2');

      const legUuid = twilio.placeCall();
      const twiml = await flow.joinOfferedCall({
        callSid: legUuid,
        from: 'client:user-1',
        grant: answer.grant,
      });

      expect(twiml).toContain('That call is no longer ringing');
      expect(twiml).not.toContain('<Conference');
      await expect(telephony.getLegMetadata(legUuid)).resolves.toBeNull();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-2',
      });
    });

    test('the caller goes to voicemail once every ring has run out', async () => {
      const { flow, events, twilio, realtime, telephony } = await ringingCall();

      await flow.endRingsDue();
      expect(twilio.redirects()).toHaveLength(0);

      await ringsRunOut(flow);

      expect(twilio.redirects()).toEqual([
        expect.objectContaining({
          legUuid: 'CAcall1',
          params: { twiml: expect.stringContaining('<Record') },
        }),
      ]);
      expect(events.callMissed).toHaveBeenCalledTimes(1);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-1', 'user-2'],
        'CAcall1',
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ voicemail: true });
      expect(state?.rings).toBeUndefined();
    });

    test('a ring running out does not cut off an answer under way, and ends if the answer never comes', async () => {
      const advance = holdTheClock();
      const context = await ringingCall();
      const { flow, twilio, telephony, realtime, later } = context;

      // Two seconds before the ring's twenty are up.
      advance(18);
      const { legUuid } = await picksUp(context, 'user-1');
      expect(later).toHaveBeenCalledTimes(2);

      advance(2);
      await flow.endRingsDue();

      // Everybody else's ring is over; the one answering still has theirs.
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      expect(twilio.redirects()).toHaveLength(0);
      const state = await telephony.getCallState('CAcall1');
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-1']);

      // The softphone never joins: its leg goes with the ring.
      advance(4);
      await flow.endRingsDue();

      expect(twilio.hangups()).toEqual([legUuid]);
      expect(twilio.redirects()).toHaveLength(1);
      await expect(telephony.getLegMetadata(legUuid)).resolves.toBeNull();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
        agentLegs: {},
        pendingAgentLegUuids: [],
      });
    });

    test('an agent whose softphone joins after the caller went to voicemail is turned away', async () => {
      const context = await ringingCall({ online: ['user-1'] });
      const { flow, events, twilio, telephony } = context;
      const { legUuid } = await picksUp(context, 'user-1');
      await ringsRunOut(flow);
      expect(twilio.hangups()).toEqual([legUuid]);

      await joins(context, 'user-1', legUuid);

      expect(twilio.hangups()).toEqual([legUuid, legUuid]);
      expect(events.callStarted).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
        answered: false,
      });
    });

    test('a call a softphone placed to answer that ends before it joins ends that member’s ring only', async () => {
      const context = await ringingCall();
      const { flow, twilio, telephony, realtime } = context;
      const { legUuid } = await picksUp(context, 'user-1');

      // As a reconciliation finds it: Twilio says the leg is over.
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid,
        status: 'canceled',
      });

      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-1'],
        'CAcall1',
      );
      expect(twilio.redirects()).toHaveLength(0);
      const state = await telephony.getCallState('CAcall1');
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
      expect(state).toMatchObject({ agentLegs: {}, pendingAgentLegUuids: [] });
      expect(state?.answering).toBeUndefined();
    });

    test('a fixed-order department moves on to the next user when one does not answer', async () => {
      const { flow, twilio, telephony, realtime } = await ringingCall({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });
      expect(realtime.offerCall).toHaveBeenCalledExactlyOnceWith(
        ['user-1'],
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
      );

      await ringsRunOut(flow);

      expect(realtime.offerCall).toHaveBeenLastCalledWith(
        ['user-2'],
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
      );
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-1'],
        'CAcall1',
      );
      expect(twilio.created).toEqual([]);
      expect(twilio.redirects()).toHaveLength(0);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ currentQueueIndex: 1 });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
    });

    test('a fixed order that runs out of members sends the caller to voicemail', async () => {
      const { flow, twilio, events } = await ringingCall({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });

      await ringsRunOut(flow);
      expect(twilio.redirects()).toHaveLength(0);
      await ringsRunOut(flow);

      expect(twilio.redirects()).toHaveLength(1);
      expect(events.callMissed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: 'voicemail' }),
      );
    });

    test('the end of a ring is handled once, although its check comes round twice', async () => {
      const { flow, twilio, realtime } = await ringingCall({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 21_000);

      await Promise.all([flow.endRingsDue(), flow.endRingsDue()]);
      await flow.endRingsDue();

      // Offered to the first member, then once to the second.
      expect(realtime.offerCall).toHaveBeenCalledTimes(2);
      expect(realtime.withdrawOffer).toHaveBeenCalledOnce();
      expect(twilio.redirects()).toHaveLength(0);
    });

    test.each([
      {
        ring: 'everybody at once',
        routing: department,
        departmentId: 'dept-1',
        userId: undefined,
      },
      {
        ring: 'a fixed order',
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        } satisfies CachedRouting,
        departmentId: 'dept-1',
        userId: undefined,
      },
      {
        ring: 'a member’s own number',
        routing: directLine,
        departmentId: undefined,
        userId: 'user-1',
      },
    ])(
      'a caller who hangs up while $ring rings is one missed call',
      async ({ routing, departmentId, userId }) => {
        const { flow, events, twilio, telephony, realtime } = await ringingCall(
          { routing },
        );

        // The controller answered the caller's leg to hold it in the
        // conference, so Twilio reports it completed, twice.
        await flow.handleConferenceEvent({
          conversationUuid: 'CAcall1',
          event: 'participant-leave',
          legUuid: 'CAcall1',
          participantLabel: 'caller|%2B15555550101|nonce',
          duration: 32,
        });
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
          duration: 32,
        });

        expect(events.callMissed).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          from: caller,
          to: businessNumber,
          departmentId,
          userId,
          reason: 'caller-hung-up',
        });
        // It rang for 32 seconds and was talked on for none.
        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 'completed', duration: 0 }),
        );
        // Nobody had a leg; the softphones are told the ring is over.
        expect(twilio.hangups()).toEqual([]);
        expect(realtime.withdrawOffer).toHaveBeenCalledWith(
          expect.arrayContaining(['user-1']),
          'CAcall1',
        );
        expect(twilio.redirects()).toHaveLength(0);
        await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      },
    );

    test('a caller who hangs up while a softphone is joining takes that softphone’s call down too', async () => {
      const context = await ringingCall();
      const { flow, twilio, telephony } = context;
      const { legUuid } = await picksUp(context, 'user-1');

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
      });

      expect(twilio.hangups()).toEqual([legUuid]);
      await expect(telephony.getLegMetadata(legUuid)).resolves.toBeNull();
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('a caller who hangs up while the next member of a fixed order is offered the call is one missed call', async () => {
      const { flow, events, twilio, realtime, claimsOf } = await ringingCall({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });
      // The first member's ring ended, and the second's is not recorded yet.
      const offer = realtime.offerCall.getMockImplementation();
      realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
          duration: 21,
        });
        if (!offer) throw new Error('no offer');
        return offer(userIds, call);
      });

      await ringsRunOut(flow);

      expect(events.callMissed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: 'caller-hung-up' }),
      );
      expect(events.callEnded).toHaveBeenCalledOnce();
      expect(twilio.redirects()).toHaveLength(0);
      // The member was claimed and shown a card for a ring that never was.
      expect(claimsOf('user-2')).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
    });

    test('a call the caller gave up on is reported ended and missed by the write that ends it', async () => {
      const { flow, events, callStateWrites } = await ringingCall();

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
        duration: 32,
      });

      expect(writesCarrying(callStateWrites(), 'call:ended')).toEqual([
        {
          action: 'forget',
          channels: ['call:participant-status', 'call:ended', 'call:missed'],
          answer: 1,
        },
      ]);
      expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: 'completed', duration: 0 }),
      );
      expect(events.callMissed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: 'caller-hung-up' }),
      );
    });

    test('a call the caller gave up on whose end could not be written reports neither, until a later report ends it', async () => {
      const { flow, events, telephony, twilio, failNextCallStateWrite } =
        await ringingCall();
      failNextCallStateWrite(new Error('Redis is unavailable'));

      await expect(
        flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
          duration: 32,
        }),
      ).rejects.toThrow('Redis is unavailable');

      expect(events.callEnded).not.toHaveBeenCalled();
      expect(events.callMissed).not.toHaveBeenCalled();
      expect(twilio.hangups()).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.not.toBeNull();

      // Twilio's other report of the same end, from the conference.
      await flow.handleConferenceEvent({
        conversationUuid: 'CAcall1',
        event: 'participant-leave',
        legUuid: 'CAcall1',
        participantLabel: 'caller|%2B15555550101|nonce',
      });

      expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: 'completed', duration: 0 }),
      );
      expect(events.callMissed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: 'caller-hung-up' }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      await expect(telephony.getLegMetadata('CAleg1')).resolves.toBeNull();
    });

    test('a call ended while it rings stops ringing, takes down a softphone that was joining, and ends once the caller is gone', async () => {
      const context = await ringingCall();
      const { flow, events, telephony, twilio, realtime } = context;
      const { legUuid } = await picksUp(context, 'user-1');

      await flow.endCall('CAcall1', 'user-1');

      // The softphone's call never joined, so nothing would report it gone:
      // it is hung up and forgotten at once, and the call waits only for
      // the caller's leg.
      expect(twilio.hangups().sort()).toEqual(['CAcall1', legUuid]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-1', 'user-2'],
        'CAcall1',
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        ending: true,
        agentLegs: {},
        pendingAgentLegUuids: [],
      });
      expect(events.callEnded).not.toHaveBeenCalled();

      await flow.handleConferenceEvent({
        conversationUuid: 'CAcall1',
        event: 'participant-leave',
        legUuid: 'CAcall1',
        participantLabel: 'caller|%2B15555550101|nonce',
      });

      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationUuid: 'CAcall1',
          status: 'completed',
        }),
      );
      // Somebody ended it; the caller did not give up waiting.
      expect(events.callMissed).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      await expect(telephony.getLegMetadata(legUuid)).resolves.toBeNull();
    });
  });

  describe('voicemail', () => {
    async function callInVoicemail() {
      const context = buildFlow({ online: ['user-1'] });
      await context.flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await ringsRunOut(context.flow);
      expect(context.twilio.redirects()).toHaveLength(1);
      // Twilio pulls the caller out of the conference to play the greeting.
      await context.flow.handleConferenceEvent({
        conversationUuid: 'CAcall1',
        event: 'participant-leave',
        legUuid: 'CAcall1',
        participantLabel: 'caller|%2B15555550101|nonce',
        duration: 20,
      });
      return context;
    }

    test('keeps the caller connected while the voicemail records', async () => {
      const { events, twilio, telephony } = await callInVoicemail();

      expect(twilio.hangups()).toEqual([]);
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(events.callParticipantStatus).not.toHaveBeenCalledWith(
        expect.objectContaining({ legUuid: 'CAcall1', status: 'completed' }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
        callerLegUuid: 'CAcall1',
      });
    });

    test('does not send the caller to voicemail twice', async () => {
      const { flow, twilio } = await callInVoicemail();

      // The check of its rings coming round again.
      await ringsRunOut(flow);

      expect(twilio.redirects()).toHaveLength(1);
    });

    test('ends the call when the recording is ready', async () => {
      const { flow, events, telephony } = await callInVoicemail();

      await flow.handleRecordingReady({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://api.twilio.example.com/recordings/RE1',
        duration: 12,
        context: 'routing-timeout',
      });

      expect(events.callRecordingReady).toHaveBeenCalledTimes(1);
      expect(events.callEnded).toHaveBeenCalledTimes(1);
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('ends the call when the caller hangs up before leaving a message', async () => {
      const { flow, events, telephony } = await callInVoicemail();

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
        duration: 25,
      });

      // Nobody talked on it: the time in voicemail is the recording's.
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ conversationUuid: 'CAcall1', duration: 0 }),
      );
      // Reported missed once, on the way to voicemail.
      expect(events.callMissed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: 'voicemail' }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      await expect(telephony.getLegMetadata('CAcall1')).resolves.toBeNull();
    });
  });

  describe('voicemail greeting', () => {
    const greetingUrl = 'https://example.com/greetings/support.mp3';
    const greeted: CachedRouting = {
      ...department,
      settings: { ...settings, voicemailGreetingUrl: greetingUrl },
    };
    const closedAndForwarding: CachedRoutingSettings = {
      ...settings,
      is24Hours: false,
      closedHoursRoutingType: 'EXTERNAL_NUMBER',
      closedHoursExternalNumber: '+15555550199',
    };

    // Every configured greeting here is confirmed playable by default: this
    // block is about which greeting is chosen, not about the probe itself
    // (that lives in greeting-probe.test.ts and telephony.service.test.ts).
    const fetchMock = vi.fn<typeof fetch>();
    beforeEach(() => {
      fetchMock.mockResolvedValue(
        new Response(null, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
    });

    function accept(flow: CallFlow) {
      return flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
    }

    function expectCustomGreeting(twiml: unknown) {
      expect(twiml).toContain(`<Play>${greetingUrl}</Play>`);
      expect(twiml).not.toContain('<Say');
      expect(twiml).toContain('<Record');
    }

    function expectSpokenGreeting(twiml: unknown, words: string) {
      expect(twiml).toContain(words);
      expect(twiml).not.toContain('<Play');
      expect(twiml).toContain('<Record');
    }

    test('plays the department greeting when nobody is online to ring', async () => {
      const { flow } = buildFlow({ routing: greeted, online: [] });

      expectCustomGreeting(await accept(flow));
    });

    test('plays the department greeting when the department is closed', async () => {
      const { flow } = buildFlow({
        routing: {
          ...greeted,
          settings: {
            ...settings,
            is24Hours: false,
            voicemailGreetingUrl: greetingUrl,
          },
        },
      });

      expectCustomGreeting(await accept(flow));
    });

    test('plays the department greeting when the ringing times out, a webhook later', async () => {
      const { flow, twilio } = buildFlow({
        routing: greeted,
        online: ['user-1'],
      });
      await accept(flow);

      await ringsRunOut(flow);

      expect(twilio.redirects()).toHaveLength(1);
      expectCustomGreeting(twilio.redirects()[0]?.params.twiml);
    });

    test('plays the department greeting when the forward cannot be dialed', async () => {
      const { flow, twilio } = buildFlow({
        routing: {
          ...greeted,
          settings: {
            ...closedAndForwarding,
            voicemailGreetingUrl: greetingUrl,
          },
        },
      });
      twilio.failWith('+15555550199', new Error('Twilio rejected the dial'));

      await accept(flow);
      await settle();

      expect(twilio.redirects()).toHaveLength(1);
      expectCustomGreeting(twilio.redirects()[0]?.params.twiml);
    });

    test('plays the department greeting when the forward is not answered', async () => {
      const { flow, twilio } = buildFlow({
        routing: {
          ...greeted,
          settings: {
            ...closedAndForwarding,
            voicemailGreetingUrl: greetingUrl,
          },
        },
      });
      await accept(flow);
      await settle();

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'no-answer',
      });

      expect(twilio.redirects()).toHaveLength(1);
      expectCustomGreeting(twilio.redirects()[0]?.params.twiml);
    });

    test('speaks the built-in greeting on both paths when the department has none', async () => {
      const direct = buildFlow({ online: [] });
      expectSpokenGreeting(await accept(direct.flow), 'Nobody is available');

      const ringing = buildFlow({ online: ['user-1'] });
      await accept(ringing.flow);
      await ringsRunOut(ringing.flow);

      expect(ringing.twilio.redirects()).toHaveLength(1);
      expectSpokenGreeting(
        ringing.twilio.redirects()[0]?.params.twiml,
        'Nobody is available',
      );
    });

    test("speaks the built-in greeting for a user's own number", async () => {
      const { flow } = buildFlow({
        routing: {
          type: 'USER',
          userIds: ['user-1'],
          userId: 'user-1',
          userName: 'Avery Example',
          cachedAt: '2026-09-08T12:00:00.000Z',
        },
        online: [],
      });

      expectSpokenGreeting(
        await accept(flow),
        'The person you are calling is unavailable',
      );
    });

    test('speaks the built-in greeting for a number with no routing', async () => {
      const { flow } = buildFlow({ routing: null });

      expectSpokenGreeting(await accept(flow), 'This number is not configured');
    });

    test('speaks the built-in greeting when the cached greeting is not a web URL, and says so in the log', async () => {
      const { flow, telephony, log } = buildFlow({
        routing: {
          ...department,
          settings: { ...settings, voicemailGreetingUrl: 'greeting.mp3' },
        },
        online: [],
      });

      expectSpokenGreeting(await accept(flow), 'Nobody is available');
      await expect(
        telephony.getCallState('CAcall1'),
      ).resolves.not.toHaveProperty('voicemailGreetingUrl');
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(
        {
          conversationUuid: 'CAcall1',
          departmentId: 'dept-1',
          greetingUrlLength: 'greeting.mp3'.length,
        },
        expect.stringContaining('voicemail greeting'),
      );
    });

    test('a greeting URL that outgrows a redirect once written into the TwiML is spoken over on both paths alike', async () => {
      // Short by itself, but every "&" takes five characters in the XML.
      const tooLong = `https://example.com/greeting.mp3?${'a=1&'.repeat(450)}`;
      expect(tooLong.length).toBeLessThan(2000);
      const routing: CachedRouting = {
        ...department,
        settings: { ...settings, voicemailGreetingUrl: tooLong },
      };

      const direct = buildFlow({ routing, online: [] });
      expectSpokenGreeting(await accept(direct.flow), 'Nobody is available');

      const ringing = buildFlow({ routing, online: ['user-1'] });
      await accept(ringing.flow);
      await ringsRunOut(ringing.flow);
      const redirected = String(ringing.twilio.redirects()[0]?.params.twiml);
      expectSpokenGreeting(redirected, 'Nobody is available');
      expect(redirected.length).toBeLessThanOrEqual(4000);

      // Each caller who missed the greeting leaves one trace. The URL may
      // carry a signed token and must stay out of the log.
      for (const { log, telephonyLog } of [direct, ringing]) {
        expect(log.warn).not.toHaveBeenCalled();
        expect(telephonyLog.warn).toHaveBeenCalledTimes(1);
        expect(
          JSON.stringify(vi.mocked(telephonyLog.warn).mock.calls),
        ).not.toContain('example.com');
      }
    });

    test('logs nothing about the greeting when it is usable or absent', async () => {
      const greetedFlow = buildFlow({ routing: greeted, online: [] });
      await accept(greetedFlow.flow);
      expect(greetedFlow.log.warn).not.toHaveBeenCalled();
      expect(greetedFlow.telephonyLog.warn).not.toHaveBeenCalled();

      const plain = buildFlow({ online: [] });
      await accept(plain.flow);
      expect(plain.log.warn).not.toHaveBeenCalled();
      expect(plain.telephonyLog.warn).not.toHaveBeenCalled();
    });

    test('speaks the built-in greeting when a configured greeting cannot be fetched, and logs once', async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
      const { flow, telephonyLog } = buildFlow({
        routing: greeted,
        online: [],
      });

      expectSpokenGreeting(await accept(flow), 'Nobody is available');
      expect(telephonyLog.warn).toHaveBeenCalledTimes(1);
      expect(telephonyLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'unreachable' }),
        expect.stringContaining('not playable'),
      );
    });

    test('probes nothing when no greeting is configured', async () => {
      const { flow } = buildFlow({ online: [] });

      await accept(flow);

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('answered calls', () => {
    test('ends when the caller hangs up', async () => {
      const talk = holdTheClock();
      const { flow, events, twilio, telephony } = await answeredCall();
      talk(90);

      await flow.handleConferenceEvent({
        conversationUuid: 'CAcall1',
        event: 'participant-leave',
        legUuid: 'CAcall1',
        participantLabel: 'caller|%2B15555550101|nonce',
      });

      expect(twilio.hangups()).toEqual(['CAleg1']);
      expect(events.callEnded).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        duration: 90,
        status: 'completed',
        callerLegUuid: 'CAcall1',
        agentLegUuid: 'CAleg1',
        externalLegUuid: undefined,
      });
      expect(events.callMissed).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('ends when the active agent drops off', async () => {
      const talk = holdTheClock();
      const { flow, events, twilio } = await answeredCall();
      talk(45);

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
        duration: 52,
      });

      expect(twilio.hangups()).toContain('CAcall1');
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed', duration: 45 }),
      );
    });

    // Twilio reports the caller's leg gone as a conference leave, which says
    // nothing of how long, and as a call status, which times the leg from
    // when the controller answered it to hold it: ring included.
    const leave = {
      conversationUuid: 'CAcall1',
      event: 'participant-leave',
      legUuid: 'CAcall1',
      participantLabel: 'caller|%2B15555550101|nonce',
    };
    const callStatus = {
      conversationUuid: 'CAcall1',
      legUuid: 'CAcall1',
      status: 'completed',
      duration: 35,
    };

    test.each([
      { first: 'the conference leave', leaveFirst: true },
      { first: 'the call status', leaveFirst: false },
    ])(
      'lasts as long as it was talked on, $first first',
      async ({ leaveFirst }) => {
        const talk = holdTheClock();
        const { flow, events } = await answeredCall();
        talk(27);

        if (leaveFirst) {
          await flow.handleConferenceEvent(leave);
          await flow.handleCallStatus(callStatus);
        } else {
          await flow.handleCallStatus(callStatus);
          await flow.handleConferenceEvent(leave);
        }

        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 'completed', duration: 27 }),
        );
      },
    );

    test('releases an agent who joins after somebody else already has the call', async () => {
      const context = buildFlow();
      const { flow, events, twilio, telephony } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await answers(context, 'user-1');
      expect(twilio.hangups()).toEqual([]);

      // A leg of user-2's the call knows nothing of joins the conference.
      await joins(context, 'user-2', 'CAstray');

      expect(twilio.hangups()).toEqual(['CAstray']);
      expect(events.callStarted).toHaveBeenCalledTimes(1);
      expect(events.callTransferred).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
      });
    });

    test('a leg that joins a ringing call without having been taken to answer it is turned away', async () => {
      const context = buildFlow();
      const { flow, events, twilio, telephony } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      // Rung by this call, but joining on a leg no grant admitted.
      await joins(context, 'user-1', 'CAstray');

      expect(twilio.hangups()).toEqual(['CAstray']);
      expect(events.callStarted).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ answered: false, agentLegs: {} });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-1', 'user-2']);
    });
  });

  describe('declining an offered call', () => {
    /** An inbound department call ringing whoever `options.online` says. */
    async function offeredCall(options: Parameters<typeof buildFlow>[0] = {}) {
      const context = buildFlow(options);
      await context.flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      return context;
    }

    const ringingUsers = async ({
      telephony,
    }: Pick<FlowContext, 'telephony'>) =>
      Object.keys((await telephony.getCallState('CAcall1'))?.rings ?? {});

    test('ends the ring of the member who declined and leaves the others ringing', async () => {
      const context = await offeredCall();
      const { flow, events, twilio, realtime, telephony } = context;

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      expect(twilio.redirects()).toHaveLength(0);
      expect(events.callMissed).not.toHaveBeenCalled();
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      await expect(ringingUsers(context)).resolves.toEqual(['user-1']);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        ending: false,
        voicemail: false,
      });
    });

    test('a decline while that member’s softphone is joining takes its call down, and nobody else’s', async () => {
      const advance = holdTheClock();
      const context = await offeredCall();
      const { flow, twilio, telephony } = context;
      const theirs = await picksUp(context, 'user-2');
      advance(6);
      const other = await picksUp(context, 'user-1');

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([theirs.legUuid]);
      await expect(
        telephony.getLegMetadata(theirs.legUuid),
      ).resolves.toBeNull();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        agentLegs: { [other.legUuid]: 'user-1' },
        pendingAgentLegUuids: [other.legUuid],
        // The call was being kept for user-1 by then, and still is.
        answering: { userId: 'user-1' },
      });
    });

    test('a decline by the member the call is kept for gives it back to the others at once', async () => {
      const context = await offeredCall();
      const { flow } = context;
      await picksUp(context, 'user-2');

      await flow.declineOfferedCall('CAcall1', 'user-2');

      await expect(
        flow.answerOffer('CAcall1', 'user-1'),
      ).resolves.toMatchObject({ outcome: 'granted' });
    });

    test('a decline from a member the call already let go changes nothing', async () => {
      const context = await offeredCall();
      const { flow, twilio, realtime, claimsOf } = context;
      await flow.declineOfferedCall('CAcall1', 'user-2');

      // Their other window declines too.
      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      expect(twilio.redirects()).toHaveLength(0);
      expect(realtime.withdrawOffer).toHaveBeenCalledOnce();
      expect(claimsOf('user-2')).toEqual([]);
      expect(claimsOf('user-1')).toEqual(['CAcall1']);
      await expect(ringingUsers(context)).resolves.toEqual(['user-1']);
    });

    test('sends the caller to voicemail once every offered member has declined', async () => {
      const { flow, events, twilio, telephony } = await offeredCall();

      await flow.declineOfferedCall('CAcall1', 'user-2');
      await flow.declineOfferedCall('CAcall1', 'user-1');

      expect(twilio.redirects()).toEqual([
        expect.objectContaining({
          legUuid: 'CAcall1',
          params: { twiml: expect.stringContaining('<Record') },
        }),
      ]);
      expect(events.callMissed).toHaveBeenCalledTimes(1);
      expect(events.callEnded).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
        ending: false,
      });
    });

    test('a decline on a fixed-order ring moves on to the next member at once', async () => {
      const context = await offeredCall({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });
      const { flow, twilio, telephony, realtime } = context;
      await expect(ringingUsers(context)).resolves.toEqual(['user-1']);

      await flow.declineOfferedCall('CAcall1', 'user-1');

      expect(realtime.offerCall).toHaveBeenLastCalledWith(
        ['user-2'],
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
      );
      expect(twilio.redirects()).toHaveLength(0);
      await expect(ringingUsers(context)).resolves.toEqual(['user-2']);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        currentQueueIndex: 1,
      });
    });

    test('a decline by the last member of a fixed order goes to voicemail', async () => {
      const { flow, events, twilio } = await offeredCall({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
        online: ['user-2'],
      });

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.redirects()).toEqual([
        expect.objectContaining({ legUuid: 'CAcall1' }),
      ]);
      expect(events.callMissed).toHaveBeenCalledTimes(1);
    });

    test('refuses a decline from a user the call is not ringing', async () => {
      const context = await offeredCall();
      const { flow, twilio, telephony, log } = context;

      await flow.declineOfferedCall('CAcall1', 'user-3');

      expect(twilio.hangups()).toEqual([]);
      expect(twilio.redirects()).toHaveLength(0);
      expect(log.warn).toHaveBeenCalledWith(
        { conversationUuid: 'CAcall1', userId: 'user-3' },
        'Refused a decline from a user this call never rang',
      );
      await expect(ringingUsers(context)).resolves.toEqual([
        'user-1',
        'user-2',
      ]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        ending: false,
      });
    });

    test('a second decline, after the ring has ended, changes nothing', async () => {
      const { flow, twilio, log } = await offeredCall();
      await flow.declineOfferedCall('CAcall1', 'user-2');

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(
        { conversationUuid: 'CAcall1', userId: 'user-2' },
        'Ignored a decline from a member this call is not ringing',
      );
    });

    test('does nothing to a call somebody else is already talking on', async () => {
      const { flow, twilio, telephony } = await answeredCall();

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        ending: false,
        activeAgentUserId: 'user-1',
      });
    });

    test('ignores a call it does not know', async () => {
      const { flow, twilio } = buildFlow();

      await flow.declineOfferedCall('CAunknown', 'user-2');

      expect(twilio.hangups()).toEqual([]);
    });
  });

  describe('holding a call', () => {
    test('holds the other party with hold audio and records it', async () => {
      const { flow, events, twilio, telephony } = await answeredCall();

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: true,
      });

      expect(twilio.participantUpdates).toEqual([
        {
          conferenceSid: 'CFconference1',
          legUuid: 'CAcall1',
          params: {
            hold: true,
            holdUrl: testControllerConfig.twilio?.holdAudioUrl,
            holdMethod: 'GET',
          },
        },
      ]);
      expect(events.callHeld).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        userId: 'user-1',
        legUuid: 'CAcall1',
      });
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: true,
      });
    });

    test('brings the other party back and records that too', async () => {
      const { flow, events, twilio, telephony } = await answeredCall();
      await flow.holdCall(agent, true);

      await expect(flow.holdCall(agent, false)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: false,
      });

      expect(twilio.holds()).toEqual([true, false]);
      expect(twilio.participantUpdates.at(-1)?.params).toEqual({
        hold: false,
        holdUrl: undefined,
        holdMethod: undefined,
      });
      expect(events.callResumed).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        userId: 'user-1',
        legUuid: 'CAcall1',
      });
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: false,
      });
    });

    test('a second press asks Twilio again but is recorded once', async () => {
      const { flow, events, twilio } = await answeredCall();

      await flow.holdCall(agent, true);
      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: true,
      });

      expect(twilio.holds()).toEqual([true, true]);
      expect(events.callHeld).toHaveBeenCalledTimes(1);
    });

    test('two presses at the same moment both succeed and leave the call held', async () => {
      const { flow, twilio, telephony } = await answeredCall();

      const results = await Promise.all([
        flow.holdCall(agent, true),
        flow.holdCall(agent, true),
      ]);

      expect(results).toEqual([
        { ok: true, conversationUuid: 'CAcall1', held: true },
        { ok: true, conversationUuid: 'CAcall1', held: true },
      ]);
      expect(twilio.holds()).toEqual([true, true]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: true,
      });
    });

    test('resuming a call that is not held changes nothing', async () => {
      const { flow, events } = await answeredCall();

      await expect(flow.holdCall(agent, false)).resolves.toMatchObject({
        ok: true,
        held: false,
      });

      expect(events.callResumed).not.toHaveBeenCalled();
    });

    test('holds the number that was dialed on an outbound call', async () => {
      const { flow, events, twilio } = await answeredOutboundCall();

      await expect(
        flow.holdCall({ userId: 'user-1', legUuid: 'CAagent1' }, true),
      ).resolves.toMatchObject({ ok: true, held: true });

      expect(twilio.participantUpdates).toEqual([
        expect.objectContaining({ legUuid: 'CAleg1' }),
      ]);
      expect(events.callHeld).toHaveBeenCalledWith({
        conversationUuid: 'CAagent1',
        userId: 'user-1',
        legUuid: 'CAleg1',
      });
    });

    test('says so when Twilio refuses, and records nothing', async () => {
      const { flow, events, twilio, telephony } = await answeredCall();
      twilio.failHoldWith(new Error('Twilio is unavailable'));

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(events.callHeld).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.held).toBeUndefined();
    });

    test('answers what Twilio did even when it cannot be recorded', async () => {
      const { flow, events, twilio, telephony, failNextCallStateWrite } =
        await answeredCall();
      failNextCallStateWrite(new Error('Redis is unavailable'));

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: true,
      });
      expect(twilio.holds()).toEqual([true]);
      // Neither the flag nor the timeline's entry: they are one write.
      expect(events.callHeld).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.held).toBeUndefined();
    });

    test('says the call is gone when the other party already left the conference', async () => {
      const { flow, twilio } = await answeredCall();
      twilio.failHoldWith(
        Object.assign(new Error('Participant not found'), { status: 404 }),
      );

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'call-gone',
      });
    });

    test.each([
      [
        'a leg nobody knows',
        { userId: 'user-1', legUuid: 'CAunknown' },
        'leg-not-found',
      ],
      [
        'somebody who is not on the call',
        { userId: 'user-2', legUuid: 'CAleg1' },
        'not-on-call',
      ],
      [
        'the caller leg',
        { userId: 'user-1', legUuid: 'CAcall1' },
        'not-on-call',
      ],
    ] as const)('refuses %s', async (_name, request, refusal) => {
      const { flow, twilio } = await answeredCall();

      await expect(flow.holdCall(request, true)).resolves.toEqual({
        ok: false,
        refusal,
      });
      expect(twilio.holds()).toEqual([]);
    });

    test('refuses while the number dialed has not answered yet', async () => {
      const { flow, twilio } = buildFlow();
      await dialOut(flow);
      await settle();

      await expect(
        flow.holdCall({ userId: 'user-1', legUuid: 'CAagent1' }, true),
      ).resolves.toEqual({ ok: false, refusal: 'not-connected' });
      expect(twilio.holds()).toEqual([]);
    });

    test('a held call ends as any other when the held party hangs up', async () => {
      const talk = holdTheClock();
      const { flow, events, twilio, telephony } = await answeredCall();
      await flow.holdCall(agent, true);
      talk(40);

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
        duration: 48,
      });

      expect(twilio.hangups()).toEqual(['CAleg1']);
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed', duration: 40 }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('a held call ends as any other when the agent hangs up', async () => {
      const { flow, events, twilio } = await answeredCall();
      await flow.holdCall(agent, true);

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });

      expect(twilio.hangups()).toEqual(['CAcall1']);
      expect(events.callEnded).toHaveBeenCalledTimes(1);
    });
  });

  describe('transferring a call', () => {
    const teammate = { userId: 'user-2', legUuid: 'CAleg2' };

    test('holds the other party and rings the teammate by the offer, which shows the caller and who is transferring', async () => {
      holdTheClock();
      const { events, realtime, twilio, telephony } = await transferringCall();

      expect(realtime.offerCall).toHaveBeenLastCalledWith(['user-2'], {
        conversationUuid: 'CAcall1',
        from: caller,
        to: businessNumber,
        callerId: caller,
        routingType: 'DEPARTMENT',
        departmentId: 'dept-1',
        departmentName: 'Support',
        transferredBy: { userId: 'user-1' },
        metadata: { provider: 'twilio' },
      });
      expect(twilio.holds()).toEqual([true]);
      expect(events.callHeld).toHaveBeenCalledTimes(1);
      // No call is placed to ring a softphone: the offer is the ring.
      expect(twilio.created).toEqual([]);
      expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: true,
        activeAgentUserId: 'user-1',
        pendingTransferToUserId: 'user-2',
        transferInitiatedBy: 'user-1',
        transferOriginLegUuid: 'CAleg1',
        agentLegs: { CAleg1: 'user-1' },
        pendingAgentLegUuids: [],
        // As long as the line rings its members.
        rings: { 'user-2': { until: '2026-03-20T10:00:20.000Z' } },
      });
    });

    test('hands the call over when the teammate answers, and tells the agent before releasing them', async () => {
      const context = await transferringCall();
      const { flow, events, realtime, twilio, telephony } = context;
      let hangupsWhenTold: string[] | undefined;
      realtime.notifyTransferOutcome.mockImplementation(async () => {
        hangupsWhenTold = [...twilio.hangups()];
      });

      const { legUuid, twiml } = await picksUp(context, 'user-2');
      expect(legUuid).toBe('CAleg2');
      expect(twiml).toContain('<Conference');
      await joins(context, 'user-2', legUuid);

      expect(twilio.holds()).toEqual([true, false]);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(['user-1'], {
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
        status: 'completed',
      });
      expect(hangupsWhenTold).toEqual([]);
      expect(twilio.hangups()).toEqual(['CAleg1']);
      expect(events.callResumed).toHaveBeenCalledTimes(1);
      expect(events.callTransferred).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        fromUserId: 'user-1',
        toUserId: 'user-2',
        agentLegUuid: 'CAleg2',
      });

      // The released leg ends a moment later; the call is not its to end.
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });

      expect(events.callEnded).not.toHaveBeenCalled();
      await expect(telephony.getLegMetadata('CAleg1')).resolves.toBeNull();
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        held: false,
        activeAgentUserId: 'user-2',
        agentLegUuid: 'CAleg2',
        agentLegs: { CAleg2: 'user-2' },
        pendingAgentLegUuids: [],
      });
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.transferInitiatedBy).toBeUndefined();
      expect(state?.rings).toBeUndefined();
      expect(state?.answering).toBeUndefined();
    });

    test('the call is the teammate’s to control afterwards, not the agent’s', async () => {
      const context = await transferringCall();
      const { flow } = context;
      await answers(context, 'user-2');

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'not-on-call',
      });
      await expect(flow.holdCall(teammate, true)).resolves.toMatchObject({
        ok: true,
        held: true,
      });
      // The agent's leg is on its way out but still up, so the call goes back
      // to them only once Twilio reports it gone.
      await expect(flow.transferCall(teammate, 'user-1')).resolves.toEqual({
        ok: false,
        refusal: 'target-on-call',
      });
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });
      await expect(flow.transferCall(teammate, 'user-1')).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-1',
      });
    });

    test('completes once although Twilio reports the join twice', async () => {
      const context = await transferringCall();
      const { events, realtime, twilio } = context;

      const legUuid = await answers(context, 'user-2');
      await joins(context, 'user-2', legUuid);

      expect(events.callTransferred).toHaveBeenCalledTimes(1);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledTimes(1);
      expect(twilio.hangups()).toEqual(['CAleg1']);
    });

    test('a decline withdraws the ring, brings the other party back to the agent and tells both why', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await transferringCall();
      realtime.withdrawOffer.mockClear();

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      expect(twilio.holds()).toEqual([true, false]);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
        ['user-1', 'user-2'],
        {
          conversationUuid: 'CAcall1',
          targetUserId: 'user-2',
          status: 'failed',
          reason: 'declined',
        },
      );
      expect(events.callResumed).toHaveBeenCalledTimes(1);
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(events.callTransferred).not.toHaveBeenCalled();
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        held: false,
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
        agentLegs: { CAleg1: 'user-1' },
      });
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.rings).toBeUndefined();
    });

    test('a ring that runs out fails the transfer as no-answer, once, and withdraws the offer', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await transferringCall();
      realtime.withdrawOffer.mockClear();

      await ringsRunOut(flow);
      await flow.endRingsDue();

      expect(twilio.holds()).toEqual([true, false]);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ status: 'failed', reason: 'no-answer' }),
      );
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ held: false, agentLegUuid: 'CAleg1' });
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.rings).toBeUndefined();
    });

    test('a ring with time left is not ended by the check', async () => {
      const { flow, realtime, telephony } = await transferringCall();

      await flow.endRingsDue();

      expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        pendingTransferToUserId: 'user-2',
        rings: { 'user-2': expect.anything() },
      });
    });

    test.each([
      ['no-answer', 'no-answer'],
      ['busy', 'declined'],
      ['failed', 'unavailable'],
    ] as const)(
      'the call the teammate’s softphone placed to answer ending with %s before it joined fails the transfer as %s',
      async (status, reason) => {
        const context = await transferringCall();
        const { flow, events, realtime, twilio, telephony } = context;
        const { legUuid } = await picksUp(context, 'user-2');

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid,
          status,
        });
        // Twilio reporting the same leg again changes nothing.
        await flow.handleConferenceEvent({
          conversationUuid: 'CAcall1',
          event: 'participant-leave',
          legUuid,
          participantLabel: 'agent|user-2|nonce',
        });

        expect(twilio.holds()).toEqual([true, false]);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1', 'user-2'],
          expect.objectContaining({ status: 'failed', reason }),
        );
        expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
          ['user-2'],
          'CAcall1',
        );
        expect(events.callEnded).not.toHaveBeenCalled();
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({ held: false, agentLegUuid: 'CAleg1' });
        expect(state?.pendingTransferToUserId).toBeUndefined();
        expect(state?.rings).toBeUndefined();
        expect(state?.answering).toBeUndefined();
      },
    );

    test('a softphone that connects while the transfer rings is told of it, until the ring ends', async () => {
      const context = await transferringCall();
      const { flow, realtime } = context;
      const offered = realtime.offerCall.mock.lastCall?.[1];

      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([offered]);
      // The agent handing it over is not rung by it.
      await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([]);

      await answers(context, 'user-2');
      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([]);
    });

    test('a transfer ring past its deadline is not read back, even before the check that ends it', async () => {
      const { flow } = await transferringCall();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_000);

      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([]);
    });

    test('refuses a teammate who is not online, without holding anybody', async () => {
      const { flow, events, realtime, twilio, telephony } =
        await answeredCall();

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'target-offline',
      });

      expect(twilio.holds()).toEqual([]);
      expect(twilio.created).toHaveLength(0);
      expect(events.callHeld).not.toHaveBeenCalled();
      expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.transferInitiatedBy).toBeUndefined();
      expect(state?.transferOriginLegUuid).toBeUndefined();
      expect(state?.rings).toBeUndefined();
    });

    test('the agent can cancel, which withdraws the ring, and a teammate who presses Answer too late is told it is gone', async () => {
      const { flow, events, realtime, twilio, telephony } =
        await transferringCall();
      realtime.withdrawOffer.mockClear();

      await expect(flow.cancelTransfer(agent)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      expect(twilio.holds()).toEqual([true, false]);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ status: 'failed', reason: 'cancelled' }),
      );

      await expect(flow.answerOffer('CAcall1', 'user-2')).resolves.toEqual({
        outcome: 'gone',
      });
      expect(events.callTransferred).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
        held: false,
      });
    });

    test('a cancel while the teammate’s Answer is under way hangs up the call their softphone placed, which never joins', async () => {
      const context = await transferringCall();
      const { flow, events, realtime, twilio, telephony } = context;
      const { legUuid } = await picksUp(context, 'user-2');

      await expect(flow.cancelTransfer(agent)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(twilio.hangups()).toEqual([legUuid]);
      await expect(telephony.getLegMetadata(legUuid)).resolves.toBeNull();
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );

      // Its join, had it been on its way, takes nothing over.
      await joins(context, 'user-2', legUuid);
      expect(events.callTransferred).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
        held: false,
      });
      expect(state?.answering).toBeUndefined();
      expect(state?.pendingAgentLegUuids).toEqual([]);
    });

    test('the teammate’s second window pressing Answer is told the first is answering', async () => {
      const context = await transferringCall();
      const { flow } = context;

      await expect(
        flow.answerOffer('CAcall1', 'user-2'),
      ).resolves.toMatchObject({ outcome: 'granted' });
      await expect(flow.answerOffer('CAcall1', 'user-2')).resolves.toEqual({
        outcome: 'being-answered',
        answeringUserId: 'user-2',
      });
    });

    test('a cancel has nothing to act on once the transfer is settled', async () => {
      const { flow, realtime } = await transferringCall();
      await flow.declineOfferedCall('CAcall1', 'user-2');

      await expect(flow.cancelTransfer(agent)).resolves.toEqual({
        ok: false,
        refusal: 'no-transfer-pending',
      });
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledTimes(1);
    });

    test('only the agent who started it can cancel', async () => {
      const { flow, twilio, telephony } = await transferringCall();

      // Rung by the offer, the teammate has no leg on the call to ask from.
      await expect(flow.cancelTransfer(teammate)).resolves.toEqual({
        ok: false,
        refusal: 'leg-not-found',
      });
      expect(twilio.hangups()).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        pendingTransferToUserId: 'user-2',
        rings: { 'user-2': expect.anything() },
      });
    });

    test('refuses a second transfer, and a hold, while one is ringing', async () => {
      const { flow, online, realtime, twilio } = await transferringCall();
      online.add('user-3');

      await expect(flow.transferCall(agent, 'user-3')).resolves.toEqual({
        ok: false,
        refusal: 'transfer-pending',
      });
      await expect(flow.holdCall(agent, false)).resolves.toEqual({
        ok: false,
        refusal: 'transfer-pending',
      });
      expect(realtime.offerCall).not.toHaveBeenCalledWith(
        ['user-3'],
        expect.anything(),
      );
      expect(twilio.holds()).toEqual([true]);
    });

    test('refuses a transfer to yourself and from somebody else', async () => {
      const context = buildFlow();
      const { flow, twilio } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await answers(context, 'user-1');

      await expect(flow.transferCall(agent, 'user-1')).resolves.toEqual({
        ok: false,
        refusal: 'transfer-to-self',
      });
      // user-2 was rung and lost: nothing of theirs is on the call.
      await expect(flow.transferCall(teammate, 'user-3')).resolves.toEqual({
        ok: false,
        refusal: 'leg-not-found',
      });
      expect(twilio.holds()).toEqual([]);
    });

    test('a teammate whose softphone was still joining when the call was answered can be handed it', async () => {
      const advance = holdTheClock();
      const context = buildFlow();
      const { flow, telephony, twilio, realtime, events } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      // user-1 pressed Answer first and is slow; user-2 presses when the call
      // is no longer kept for them, and user-1's call, CAleg1, joins first.
      const first = await picksUp(context, 'user-1');
      advance(7);
      const second = await picksUp(context, 'user-2');
      await joins(context, 'user-1', first.legUuid);
      expect(twilio.hangups()).toEqual([second.legUuid]);

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      expect(twilio.holds()).toEqual([true]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        pendingTransferToUserId: 'user-2',
        agentLegs: { CAleg1: 'user-1' },
        pendingAgentLegUuids: [],
        rings: { 'user-2': expect.anything() },
      });

      // Twilio reporting the call that lost gone is not the transfer's ring
      // ending.
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: second.legUuid,
        status: 'completed',
        participantLabel: 'agent|user-2|nonce',
      });

      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        pendingTransferToUserId: 'user-2',
        held: true,
      });
      expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
      expect(twilio.holds()).toEqual([true]);

      await answers(context, 'user-2');
      expect(events.callTransferred).toHaveBeenCalledOnce();
    });

    test('refuses a call that is not connected', async () => {
      const { flow } = buildFlow();
      await dialOut(flow);
      await settle();

      await expect(
        flow.transferCall({ userId: 'user-1', legUuid: 'CAagent1' }, 'user-2'),
      ).resolves.toEqual({ ok: false, refusal: 'not-connected' });
    });

    test('takes the transfer back when the teammate cannot be offered the call', async () => {
      const { flow, online, realtime, twilio, telephony } =
        await answeredCall();
      online.add('user-2');
      realtime.offerCall.mockRejectedValueOnce(
        new Error('Redis is unavailable'),
      );

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(twilio.created).toHaveLength(0);
      expect(twilio.holds()).not.toContain(true);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.rings).toBeUndefined();
      // The call is the agent's to control again.
      await expect(flow.transferCall(agent, 'user-2')).resolves.toMatchObject({
        ok: true,
      });
    });

    test('withdraws the ring when the other party cannot be held', async () => {
      const { flow, online, realtime, twilio, telephony, claimsOf } =
        await answeredCall();
      online.add('user-2');
      twilio.failHoldWith(new Error('Twilio is unavailable'));

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(twilio.created).toHaveLength(0);
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.rings).toBeUndefined();
    });

    test('withdraws the ring when Twilio answers that the other party is not held', async () => {
      const { flow, online, realtime, twilio, telephony } =
        await answeredCall();
      online.add('user-2');
      twilio.answerHoldsWith(false);

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(twilio.created).toHaveLength(0);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ status: 'failed', reason: 'unavailable' }),
      );
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(Boolean(state?.held)).toBe(false);
    });

    test('a decline that arrives while the other party is being held leaves nobody on hold', async () => {
      const { flow, online, realtime, twilio, telephony } =
        await answeredCall();
      online.add('user-2');
      twilio.whileHolding(async () => {
        twilio.whileHolding(async () => undefined);
        await flow.declineOfferedCall('CAcall1', 'user-2');
      });

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'no-transfer-pending',
      });

      expect(twilio.created).toHaveLength(0);
      expect(twilio.holds().at(-1)).toBe(false);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledTimes(1);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ held: false, agentLegUuid: 'CAleg1' });
      expect(state?.pendingTransferToUserId).toBeUndefined();
    });

    test('a decline that comes straight back from the offer, before the hold, leaves nobody on hold', async () => {
      const { flow, online, realtime, twilio, telephony } =
        await answeredCall();
      online.add('user-2');
      const offer = realtime.offerCall.getMockImplementation();
      realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
        if (!offer) throw new Error('no offer');
        const offered = await offer(userIds, call);
        await flow.declineOfferedCall('CAcall1', 'user-2');
        return offered;
      });

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'no-transfer-pending',
      });

      expect(twilio.holds().at(-1)).toBe(false);
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledTimes(1);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ held: false, agentLegUuid: 'CAleg1' });
      expect(state?.pendingTransferToUserId).toBeUndefined();
    });

    test('a teammate who answers before the hold has landed keeps the call, and the other party is not left on hold', async () => {
      const context = await answeredCall();
      const { flow, online, events, twilio, telephony } = context;
      online.add('user-2');
      // The answer overtakes the hold the transfer asked for.
      twilio.whileHolding(async () => {
        twilio.whileHolding(async () => undefined);
        await answers(context, 'user-2');
      });

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });

      expect(events.callTransferred).toHaveBeenCalledTimes(1);
      expect(twilio.hangups()).toEqual(['CAleg1']);
      expect(twilio.holds().at(-1)).toBe(false);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-2',
        agentLegUuid: 'CAleg2',
        held: false,
      });
    });

    test('keeps going when the agent hangs up while it rings, and hands over on answer', async () => {
      const context = await transferringCall();
      const { flow, events, realtime, twilio, telephony } = context;

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });

      expect(events.callEnded).not.toHaveBeenCalled();
      expect(twilio.hangups()).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        pendingTransferToUserId: 'user-2',
        held: true,
      });

      await answers(context, 'user-2');

      expect(twilio.holds()).toEqual([true, false]);
      expect(events.callTransferred).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        fromUserId: 'user-1',
        toUserId: 'user-2',
        agentLegUuid: 'CAleg2',
      });
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
        ['user-1'],
        expect.objectContaining({ status: 'completed' }),
      );
      expect(events.callEnded).not.toHaveBeenCalled();
    });

    test('sends the caller to voicemail when the agent left and the teammate does not answer', async () => {
      const { flow, events, realtime, twilio, telephony } =
        await transferringCall();
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });

      await ringsRunOut(flow);

      expect(twilio.redirects()).toEqual([
        expect.objectContaining({
          legUuid: 'CAcall1',
          params: { twiml: expect.stringContaining('<Record') },
        }),
      ]);
      expect(twilio.hangups()).toEqual([]);
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ status: 'failed', reason: 'no-answer' }),
      );
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        voicemail: true,
        held: false,
        callerLegUuid: 'CAcall1',
      });
    });

    test('a call that was talked on is not reported missed when it ends up in voicemail', async () => {
      const { flow, events } = await transferringCall();
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });

      await ringsRunOut(flow);

      expect(events.callMissed).not.toHaveBeenCalled();
      // The hold the transfer began ends with the caller leaving for voicemail.
      expect(events.callHeld).toHaveBeenCalledOnce();
      expect(events.callResumed).toHaveBeenCalledExactlyOnceWith({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
      });
    });

    test('ends the call when the caller hangs up while it rings, and withdraws the ring', async () => {
      const talk = holdTheClock();
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await transferringCall();
      talk(75);

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
        duration: 83,
      });

      expect(twilio.hangups()).toEqual(['CAleg1']);
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
      expect(claimsOf('user-2')).toEqual([]);
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed', duration: 75 }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('the caller hanging up while the teammate’s Answer is under way hangs up the call their softphone placed', async () => {
      const context = await transferringCall();
      const { flow, twilio, telephony } = context;
      const { legUuid } = await picksUp(context, 'user-2');

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
      });

      expect(twilio.hangups().sort()).toEqual(['CAleg1', legUuid].sort());
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    describe('of an outbound call', () => {
      const dialer = { userId: 'user-1', legUuid: 'CAagent1' };

      async function transferringOutboundCall() {
        const context = await answeredOutboundCall();
        await expect(
          context.flow.transferCall(dialer, 'user-2'),
        ).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAagent1',
          targetUserId: 'user-2',
        });
        return context;
      }

      test('shows the teammate the number that was dialed, and holds it', async () => {
        const { realtime, twilio } = await transferringOutboundCall();

        expect(realtime.offerCall).toHaveBeenLastCalledWith(
          ['user-2'],
          expect.objectContaining({
            conversationUuid: 'CAagent1',
            from: customer,
            callerId: customer,
            transferredBy: { userId: 'user-1' },
          }),
        );
        expect(twilio.participantUpdates).toEqual([
          expect.objectContaining({
            legUuid: 'CAleg1',
            params: expect.objectContaining({ hold: true }),
          }),
        ]);
        // The number that was dialed is the only call Twilio placed.
        expect(twilio.created).toEqual([
          expect.objectContaining({ to: customer }),
        ]);
      });

      test('hands the call over when the teammate answers', async () => {
        const context = await transferringOutboundCall();
        const { events, realtime, twilio, telephony } = context;

        await answers(context, 'user-2', 'CAagent1');

        expect(twilio.holds()).toEqual([true, false]);
        expect(twilio.hangups()).toEqual(['CAagent1']);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
          ['user-1'],
          expect.objectContaining({ status: 'completed' }),
        );
        expect(events.callTransferred).toHaveBeenCalledWith({
          conversationUuid: 'CAagent1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          agentLegUuid: 'CAleg2',
        });
        await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject(
          {
            activeAgentUserId: 'user-2',
            agentLegUuid: 'CAleg2',
            externalLegUuid: 'CAleg1',
          },
        );
      });

      test('the dialer’s other window cannot take the call back by answering the transfer’s offer', async () => {
        const context = await transferringOutboundCall();
        const { flow } = context;

        await expect(flow.answerOffer('CAagent1', 'user-1')).resolves.toEqual({
          outcome: 'gone',
        });
      });

      test('ends the call when the agent left and the teammate does not answer', async () => {
        const { flow, events, twilio, telephony } =
          await transferringOutboundCall();
        await flow.handleCallStatus({
          conversationUuid: 'CAagent1',
          legUuid: 'CAagent1',
          status: 'completed',
        });
        expect(events.callEnded).not.toHaveBeenCalled();

        await ringsRunOut(flow);

        expect(twilio.redirects()).toEqual([]);
        expect(twilio.hangups()).toEqual(['CAleg1']);

        await flow.handleCallStatus({
          conversationUuid: 'CAagent1',
          legUuid: 'CAleg1',
          status: 'completed',
          duration: 50,
        });

        expect(events.callEnded).toHaveBeenCalledWith(
          expect.objectContaining({ conversationUuid: 'CAagent1' }),
        );
        await expect(telephony.getCallState('CAagent1')).resolves.toBeNull();
      });
    });
  });

  describe('asking a teammate first', () => {
    const teammate = { userId: 'user-2', legUuid: 'CAleg2' };
    const callerParty = {
      role: 'customer',
      phoneNumber: caller,
      status: 'on-call',
    } as const;
    const host = (userId: string) =>
      ({ role: 'host', userId, status: 'on-call' }) as const;

    /**
     * The answered call, with user-1 asking user-2 first, rung by the offer;
     * user-2's softphone will answer on CAleg2.
     */
    async function askingCall() {
      const context = await answeredCall();
      context.online.add('user-2');
      await expect(
        context.flow.transferCall(agent, 'user-2', true),
      ).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        targetUserId: 'user-2',
      });
      return context;
    }

    /** The ask, answered: user-1 and user-2 talk while the caller waits. */
    async function talkingCall() {
      const context = await askingCall();
      await answers(context, 'user-2');
      return context;
    }

    /** The roster the call would be read back as now. */
    async function versionOf(
      telephony: Awaited<ReturnType<typeof answeredCall>>['telephony'],
    ) {
      return (await telephony.getCallState('CAcall1'))?.version;
    }

    describe('asking', () => {
      test('holds the caller and rings the teammate by the offer, which says it is an ask, from the caller', async () => {
        const context = await answeredCall();
        context.online.add('user-2');

        await context.flow.transferCall(agent, 'user-2', true);

        expect(context.twilio.holds()).toEqual([true]);
        expect(context.twilio.created).toEqual([]);
        expect(context.realtime.offerCall).toHaveBeenLastCalledWith(
          ['user-2'],
          expect.objectContaining({
            conversationUuid: 'CAcall1',
            from: caller,
            callerId: caller,
            transferredBy: { userId: 'user-1', askFirst: true },
          }),
        );
        await expect(
          context.telephony.getCallState('CAcall1'),
        ).resolves.toMatchObject({
          held: true,
          activeAgentUserId: 'user-1',
          agentLegUuid: 'CAleg1',
          pendingTransferToUserId: 'user-2',
          transferInitiatedBy: 'user-1',
          transferAsksFirst: true,
          agentLegs: { CAleg1: 'user-1' },
          pendingAgentLegUuids: [],
          rings: { 'user-2': expect.anything() },
        });
      });

      test('sends the agent the roster with the ask ringing, and nothing to the teammate', async () => {
        const { realtime, telephony } = await askingCall();

        expect(realtime.notifyCallParties).toHaveBeenCalledExactlyOnceWith(
          ['user-1'],
          {
            conversationUuid: 'CAcall1',
            revision: await versionOf(telephony),
            parties: [callerParty, host('user-1')],
            reason: undefined,
            held: true,
            ask: { askedBy: 'user-1', userId: 'user-2', status: 'ringing' },
          },
        );
        expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
      });

      test('a softphone that connects while the ask rings is told it is an ask', async () => {
        const { flow } = await askingCall();

        await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([
          expect.objectContaining({
            conversationUuid: 'CAcall1',
            transferredBy: { userId: 'user-1', askFirst: true },
          }),
        ]);
      });

      test('a blind transfer is still shown as one, and sends no roster', async () => {
        const { realtime } = await transferringCall();

        expect(realtime.offerCall).toHaveBeenLastCalledWith(
          ['user-2'],
          expect.objectContaining({ transferredBy: { userId: 'user-1' } }),
        );
        expect(realtime.notifyCallParties).not.toHaveBeenCalled();
      });

      test('is refused as a blind transfer is, without holding anybody', async () => {
        const { flow, twilio, realtime } = await answeredCall();

        await expect(flow.transferCall(agent, 'user-2', true)).resolves.toEqual(
          { ok: false, refusal: 'target-offline' },
        );
        await expect(flow.transferCall(agent, 'user-1', true)).resolves.toEqual(
          { ok: false, refusal: 'transfer-to-self' },
        );
        await expect(
          flow.transferCall(
            { userId: 'user-3', legUuid: 'CAleg1' },
            'user-2',
            true,
          ),
        ).resolves.toEqual({ ok: false, refusal: 'not-on-call' });

        expect(twilio.holds()).toEqual([]);
        expect(realtime.notifyCallParties).not.toHaveBeenCalled();
      });

      test('a call already on hold stays on hold while the ask goes on', async () => {
        const { flow, online, twilio, telephony } = await answeredCall();
        online.add('user-2');
        await flow.holdCall(agent, true);

        await flow.transferCall(agent, 'user-2', true);
        await answers({ flow, twilio }, 'user-2');

        expect(twilio.holds()).toEqual([true, true]);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          held: true,
        });
      });

      test.each([
        ['while the teammate rings', askingCall],
        ['while the two talk', talkingCall],
      ])(
        'refuses a hold, a resume, another transfer and an add %s',
        async (_while, start) => {
          const { flow, online, twilio } = await start();
          online.add('user-3');

          for (const hold of [true, false]) {
            await expect(flow.holdCall(agent, hold)).resolves.toEqual({
              ok: false,
              refusal: 'transfer-pending',
            });
          }
          for (const askFirst of [true, false]) {
            await expect(
              flow.transferCall(agent, 'user-3', askFirst),
            ).resolves.toEqual({ ok: false, refusal: 'transfer-pending' });
          }
          await expect(
            flow.addParty(agent, { kind: 'teammate', userId: 'user-3' }),
          ).resolves.toEqual({ ok: false, refusal: 'transfer-pending' });

          expect(twilio.holds()).toEqual([true]);
          expect(twilio.created).toHaveLength(0);
        },
      );
    });

    describe('the teammate answers', () => {
      test('they talk to the agent while the caller waits, and the call stays the agent’s', async () => {
        const { events, realtime, twilio, telephony } = await talkingCall();

        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
        expect(twilio.hangups()).toEqual([]);
        expect(twilio.holds()).toEqual([true]);
        expect(events.callParticipantStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            legUuid: 'CAleg2',
            participantId: 'user-2',
            status: 'answered',
          }),
        );
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          held: true,
          activeAgentUserId: 'user-1',
          agentLegUuid: 'CAleg1',
          pendingTransferToUserId: 'user-2',
          agentLegs: { CAleg1: 'user-1', CAleg2: 'user-2' },
          pendingAgentLegUuids: [],
        });
      });

      test('both are sent the roster with the ask on the call', async () => {
        const { realtime, telephony } = await talkingCall();

        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-1', 'user-2'],
          {
            conversationUuid: 'CAcall1',
            revision: await versionOf(telephony),
            parties: [callerParty, host('user-1')],
            reason: undefined,
            held: true,
            ask: { askedBy: 'user-1', userId: 'user-2', status: 'on-call' },
          },
        );
      });

      test('a join reported twice is told once', async () => {
        const { flow, realtime } = await talkingCall();

        await joins({ flow }, 'user-2', 'CAleg2');

        expect(realtime.notifyCallParties).toHaveBeenCalledTimes(2);
      });

      test('a teammate who answers before the hold has landed is talking, not ringing', async () => {
        const { flow, online, events, twilio, telephony, realtime } =
          await answeredCall();
        online.add('user-2');
        twilio.whileHolding(async () => {
          twilio.whileHolding(async () => undefined);
          await answers({ flow, twilio }, 'user-2');
        });

        await expect(flow.transferCall(agent, 'user-2', true)).resolves.toEqual(
          { ok: true, conversationUuid: 'CAcall1', targetUserId: 'user-2' },
        );

        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(twilio.hangups()).toEqual([]);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          agentLegUuid: 'CAleg1',
          agentLegs: { CAleg1: 'user-1', CAleg2: 'user-2' },
          pendingAgentLegUuids: [],
        });
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-1', 'user-2'],
          expect.objectContaining({
            ask: { askedBy: 'user-1', userId: 'user-2', status: 'on-call' },
          }),
        );
        await expect(flow.completeAskedTransfer(agent)).resolves.toMatchObject({
          ok: true,
        });
      });

      test('the teammate is busy from the ring until their leg is gone', async () => {
        const { flow, twilio, claimsOf } = await askingCall();
        expect(claimsOf('user-2')).toEqual(['CAcall1']);

        await answers({ flow, twilio }, 'user-2');
        expect(claimsOf('user-2')).toEqual(['CAcall1']);

        await flow.cancelTransfer(agent);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg2',
          status: 'completed',
        });
        expect(claimsOf('user-2')).toEqual([]);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('the teammate controls nothing of the call yet', async () => {
        const { flow } = await talkingCall();

        await expect(flow.holdCall(teammate, false)).resolves.toEqual({
          ok: false,
          refusal: 'not-on-call',
        });
        await expect(flow.completeAskedTransfer(teammate)).resolves.toEqual({
          ok: false,
          refusal: 'not-on-call',
        });
        await expect(flow.cancelTransfer(teammate)).resolves.toEqual({
          ok: false,
          refusal: 'not-on-call',
        });
      });
    });

    describe('completing', () => {
      test('hands the call over in one write that reports the transfer', async () => {
        const { flow, events, callStateWrites } = await talkingCall();

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAcall1',
          targetUserId: 'user-2',
        });

        expect(writesCarrying(callStateWrites(), 'call:transferred')).toEqual([
          { action: 'write', channels: ['call:transferred'], answer: 1 },
        ]);
        expect(events.callTransferred).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          agentLegUuid: 'CAleg2',
        });
      });

      test('resumes the caller, tells the agent, sends the teammate the roster, and only then releases the agent', async () => {
        const { flow, events, realtime, twilio, telephony } =
          await talkingCall();
        const seen: string[] = [];
        realtime.notifyTransferOutcome.mockImplementation(async () => {
          seen.push(`told after holds ${twilio.holds().join()}`);
          seen.push(`hangups when told: ${twilio.hangups().length}`);
        });
        realtime.notifyCallParties.mockImplementation(async () => {
          seen.push(`roster, hangups: ${twilio.hangups().length}`);
        });

        await flow.completeAskedTransfer(agent);

        expect(seen).toEqual([
          'told after holds true,false',
          'hangups when told: 0',
          'roster, hangups: 0',
        ]);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1'],
          {
            conversationUuid: 'CAcall1',
            targetUserId: 'user-2',
            status: 'completed',
          },
        );
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-2'],
          {
            conversationUuid: 'CAcall1',
            revision: await versionOf(telephony),
            parties: [callerParty, host('user-2')],
            reason: undefined,
          },
        );
        expect(twilio.hangups()).toEqual(['CAleg1']);
        expect(events.callResumed).toHaveBeenCalledOnce();
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({
          held: false,
          activeAgentUserId: 'user-2',
          agentLegUuid: 'CAleg2',
        });
        expect(state?.pendingTransferToUserId).toBeUndefined();
        expect(state?.transferAsksFirst).toBeUndefined();

        // The released leg ends a moment later; the call is not its to end.
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });
        expect(events.callEnded).not.toHaveBeenCalled();
        await expect(flow.holdCall(teammate, true)).resolves.toMatchObject({
          ok: true,
          held: true,
        });
      });

      test('a resume Twilio refuses leaves the call on hold, and the teammate’s own resume brings the caller back', async () => {
        const { flow, realtime, twilio, telephony } = await talkingCall();
        twilio.failHoldWith(new Error('Twilio is unavailable'));

        await expect(flow.completeAskedTransfer(agent)).resolves.toMatchObject({
          ok: true,
        });

        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-2'],
          expect.objectContaining({
            parties: [callerParty, host('user-2')],
            held: true,
          }),
        );
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          held: true,
          activeAgentUserId: 'user-2',
        });
        expect(twilio.hangups()).toEqual(['CAleg1']);

        twilio.failHoldWith(undefined);
        await expect(flow.holdCall(teammate, false)).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAcall1',
          held: false,
        });
      });

      test('is refused while the teammate rings, and changes nothing', async () => {
        const { flow, twilio, telephony, events } = await askingCall();
        const before = await telephony.getCallState('CAcall1');

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: false,
          refusal: 'transfer-ringing',
        });

        expect(twilio.hangups()).toEqual([]);
        expect(events.callTransferred).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toEqual(
          before,
        );
      });

      test('is refused for a blind transfer, which completes on its own', async () => {
        const { flow } = await transferringCall();

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: false,
          refusal: 'transfer-ringing',
        });
      });

      test('is refused when nothing is being transferred', async () => {
        const { flow } = await answeredCall();

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: false,
          refusal: 'no-transfer-pending',
        });
      });

      test('is refused to anybody but the agent who asked', async () => {
        const { flow, events } = await talkingCall();

        for (const request of [
          teammate,
          { userId: 'user-3', legUuid: 'CAleg1' },
          { userId: 'user-1', legUuid: 'CAleg9' },
        ]) {
          await expect(
            flow.completeAskedTransfer(request),
          ).resolves.toMatchObject({ ok: false });
        }
        expect(events.callTransferred).not.toHaveBeenCalled();
      });
    });

    describe('the transfer is off', () => {
      test.each([
        ['while the teammate rings withdraws the ring', askingCall, []],
        ['while the two talk hangs the teammate up', talkingCall, ['CAleg2']],
      ])(
        'a cancel %s and gives the agent the caller back',
        async (_while, start, hungUp) => {
          const { flow, events, realtime, twilio, telephony } = await start();
          realtime.withdrawOffer.mockClear();

          await expect(flow.cancelTransfer(agent)).resolves.toEqual({
            ok: true,
            conversationUuid: 'CAcall1',
          });

          expect(twilio.hangups()).toEqual(hungUp);
          expect(realtime.withdrawOffer.mock.calls).toEqual(
            hungUp.length === 0 ? [[['user-2'], 'CAcall1']] : [],
          );
          expect(twilio.holds()).toEqual([true, false]);
          expect(
            realtime.notifyTransferOutcome,
          ).toHaveBeenCalledExactlyOnceWith(['user-1', 'user-2'], {
            conversationUuid: 'CAcall1',
            targetUserId: 'user-2',
            status: 'failed',
            reason: 'cancelled',
          });
          expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
            expect.arrayContaining(['user-1']),
            {
              conversationUuid: 'CAcall1',
              revision: await versionOf(telephony),
              parties: [callerParty, host('user-1')],
              reason: undefined,
            },
          );
          expect(events.callTransferred).not.toHaveBeenCalled();
          const state = await telephony.getCallState('CAcall1');
          expect(state).toMatchObject({
            held: false,
            activeAgentUserId: 'user-1',
            agentLegUuid: 'CAleg1',
          });
          expect(state?.pendingTransferToUserId).toBeUndefined();
          expect(state?.transferAsksFirst).toBeUndefined();
          expect(state?.rings).toBeUndefined();

          // A hung-up leg is reported gone, and nothing more happens.
          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid: 'CAleg2',
            status: 'completed',
          });
          expect(realtime.notifyTransferOutcome).toHaveBeenCalledOnce();
          expect(events.callEnded).not.toHaveBeenCalled();
          await expect(
            telephony.getCallState('CAcall1'),
          ).resolves.toMatchObject({ agentLegs: { CAleg1: 'user-1' } });
        },
      );

      test('the roster after a cancel while the two talked goes to the teammate too, so their view of the call ends', async () => {
        const { flow, realtime } = await talkingCall();

        await flow.cancelTransfer(agent);

        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-1', 'user-2'],
          expect.not.objectContaining({ ask: expect.anything() }),
        );
      });

      test('the teammate hanging up after talking takes only their own leg off and calls the transfer off as left', async () => {
        const { flow, events, realtime, twilio, telephony } =
          await talkingCall();

        await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
          'release-leg',
        );
        expect(twilio.hangups()).toEqual(['CAleg2']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: false,
          pendingTransferToUserId: 'user-2',
        });

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg2',
          status: 'completed',
        });

        expect(twilio.holds()).toEqual([true, false]);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1', 'user-2'],
          {
            conversationUuid: 'CAcall1',
            targetUserId: 'user-2',
            status: 'failed',
            reason: 'left',
          },
        );
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-1', 'user-2'],
          {
            conversationUuid: 'CAcall1',
            revision: await versionOf(telephony),
            parties: [callerParty, host('user-1')],
            reason: undefined,
          },
        );
        expect(events.callEnded).not.toHaveBeenCalled();
        expect(events.callTransferred).not.toHaveBeenCalled();
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({
          held: false,
          agentLegUuid: 'CAleg1',
          agentLegs: { CAleg1: 'user-1' },
        });
        expect(state?.pendingTransferToUserId).toBeUndefined();
      });

      test.each(['completed', 'failed', 'busy'])(
        'the teammate’s leg ending as %s after they answered calls the transfer off as left',
        async (status) => {
          const { flow, realtime, twilio } = await talkingCall();

          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid: 'CAleg2',
            status,
          });

          expect(twilio.holds()).toEqual([true, false]);
          expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
            ['user-1', 'user-2'],
            expect.objectContaining({ status: 'failed', reason: 'left' }),
          );
        },
      );

      test.each([
        ['the ring running out', null, 'no-answer'],
        ['the call placed to answer ending busy', 'busy', 'declined'],
        ['the call placed to answer failing', 'failed', 'unavailable'],
      ] as const)(
        '%s calls the ask off as %s, as for a blind transfer',
        async (_how, status, reason) => {
          const context = await askingCall();
          const { flow, realtime, twilio } = context;

          if (status === null) {
            await ringsRunOut(flow);
          } else {
            const { legUuid } = await picksUp(context, 'user-2');
            await flow.handleCallStatus({
              conversationUuid: 'CAcall1',
              legUuid,
              status,
            });
          }

          expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
            ['user-2'],
            'CAcall1',
          );
          expect(twilio.holds()).toEqual([true, false]);
          expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
            ['user-1', 'user-2'],
            expect.objectContaining({ status: 'failed', reason }),
          );
          expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
            ['user-1'],
            expect.not.objectContaining({ ask: expect.anything() }),
          );
        },
      );

      test('the teammate turning it down after talking is a decline', async () => {
        const { flow, realtime, twilio } = await talkingCall();

        await flow.declineOfferedCall('CAcall1', 'user-2');

        expect(twilio.hangups()).toEqual(['CAleg2']);
        expect(twilio.holds()).toEqual([true, false]);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1', 'user-2'],
          expect.objectContaining({ status: 'failed', reason: 'declined' }),
        );
      });

      test('a call already on hold comes back off hold, as a blind transfer’s does', async () => {
        const { flow, online, twilio, telephony } = await answeredCall();
        online.add('user-2');
        await flow.holdCall(agent, true);
        await flow.transferCall(agent, 'user-2', true);
        await answers({ flow, twilio }, 'user-2');

        await flow.cancelTransfer(agent);

        expect(twilio.holds()).toEqual([true, true, false]);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          held: false,
        });
      });
    });

    describe('the agent who asked leaves', () => {
      test('while the teammate rings, the caller waits, and the teammate who answers has the call outright', async () => {
        const { flow, events, realtime, twilio, telephony } =
          await askingCall();

        await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
          'release-leg',
        );
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });
        expect(events.callEnded).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          held: true,
          pendingTransferToUserId: 'user-2',
        });

        await answers({ flow, twilio }, 'user-2');

        expect(events.callTransferred).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          agentLegUuid: 'CAleg2',
        });
        expect(twilio.holds()).toEqual([true, false]);
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-2'],
          expect.objectContaining({ parties: [callerParty, host('user-2')] }),
        );
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          activeAgentUserId: 'user-2',
          agentLegUuid: 'CAleg2',
          held: false,
        });
      });

      test('while the teammate rings, a teammate who does not answer sends the caller to voicemail', async () => {
        const { flow, twilio } = await askingCall();
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });

        await ringsRunOut(flow);

        expect(twilio.redirects()).toEqual([
          expect.objectContaining({ legUuid: 'CAcall1' }),
        ]);
      });

      test('while the two talk, the transfer completes in the write that takes the agent off', async () => {
        const { flow, events, realtime, twilio, telephony, callStateWrites } =
          await talkingCall();

        await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
          'release-leg',
        );
        expect(twilio.hangups()).toEqual(['CAleg1']);
        expect(events.callTransferred).not.toHaveBeenCalled();

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });

        expect(writesCarrying(callStateWrites(), 'call:transferred')).toEqual([
          {
            action: 'write',
            channels: ['call:participant-status', 'call:transferred'],
            answer: 1,
          },
        ]);
        expect(events.callTransferred).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          agentLegUuid: 'CAleg2',
        });
        expect(twilio.holds()).toEqual([true, false]);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1'],
          expect.objectContaining({ status: 'completed' }),
        );
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-2'],
          {
            conversationUuid: 'CAcall1',
            revision: await versionOf(telephony),
            parties: [callerParty, host('user-2')],
            reason: undefined,
          },
        );
        expect(events.callEnded).not.toHaveBeenCalled();
        expect(twilio.hangups()).toEqual(['CAleg1']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          activeAgentUserId: 'user-2',
          agentLegUuid: 'CAleg2',
          agentLegs: { CAleg2: 'user-2' },
          held: false,
        });
      });
    });

    describe('the caller leaves', () => {
      test.each([
        ['while the teammate rings', askingCall, ['CAleg1']],
        ['while the two talk', talkingCall, ['CAleg1', 'CAleg2']],
      ])('the call ends for everybody %s', async (_while, start, hungUp) => {
        const { flow, events, realtime, twilio, telephony } = await start();

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
        });

        expect(twilio.hangups().sort()).toEqual(hungUp);
        expect(events.callEnded).toHaveBeenCalledOnce();
        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      });
    });

    describe('changes that land together', () => {
      test('a cancel that lands while the completion is decided wins, and the completion is refused', async () => {
        const { flow, events, twilio, beforeNextCallStateWrite } =
          await talkingCall();
        beforeNextCallStateWrite(async () => {
          await flow.cancelTransfer(agent);
        });

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: false,
          refusal: 'no-transfer-pending',
        });

        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(twilio.hangups()).toEqual(['CAleg2']);
      });

      test('a completion that lands while the cancel is decided wins, and the cancel is refused', async () => {
        const { flow, events, twilio, beforeNextCallStateWrite } =
          await talkingCall();
        beforeNextCallStateWrite(async () => {
          await flow.completeAskedTransfer(agent);
        });

        await expect(flow.cancelTransfer(agent)).resolves.toMatchObject({
          ok: false,
        });

        expect(events.callTransferred).toHaveBeenCalledOnce();
        expect(twilio.hangups()).toEqual(['CAleg1']);
      });

      test('the teammate leaving as the agent completes calls it off, and the completion is refused', async () => {
        const { flow, events, realtime, beforeNextCallStateWrite } =
          await talkingCall();
        beforeNextCallStateWrite(async () => {
          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid: 'CAleg2',
            status: 'completed',
          });
        });

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: false,
          refusal: 'no-transfer-pending',
        });

        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1', 'user-2'],
          expect.objectContaining({ reason: 'left' }),
        );
      });

      test('the teammate leaving just after the completion ends the call, which is theirs', async () => {
        const { flow, events, realtime } = await talkingCall();
        await flow.completeAskedTransfer(agent);

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg2',
          status: 'completed',
        });

        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1'],
          expect.objectContaining({ status: 'completed' }),
        );
        expect(events.callEnded).toHaveBeenCalledOnce();
      });

      test('the agent leaving as they complete hands over once', async () => {
        const { flow, events, beforeNextCallStateWrite } = await talkingCall();
        beforeNextCallStateWrite(async () => {
          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid: 'CAleg1',
            status: 'completed',
          });
        });

        await expect(flow.completeAskedTransfer(agent)).resolves.toMatchObject({
          ok: false,
        });

        expect(events.callTransferred).toHaveBeenCalledOnce();
        expect(events.callEnded).not.toHaveBeenCalled();
      });

      test('the agent’s leg ending just after the completion changes nothing more', async () => {
        const { flow, events, telephony } = await talkingCall();
        await flow.completeAskedTransfer(agent);

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });

        expect(events.callTransferred).toHaveBeenCalledOnce();
        expect(events.callEnded).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          activeAgentUserId: 'user-2',
        });
      });

      test('a teammate who answers as the agent cancels is released', async () => {
        const { flow, events, twilio, telephony, beforeNextCallStateWrite } =
          await askingCall();
        beforeNextCallStateWrite(async () => {
          await answers({ flow, twilio }, 'user-2');
        });

        await flow.cancelTransfer(agent);

        expect(twilio.hangups()).toEqual(['CAleg2']);
        expect(events.callTransferred).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          activeAgentUserId: 'user-1',
          held: false,
        });
      });

      test('a teammate whose Answer is under way when the agent cancels is hung up, and released when the join lands', async () => {
        const context = await askingCall();
        const { flow, events, twilio, telephony } = context;
        const { legUuid } = await picksUp(context, 'user-2');
        await flow.cancelTransfer(agent);
        expect(twilio.hangups()).toEqual([legUuid]);

        await joins(context, 'user-2', legUuid);

        expect(twilio.hangups()).toEqual([legUuid, legUuid]);
        expect(events.callTransferred).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          activeAgentUserId: 'user-1',
          agentLegUuid: 'CAleg1',
        });
      });

      test('a decline that lands while the completion is decided wins', async () => {
        const { flow, events, beforeNextCallStateWrite } = await talkingCall();
        beforeNextCallStateWrite(async () => {
          await flow.declineOfferedCall('CAcall1', 'user-2');
        });

        await expect(flow.completeAskedTransfer(agent)).resolves.toEqual({
          ok: false,
          refusal: 'no-transfer-pending',
        });
        expect(events.callTransferred).not.toHaveBeenCalled();
      });
    });

    describe('what the call leaves behind', () => {
      test('an ask that was called off changes neither the talk time nor who handled the call', async () => {
        const talk = holdTheClock();
        const { flow, events, online, twilio } = await answeredCall();
        online.add('user-2');
        talk(30);
        await expect(
          flow.transferCall(agent, 'user-2', true),
        ).resolves.toMatchObject({ ok: true });
        talk(10);
        await answers({ flow, twilio }, 'user-2');
        talk(20);
        await flow.cancelTransfer(agent);
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg2',
          status: 'completed',
        });
        talk(15);

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
          duration: 99,
        });

        expect(events.callStarted).toHaveBeenCalledOnce();
        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(events.callPartyAdded).not.toHaveBeenCalled();
        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            duration: 75,
            status: 'completed',
            agentLegUuid: 'CAleg1',
          }),
        );
      });
    });

    describe('of an outbound call', () => {
      const dialer = { userId: 'user-1', legUuid: 'CAagent1' };

      test('the number waits on hold while the two talk, and the teammate has it once it is handed over', async () => {
        const { flow, events, realtime, twilio, telephony } =
          await answeredOutboundCall();
        await expect(
          flow.transferCall(dialer, 'user-2', true),
        ).resolves.toMatchObject({ ok: true });
        expect(realtime.offerCall).toHaveBeenLastCalledWith(
          ['user-2'],
          expect.objectContaining({
            from: customer,
            transferredBy: { userId: 'user-1', askFirst: true },
          }),
        );

        await answers({ flow, twilio }, 'user-2', 'CAagent1');
        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-1', 'user-2'],
          expect.objectContaining({
            conversationUuid: 'CAagent1',
            parties: [
              { role: 'customer', phoneNumber: customer, status: 'on-call' },
              host('user-1'),
            ],
            held: true,
            ask: { askedBy: 'user-1', userId: 'user-2', status: 'on-call' },
          }),
        );

        await expect(flow.completeAskedTransfer(dialer)).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAagent1',
          targetUserId: 'user-2',
        });

        expect(twilio.holds()).toEqual([true, false]);
        expect(twilio.hangups()).toEqual(['CAagent1']);
        expect(events.callTransferred).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAagent1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          agentLegUuid: 'CAleg2',
        });
        await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject(
          {
            activeAgentUserId: 'user-2',
            agentLegUuid: 'CAleg2',
            externalLegUuid: 'CAleg1',
          },
        );
      });

      test('the teammate leaving gives the number back to the agent', async () => {
        const { flow, realtime, twilio, telephony } =
          await answeredOutboundCall();
        await flow.transferCall(dialer, 'user-2', true);
        await answers({ flow, twilio }, 'user-2', 'CAagent1');

        await flow.handleCallStatus({
          conversationUuid: 'CAagent1',
          legUuid: 'CAleg2',
          status: 'completed',
        });

        expect(twilio.holds()).toEqual([true, false]);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
          ['user-1', 'user-2'],
          expect.objectContaining({ status: 'failed', reason: 'left' }),
        );
        await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject(
          { activeAgentUserId: 'user-1', agentLegUuid: 'CAagent1' },
        );
      });

      test('the number hanging up ends the call for everybody', async () => {
        const { flow, events, twilio, telephony } =
          await answeredOutboundCall();
        await flow.transferCall(dialer, 'user-2', true);
        await answers({ flow, twilio }, 'user-2', 'CAagent1');

        await flow.handleCallStatus({
          conversationUuid: 'CAagent1',
          legUuid: 'CAleg1',
          status: 'completed',
        });

        expect(twilio.hangups().sort()).toEqual(['CAagent1', 'CAleg2']);
        expect(events.callEnded).toHaveBeenCalledOnce();
        await expect(telephony.getCallState('CAagent1')).resolves.toBeNull();
      });
    });

    describe('reading back who is on the call', () => {
      test('the agent and the teammate they talk to read the roster they were sent', async () => {
        const { flow, realtime } = await talkingCall();
        const sent = realtime.notifyCallParties.mock.lastCall?.[1];

        for (const request of [agent, teammate]) {
          await expect(flow.readCallParties(request)).resolves.toEqual({
            ok: true,
            conversationUuid: 'CAcall1',
            roster: { ...sent, reason: undefined },
          });
        }
      });

      test('a teammate still ringing, and anybody else, is refused', async () => {
        const { flow } = await askingCall();

        // Rung by the offer, the teammate has no leg on the call yet.
        await expect(flow.readCallParties(teammate)).resolves.toEqual({
          ok: false,
          refusal: 'leg-not-found',
        });
        await expect(
          flow.readCallParties({ userId: 'user-3', legUuid: 'CAleg1' }),
        ).resolves.toEqual({ ok: false, refusal: 'not-on-call' });
        await expect(
          flow.readCallParties({ userId: 'user-1', legUuid: 'CAleg9' }),
        ).resolves.toEqual({ ok: false, refusal: 'leg-not-found' });
      });

      test('the agent who handed the call over reads nothing once they have', async () => {
        const { flow } = await talkingCall();
        await flow.completeAskedTransfer(agent);

        await expect(flow.readCallParties(agent)).resolves.toEqual({
          ok: false,
          refusal: 'not-on-call',
        });
        await expect(flow.readCallParties(teammate)).resolves.toMatchObject({
          ok: true,
          roster: { parties: [callerParty, host('user-2')] },
        });
      });
    });
  });

  describe("sending the other party to a teammate's voicemail", () => {
    const teammate = { userId: 'user-2', legUuid: 'CAleg2' };
    const outboundAgent = { userId: 'user-1', legUuid: 'CAagent1' };
    const greeting = 'Please leave a message after the tone.';

    /** The ask, answered: user-1 and user-2 talk on CAleg2 while the caller waits. */
    async function talkingCall() {
      const context = await answeredCall();
      context.online.add('user-2');
      await context.flow.transferCall(agent, 'user-2', true);
      await answers(context, 'user-2');
      return context;
    }

    describe('directly', () => {
      test('redirects the caller to voicemail with the teammate’s words, and rings nobody', async () => {
        const { flow, twilio, realtime } = await answeredCall();
        realtime.offerCall.mockClear();

        await expect(
          flow.transferToVoicemail(agent, 'user-2'),
        ).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAcall1',
          targetUserId: 'user-2',
        });

        const redirects = twilio.redirects();
        expect(redirects).toHaveLength(1);
        expect(redirects[0]?.legUuid).toBe('CAcall1');
        const twiml = String(redirects[0]?.params.twiml);
        expect(twiml).toContain(`<Say voice="alice">${greeting}</Say>`);
        expect(twiml).not.toContain('<Play>');
        expect(twiml).toContain('teammate-voicemail');
        expect(realtime.offerCall).not.toHaveBeenCalled();
        expect(twilio.created).toEqual([]);
      });

      test('reports it in the write that takes the step, and the call is in voicemail with no agent', async () => {
        const { flow, events, callStateWrites, telephony } =
          await answeredCall();

        await flow.transferToVoicemail(agent, 'user-2');

        expect(
          writesCarrying(callStateWrites(), 'call:sent-to-voicemail'),
        ).toEqual([
          { action: 'write', channels: ['call:sent-to-voicemail'], answer: 1 },
        ]);
        expect(events.callSentToVoicemail).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          legUuid: 'CAcall1',
        });
        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(events.callMissed).not.toHaveBeenCalled();
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({
          voicemail: true,
          answered: true,
          callerLegUuid: 'CAcall1',
          agentLegs: {},
          pendingAgentLegUuids: [],
        });
        expect(state?.agentLegUuid).toBeUndefined();
      });

      test('tells the agent the transfer completed, then releases their leg and claim', async () => {
        const { flow, realtime, twilio, claimsOf } = await answeredCall();
        const seen: string[] = [];
        realtime.notifyTransferOutcome.mockImplementation(async () => {
          seen.push(
            `told after ${twilio.redirects().length} redirect, ${twilio.hangups().length} hangups`,
          );
        });

        await flow.transferToVoicemail(agent, 'user-2');

        expect(seen).toEqual(['told after 1 redirect, 0 hangups']);
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-1'],
          {
            conversationUuid: 'CAcall1',
            targetUserId: 'user-2',
            status: 'completed',
          },
        );
        expect(twilio.hangups()).toEqual(['CAleg1']);
        expect(claimsOf('user-1')).toEqual([]);
        expect(claimsOf('user-2')).toEqual([]);
      });

      test.each([
        ['on do not disturb', 'dnd'],
        ['offline', 'offline'],
        ['on another call', 'busy'],
      ] as const)(
        'leaves a message for a teammate who is %s',
        async (_state, availability) => {
          const context = await answeredCall();
          if (availability === 'dnd') {
            context.online.add('user-2');
            context.doNotDisturb.add('user-2');
          } else if (availability === 'busy') {
            context.online.add('user-2');
            context.occupyElsewhere('user-2');
          }

          await expect(
            context.flow.transferToVoicemail(agent, 'user-2'),
          ).resolves.toMatchObject({ ok: true, targetUserId: 'user-2' });

          expect(context.twilio.redirects()).toHaveLength(1);
        },
      );

      test('a hold ends with the redirect, and the timeline hears it in the same write', async () => {
        const { flow, events, callStateWrites } = await answeredCall();
        await flow.holdCall(agent, true);

        await flow.transferToVoicemail(agent, 'user-2');

        expect(
          writesCarrying(callStateWrites(), 'call:sent-to-voicemail'),
        ).toEqual([
          {
            action: 'write',
            channels: ['call:sent-to-voicemail', 'call:resumed'],
            answer: 1,
          },
        ]);
        expect(events.callResumed).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
        });
      });

      test('is refused as a blind transfer is, and changes nothing', async () => {
        const { flow, twilio, telephony, events } = await answeredCall();
        const before = await telephony.getCallState('CAcall1');

        for (const [request, target, refusal] of [
          [agent, 'user-1', 'transfer-to-self'],
          [{ userId: 'user-3', legUuid: 'CAleg1' }, 'user-2', 'not-on-call'],
          [{ userId: 'user-1', legUuid: 'CAleg9' }, 'user-2', 'leg-not-found'],
        ] as const) {
          await expect(
            flow.transferToVoicemail(request, target),
          ).resolves.toEqual({ ok: false, refusal });
        }

        expect(twilio.redirects()).toEqual([]);
        expect(twilio.hangups()).toEqual([]);
        expect(events.callSentToVoicemail).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toEqual(
          before,
        );
      });

      test('a teammate the API does not know is refused before anything is written, redirected or told', async () => {
        const { flow, routing, twilio, telephony, events, realtime } =
          await answeredCall();
        routing.lookupTeammate.mockResolvedValue('unknown');
        const before = await telephony.getCallState('CAcall1');

        await expect(
          flow.transferToVoicemail(agent, 'user-gone'),
        ).resolves.toEqual({ ok: false, refusal: 'target-unknown' });

        expect(routing.lookupTeammate).toHaveBeenCalledExactlyOnceWith(
          'user-gone',
        );
        expect(twilio.redirects()).toEqual([]);
        expect(twilio.hangups()).toEqual([]);
        expect(events.callSentToVoicemail).not.toHaveBeenCalled();
        expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toEqual(
          before,
        );
      });

      test('an API that cannot be asked refuses it as the provider would, and changes nothing', async () => {
        const { flow, routing, twilio, telephony, events } =
          await answeredCall();
        routing.lookupTeammate.mockResolvedValue('unreachable');
        const before = await telephony.getCallState('CAcall1');

        await expect(
          flow.transferToVoicemail(agent, 'user-2'),
        ).resolves.toEqual({ ok: false, refusal: 'provider-error' });

        expect(twilio.redirects()).toEqual([]);
        expect(events.callSentToVoicemail).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toEqual(
          before,
        );
      });

      test('a transfer the call itself refuses does not ask the API', async () => {
        const { flow, routing } = await answeredCall();

        await expect(
          flow.transferToVoicemail(agent, 'user-1'),
        ).resolves.toEqual({ ok: false, refusal: 'transfer-to-self' });
        expect(routing.lookupTeammate).not.toHaveBeenCalled();
      });

      test('the agent who sent it hanging up afterwards changes nothing', async () => {
        const { flow, events, telephony } = await answeredCall();
        await flow.transferToVoicemail(agent, 'user-2');

        // The softphone's End names the leg the handover already released.
        await expect(flow.hangUp('CAcall1', 'user-1', 'CAleg1')).resolves.toBe(
          'release-leg',
        );
        await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
          'not-on-call',
        );

        expect(events.callEnded).not.toHaveBeenCalled();
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({ voicemail: true });
        expect(state?.ending).toBeFalsy();
        expect(state?.activeAgentUserId).toBeUndefined();
      });

      test('is refused while a transfer is under way', async () => {
        const { flow, twilio } = await transferringCall();

        await expect(
          flow.transferToVoicemail(agent, 'user-3'),
        ).resolves.toEqual({ ok: false, refusal: 'transfer-pending' });
        expect(twilio.redirects()).toEqual([]);
      });

      test('the caller leaving the conference for voicemail does not end the call; the message does', async () => {
        const talk = holdTheClock();
        const { flow, events, telephony } = await answeredCall();
        talk(60);
        await flow.transferToVoicemail(agent, 'user-2');

        await flow.handleConferenceEvent({
          conversationUuid: 'CAcall1',
          event: 'participant-leave',
          legUuid: 'CAcall1',
          participantLabel: 'caller|%2B15555550101|nonce',
        });
        // The agent's released leg ends a moment later; the call is not its to end.
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });
        expect(events.callEnded).not.toHaveBeenCalled();

        talk(30);
        await flow.handleRecordingReady({
          conversationUuid: 'CAcall1',
          recordingUrl: 'https://api.twilio.example.com/recordings/RE1',
          duration: 25,
          context: 'teammate-voicemail',
        });

        expect(events.callRecordingReady).toHaveBeenCalledWith(
          expect.objectContaining({ context: 'voicemail' }),
        );
        // Answered, so not missed, and its length includes the voicemail.
        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            conversationUuid: 'CAcall1',
            status: 'completed',
            duration: 90,
          }),
        );
        expect(events.callMissed).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      });

      test('a redirect Twilio refuses ends the call, and the agent is refused, not told it completed', async () => {
        const { flow, events, realtime, twilio, telephony } =
          await answeredCall();
        twilio.failWith('CAcall1', new Error('Twilio is unavailable'));

        await expect(
          flow.transferToVoicemail(agent, 'user-2'),
        ).resolves.toEqual({ ok: false, refusal: 'provider-error' });

        expect(events.callSentToVoicemail).toHaveBeenCalledOnce();
        expect(realtime.notifyTransferOutcome).not.toHaveBeenCalled();
        expect(twilio.hangups()).toEqual(['CAleg1']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: true,
        });

        // The caller's leg, which could not be redirected, is gone too.
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
        });
        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 'completed' }),
        );
        expect(events.callMissed).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      });
    });

    describe('of an outbound call', () => {
      test('sends the number dialed, and releases the agent', async () => {
        const { flow, events, twilio, realtime, telephony } =
          await answeredOutboundCall();

        await expect(
          flow.transferToVoicemail(outboundAgent, 'user-2'),
        ).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAagent1',
          targetUserId: 'user-2',
        });

        expect(twilio.redirects().map((r) => r.legUuid)).toEqual(['CAleg1']);
        expect(String(twilio.redirects()[0]?.params.twiml)).toContain(greeting);
        expect(events.callSentToVoicemail).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAagent1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          legUuid: 'CAleg1',
        });
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
          ['user-1'],
          {
            conversationUuid: 'CAagent1',
            targetUserId: 'user-2',
            status: 'completed',
          },
        );
        expect(twilio.hangups()).toEqual(['CAagent1']);
        await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject(
          {
            voicemail: true,
            externalLegUuid: 'CAleg1',
            agentLegs: {},
          },
        );
      });

      test('the number leaving the conference for voicemail does not end the call; its hangup does', async () => {
        const { flow, events, telephony } = await answeredOutboundCall();
        await flow.transferToVoicemail(outboundAgent, 'user-2');

        await flow.handleConferenceEvent({
          conversationUuid: 'CAagent1',
          event: 'participant-leave',
          legUuid: 'CAleg1',
          participantLabel: 'external|%2B15555550199|nonce',
        });
        await flow.handleCallStatus({
          conversationUuid: 'CAagent1',
          legUuid: 'CAagent1',
          status: 'completed',
        });
        expect(events.callEnded).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject(
          {
            voicemail: true,
          },
        );

        await flow.handleCallStatus({
          conversationUuid: 'CAagent1',
          legUuid: 'CAleg1',
          status: 'completed',
        });
        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            conversationUuid: 'CAagent1',
            status: 'completed',
          }),
        );
        await expect(telephony.getCallState('CAagent1')).resolves.toBeNull();
      });
    });

    describe('from an ask', () => {
      test('sends the caller to the asked teammate’s voicemail, and both agents leave', async () => {
        const { flow, events, realtime, twilio, telephony, claimsOf } =
          await talkingCall();

        await expect(flow.sendAskToVoicemail(agent)).resolves.toEqual({
          ok: true,
          conversationUuid: 'CAcall1',
          targetUserId: 'user-2',
        });

        expect(twilio.redirects().map((r) => r.legUuid)).toEqual(['CAcall1']);
        expect(String(twilio.redirects()[0]?.params.twiml)).toContain(greeting);
        expect(events.callSentToVoicemail).toHaveBeenCalledExactlyOnceWith({
          conversationUuid: 'CAcall1',
          fromUserId: 'user-1',
          toUserId: 'user-2',
          legUuid: 'CAcall1',
        });
        expect(events.callTransferred).not.toHaveBeenCalled();
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
          ['user-1'],
          {
            conversationUuid: 'CAcall1',
            targetUserId: 'user-2',
            status: 'completed',
          },
        );
        expect(realtime.notifyTransferOutcome).toHaveBeenCalledWith(
          ['user-2'],
          {
            conversationUuid: 'CAcall1',
            targetUserId: 'user-2',
            status: 'failed',
            reason: 'left',
          },
        );
        expect(twilio.hangups().sort()).toEqual(['CAleg1', 'CAleg2']);
        expect(claimsOf('user-1')).toEqual([]);
        expect(claimsOf('user-2')).toEqual([]);
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({ voicemail: true, held: false });
        expect(state?.pendingTransferToUserId).toBeUndefined();
        expect(state?.transferAsksFirst).toBeUndefined();
      });

      test('the write reports the voicemail and the end of the caller’s hold', async () => {
        const { flow, events, callStateWrites } = await talkingCall();

        await flow.sendAskToVoicemail(agent);

        expect(
          writesCarrying(callStateWrites(), 'call:sent-to-voicemail'),
        ).toEqual([
          {
            action: 'write',
            channels: ['call:sent-to-voicemail', 'call:resumed'],
            answer: 1,
          },
        ]);
        expect(events.callResumed).toHaveBeenCalledWith({
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
        });
      });

      test('the released legs ending do not end the call', async () => {
        const { flow, events } = await talkingCall();
        await flow.sendAskToVoicemail(agent);

        for (const legUuid of ['CAleg1', 'CAleg2']) {
          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid,
            status: 'completed',
          });
        }

        expect(events.callEnded).not.toHaveBeenCalled();
      });

      test('is refused while the teammate rings, and changes nothing', async () => {
        const context = await answeredCall();
        context.online.add('user-2');
        await context.flow.transferCall(agent, 'user-2', true);
        const before = await context.telephony.getCallState('CAcall1');

        await expect(context.flow.sendAskToVoicemail(agent)).resolves.toEqual({
          ok: false,
          refusal: 'transfer-ringing',
        });

        expect(context.twilio.redirects()).toEqual([]);
        await expect(
          context.telephony.getCallState('CAcall1'),
        ).resolves.toEqual(before);
      });

      test('is refused for a blind transfer, and with nothing pending', async () => {
        const ringing = await transferringCall();
        await expect(ringing.flow.sendAskToVoicemail(agent)).resolves.toEqual({
          ok: false,
          refusal: 'transfer-ringing',
        });

        const plain = await answeredCall();
        await expect(plain.flow.sendAskToVoicemail(agent)).resolves.toEqual({
          ok: false,
          refusal: 'no-transfer-pending',
        });
      });

      test('is refused to anybody but the agent who asked', async () => {
        const { flow, events, twilio } = await talkingCall();

        await expect(flow.sendAskToVoicemail(teammate)).resolves.toEqual({
          ok: false,
          refusal: 'not-on-call',
        });
        await expect(
          flow.sendAskToVoicemail({ userId: 'user-3', legUuid: 'CAleg1' }),
        ).resolves.toEqual({ ok: false, refusal: 'not-on-call' });

        expect(events.callSentToVoicemail).not.toHaveBeenCalled();
        expect(twilio.redirects()).toEqual([]);
      });

      test('a redirect Twilio refuses ends the call: both agents are released and the teammate told the ask is over', async () => {
        const { flow, realtime, twilio, telephony } = await talkingCall();
        twilio.failWith('CAcall1', new Error('Twilio is unavailable'));

        await expect(flow.sendAskToVoicemail(agent)).resolves.toEqual({
          ok: false,
          refusal: 'provider-error',
        });

        expect(realtime.notifyTransferOutcome).toHaveBeenCalledExactlyOnceWith(
          ['user-2'],
          expect.objectContaining({ status: 'failed', reason: 'left' }),
        );
        expect(twilio.hangups().sort()).toEqual(['CAleg1', 'CAleg2']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: true,
        });
      });
    });
  });

  describe('adding a party', () => {
    const jordan = { kind: 'teammate', userId: 'user-2' } as const;
    const outsideNumber = '+15555550103';
    const number = { kind: 'number', phoneNumber: outsideNumber } as const;
    const added = { userId: 'user-2', legUuid: 'CAleg2' };
    const numberJoins = {
      conversationUuid: 'CAcall1',
      event: 'participant-join',
      legUuid: 'CAleg2',
      participantLabel: 'external|%2B15555550103|nonce',
    } as const;
    const customerOnCall = {
      role: 'customer',
      phoneNumber: caller,
      status: 'on-call',
    } as const;
    const hostOnCall = {
      role: 'host',
      userId: 'user-1',
      status: 'on-call',
    } as const;

    /**
     * The answered call, with user-2 online and user-1 adding them, rung by
     * the offer; user-2's softphone will answer on CAleg2.
     */
    async function addingTeammate() {
      const context = await answeredCall();
      context.online.add('user-2');
      await expect(context.flow.addParty(agent, jordan)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });
      return context;
    }

    /** The same call once user-2 has joined it beside user-1. */
    async function addedTeammateCall() {
      const context = await addingTeammate();
      await answers(context, 'user-2');
      return context;
    }

    test('rings the teammate by the offer without holding anybody, and the offer says who is adding them', async () => {
      holdTheClock();
      const { events, realtime, twilio, telephony, claimsOf } =
        await addingTeammate();

      expect(realtime.offerCall).toHaveBeenLastCalledWith(['user-2'], {
        conversationUuid: 'CAcall1',
        from: caller,
        to: businessNumber,
        callerId: caller,
        routingType: 'DEPARTMENT',
        departmentId: 'dept-1',
        departmentName: 'Support',
        addedBy: { userId: 'user-1' },
        metadata: { provider: 'twilio' },
      });
      expect(twilio.holds()).toEqual([]);
      expect(events.callHeld).not.toHaveBeenCalled();
      // No call is placed to ring a softphone: the offer is the ring.
      expect(twilio.created).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
        agentLegs: { CAleg1: 'user-1' },
        pendingAgentLegUuids: [],
        rings: { 'user-2': { until: '2026-03-20T10:00:20.000Z' } },
      });
      // A ringing teammate has no leg, and the state says none.
      expect(state?.addition).toEqual({
        id: expect.any(String),
        stage: 'ringing',
        party: jordan,
        addedBy: 'user-1',
      });
      expect(state?.held).toBeFalsy();
      expect(state?.pendingTransferToUserId).toBeUndefined();
      // The agent sees the ring; the teammate has the offer, not the roster.
      expect(realtime.notifyCallParties).toHaveBeenCalledTimes(1);
      expect(realtime.notifyCallParties).toHaveBeenCalledWith(['user-1'], {
        conversationUuid: 'CAcall1',
        revision: state?.version,
        parties: [
          customerOnCall,
          hostOnCall,
          { role: 'added-teammate', userId: 'user-2', status: 'ringing' },
        ],
      });
      expect(claimsOf('user-2')).toEqual(['CAcall1']);
      expect(events.callPartyAdded).not.toHaveBeenCalled();
    });

    test('the teammate joins beside the agent, who keeps the call, and the join is reported once in the write that records it', async () => {
      const context = await addingTeammate();
      const { events, realtime, twilio, telephony, callStateWrites } = context;

      const legUuid = await answers(context, 'user-2');
      await joins(context, 'user-2', legUuid);

      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
        agentLegs: { CAleg1: 'user-1' },
        pendingAgentLegUuids: [],
        addition: { stage: 'joined', legUuid: 'CAleg2', party: jordan },
      });
      expect(state?.rings).toBeUndefined();
      expect(state?.answering).toBeUndefined();
      expect(events.callPartyAdded).toHaveBeenCalledTimes(1);
      expect(events.callPartyAdded).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        addedBy: 'user-1',
        legUuid: 'CAleg2',
        party: jordan,
      });
      expect(
        writesCarrying(callStateWrites(), 'call:party-added'),
      ).toHaveLength(1);
      expect(realtime.notifyCallParties).toHaveBeenCalledTimes(2);
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        {
          conversationUuid: 'CAcall1',
          revision: state?.version,
          parties: [
            customerOnCall,
            hostOnCall,
            { role: 'added-teammate', userId: 'user-2', status: 'on-call' },
          ],
        },
      );
      expect(events.callTransferred).not.toHaveBeenCalled();
      expect(twilio.holds()).toEqual([]);
      expect(twilio.hangups()).toEqual([]);
    });

    test('a decline fails the add only: the agent and the caller talk on, and both softphones hear why', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await addingTeammate();

      realtime.withdrawOffer.mockClear();

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({
          parties: [customerOnCall, hostOnCall],
          reason: 'declined',
        }),
      );
      expect(claimsOf('user-2')).toEqual([]);
      expect(realtime.notifyCallParties).toHaveBeenCalledTimes(2);
      expect(events.callEnded).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
      });
      expect(state?.held).toBeFalsy();
      expect(state?.addition).toBeUndefined();
      expect(state?.rings).toBeUndefined();
    });

    test('a softphone that connects while the teammate is being added is told who is adding them, until they join', async () => {
      const context = await addingTeammate();
      const { flow, realtime } = context;
      const offered = realtime.offerCall.mock.lastCall?.[1];
      expect(offered).toMatchObject({ addedBy: { userId: 'user-1' } });

      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([offered]);
      await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([]);

      await answers(context, 'user-2');
      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([]);
    });

    test('an outside number being added rings nobody’s softphone', async () => {
      const { flow } = await answeredCall();
      await flow.addParty(agent, number);

      await expect(flow.ringingOffersOf('user-1')).resolves.toEqual([]);
      await expect(flow.ringingOffersOf('user-2')).resolves.toEqual([]);
    });

    test('a teammate who already joined cannot decline their way off the call', async () => {
      const { flow, twilio, telephony } = await addedTeammateCall();

      await flow.declineOfferedCall('CAcall1', 'user-2');

      expect(twilio.hangups()).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        addition: { stage: 'joined', legUuid: 'CAleg2' },
      });
    });

    test.each([
      ['the ring running out', null, 'no-answer'],
      ['the call placed to answer ending busy', 'busy', 'declined'],
      ['the call placed to answer failing', 'failed', 'unavailable'],
    ] as const)(
      '%s fails the add as %s, once although it is reported twice',
      async (_how, status, reason) => {
        const context = await addingTeammate();
        const { flow, events, realtime, telephony, claimsOf } = context;

        if (status === null) {
          await ringsRunOut(flow);
          await flow.endRingsDue();
        } else {
          const { legUuid } = await picksUp(context, 'user-2');
          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid,
            status,
          });
          await flow.handleConferenceEvent({
            conversationUuid: 'CAcall1',
            event: 'participant-leave',
            legUuid,
            participantLabel: 'agent|user-2|nonce',
          });
        }

        expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
          ['user-2'],
          'CAcall1',
        );
        expect(realtime.notifyCallParties).toHaveBeenCalledTimes(2);
        expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
          ['user-1', 'user-2'],
          expect.objectContaining({
            parties: [customerOnCall, hostOnCall],
            reason,
          }),
        );
        expect(events.callEnded).not.toHaveBeenCalled();
        expect(claimsOf('user-2')).toEqual([]);
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({ agentLegUuid: 'CAleg1' });
        expect(state?.addition).toBeUndefined();
        expect(state?.rings).toBeUndefined();
      },
    );

    test('refuses a teammate who is offline, busy or on do not disturb, without ringing anybody', async () => {
      const { flow, online, doNotDisturb, occupyElsewhere, realtime, twilio } =
        await answeredCall();

      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: false,
        refusal: 'target-offline',
      });
      online.add('user-2');
      doNotDisturb.add('user-2');
      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: false,
        refusal: 'target-dnd',
      });
      doNotDisturb.delete('user-2');
      occupyElsewhere('user-2');
      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: false,
        refusal: 'target-busy',
      });

      expect(twilio.created).toHaveLength(0);
      expect(realtime.notifyCallParties).not.toHaveBeenCalled();
      // Each refusal took the add back, so the next one was decided afresh.
      await expect(flow.addParty(agent, number)).resolves.toMatchObject({
        ok: true,
      });
    });

    test('refuses the agent themselves, a teammate already on the call, the caller’s own number and the line', async () => {
      const { flow, twilio } = await answeredCall();

      await expect(
        flow.addParty(agent, { kind: 'teammate', userId: 'user-1' }),
      ).resolves.toEqual({ ok: false, refusal: 'add-to-self' });
      await expect(
        flow.addParty(agent, { kind: 'number', phoneNumber: caller }),
      ).resolves.toEqual({ ok: false, refusal: 'number-on-call' });
      await expect(
        flow.addParty(agent, { kind: 'number', phoneNumber: businessNumber }),
      ).resolves.toEqual({ ok: false, refusal: 'number-is-line' });
      expect(twilio.created).toHaveLength(0);

      // User-1 handed the call to user-2, and their leg is not gone yet.
      const handedOver = await transferringCall();
      await answers(handedOver, 'user-2');
      await expect(
        handedOver.flow.addParty(added, {
          kind: 'teammate',
          userId: 'user-1',
        }),
      ).resolves.toEqual({ ok: false, refusal: 'target-on-call' });
    });

    test('refuses an add while a transfer rings or the caller is on hold', async () => {
      const transferring = await transferringCall();
      await expect(transferring.flow.addParty(agent, number)).resolves.toEqual({
        ok: false,
        refusal: 'transfer-pending',
      });

      const { flow } = await answeredCall();
      await flow.holdCall(agent, true);
      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: false,
        refusal: 'call-on-hold',
      });
    });

    test('while the party rings, the agent cannot hold, transfer or add anybody else', async () => {
      const { flow, online, twilio } = await addingTeammate();
      online.add('user-3');

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'party-ringing',
      });
      await expect(flow.transferCall(agent, 'user-3')).resolves.toEqual({
        ok: false,
        refusal: 'party-ringing',
      });
      await expect(
        flow.addParty(agent, { kind: 'teammate', userId: 'user-3' }),
      ).resolves.toEqual({ ok: false, refusal: 'party-ringing' });
      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: false,
        refusal: 'party-ringing',
      });

      expect(twilio.holds()).toEqual([]);
      expect(twilio.created).toHaveLength(0);
    });

    test('while the party is on the call, the call cannot be transferred and nobody else is added', async () => {
      const { flow, online } = await addedTeammateCall();
      online.add('user-3');

      await expect(flow.transferCall(agent, 'user-3')).resolves.toEqual({
        ok: false,
        refusal: 'party-on-call',
      });
      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: false,
        refusal: 'party-on-call',
      });
    });

    test('of two adds at once only one rings', async () => {
      const { flow, online, realtime, twilio } = await answeredCall();
      online.add('user-2');

      const answers = await Promise.all([
        flow.addParty(agent, jordan),
        flow.addParty(agent, number),
      ]);

      expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
      expect(answers.filter((answer) => !answer.ok)).toEqual([
        { ok: false, refusal: 'party-ringing' },
      ]);
      const teammateRings = realtime.offerCall.mock.calls.filter(
        ([, call]) => call.addedBy !== undefined,
      );
      expect(twilio.created.length + teammateRings.length).toBe(1);
    });

    test('the added teammate is not the call’s agent: they cannot hold, transfer, add or remove', async () => {
      const { flow, online } = await addedTeammateCall();
      online.add('user-3');

      await expect(flow.holdCall(added, true)).resolves.toEqual({
        ok: false,
        refusal: 'not-on-call',
      });
      await expect(flow.transferCall(added, 'user-3')).resolves.toEqual({
        ok: false,
        refusal: 'not-on-call',
      });
      await expect(flow.addParty(added, number)).resolves.toEqual({
        ok: false,
        refusal: 'not-on-call',
      });
      await expect(flow.removeParty(added)).resolves.toEqual({
        ok: false,
        refusal: 'not-on-call',
      });
    });

    test('hold holds the caller and the teammate on the call, and resume brings both back', async () => {
      const { flow, events, twilio, telephony } = await addedTeammateCall();

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: true,
      });
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: true,
        addition: { stage: 'joined' },
      });
      await expect(flow.holdCall(agent, false)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: false,
      });

      const asked = twilio.participantUpdates.map(
        ({ legUuid, params }) => `${legUuid} ${String(params.hold)}`,
      );
      expect(asked.slice(0, 2).sort()).toEqual(['CAcall1 true', 'CAleg2 true']);
      expect(asked.slice(2).sort()).toEqual(['CAcall1 false', 'CAleg2 false']);
      expect(events.callHeld).toHaveBeenCalledTimes(1);
      expect(events.callResumed).toHaveBeenCalledTimes(1);
    });

    const updatesAsked = (
      updates: Array<{ legUuid: string; params: Record<string, unknown> }>,
    ) =>
      updates.map(({ legUuid, params }) => `${legUuid} ${String(params.hold)}`);

    test('a hold overtaken by an add is taken back: the caller is resumed and the agent is refused', async () => {
      const { flow, online, events, twilio, telephony } = await answeredCall();
      online.add('user-2');
      // The add is taken while Twilio is holding the caller.
      twilio.whileHolding(async () => {
        twilio.whileHolding(async () => undefined);
        await expect(flow.addParty(agent, jordan)).resolves.toMatchObject({
          ok: true,
        });
      });

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'party-ringing',
      });

      expect(updatesAsked(twilio.participantUpdates)).toEqual([
        'CAcall1 true',
        'CAcall1 false',
      ]);
      expect(events.callHeld).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.held).toBeFalsy();
      expect(state).toMatchObject({ addition: { stage: 'ringing' } });
    });

    test('a hold overtaken by an add whose party already joined is taken back for both', async () => {
      const { flow, online, events, twilio, telephony } = await answeredCall();
      online.add('user-2');
      twilio.whileHolding(async () => {
        twilio.whileHolding(async () => undefined);
        await flow.addParty(agent, jordan);
        await answers({ flow, twilio }, 'user-2');
      });

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'party-ringing',
      });

      const asked = updatesAsked(twilio.participantUpdates);
      expect(asked[0]).toBe('CAcall1 true');
      expect(asked.slice(1).sort()).toEqual(['CAcall1 false', 'CAleg2 false']);
      expect(events.callHeld).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.held).toBeFalsy();
      expect(state).toMatchObject({ addition: { stage: 'joined' } });
      // With who is on the call settled, the next hold holds them both.
      await expect(flow.holdCall(agent, true)).resolves.toMatchObject({
        ok: true,
        held: true,
      });
    });

    test('a hold that reaches only one of them is taken back, and the agent hears it failed', async () => {
      const { flow, events, twilio, telephony } = await addedTeammateCall();
      twilio.failHoldOf('CAleg2', new Error('Twilio is unavailable'));

      await expect(flow.holdCall(agent, true)).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(
        twilio.participantUpdates.map(
          ({ legUuid, params }) => `${legUuid} ${String(params.hold)}`,
        ),
      ).toEqual(['CAcall1 true', 'CAcall1 false']);
      expect(events.callHeld).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.held).toBeFalsy();
    });

    test('a resume that brings back either of them is a resume', async () => {
      const { flow, twilio, telephony } = await addedTeammateCall();
      await flow.holdCall(agent, true);
      twilio.failHoldOf('CAleg2', new Error('Twilio is unavailable'));

      await expect(flow.holdCall(agent, false)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        held: false,
      });
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: false,
      });

      // The agent can hold and resume again to bring the other one back.
      twilio.failHoldOf('CAleg2', undefined);
      await expect(flow.holdCall(agent, true)).resolves.toMatchObject({
        ok: true,
        held: true,
      });
    });

    test('the agent can call off a teammate still ringing, which withdraws the ring, and one who presses Answer too late is told it is gone', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await addingTeammate();
      realtime.withdrawOffer.mockClear();

      await expect(flow.removeParty(agent)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({
          parties: [customerOnCall, hostOnCall],
          reason: 'cancelled',
        }),
      );
      expect(claimsOf('user-2')).toEqual([]);
      await expect(flow.removeParty(agent)).resolves.toEqual({
        ok: false,
        refusal: 'no-party',
      });

      await expect(flow.answerOffer('CAcall1', 'user-2')).resolves.toEqual({
        outcome: 'gone',
      });
      expect(events.callPartyAdded).not.toHaveBeenCalled();
      expect(events.callTransferred).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        activeAgentUserId: 'user-1',
        agentLegUuid: 'CAleg1',
      });
    });

    test('a call-off while the teammate’s Answer is under way hangs up the call their softphone placed, and its join is released', async () => {
      const context = await addingTeammate();
      const { flow, events, realtime, twilio, telephony } = context;
      const { legUuid } = await picksUp(context, 'user-2');

      await expect(flow.removeParty(agent)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(twilio.hangups()).toEqual([legUuid]);
      await expect(telephony.getLegMetadata(legUuid)).resolves.toBeNull();
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ reason: 'cancelled' }),
      );

      await joins(context, 'user-2', legUuid);

      expect(twilio.hangups()).toEqual([legUuid, legUuid]);
      expect(events.callPartyAdded).not.toHaveBeenCalled();
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
      expect(state?.answering).toBeUndefined();
      expect(state).toMatchObject({
        agentLegs: { CAleg1: 'user-1' },
        pendingAgentLegUuids: [],
      });
    });

    test('the teammate’s second window pressing Answer is told the first is answering', async () => {
      const { flow } = await addingTeammate();

      await expect(
        flow.answerOffer('CAcall1', 'user-2'),
      ).resolves.toMatchObject({ outcome: 'granted' });
      await expect(flow.answerOffer('CAcall1', 'user-2')).resolves.toEqual({
        outcome: 'being-answered',
        answeringUserId: 'user-2',
      });
    });

    test('the agent can take a party on the call off it, and talks on with the caller', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await addedTeammateCall();

      await expect(flow.removeParty(agent)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });
      expect(twilio.hangups()).toEqual(['CAleg2']);

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg2',
        status: 'completed',
      });

      expect(events.callEnded).not.toHaveBeenCalled();
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ parties: [customerOnCall, hostOnCall] }),
      );
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
      expect(state).toMatchObject({ agentLegUuid: 'CAleg1' });
    });

    test('the added teammate hanging up takes only them off the call', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await addedTeammateCall();

      await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
        'release-leg',
      );
      expect(twilio.hangups()).toEqual(['CAleg2']);
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg2',
        status: 'completed',
      });

      expect(events.callEnded).not.toHaveBeenCalled();
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ parties: [customerOnCall, hostOnCall] }),
      );
      expect(claimsOf('user-2')).toEqual([]);
      expect(claimsOf('user-1')).toEqual(['CAcall1']);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        ending: false,
        agentLegUuid: 'CAleg1',
      });
    });

    test('a teammate still ringing who hangs up turns the add down', async () => {
      const { flow, realtime, twilio } = await addingTeammate();

      await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
        'decline-offer',
      );

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ reason: 'declined' }),
      );
    });

    test('the agent hanging up ends the call for everybody on it', async () => {
      const { flow, events, twilio, claimsOf } = await addedTeammateCall();

      await expect(flow.hangUp('CAcall1', 'user-1', 'CAleg1')).resolves.toBe(
        'end-call',
      );
      expect(twilio.hangups().sort()).toEqual(['CAcall1', 'CAleg1', 'CAleg2']);

      for (const legUuid of ['CAcall1', 'CAleg1', 'CAleg2']) {
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid,
          status: 'completed',
        });
      }

      expect(events.callEnded).toHaveBeenCalledTimes(1);
      expect(claimsOf('user-1')).toEqual([]);
      expect(claimsOf('user-2')).toEqual([]);
    });

    test('the caller leaving a party on the call leaves the agent and the party talking, until one of them leaves too', async () => {
      const { flow, events, realtime, twilio, telephony } =
        await addedTeammateCall();

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
      });

      expect(events.callEnded).not.toHaveBeenCalled();
      expect(twilio.hangups()).toEqual([]);
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({
          parties: [
            hostOnCall,
            { role: 'added-teammate', userId: 'user-2', status: 'on-call' },
          ],
        }),
      );
      // The agent still hosts what is left of the call.
      await expect(flow.holdCall(agent, true)).resolves.toMatchObject({
        ok: true,
        held: true,
      });

      await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
        'release-leg',
      );
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg2',
        status: 'completed',
      });

      expect(events.callEnded).toHaveBeenCalledTimes(1);
      expect(twilio.hangups()).toContain('CAleg1');
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('the caller leaving while the party still rings ends the call and withdraws the ring', async () => {
      const { flow, events, realtime, twilio, claimsOf } =
        await addingTeammate();

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
      });

      expect(events.callEnded).toHaveBeenCalledTimes(1);
      expect(twilio.hangups()).toEqual(['CAleg1']);
      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
      expect(claimsOf('user-2')).toEqual([]);
    });

    test('an offer that cannot be sent fails the add, tells the agent, and claims nobody', async () => {
      const { flow, online, realtime, telephony, claimsOf } =
        await answeredCall();
      online.add('user-2');
      realtime.offerCall.mockRejectedValueOnce(
        new Error('Redis is unavailable'),
      );

      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(realtime.notifyCallParties).toHaveBeenCalledTimes(1);
      expect(realtime.notifyCallParties).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({
          parties: [customerOnCall, hostOnCall],
          reason: 'unavailable',
        }),
      );
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
      expect(state).toMatchObject({ agentLegUuid: 'CAleg1' });
      expect(state?.held).toBeFalsy();
    });

    test('a number is dialed from the line the call is on, and joins beside the agent', async () => {
      const { flow, events, realtime, twilio, telephony } =
        await answeredCall();
      const startsBefore = events.callStarted.mock.calls.length;

      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });
      expect(twilio.created.at(-1)).toMatchObject({
        to: outsideNumber,
        from: businessNumber,
        timeout: 20,
      });
      expect(realtime.offerCall).toHaveBeenCalledTimes(1);

      await flow.handleConferenceEvent(numberJoins);

      expect(events.callPartyAdded).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        addedBy: 'user-1',
        legUuid: 'CAleg2',
        party: number,
      });
      expect(events.callStarted).toHaveBeenCalledTimes(startsBefore);
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1'],
        expect.objectContaining({
          parties: [
            customerOnCall,
            hostOnCall,
            {
              role: 'added-number',
              phoneNumber: outsideNumber,
              status: 'on-call',
            },
          ],
        }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        callerLegUuid: 'CAcall1',
        addition: { stage: 'joined', legUuid: 'CAleg2', party: number },
      });
    });

    test('a number that cannot be dialed fails the add, and the log names it only in the provider’s own error', async () => {
      const { flow, realtime, twilio, telephony, log, telephonyLog } =
        await answeredCall();
      // Worded the way the provider words it, number included.
      const providerError = new Error(
        `The 'To' number ${outsideNumber} is not a valid phone number.`,
      );
      twilio.failWith(outsideNumber, providerError);

      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: false,
        refusal: 'provider-error',
      });

      expect(realtime.notifyCallParties).toHaveBeenCalledWith(
        ['user-1'],
        expect.objectContaining({
          parties: [customerOnCall, hostOnCall],
          reason: 'unavailable',
        }),
      );
      // The flow's own fields and words name no number. The error it passes
      // on as `err` still carries the provider's message, as every dial that
      // fails does (a known gap, not this feature's).
      expect(log.warn).toHaveBeenCalledWith(
        {
          err: providerError,
          conversationUuid: 'CAcall1',
          partyKind: 'number',
          teammate: undefined,
        },
        'Failed to ring the party being added to a call',
      );
      for (const logger of [log, telephonyLog]) {
        const written = [
          ...vi.mocked(logger.warn).mock.calls,
          ...vi.mocked(logger.info).mock.calls,
          ...vi.mocked(logger.error).mock.calls,
        ].map(([fields, message]) => {
          const { err: _err, ...rest } = (fields ?? {}) as Record<
            string,
            unknown
          >;
          return JSON.stringify([rest, message]);
        });
        expect(written.join('\n')).not.toContain('5550103');
      }
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
    });

    test('on a call the agent placed, the number added is never taken for the customer', async () => {
      const { flow, events, realtime, twilio, telephony } =
        await answeredOutboundCall();
      const host = { userId: 'user-1', legUuid: 'CAagent1' };
      const numberJoinsOutbound = {
        ...numberJoins,
        conversationUuid: 'CAagent1',
      };

      await expect(flow.addParty(host, number)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAagent1',
      });
      expect(twilio.created.at(-1)).toMatchObject({
        to: outsideNumber,
        from: businessNumber,
      });
      await flow.handleConferenceEvent(numberJoinsOutbound);

      await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject({
        externalLegUuid: 'CAleg1',
        addition: { stage: 'joined', legUuid: 'CAleg2' },
      });

      // The customer leaves; the agent and the number talk on.
      await flow.handleCallStatus({
        conversationUuid: 'CAagent1',
        legUuid: 'CAleg1',
        status: 'completed',
      });
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1'],
        expect.objectContaining({
          parties: [
            hostOnCall,
            {
              role: 'added-number',
              phoneNumber: outsideNumber,
              status: 'on-call',
            },
          ],
        }),
      );

      // Then the number leaves, and the agent is alone.
      await flow.handleCallStatus({
        conversationUuid: 'CAagent1',
        legUuid: 'CAleg2',
        status: 'completed',
      });
      expect(events.callEnded).toHaveBeenCalledTimes(1);
      expect(twilio.hangups()).toContain('CAagent1');
    });

    test('a number that answers after its add was called off is released, not taken for the customer', async () => {
      const { flow, events, twilio, telephony } = await answeredOutboundCall();
      const host = { userId: 'user-1', legUuid: 'CAagent1' };
      await flow.addParty(host, number);
      await expect(flow.removeParty(host)).resolves.toMatchObject({
        ok: true,
      });

      await flow.handleConferenceEvent({
        ...numberJoins,
        conversationUuid: 'CAagent1',
      });

      expect(twilio.hangups()).toEqual(['CAleg2', 'CAleg2']);
      expect(events.callPartyAdded).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject({
        externalLegUuid: 'CAleg1',
      });
    });

    test('an outbound call’s number joins on the leg recorded for it, however Twilio spells it back', async () => {
      const { flow, events, telephony } = buildFlow();
      await dialOut(flow);
      await settle();

      await flow.handleConferenceEvent({
        conversationUuid: 'CAagent1',
        conferenceSid: 'CFconference1',
        event: 'participant-join',
        legUuid: 'CAleg1',
        participantLabel: 'external|5555550199|nonce',
      });

      expect(events.callStarted).toHaveBeenCalledTimes(1);
      await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject({
        answered: true,
        externalLegUuid: 'CAleg1',
      });
    });

    test('the talk time runs to the end of the call, not to when the caller left it', async () => {
      const talk = holdTheClock();
      const { flow, events } = await addedTeammateCall();
      talk(60);
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAcall1',
        status: 'completed',
      });
      talk(120);

      await flow.hangUp('CAcall1', 'user-2');
      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg2',
        status: 'completed',
      });

      expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ conversationUuid: 'CAcall1', duration: 180 }),
      );
    });

    test('the agent’s leg ending by itself ends the call for everybody, once', async () => {
      const { flow, events, twilio, telephony, claimsOf } =
        await addedTeammateCall();

      await flow.handleCallStatus({
        conversationUuid: 'CAcall1',
        legUuid: 'CAleg1',
        status: 'completed',
      });

      expect(twilio.hangups().sort()).toEqual(['CAcall1', 'CAleg2']);
      for (const legUuid of ['CAcall1', 'CAleg2']) {
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid,
          status: 'completed',
        });
      }

      expect(events.callEnded).toHaveBeenCalledTimes(1);
      expect(claimsOf('user-2')).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('reconciling finds the call a ringing teammate placed to answer gone, and the add fails as if Twilio had said so', async () => {
      const context = await addingTeammate();
      const { flow, events, realtime, twilio, telephony, claimsOf } = context;
      const { legUuid } = await picksUp(context, 'user-2');
      twilio.reportLeg(legUuid, 'failed');

      await flow.reconcileWithTwilio();

      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({
          parties: [customerOnCall, hostOnCall],
          reason: 'unavailable',
        }),
      );
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
      expect(state).toMatchObject({ agentLegUuid: 'CAleg1' });
    });

    test('reconciling finds a joined party’s leg gone, and the agent talks on with the caller', async () => {
      const { flow, events, realtime, twilio, telephony, claimsOf } =
        await addedTeammateCall();
      twilio.forgetLeg('CAleg2');

      await flow.reconcileWithTwilio();

      expect(realtime.notifyCallParties).toHaveBeenLastCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ parties: [customerOnCall, hostOnCall] }),
      );
      expect(events.callEnded).not.toHaveBeenCalled();
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
    });

    test('a teammate who declines straight back from the offer settles the add', async () => {
      const { flow, online, realtime, twilio, telephony, claimsOf } =
        await answeredCall();
      online.add('user-2');
      const offer = realtime.offerCall.getMockImplementation();
      realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
        if (!offer) throw new Error('no offer');
        const offered = await offer(userIds, call);
        await flow.declineOfferedCall('CAcall1', 'user-2');
        return offered;
      });

      // The add was taken; how it ended reached the softphones as the roster.
      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.notifyCallParties).toHaveBeenCalledTimes(1);
      expect(realtime.notifyCallParties).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        expect.objectContaining({ reason: 'declined' }),
      );
      expect(claimsOf('user-2')).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
    });

    test('an add the agent calls off before its ring is recorded was still accepted', async () => {
      const { flow, realtime, twilio, telephony } = await answeredCall();
      twilio.whileCreating(async () => {
        await expect(flow.removeParty(agent)).resolves.toMatchObject({
          ok: true,
        });
      });

      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(twilio.hangups()).toEqual(['CAleg2']);
      expect(realtime.notifyCallParties).toHaveBeenCalledExactlyOnceWith(
        ['user-1'],
        expect.objectContaining({
          parties: [customerOnCall, hostOnCall],
          reason: 'cancelled',
        }),
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state?.addition).toBeUndefined();
    });

    test('a teammate who answers straight back from the offer joins all the same', async () => {
      const { flow, online, events, realtime, twilio, telephony, claimsOf } =
        await answeredCall();
      online.add('user-2');
      const offer = realtime.offerCall.getMockImplementation();
      realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
        if (!offer) throw new Error('no offer');
        const offered = await offer(userIds, call);
        await answers({ flow, twilio }, 'user-2');
        return offered;
      });

      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
      });

      expect(events.callPartyAdded).toHaveBeenCalledTimes(1);
      expect(twilio.hangups()).toEqual([]);
      expect(claimsOf('user-2')).toEqual(['CAcall1']);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        addition: { stage: 'joined', legUuid: 'CAleg2' },
      });
    });

    test('the call ending while the teammate is offered it lets the teammate go', async () => {
      const { flow, online, realtime, claimsOf } = await answeredCall();
      online.add('user-2');
      const offer = realtime.offerCall.getMockImplementation();
      realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
        if (!offer) throw new Error('no offer');
        const offered = await offer(userIds, call);
        await flow.hangUp('CAcall1', 'user-1', 'CAleg1');
        return offered;
      });

      await expect(flow.addParty(agent, jordan)).resolves.toEqual({
        ok: false,
        refusal: 'call-gone',
      });

      expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
        ['user-2'],
        'CAcall1',
      );
      expect(claimsOf('user-2')).toEqual([]);
    });

    test('the call ending while a number is dialed hangs up the leg dialed for it', async () => {
      const { flow, twilio } = await answeredCall();
      twilio.whileCreating(async () => {
        await flow.hangUp('CAcall1', 'user-1', 'CAleg1');
      });

      await expect(flow.addParty(agent, number)).resolves.toEqual({
        ok: false,
        refusal: 'call-gone',
      });

      expect(twilio.hangups()).toContain('CAleg2');
    });

    test('renewing the claims keeps the added teammate taken', async () => {
      const { flow, lapseClaims, claimsOf } = await addedTeammateCall();
      lapseClaims();

      await flow.renewClaims();

      expect(claimsOf('user-2')).toEqual(['CAcall1']);
    });
  });

  describe('hanging up', () => {
    /** The call user-1 handed to user-2, who answered; CAleg1 is not reported gone yet. */
    async function handedOverCall() {
      const context = await transferringCall();
      await answers(context, 'user-2');
      return context;
    }

    test('ends the call for the agent talking on it, by the call alone or by their leg', async () => {
      for (const legUuid of [undefined, 'CAleg1']) {
        const { flow, twilio, telephony } = await answeredCall();

        await expect(flow.hangUp('CAcall1', 'user-1', legUuid)).resolves.toBe(
          'end-call',
        );

        expect(twilio.hangups().sort()).toEqual(['CAcall1', 'CAleg1']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: true,
          endingRequestedBy: 'user-1',
        });
      }
    });

    test('changes nothing for a user with no leg on the call, whatever they can see of it', async () => {
      const { flow, twilio, telephony, log } = await answeredCall();

      await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
        'not-on-call',
      );

      expect(twilio.hangups()).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        ending: false,
        agentLegUuid: 'CAleg1',
      });
      expect(log.warn).toHaveBeenCalledWith(
        { conversationUuid: 'CAcall1', userId: 'user-2' },
        'Ignored a hangup from a user with no leg on the call',
      );
    });

    test('an agent the call is still ringing only turns it down: the caller and everybody else keep ringing', async () => {
      const { flow, twilio, realtime, telephony } = buildFlow();
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
        'decline-offer',
      );

      expect(twilio.hangups()).toEqual([]);
      expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
        ['user-2'],
        'CAcall1',
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ ending: false, callerLegUuid: 'CAcall1' });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-1']);
    });

    describe('around a transfer', () => {
      test('the agent handing the call over leaves alone: the other party waits and the teammate keeps ringing', async () => {
        const { flow, twilio, telephony } = await transferringCall();

        await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
          'release-leg',
        );

        expect(twilio.hangups()).toEqual(['CAleg1']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: false,
          callerLegUuid: 'CAcall1',
          pendingTransferToUserId: 'user-2',
          rings: { 'user-2': expect.anything() },
        });
      });

      test('the teammate it is ringing turns it down, and the agent still has the call', async () => {
        const { flow, realtime, twilio, telephony } = await transferringCall();

        await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
          'decline-offer',
        );

        expect(twilio.hangups()).toEqual([]);
        expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
          ['user-2'],
          'CAcall1',
        );
        const state = await telephony.getCallState('CAcall1');
        expect(state).toMatchObject({
          ending: false,
          callerLegUuid: 'CAcall1',
          agentLegUuid: 'CAleg1',
          activeAgentUserId: 'user-1',
        });
        expect(state?.pendingTransferToUserId).toBeUndefined();
      });

      test('the agent who handed the call over cannot end it for the teammate and the other party', async () => {
        const { flow, twilio, telephony } = await handedOverCall();
        const hungUpByTheHandover = twilio.hangups();
        expect(hungUpByTheHandover).toEqual(['CAleg1']);

        // Their leg is released, not yet reported gone: what they hang up is it.
        await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
          'release-leg',
        );
        expect(twilio.hangups()).toEqual(['CAleg1', 'CAleg1']);

        // Once it is gone they have no leg on the call, though they still
        // see it in their history.
        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });
        await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
          'not-on-call',
        );

        expect(twilio.hangups()).toEqual(['CAleg1', 'CAleg1']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: false,
          callerLegUuid: 'CAcall1',
          agentLegUuid: 'CAleg2',
          activeAgentUserId: 'user-2',
        });
      });

      test('the teammate who took the call ends it', async () => {
        const { flow, twilio } = await handedOverCall();

        await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
          'end-call',
        );

        expect(twilio.hangups()).toEqual(
          expect.arrayContaining(['CAcall1', 'CAleg2']),
        );
      });
    });

    test('the agent who dialed out ends the call before the number answers', async () => {
      const { flow, twilio, telephony } = buildFlow();
      await dialOut(flow);
      await settle();

      await expect(flow.hangUp('CAagent1', 'user-1')).resolves.toBe('end-call');

      expect(twilio.hangups()).toContain('CAagent1');
      await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject({
        ending: true,
      });
    });

    test('the next member of a fixed order is rung when the one ringing hangs up', async () => {
      const { flow, twilio, telephony } = buildFlow({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      // user-2 is not rung until user-1's turn is over.
      await expect(flow.hangUp('CAcall1', 'user-2')).resolves.toBe(
        'not-on-call',
      );
      await expect(flow.hangUp('CAcall1', 'user-1')).resolves.toBe(
        'decline-offer',
      );

      expect(twilio.hangups()).toEqual([]);
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({
        ending: false,
        callerLegUuid: 'CAcall1',
        currentQueueIndex: 1,
      });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
    });

    test('says so when the call is already gone', async () => {
      const { flow, twilio } = buildFlow();

      await expect(flow.hangUp('CAcall9', 'user-1', 'CAleg9')).resolves.toBe(
        'call-gone',
      );

      expect(twilio.hangups()).toEqual([]);
    });
  });

  describe('outbound calls', () => {
    describe('the grant', () => {
      test('is issued to a member for a department line, and is the only thing the softphone gets', async () => {
        const { flow, routing, store } = buildFlow();

        const result = await flow.grantOutboundCall({
          userId: 'user-1',
          to: customer,
          fromNumber: line,
        });

        expect(routing.lookupByPhone).toHaveBeenCalledWith(line);
        expect(result).toEqual({
          ok: true,
          grant: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
          expiresInSeconds: 60,
        });
        // What the store keeps is the decision; the token names none of it.
        expect([...store.values()].map((value) => JSON.parse(value))).toEqual([
          {
            userId: 'user-1',
            to: customer,
            fromNumber: line,
            departmentId: 'dept-1',
            departmentName: 'Support',
            createdAt: expect.any(String),
          },
        ]);
      });

      test.each([
        {
          name: 'a line the agent does not answer',
          userId: 'user-9',
          routing: department,
          refusal: 'line-not-allowed',
        },
        {
          name: 'a number that is not ours',
          userId: 'user-1',
          routing: null,
          refusal: 'line-unavailable',
        },
        {
          name: 'a line that does not do voice',
          userId: 'user-1',
          routing: { ...department, voiceEnabled: false },
          refusal: 'line-without-voice',
        },
      ])(
        'is refused for $name, and nothing is kept',
        async ({ userId, routing, refusal }) => {
          const { flow, store } = buildFlow({ routing });

          await expect(
            flow.grantOutboundCall({ userId, to: customer, fromNumber: line }),
          ).resolves.toEqual({ ok: false, refusal });
          expect(store.size).toBe(0);
        },
      );
    });

    test('dials the number from the granted line while the agent waits in the conference', async () => {
      const { flow, events, realtime, twilio, telephony } = buildFlow();

      const twiml = await dialOut(flow);
      await settle();

      expect(twiml).toContain('<Conference');
      expect(realtime.trackCallParticipants).toHaveBeenCalledWith('CAagent1', [
        'user-1',
      ]);
      // The record is from the line and belongs to its department; the agent
      // is the user, never the `from`.
      expect(events.callIncoming).toHaveBeenCalledWith({
        conversationUuid: 'CAagent1',
        from: line,
        to: customer,
        direction: 'outbound',
        agentLegUuid: 'CAagent1',
        departmentId: 'dept-1',
        userId: 'user-1',
      });
      expect(twilio.created).toEqual([
        expect.objectContaining({ to: customer, from: line }),
      ]);
      await expect(telephony.getCallState('CAagent1')).resolves.toMatchObject({
        direction: 'outbound',
        from: line,
        to: customer,
        departmentId: 'dept-1',
        externalLegUuid: 'CAleg1',
      });
    });

    test('a call from a direct line belongs to no department', async () => {
      const { flow, events, twilio } = buildFlow({ routing: directLine });

      await dialOut(flow);
      await settle();

      expect(events.callIncoming).toHaveBeenCalledWith({
        conversationUuid: 'CAagent1',
        from: line,
        to: customer,
        direction: 'outbound',
        agentLegUuid: 'CAagent1',
        departmentId: undefined,
        userId: 'user-1',
      });
      expect(twilio.created).toEqual([
        expect.objectContaining({ to: customer, from: line }),
      ]);
    });

    test('the call is what was granted; the routing is not asked again', async () => {
      const { flow, routing, events, twilio } = buildFlow();
      const grant = await grantFor(flow);
      routing.lookupByPhone.mockClear();

      await flow.startOutboundCall({
        callSid: 'CAagent1',
        from: 'client:user-1',
        grant,
      });
      await settle();

      expect(routing.lookupByPhone).not.toHaveBeenCalled();
      expect(events.callIncoming).toHaveBeenCalledWith(
        expect.objectContaining({ from: line, to: customer, userId: 'user-1' }),
      );
      expect(twilio.created).toEqual([
        expect.objectContaining({ to: customer, from: line }),
      ]);
    });

    test.each([
      {
        name: 'a call without a grant',
        request: async () => ({ from: 'client:user-1', grant: undefined }),
        heard: 'Please start it again from the softphone.',
      },
      {
        name: 'a grant that was never issued',
        request: async () => ({ from: 'client:user-1', grant: 'made-up' }),
        heard: 'Please start it again from the softphone.',
      },
      {
        name: 'a grant issued to someone else',
        request: async (flow: CallFlow) => ({
          from: 'client:user-2',
          grant: await grantFor(flow),
        }),
        heard: 'It did not come from the softphone it was granted to.',
      },
      {
        name: 'a caller that is not a softphone',
        request: async (flow: CallFlow) => ({
          from: '+15555550101',
          grant: await grantFor(flow),
        }),
        heard: 'It did not come from the softphone it was granted to.',
      },
    ])(
      'refuses $name: the agent hears why and nobody is dialed',
      async ({ request, heard }) => {
        const { flow, events, realtime, twilio, telephony } = buildFlow();

        const twiml = await flow.startOutboundCall({
          callSid: 'CAagent1',
          ...(await request(flow)),
        });
        await settle();

        expect(twiml).toContain('Your call was not placed.');
        expect(twiml).toContain(heard);
        expect(twiml).toContain('<Hangup/>');
        expect(twiml).not.toContain('<Conference');
        expect(twilio.created).toEqual([]);
        expect(events.callIncoming).not.toHaveBeenCalled();
        expect(realtime.trackCallParticipants).not.toHaveBeenCalled();
        await expect(telephony.getCallState('CAagent1')).resolves.toBeNull();
      },
    );

    test('a grant places one call: the second call on it is refused', async () => {
      const { flow, twilio } = buildFlow();
      const grant = await grantFor(flow);

      const first = await flow.startOutboundCall({
        callSid: 'CAagent1',
        from: 'client:user-1',
        grant,
      });
      const second = await flow.startOutboundCall({
        callSid: 'CAagent2',
        from: 'client:user-1',
        grant,
      });
      await settle();

      expect(first).toContain('<Conference');
      expect(second).toContain('Your call was not placed.');
      expect(twilio.created).toHaveLength(1);
    });

    test('a grant older than its life is refused even when the store still had it', async () => {
      vi.useFakeTimers();
      try {
        const { flow, twilio } = buildFlow();
        const grant = await grantFor(flow);
        vi.advanceTimersByTime(61_000);

        const twiml = await flow.startOutboundCall({
          callSid: 'CAagent1',
          from: 'client:user-1',
          grant,
        });

        expect(twiml).toContain('Starting it took too long.');
        expect(twilio.created).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    test('starts when the number answers and ends when it hangs up', async () => {
      const clock = holdTheClock();
      const { flow, events, twilio } = buildFlow();
      await dialOut(flow);
      await settle();
      // Rung for 12 seconds before the number answered: not talk time.
      clock(12);

      await flow.handleConferenceEvent({
        conversationUuid: 'CAagent1',
        event: 'participant-join',
        legUuid: 'CAleg1',
        participantLabel: 'external|%2B15555550199|nonce',
      });
      expect(events.callStarted).toHaveBeenCalledWith(
        expect.objectContaining({
          direction: 'outbound',
          from: line,
          to: customer,
          userId: 'user-1',
          departmentId: 'dept-1',
          externalLegUuid: 'CAleg1',
        }),
      );
      clock(30);

      await flow.handleCallStatus({
        conversationUuid: 'CAagent1',
        legUuid: 'CAleg1',
        status: 'completed',
        duration: 37,
      });
      expect(twilio.hangups()).toEqual(['CAagent1']);
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed', duration: 30 }),
      );
    });

    test('reports the start only once, however often the number is reported joining', async () => {
      const { flow, events } = await answeredOutboundCall();

      await flow.handleConferenceEvent({
        conversationUuid: 'CAagent1',
        event: 'participant-join',
        legUuid: 'CAleg1',
        participantLabel: 'external|%2B15555550199|nonce',
      });

      expect(events.callStarted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ direction: 'outbound', userId: 'user-1' }),
      );
    });

    test('does not report a start naming nobody when no agent is on the call, and says so', async () => {
      const { flow, events, telephony, log } = buildFlow();
      await dialOut(flow);
      await settle();
      await telephony.updateCallState('CAagent1', (draft) => {
        draft.activeAgentUserId = undefined;
        draft.targetUserId = undefined;
        return { result: undefined };
      });

      await flow.handleConferenceEvent({
        conversationUuid: 'CAagent1',
        event: 'participant-join',
        legUuid: 'CAleg1',
        participantLabel: 'external|%2B15555550199|nonce',
      });

      expect(events.callStarted).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(
        { conversationUuid: 'CAagent1' },
        expect.stringContaining('no agent on it'),
      );
    });

    test('stops ringing the number when the agent hangs up before it answers', async () => {
      const { flow, events, twilio, telephony, claimsOf } = buildFlow();
      await dialOut(flow);
      await settle();

      await flow.handleCallStatus({
        conversationUuid: 'CAagent1',
        legUuid: 'CAagent1',
        status: 'completed',
        duration: 20,
      });

      expect(twilio.hangups()).toEqual(['CAleg1']);
      // The agent's 20 seconds were all ringing.
      expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ duration: 0 }),
      );
      expect(claimsOf('user-1')).toEqual([]);
      await expect(telephony.getCallState('CAagent1')).resolves.toBeNull();
    });

    test('fails the call when the number cannot be dialed', async () => {
      const { flow, events, twilio } = buildFlow();
      twilio.failWith(customer, new Error('Twilio rejected the dial'));

      await dialOut(flow);
      await settle();

      expect(twilio.hangups()).toEqual(['CAagent1']);
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed' }),
      );
    });
  });

  describe('ring orders', () => {
    const members = ['user-1', 'user-2', 'user-3'];

    /** A three-member department that rings one member at a time. */
    function oneAtATime(
      openHoursRoutingType: 'FIXED_ORDER' | 'ROUND_ROBIN' | 'LONGEST_IDLE',
    ): CachedRouting {
      return {
        ...department,
        userIds: members,
        orderedUsers: members.map((userId, order) => ({ userId, order })),
        settings: { ...settings, openHoursRoutingType },
      };
    }

    /** A caller rings the department, on its own call. */
    const rings = (flow: CallFlow, conversationUuid: string) =>
      flow.acceptInboundCall({
        callSid: conversationUuid,
        from: caller,
        to: businessNumber,
      });

    /** The caller of a call gives up, or hangs up on whoever answered. */
    const callerHangsUp = (flow: CallFlow, conversationUuid: string) =>
      flow.handleConferenceEvent({
        conversationUuid,
        event: 'participant-leave',
        legUuid: conversationUuid,
        participantLabel: 'caller|%2B15555550101|nonce',
      });

    /** Who the call rings now. */
    const ringing = async (
      { telephony }: Pick<FlowContext, 'telephony'>,
      conversationUuid = 'CAcall1',
    ) =>
      Object.keys(
        (await telephony.getCallState(conversationUuid))?.rings ?? {},
      );

    test('round robin starts each call one member further on, wrapping round', async () => {
      const context = buildFlow({
        routing: oneAtATime('ROUND_ROBIN'),
        online: members,
      });
      const firstRung: string[][] = [];

      for (const call of ['CAcall1', 'CAcall2', 'CAcall3', 'CAcall4']) {
        await rings(context.flow, call);
        firstRung.push(await ringing(context, call));
        await callerHangsUp(context.flow, call);
      }

      expect(firstRung).toEqual([
        ['user-1'],
        ['user-2'],
        ['user-3'],
        ['user-1'],
      ]);
    });

    test('round robin goes on down the order from where the call started, wrapping round', async () => {
      const context = buildFlow({
        routing: oneAtATime('ROUND_ROBIN'),
        online: members,
      });
      await rings(context.flow, 'CAcall0');
      await callerHangsUp(context.flow, 'CAcall0');
      await rings(context.flow, 'CAcall1');
      const rungInTurn = [await ringing(context)];

      await ringsRunOut(context.flow);
      rungInTurn.push(await ringing(context));
      await context.flow.declineOfferedCall('CAcall1', 'user-3');
      rungInTurn.push(await ringing(context));

      expect(rungInTurn).toEqual([['user-2'], ['user-3'], ['user-1']]);
      expect(context.twilio.redirects()).toHaveLength(0);
    });

    test('round robin passes over a member who cannot be rung, and still moves the start on', async () => {
      const context = buildFlow({
        routing: oneAtATime('ROUND_ROBIN'),
        online: members,
      });
      context.occupyElsewhere('user-1');

      await rings(context.flow, 'CAcall1');
      const first = await ringing(context, 'CAcall1');
      await callerHangsUp(context.flow, 'CAcall1');
      context.lapseClaims();
      await rings(context.flow, 'CAcall2');

      expect(first).toEqual(['user-2']);
      // user-1 is free again, but the second call's turn starts at user-2:
      // the first call took user-1's turn whether or not it could ring them.
      await expect(ringing(context, 'CAcall2')).resolves.toEqual(['user-2']);
    });

    test('longest idle rings first whoever ended their last call the longest ago', async () => {
      holdTheClock();
      const context = buildFlow({
        routing: oneAtATime('LONGEST_IDLE'),
        online: members,
      });
      const firstRung: string[][] = [];
      /** The call rings, the member it rings first answers, and it ends. */
      const answeredAndEnded = async (call: string) => {
        await rings(context.flow, call);
        const [first] = await ringing(context, call);
        if (!first) throw new Error(`${call} rang nobody`);
        firstRung.push([first]);
        await answers(context, first, call);
        context.ringOrderClock.now += 60_000;
        await callerHangsUp(context.flow, call);
      };

      // Nobody has ended a call yet: the member order breaks the tie.
      await answeredAndEnded('CAcall1');
      // user-1 has; the others, idle the longest, keep the member order.
      await answeredAndEnded('CAcall2');
      await answeredAndEnded('CAcall3');
      // Everybody has: user-1 ended theirs first.
      await answeredAndEnded('CAcall4');

      expect(firstRung).toEqual([
        ['user-1'],
        ['user-2'],
        ['user-3'],
        ['user-1'],
      ]);
      const ends = await context.ringOrders.lastCallEnds(members);
      expect((ends.get('user-2') ?? 0) < (ends.get('user-3') ?? 0)).toBe(true);
      expect((ends.get('user-3') ?? 0) < (ends.get('user-1') ?? 0)).toBe(true);
    });

    test('a ring nobody answered and a decline are not a call ended: idleness is from talking', async () => {
      const context = buildFlow({
        routing: oneAtATime('LONGEST_IDLE'),
        online: members,
      });
      await rings(context.flow, 'CAcall1');
      await ringsRunOut(context.flow);
      await context.flow.declineOfferedCall('CAcall1', 'user-2');
      await callerHangsUp(context.flow, 'CAcall1');

      await expect(context.ringOrders.lastCallEnds(members)).resolves.toEqual(
        new Map(),
      );
    });

    test('a member who talked on a call they placed is idle from when it ended', async () => {
      const { flow, ringOrders, ringOrderClock } = await answeredOutboundCall();
      ringOrderClock.now += 90_000;

      await flow.handleCallStatus({
        conversationUuid: 'CAagent1',
        legUuid: 'CAagent1',
        status: 'completed',
      });

      await expect(ringOrders.lastCallEnds(['user-1'])).resolves.toEqual(
        new Map([['user-1', ringOrderClock.now]]),
      );
    });

    test('round robin rings from the first member when its turn cannot be taken', async () => {
      const context = buildFlow({
        routing: oneAtATime('ROUND_ROBIN'),
        online: members,
      });
      await rings(context.flow, 'CAcall0');
      await callerHangsUp(context.flow, 'CAcall0');
      vi.spyOn(context.ringOrders, 'takeRoundRobinStart').mockRejectedValue(
        new Error('Could not take a round-robin turn'),
      );

      const twiml = await rings(context.flow, 'CAcall1');

      expect(twiml).toContain('<Conference');
      await expect(ringing(context)).resolves.toEqual(['user-1']);
      await ringsRunOut(context.flow);
      await expect(ringing(context)).resolves.toEqual(['user-2']);
      expect(context.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationUuid: 'CAcall1',
          strategy: 'ROUND_ROBIN',
        }),
        'Could not read the ring order; ringing the member order from the first member',
      );
    });

    test('longest idle rings in the member order when the last calls cannot be read', async () => {
      const context = buildFlow({
        routing: oneAtATime('LONGEST_IDLE'),
        online: members,
      });
      // Read, user-1 would ring last.
      await context.ringOrders.recordCallEnds(['user-1']);
      vi.spyOn(context.ringOrders, 'lastCallEnds').mockRejectedValue(
        new Error('Unexpected reply to the last call ends'),
      );

      const twiml = await rings(context.flow, 'CAcall1');

      expect(twiml).toContain('<Conference');
      await expect(ringing(context)).resolves.toEqual(['user-1']);
      expect(context.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationUuid: 'CAcall1',
          strategy: 'LONGEST_IDLE',
        }),
        'Could not read the ring order; ringing the member order from the first member',
      );
    });

    test('a last call end that cannot be recorded is only warned about, and the call still lets everybody go', async () => {
      const context = await transferringCall();
      const { flow, realtime, claimsOf, log, ringOrders } = context;
      vi.spyOn(ringOrders, 'recordCallEnds').mockRejectedValue(
        new Error('Redis is down'),
      );

      await callerHangsUp(flow, 'CAcall1');

      expect(ringOrders.recordCallEnds).toHaveBeenCalledWith(['user-1']);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationUuid: 'CAcall1',
          userIds: ['user-1'],
        }),
        'Failed to record when users last ended a call',
      );
      // The ring of the teammate the call was handed to is withdrawn, and
      // nobody is kept on a call that is over.
      expect(realtime.withdrawOffer).toHaveBeenCalledWith(
        ['user-2'],
        'CAcall1',
      );
      expect(claimsOf('user-1')).toEqual([]);
      expect(claimsOf('user-2')).toEqual([]);
      await expect(
        context.telephony.getCallState('CAcall1'),
      ).resolves.toBeNull();
    });

    test('a call a member placed that nobody answered is not a call they talked on', async () => {
      const { flow, ringOrders, telephony } = buildFlow();
      await dialOut(flow);
      await settle();

      await flow.handleCallStatus({
        conversationUuid: 'CAagent1',
        legUuid: 'CAagent1',
        status: 'completed',
      });

      await expect(telephony.getCallState('CAagent1')).resolves.toBeNull();
      await expect(ringOrders.lastCallEnds(['user-1'])).resolves.toEqual(
        new Map(),
      );
    });

    test.each(['ROUND_ROBIN', 'LONGEST_IDLE'] as const)(
      '%s moves on when a member does not answer or declines, ringing each member once',
      async (order) => {
        const context = buildFlow({
          routing: oneAtATime(order),
          online: members,
        });
        await rings(context.flow, 'CAcall1');
        const rungInTurn = [await ringing(context)];

        await ringsRunOut(context.flow);
        rungInTurn.push(await ringing(context));
        const [second] = rungInTurn[1] ?? [];
        if (!second) throw new Error('The call did not move on');
        await context.flow.declineOfferedCall('CAcall1', second);
        rungInTurn.push(await ringing(context));

        expect(rungInTurn).toEqual([['user-1'], ['user-2'], ['user-3']]);
        expect(context.realtime.withdrawOffer).toHaveBeenCalledTimes(2);
        expect(context.twilio.redirects()).toHaveLength(0);
      },
    );

    test.each(['FIXED_ORDER', 'ROUND_ROBIN', 'LONGEST_IDLE'] as const)(
      '%s with nobody left to ring sends the caller to voicemail as one missed call',
      async (order) => {
        const context = buildFlow({
          routing: oneAtATime(order),
          online: members,
        });
        await rings(context.flow, 'CAcall1');

        await ringsRunOut(context.flow);
        await ringsRunOut(context.flow);
        expect(context.twilio.redirects()).toHaveLength(0);
        await ringsRunOut(context.flow);

        expect(context.twilio.redirects()).toEqual([
          expect.objectContaining({
            legUuid: 'CAcall1',
            params: { twiml: expect.stringContaining('<Record') },
          }),
        ]);
        expect(context.events.callMissed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ reason: 'voicemail' }),
        );
      },
    );

    test.each(['FIXED_ORDER', 'ROUND_ROBIN', 'LONGEST_IDLE'] as const)(
      '%s with nobody who can be rung answers with the same words at once',
      async (order) => {
        const context = buildFlow({ routing: oneAtATime(order), online: [] });

        const twiml = await rings(context.flow, 'CAcall1');

        expect(twiml).toContain('<Record');
        expect(context.realtime.offerCall).toHaveBeenCalled();
        expect(context.events.callMissed).toHaveBeenCalledOnce();
      },
    );

    test('every one-at-a-time order answers nobody being available with the same words', async () => {
      const said = await Promise.all(
        (['FIXED_ORDER', 'ROUND_ROBIN', 'LONGEST_IDLE'] as const).map(
          async (order) => {
            const context = buildFlow({
              routing: oneAtATime(order),
              online: [],
            });
            const twiml = await rings(context.flow, 'CAcall1');
            return /<Say[^>]*>([^<]*)<\/Say>/.exec(twiml)?.[1];
          },
        ),
      );

      expect(said[0]).toBeDefined();
      expect(new Set(said).size).toBe(1);
    });
  });

  describe('what the caller hears while the call rings', () => {
    const waitRoute =
      'waitUrl="https://calls.example.com/webhooks/twilio/voice/wait?conversationUuid=CAcall1"';

    test.each([
      ['everybody at once', department],
      [
        'one member at a time',
        {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'ROUND_ROBIN' },
        } satisfies CachedRouting,
      ],
      ['a member’s own number', directLine],
    ])(
      'a call that rings %s waits on the wait route',
      async (_ring, routing) => {
        const { flow } = buildFlow({ routing });

        const twiml = await flow.acceptInboundCall({
          callSid: 'CAcall1',
          from: caller,
          to: businessNumber,
        });

        expect(twiml).toContain(waitRoute);
        expect(twiml).toContain('waitMethod="POST"');
      },
    );

    test('rings until the first ring ends, then plays the hold music while the call moves on', async () => {
      const { flow } = buildFlow({
        routing: {
          ...department,
          settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
        },
      });
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      const heard = [await flow.waitingSoundOf('CAcall1')];

      await ringsRunOut(flow);
      heard.push(await flow.waitingSoundOf('CAcall1'));

      expect(heard).toEqual(['ringing', 'music']);
    });

    test('a decline that ends the first ring turns the ringing into music too', async () => {
      const { flow } = buildFlow();
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      await flow.declineOfferedCall('CAcall1', 'user-1');
      await expect(flow.waitingSoundOf('CAcall1')).resolves.toBe('ringing');
      await flow.declineOfferedCall('CAcall1', 'user-2');

      await expect(flow.waitingSoundOf('CAcall1')).resolves.toBe('music');
    });

    test('a call forwarded outside waits to the hold music, as before', async () => {
      const { flow } = buildFlow({
        routing: {
          ...department,
          settings: {
            ...settings,
            is24Hours: false,
            closedHoursRoutingType: 'EXTERNAL_NUMBER',
            closedHoursExternalNumber: '+15555550150',
          },
        },
      });

      const twiml = await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await settle();

      expect(twiml).toContain(
        'waitUrl="http://com.twilio.music.classical.s3.amazonaws.com/BusyStrings.mp3"',
      );
      expect(twiml).not.toContain('voice/wait');
    });
  });

  describe('availability', () => {
    const inbound = { callSid: 'CAcall1', from: caller, to: businessNumber };
    const fixedOrder: CachedRouting = {
      ...department,
      settings: { ...settings, openHoursRoutingType: 'FIXED_ORDER' },
    };

    test('a department ring leaves out members who are busy or not to be disturbed', async () => {
      const context = buildFlow({ online: ['user-1', 'user-2', 'user-3'] });
      context.routing.lookupByPhone.mockResolvedValue({
        ...department,
        userIds: ['user-1', 'user-2', 'user-3'],
      });
      context.occupyElsewhere('user-1');
      context.doNotDisturb.add('user-3');

      const twiml = await context.flow.acceptInboundCall(inbound);

      expect(twiml).toContain('<Conference');
      expect(context.twilio.created).toEqual([]);
      const state = await context.telephony.getCallState('CAcall1');
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
      expect(context.claimsOf('user-2')).toEqual(['CAcall1']);
      expect(context.claimsOf('user-1')).toEqual(['CAelsewhere']);
      expect(context.claimsOf('user-3')).toEqual([]);
    });

    test('a department whose members are all taken answers with its fallback at once', async () => {
      const { flow, events, twilio, occupyElsewhere, doNotDisturb } = buildFlow(
        { online: ['user-1', 'user-2'] },
      );
      occupyElsewhere('user-1');
      doNotDisturb.add('user-2');

      const twiml = await flow.acceptInboundCall(inbound);

      expect(twiml).toContain('Nobody is available right now');
      expect(twiml).toContain('<Record');
      expect(twilio.created).toEqual([]);
      expect(events.callMissed).toHaveBeenCalledTimes(1);
    });

    test('a fixed order passes over a busy member to the next one', async () => {
      const { flow, realtime, telephony, occupyElsewhere } = buildFlow({
        routing: fixedOrder,
        online: ['user-1', 'user-2'],
      });
      occupyElsewhere('user-1');

      await flow.acceptInboundCall(inbound);

      expect(realtime.offerCall).toHaveBeenLastCalledWith(
        ['user-2'],
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
      );
      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ currentQueueIndex: 1 });
      expect(Object.keys(state?.rings ?? {})).toEqual(['user-2']);
    });

    test('a fixed order with everybody taken answers with its fallback at once', async () => {
      const { flow, twilio, occupyElsewhere, doNotDisturb } = buildFlow({
        routing: fixedOrder,
        online: ['user-1', 'user-2'],
      });
      occupyElsewhere('user-1');
      doNotDisturb.add('user-2');

      const twiml = await flow.acceptInboundCall(inbound);

      expect(twiml).toContain('<Record');
      expect(twilio.created).toEqual([]);
    });

    test.each(['busy', 'dnd'] as const)(
      'a direct call to a user who is %s goes to voicemail without ringing',
      async (reason) => {
        const context = buildFlow({ routing: directLine, online: ['user-1'] });
        if (reason === 'busy') {
          context.occupyElsewhere('user-1');
        } else {
          context.doNotDisturb.add('user-1');
        }

        const twiml = await context.flow.acceptInboundCall(inbound);

        expect(twiml).toContain('The person you are calling is unavailable');
        expect(context.twilio.created).toEqual([]);
        expect(context.events.callMissed).toHaveBeenCalledTimes(1);
        await expect(
          context.telephony.getCallState('CAcall1'),
        ).resolves.toMatchObject({ voicemail: true });
      },
    );

    test.each([
      ['busy', 'target-busy'],
      ['dnd', 'target-dnd'],
    ] as const)(
      'refuses a transfer to a teammate who is %s, without holding or ringing anybody',
      async (reason, refusal) => {
        const context = await answeredCall();
        context.online.add('user-2');
        if (reason === 'busy') {
          // Already talking on another call: the transfer used to ring them
          // anyway, and their Answer did nothing.
          context.occupyElsewhere('user-2');
        } else {
          context.doNotDisturb.add('user-2');
        }

        await expect(
          context.flow.transferCall(agent, 'user-2'),
        ).resolves.toEqual({ ok: false, refusal });

        expect(context.twilio.holds()).toEqual([]);
        expect(context.twilio.created).toHaveLength(0);
        expect(context.realtime.notifyTransferOutcome).not.toHaveBeenCalled();
        const state = await context.telephony.getCallState('CAcall1');
        expect(state?.pendingTransferToUserId).toBeUndefined();
        expect(state?.transferOriginLegUuid).toBeUndefined();
        // The call is the agent's to control again.
        await expect(context.flow.holdCall(agent, true)).resolves.toMatchObject(
          {
            ok: true,
          },
        );
      },
    );

    test('an agent on do not disturb may still dial out, and is claimed from the dial', async () => {
      const { flow, realtime, twilio, doNotDisturb, claimsOf } = buildFlow();
      doNotDisturb.add('user-1');

      await dialOut(flow);
      await settle();

      expect(realtime.occupy).toHaveBeenCalledWith('CAagent1', ['user-1']);
      expect(claimsOf('user-1')).toEqual(['CAagent1']);
      expect(twilio.created).toEqual([
        expect.objectContaining({ to: customer }),
      ]);
    });

    describe('claims', () => {
      test('the members who lost a ring are let go when somebody answers', async () => {
        const context = buildFlow();
        const { flow, claimsOf } = context;
        await flow.acceptInboundCall(inbound);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);

        await answers(context, 'user-2');

        expect(claimsOf('user-1')).toEqual([]);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);
      });

      test('a member who declines is let go at once, before Twilio reports the leg', async () => {
        const { flow, claimsOf } = buildFlow();
        await flow.acceptInboundCall(inbound);

        await flow.declineOfferedCall('CAcall1', 'user-2');

        expect(claimsOf('user-2')).toEqual([]);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('every member is let go when the ring times out', async () => {
        const { flow, claimsOf } = buildFlow();
        await flow.acceptInboundCall(inbound);

        await ringsRunOut(flow);

        expect(claimsOf('user-1')).toEqual([]);
        expect(claimsOf('user-2')).toEqual([]);
      });

      test('a member whose turn in the order ran out is let go, and the next one is claimed', async () => {
        const { flow, claimsOf } = buildFlow({ routing: fixedOrder });
        await flow.acceptInboundCall(inbound);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
        expect(claimsOf('user-2')).toEqual([]);

        await ringsRunOut(flow);

        expect(claimsOf('user-1')).toEqual([]);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);
      });

      test('the agent is let go when the call ends', async () => {
        const { flow, claimsOf } = await answeredCall();

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });

        expect(claimsOf('user-1')).toEqual([]);
      });

      test('an outbound call that could not be dialed lets its agent go', async () => {
        const { flow, twilio, claimsOf } = buildFlow();
        twilio.failWith(customer, new Error('Twilio rejected the dial'));

        await dialOut(flow);
        await settle();

        expect(claimsOf('user-1')).toEqual([]);
      });

      test('a transfer claims both agents while it rings, and the agent who handed it over until their leg is gone', async () => {
        const context = await transferringCall();
        const { claimsOf, flow, twilio, telephony } = context;
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);

        await answers(context, 'user-2');

        // Their leg is being hung up, and their softphone is still on it.
        expect(twilio.hangups()).toEqual(['CAleg1']);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);

        await flow.handleCallStatus({
          conversationUuid: 'CAcall1',
          legUuid: 'CAleg1',
          status: 'completed',
        });

        expect(claimsOf('user-1')).toEqual([]);
        expect(claimsOf('user-2')).toEqual(['CAcall1']);
        // Their leg leaving is not the call ending.
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          agentLegUuid: 'CAleg2',
          activeAgentUserId: 'user-2',
        });
      });

      test('an unanswered transfer lets the teammate go and leaves the caller with the agent', async () => {
        const { flow, claimsOf, telephony } = await transferringCall();

        await ringsRunOut(flow);

        expect(claimsOf('user-2')).toEqual([]);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          held: false,
          agentLegUuid: 'CAleg1',
        });
      });

      test('keeps renewing the claims of every call still going', async () => {
        const { flow, realtime, telephony, sets } = await answeredCall();
        await telephony.createCallState({
          conversationUuid: 'CAgone',
          conversationName: 'call-CAgone',
          direction: 'inbound',
          routingType: 'DEPARTMENT',
          from: caller,
          to: businessNumber,
          agentLegs: {},
          pendingAgentLegUuids: [],
          answered: false,
          voicemail: false,
          ending: false,
          createdAt: '2026-09-23T12:00:00.000Z',
        });
        // Its state expired without anybody removing it.
        await telephony.updateCallState('CAgone', () => ({
          result: undefined,
          remove: true,
        }));
        sets.get('telephony:calls')?.add('CAgone');

        await flow.renewClaims();

        expect(realtime.renew).toHaveBeenCalledExactlyOnceWith('CAcall1', [
          'user-1',
        ]);
        await expect(telephony.liveCallIds()).resolves.toEqual(['CAcall1']);
      });

      test('a renewal claims again the agent of a call whose claim ran out', async () => {
        const { flow, claimsOf, lapseClaims } = await answeredCall();
        lapseClaims();

        await flow.renewClaims();

        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('a member who declined is not claimed again by a renewal', async () => {
        const { flow, realtime, claimsOf } = buildFlow();
        await flow.acceptInboundCall(inbound);
        await flow.declineOfferedCall('CAcall1', 'user-2');

        // The decline ended their ring in the call's state, which is what a
        // renewal reads.
        await flow.renewClaims();

        expect(realtime.renew).toHaveBeenCalledExactlyOnceWith('CAcall1', [
          'user-1',
        ]);
        expect(claimsOf('user-2')).toEqual([]);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('a renewal that crosses a change letting somebody go lets them go again', async () => {
        const { flow, realtime, claimsOf, occupyElsewhere } =
          await transferringCall();
        realtime.renew.mockImplementationOnce(
          async (conversationUuid, userIds) => {
            // The teammate turns the transfer down between the renewal's read
            // and its write.
            await flow.declineOfferedCall('CAcall1', 'user-2');
            for (const userId of userIds) {
              occupyElsewhere(userId, conversationUuid);
            }
          },
        );

        await flow.renewClaims();

        expect(realtime.renew).toHaveBeenCalledExactlyOnceWith('CAcall1', [
          'user-1',
          'user-2',
        ]);
        expect(claimsOf('user-2')).toEqual([]);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('reconciling asks Twilio about every leg and leaves a call whose legs are all up alone', async () => {
        const { flow, twilio, events, claimsOf } = await answeredCall();

        await flow.reconcileWithTwilio();

        expect([...twilio.fetched].sort()).toEqual(['CAcall1', 'CAleg1']);
        expect(twilio.hangups()).toEqual([]);
        expect(events.callEnded).not.toHaveBeenCalled();
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('reconciling ends a call whose end Twilio never reported, and lets its agent go', async () => {
        const { flow, twilio, events, telephony, claimsOf } =
          await answeredCall();
        twilio.reportLeg('CAcall1', 'completed');

        await flow.reconcileWithTwilio();

        expect(twilio.hangups()).toEqual(['CAleg1']);
        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            conversationUuid: 'CAcall1',
            status: 'completed',
          }),
        );
        expect(claimsOf('user-1')).toEqual([]);
        await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
        await expect(telephony.liveCallIds()).resolves.toEqual([]);
      });

      test('a call whose end is found late lasts until Twilio says it ended', async () => {
        const talk = holdTheClock();
        const { flow, twilio, events } = await answeredCall();
        talk(60);
        twilio.reportLeg('CAcall1', 'completed', new Date());
        // Found by the reconciliation five minutes on.
        talk(300);

        await flow.reconcileWithTwilio();

        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 'completed', duration: 60 }),
        );
      });

      test('a call whose legs are all found over late ends when the first of them did', async () => {
        const talk = holdTheClock();
        const { flow, twilio, events } = await answeredOutboundCall();
        // The number hung up after a minute; the agent's leg stayed on alone.
        talk(60);
        twilio.reportLeg('CAleg1', 'completed', new Date());
        talk(240);
        twilio.reportLeg('CAagent1', 'completed', new Date());
        talk(60);

        await flow.reconcileWithTwilio();

        expect(events.callEnded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ duration: 60 }),
        );
      });

      test('a leg Twilio no longer knows is taken as gone', async () => {
        const { flow, twilio, events, telephony, claimsOf } =
          await answeredCall();
        twilio.forgetLeg('CAleg1');

        await flow.reconcileWithTwilio();

        expect(twilio.hangups()).toEqual(['CAcall1']);
        expect(events.callEnded).toHaveBeenCalledTimes(1);
        expect(claimsOf('user-1')).toEqual([]);
        await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      });

      test('a Twilio that fails while reconciling leaves the call as it was, still claimed', async () => {
        const { flow, twilio, log, claimsOf, lapseClaims } =
          await answeredCall();
        // The round at start, after an outage longer than a claim lasts,
        // with Twilio unreachable.
        lapseClaims();
        twilio.failWith(
          'CAcall1',
          Object.assign(new Error('Service Unavailable'), { status: 503 }),
        );

        await flow.renewClaims();
        await flow.reconcileWithTwilio();

        expect(claimsOf('user-1')).toEqual(['CAcall1']);
        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({ conversationUuid: 'CAcall1' }),
          'Failed to reconcile a call with Twilio',
        );
      });

      test('an ending call does not claim back a member whose ring lost', async () => {
        const context = buildFlow();
        const { flow, realtime, claimsOf } = context;
        await flow.acceptInboundCall(inbound);
        await answers(context, 'user-1');
        expect(claimsOf('user-2')).toEqual([]);
        await flow.endCall('CAcall1', 'user-1');

        await flow.renewClaims();

        expect(realtime.renew).toHaveBeenCalledExactlyOnceWith('CAcall1', [
          'user-1',
        ]);
        expect(claimsOf('user-2')).toEqual([]);
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('a renewal asks Twilio nothing', async () => {
        const { flow, twilio, events, claimsOf } = await answeredCall();
        twilio.reportLeg('CAcall1', 'completed');

        await flow.renewClaims();

        expect(twilio.fetched).toEqual([]);
        expect(events.callEnded).not.toHaveBeenCalled();
        expect(claimsOf('user-1')).toEqual(['CAcall1']);
      });

      test('one call that cannot be renewed does not keep the others from it', async () => {
        const { flow, online, realtime, log } = await answeredCall();
        online.add('user-2');
        await flow.acceptInboundCall({
          callSid: 'CAcall2',
          from: '+15555550103',
          to: businessNumber,
        });
        realtime.renew.mockRejectedValueOnce(new Error('Redis is away'));

        await flow.renewClaims();

        expect(realtime.renew).toHaveBeenCalledTimes(2);
        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({ conversationUuid: 'CAcall1' }),
          'Failed to renew the claims of a call',
        );
      });

      test('ending a call hangs up every leg, withdraws a transfer’s ring and lets the teammate go at once', async () => {
        const { flow, realtime, twilio, telephony, claimsOf } =
          await transferringCall();

        const state = await flow.endCall('CAcall1', 'user-1');

        expect(state).toMatchObject({
          ending: true,
          endingRequestedBy: 'user-1',
          pendingAgentLegUuids: [],
          pendingTransferToUserId: undefined,
        });
        expect(state?.rings).toBeUndefined();
        expect(twilio.hangups().sort()).toEqual(['CAcall1', 'CAleg1']);
        expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
          ['user-2'],
          'CAcall1',
        );
        expect(claimsOf('user-2')).toEqual([]);
        await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
          ending: true,
        });
      });

      test('an outbound call whose state could not be written lets its agent go', async () => {
        const { flow, failWritesTo, claimsOf } = buildFlow();
        failWritesTo(`${TELEPHONY.CALL_KEY_PREFIX}CAagent1`);

        await expect(dialOut(flow)).rejects.toThrow();

        expect(claimsOf('user-1')).toEqual([]);
      });

      describe('a ring the call ended before it was recorded', () => {
        const callerHangsUp = {
          conversationUuid: 'CAcall1',
          legUuid: 'CAcall1',
          status: 'completed',
        };

        /** Has `work` happen while the next offer is on its way to the softphones. */
        function whileOffering(
          { realtime }: Pick<FlowContext, 'realtime'>,
          work: () => Promise<unknown>,
        ): void {
          const offerCall = realtime.offerCall.getMockImplementation();
          if (!offerCall) {
            throw new Error('The fake realtime must offer calls');
          }
          realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
            await work();
            return offerCall(userIds, call);
          });
        }

        test('lets every member go when the caller hangs up while they are offered the call at once', async () => {
          const context = buildFlow();
          const { flow, telephony, events, realtime, claimsOf } = context;
          whileOffering(context, () => flow.handleCallStatus(callerHangsUp));

          await flow.acceptInboundCall(inbound);

          await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
          expect(claimsOf('user-1')).toEqual([]);
          expect(claimsOf('user-2')).toEqual([]);
          // The card they were shown is taken back: no ring will end it.
          expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
            ['user-1', 'user-2'],
            'CAcall1',
          );
          // Missed because the caller gave up, and only that: the ring that
          // found nobody to ring does not send them to voicemail as well.
          expect(events.callMissed).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ reason: 'caller-hung-up' }),
          );
        });

        test('lets every member go when the call is ended while they are offered it at once', async () => {
          const context = buildFlow();
          const { flow, events, realtime, telephony, claimsOf } = context;
          whileOffering(context, () => flow.endCall('CAcall1', 'user-9'));

          await flow.acceptInboundCall(inbound);

          expect(claimsOf('user-1')).toEqual([]);
          expect(claimsOf('user-2')).toEqual([]);
          expect(realtime.withdrawOffer).toHaveBeenCalledExactlyOnceWith(
            ['user-1', 'user-2'],
            'CAcall1',
          );
          expect(events.callMissed).not.toHaveBeenCalled();
          expect(
            (await telephony.getCallState('CAcall1'))?.rings,
          ).toBeUndefined();
        });

        test('lets the next member go when the caller hangs up while they are offered their turn', async () => {
          const context = buildFlow({ routing: fixedOrder });
          const { flow, telephony, realtime, claimsOf } = context;
          await flow.acceptInboundCall(inbound);
          whileOffering(context, () => flow.handleCallStatus(callerHangsUp));

          await ringsRunOut(flow);

          await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
          expect(claimsOf('user-1')).toEqual([]);
          expect(claimsOf('user-2')).toEqual([]);
          expect(realtime.withdrawOffer).toHaveBeenLastCalledWith(
            ['user-2'],
            'CAcall1',
          );
        });

        test('lets the teammate go when the call is ended while the transfer holds the caller', async () => {
          const { flow, twilio, telephony, online, claimsOf } =
            await answeredCall();
          online.add('user-2');
          twilio.whileHolding(async () => {
            twilio.whileHolding(async () => undefined);
            await flow.endCall('CAcall1', 'user-9');
          });

          await expect(
            flow.transferCall(agent, 'user-2'),
          ).resolves.toMatchObject({ ok: false });
          expect(claimsOf('user-2')).toEqual([]);

          for (const legUuid of ['CAleg1', 'CAcall1']) {
            await flow.handleCallStatus({
              conversationUuid: 'CAcall1',
              legUuid,
              status: 'completed',
            });
          }
          await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
          expect(claimsOf('user-1')).toEqual([]);
          expect(claimsOf('user-2')).toEqual([]);
        });

        test('lets the teammate go when the call is ended before the transfer’s offer claims them', async () => {
          const { flow, realtime, online, claimsOf } = await answeredCall();
          online.add('user-2');
          const offerCall = realtime.offerCall.getMockImplementation();
          if (!offerCall) {
            throw new Error('The fake realtime must offer calls');
          }
          realtime.offerCall.mockImplementationOnce(async (userIds, call) => {
            // Ending the call lets go of a teammate the offer has yet to
            // claim; the claim it takes next is recorded nowhere.
            await flow.endCall('CAcall1', 'user-9');
            return offerCall(userIds, call);
          });

          await expect(
            flow.transferCall(agent, 'user-2'),
          ).resolves.toMatchObject({ ok: false });

          expect(claimsOf('user-2')).toEqual([]);
        });
      });

      test('reconciling asks Twilio about a few calls at a time', async () => {
        // Nobody is online, so every call is in voicemail on its caller's
        // leg alone, and a leg asked about is a call being reconciled.
        const { flow, telephony } = buildFlow({
          routing: directLine,
          online: [],
        });
        const calls = Array.from(
          { length: 2 * RECONCILE_CONCURRENCY + 1 },
          (_, index) => `CAcall${index + 1}`,
        );
        for (const callSid of calls) {
          await flow.acceptInboundCall({
            callSid,
            from: caller,
            to: businessNumber,
          });
        }
        const asked: string[] = [];
        let asking = 0;
        let mostAtOnce = 0;
        vi.spyOn(telephony, 'fetchLegStatus').mockImplementation(
          async (legUuid) => {
            asked.push(legUuid);
            asking += 1;
            mostAtOnce = Math.max(mostAtOnce, asking);
            await settle();
            asking -= 1;
            return { status: 'in-progress' };
          },
        );

        await flow.reconcileWithTwilio();

        expect(asked.sort()).toEqual(calls.sort());
        expect(mostAtOnce).toBe(RECONCILE_CONCURRENCY);
      });

      test('reconciling takes no further call once told to stop, and finishes the ones under way', async () => {
        // In voicemail on its caller's leg alone, as above; Twilio reports
        // every leg over.
        const { flow, telephony, events } = buildFlow({
          routing: directLine,
          online: [],
        });
        const calls = Array.from(
          { length: 2 * RECONCILE_CONCURRENCY + 1 },
          (_, index) => `CAcall${index + 1}`,
        );
        for (const callSid of calls) {
          await flow.acceptInboundCall({
            callSid,
            from: caller,
            to: businessNumber,
          });
        }
        const stopping = new AbortController();
        const asked: string[] = [];
        vi.spyOn(telephony, 'fetchLegStatus').mockImplementation(
          async (legUuid) => {
            asked.push(legUuid);
            // The controller is told to stop while Twilio is being asked.
            stopping.abort();
            await settle();
            return { status: 'completed' };
          },
        );

        await flow.reconcileWithTwilio(stopping.signal);

        expect(asked).toHaveLength(RECONCILE_CONCURRENCY);
        // Each call it had started was seen through to its end.
        expect(events.callEnded).toHaveBeenCalledTimes(RECONCILE_CONCURRENCY);
        for (const callSid of asked) {
          await expect(telephony.getCallState(callSid)).resolves.toBeNull();
        }
      });

      test('a leg reconciled at the moment its own report arrives is published once', async () => {
        const { flow, twilio, events, beforeNextCallStateWrite } =
          await answeredCall();
        const published = events.callParticipantStatus.mock.calls.length;
        twilio.reportLeg('CAleg1', 'completed');
        beforeNextCallStateWrite(async () => {
          // Twilio's own report of the leg lands while the reconciliation
          // writes what it found.
          await flow.handleCallStatus({
            conversationUuid: 'CAcall1',
            legUuid: 'CAleg1',
            status: 'completed',
          });
        });

        await flow.reconcileWithTwilio();

        expect(events.callParticipantStatus).toHaveBeenCalledTimes(
          published + 1,
        );
        expect(events.callParticipantStatus).toHaveBeenLastCalledWith(
          expect.objectContaining({ legUuid: 'CAleg1', status: 'completed' }),
        );
      });

      test('a call already going when the controller was upgraded is found and claimed again', async () => {
        const { flow, telephony, sets, claimsOf, lapseClaims, log } =
          await answeredCall();
        // Its state was written before the live set existed.
        sets.get(TELEPHONY.LIVE_CALLS_KEY)?.delete('CAcall1');
        lapseClaims();

        const renewal = startClaimRenewal({ flow, telephony, log });
        await vi.waitFor(() => {
          expect(claimsOf('user-1')).toEqual(['CAcall1']);
        });
        await renewal.stop();

        await expect(telephony.liveCallIds()).resolves.toEqual(['CAcall1']);
      });

      test('a Twilio that takes minutes to answer costs no renewal', async () => {
        const context = buildFlow({
          routing: directLine,
          online: ['user-1', 'user-2', 'user-3'],
        });
        const { flow, telephony, realtime, routing, log } = context;
        for (const n of [1, 2, 3]) {
          routing.lookupByPhone.mockResolvedValueOnce({
            ...directLine,
            userId: `user-${n}`,
            userIds: [`user-${n}`],
          });
          await flow.acceptInboundCall({
            callSid: `CAcall${n}`,
            from: caller,
            to: businessNumber,
          });
          // Answered, so that the minutes going by end no ring.
          await answers(context, `user-${n}`, `CAcall${n}`);
        }
        vi.useFakeTimers();
        try {
          // Longer than a leg is waited for: the renewal must not depend on
          // that timeout either.
          vi.spyOn(telephony, 'fetchLegStatus').mockImplementation(
            () =>
              new Promise((_resolve, reject) =>
                setTimeout(() => reject(new Error('ETIMEDOUT')), 30_000),
              ),
          );
          const renewedAt: number[] = [];
          realtime.renew.mockImplementation(async () => {
            renewedAt.push(Date.now());
          });

          const renewal = startClaimRenewal({ flow, telephony, log });
          await vi.advanceTimersByTimeAsync(5 * AVAILABILITY.CLAIM_LIFETIME_MS);
          await renewal.stop();

          const rounds = [...new Set(renewedAt)];
          const gaps = rounds
            .slice(1)
            .map((at, index) => at - (rounds[index] ?? 0));
          expect(rounds.length).toBeGreaterThan(10);
          expect(Math.max(...gaps)).toBeLessThan(
            AVAILABILITY.CLAIM_LIFETIME_MS,
          );
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('changes that land together', () => {
    test('two holds landing at once tell the timeline once', async () => {
      const { flow, events, telephony, beforeNextCallStateWrite } =
        await answeredCall();
      beforeNextCallStateWrite(async () => {
        await flow.holdCall(agent, true);
      });

      await expect(flow.holdCall(agent, true)).resolves.toMatchObject({
        ok: true,
        held: true,
      });

      expect(events.callHeld).toHaveBeenCalledTimes(1);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        held: true,
      });
    });

    test('of two transfers asked for at once, only one goes through', async () => {
      const {
        flow,
        online,
        realtime,
        twilio,
        telephony,
        claimsOf,
        beforeNextCallStateWrite,
      } = await answeredCall();
      online.add('user-2');
      online.add('user-3');
      let first: unknown;
      beforeNextCallStateWrite(async () => {
        first = await flow.transferCall(agent, 'user-3');
      });

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'transfer-pending',
      });

      expect(first).toMatchObject({ ok: true, targetUserId: 'user-3' });
      const transferRings = realtime.offerCall.mock.calls
        .filter(([, call]) => call.transferredBy !== undefined)
        .map(([userIds]) => userIds);
      expect(transferRings).toEqual([['user-3']]);
      expect(twilio.created).toEqual([]);
      expect(claimsOf('user-2')).toEqual([]);
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        pendingTransferToUserId: 'user-3',
      });
    });

    test('a decline landing while the hold is recorded leaves the caller with the agent, not on hold', async () => {
      const {
        flow,
        online,
        events,
        twilio,
        telephony,
        beforeNextCallStateWrite,
      } = await answeredCall();
      online.add('user-2');
      twilio.whileHolding(async () => {
        twilio.whileHolding(async () => undefined);
        beforeNextCallStateWrite(() =>
          flow.declineOfferedCall('CAcall1', 'user-2'),
        );
      });

      await expect(flow.transferCall(agent, 'user-2')).resolves.toEqual({
        ok: false,
        refusal: 'no-transfer-pending',
      });

      const state = await telephony.getCallState('CAcall1');
      expect(state).toMatchObject({ held: false, agentLegUuid: 'CAleg1' });
      expect(state?.pendingTransferToUserId).toBeUndefined();
      expect(state?.transferInitiatedBy).toBeUndefined();
      expect(twilio.holds().at(-1)).toBe(false);
      // The timeline hears of the hold that landed after the decline, and of
      // the resume that took it back.
      expect(events.callHeld).toHaveBeenCalledTimes(1);
      expect(events.callResumed).toHaveBeenCalledTimes(1);
    });
  });

  describe('a change and the events that report it', () => {
    const agentJoins = {
      conversationUuid: 'CAcall1',
      event: 'participant-join',
      legUuid: 'CAleg1',
      participantLabel: 'agent|user-1|nonce',
    } as const;
    const callerHangsUp = {
      conversationUuid: 'CAcall1',
      legUuid: 'CAcall1',
      status: 'completed',
      duration: 30,
    };

    test('a new call is written with its report of the call', async () => {
      const { flow, events, callStateWrites } = buildFlow();

      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      expect(callStateWrites()[0]).toEqual({
        action: 'create',
        channels: ['call:incoming'],
        answer: 1,
      });
      expect(writesCarrying(callStateWrites(), 'call:incoming')).toHaveLength(
        1,
      );
      expect(events.callIncoming).toHaveBeenCalledOnce();
    });

    test('a call placed by an agent is written with its report of the call', async () => {
      const { flow, events, callStateWrites } = buildFlow();

      await dialOut(flow);

      expect(callStateWrites()[0]).toEqual({
        action: 'create',
        channels: ['call:incoming'],
        answer: 1,
      });
      expect(events.callIncoming).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ direction: 'outbound', userId: 'user-1' }),
      );
    });

    test('a new call that could not be written is not reported', async () => {
      const { flow, events, telephony, sets, failNextCallStateWrite } =
        buildFlow();
      failNextCallStateWrite(new Error('Redis is unavailable'));

      await expect(
        flow.acceptInboundCall({
          callSid: 'CAcall1',
          from: caller,
          to: businessNumber,
        }),
      ).rejects.toThrow('Redis is unavailable');

      expect(events.callIncoming).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
      expect(sets.get(TELEPHONY.LIVE_CALLS_KEY)?.has('CAcall1')).toBeFalsy();
    });

    test('the answer is written with its report, and Twilio reporting the join again starts nothing more', async () => {
      const context = buildFlow();
      const { flow, events, callStateWrites, callEvents } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await picksUp(context, 'user-1');

      await flow.handleConferenceEvent(agentJoins);
      await flow.handleConferenceEvent(agentJoins);

      expect(writesCarrying(callStateWrites(), 'call:started')).toEqual([
        {
          action: 'write',
          channels: ['call:participant-status', 'call:started'],
          answer: 1,
        },
      ]);
      expect(events.callStarted).toHaveBeenCalledOnce();
      expect(
        callEvents().filter(([, fields]) => fields[1] === 'call:started'),
      ).toHaveLength(1);
      // A join is reported each time Twilio reports it, as it always was; the
      // second rides on a write that only checks the state is still the same.
      expect(callStateWrites().at(-1)).toEqual({
        action: 'keep',
        channels: ['call:participant-status'],
        answer: 1,
      });
    });

    test('an answer whose write lost to another is reported once, by the write that took', async () => {
      const context = buildFlow();
      const {
        flow,
        events,
        callStateWrites,
        callEvents,
        beforeNextCallStateWrite,
      } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await picksUp(context, 'user-1');
      await settle();
      // User-2 declines between the join's read and its write.
      beforeNextCallStateWrite(async () => {
        await flow.declineOfferedCall('CAcall1', 'user-2');
      });

      await flow.handleConferenceEvent(agentJoins);

      expect(
        writesCarrying(callStateWrites(), 'call:started').map(
          ({ answer }) => answer,
        ),
      ).toEqual([0, 1]);
      expect(events.callStarted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userId: 'user-1', agentLegUuid: 'CAleg1' }),
      );
      expect(
        callEvents().filter(([, fields]) => fields[1] === 'call:started'),
      ).toHaveLength(1);
    });

    test('an answer that could not be written is not reported, and the next report of the join is', async () => {
      const context = buildFlow();
      const { flow, events, telephony, failNextCallStateWrite } = context;
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });
      await picksUp(context, 'user-1');
      failNextCallStateWrite(new Error('Redis is unavailable'));

      await expect(flow.handleConferenceEvent(agentJoins)).rejects.toThrow(
        'Redis is unavailable',
      );
      expect(events.callStarted).not.toHaveBeenCalled();
      expect(events.callParticipantStatus).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: 'answered' }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toMatchObject({
        answered: false,
      });

      await flow.handleConferenceEvent(agentJoins);

      expect(events.callStarted).toHaveBeenCalledOnce();
    });

    test('a transfer is written with its report, and Twilio reporting the teammate’s join again adds nothing', async () => {
      const context = await transferringCall();
      const { events, callStateWrites } = context;

      const legUuid = await answers(context, 'user-2');
      await joins(context, 'user-2', legUuid);

      expect(writesCarrying(callStateWrites(), 'call:transferred')).toEqual([
        {
          action: 'write',
          channels: ['call:participant-status', 'call:transferred'],
          answer: 1,
        },
      ]);
      expect(events.callTransferred).toHaveBeenCalledExactlyOnceWith({
        conversationUuid: 'CAcall1',
        fromUserId: 'user-1',
        toUserId: 'user-2',
        agentLegUuid: 'CAleg2',
      });
    });

    test('a transfer whose answer could not be written is not reported, and the next report of the join completes it once', async () => {
      const context = await transferringCall();
      const { events, twilio, failNextCallStateWrite } = context;
      const { legUuid } = await picksUp(context, 'user-2');
      failNextCallStateWrite(new Error('Redis is unavailable'));

      await expect(joins(context, 'user-2', legUuid)).rejects.toThrow(
        'Redis is unavailable',
      );
      expect(events.callTransferred).not.toHaveBeenCalled();
      expect(twilio.hangups()).toEqual([]);

      await joins(context, 'user-2', legUuid);

      expect(events.callTransferred).toHaveBeenCalledOnce();
      expect(twilio.hangups()).toEqual(['CAleg1']);
    });

    test('the end is written with its report, and Twilio reporting it again adds nothing', async () => {
      const { flow, events, callStateWrites, callEvents } =
        await answeredCall();

      await flow.handleCallStatus(callerHangsUp);
      const appended = callEvents().length;
      await flow.handleConferenceEvent({
        conversationUuid: 'CAcall1',
        event: 'participant-leave',
        legUuid: 'CAcall1',
        participantLabel: 'caller|%2B15555550101|nonce',
      });
      await flow.handleCallStatus(callerHangsUp);

      expect(writesCarrying(callStateWrites(), 'call:ended')).toEqual([
        {
          action: 'forget',
          channels: ['call:participant-status', 'call:ended'],
          answer: 1,
        },
      ]);
      expect(events.callEnded).toHaveBeenCalledOnce();
      expect(callEvents()).toHaveLength(appended);
    });

    test('the end is announced to the softphones after the write that reported it, as it was appended', async () => {
      const { flow, events, telephony, callEvents } = await answeredCall();
      let stateWhenAnnounced: unknown = 'not announced';
      events.announceCallEnded.mockImplementation(async () => {
        stateWhenAnnounced = await telephony.getCallState('CAcall1');
      });

      await flow.handleCallStatus(callerHangsUp);

      const ended = callEvents().find(
        ([, fields]) => fields[1] === 'call:ended',
      );
      expect(stateWhenAnnounced).toBeNull();
      expect(events.announceCallEnded).toHaveBeenCalledExactlyOnceWith(
        JSON.parse(ended?.[1][3] ?? 'null'),
      );
    });

    test('an announcement that fails is logged and does not fail the webhook', async () => {
      const { flow, events, log } = await answeredCall();
      events.announceCallEnded.mockRejectedValueOnce(
        new Error('Redis is unavailable'),
      );

      await expect(
        flow.handleCallStatus(callerHangsUp),
      ).resolves.toBeUndefined();

      expect(events.callEnded).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
        'Failed to announce the end of a call to the softphones',
      );
    });
  });

  describe('recordings', () => {
    test('a voicemail recording ends the call and is handed to the API', async () => {
      const { flow, events, telephony } = buildFlow({ routing: null });
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      await flow.handleRecordingReady({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://api.twilio.example.com/recordings/RE1',
        duration: 18,
        context: 'missing-routing',
      });

      expect(events.callRecordingReady).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://api.twilio.example.com/recordings/RE1',
        duration: 18,
        context: 'voicemail',
      });
      expect(events.callEnded).toHaveBeenCalledWith(
        expect.objectContaining({ conversationUuid: 'CAcall1' }),
      );
      await expect(telephony.getCallState('CAcall1')).resolves.toBeNull();
    });

    test('a transcription is handed to the API as is', async () => {
      const { flow, events } = buildFlow();

      await flow.handleTranscriptionReady({
        conversationUuid: 'CAcall1',
        transcript: '  Please call me back.  ',
        context: 'closed-hours',
      });

      expect(events.callTranscriptionReady).toHaveBeenCalledWith({
        conversationUuid: 'CAcall1',
        transcript: 'Please call me back.',
        recordingUrl: undefined,
        context: 'voicemail',
      });
    });

    test('a recording of the call itself is handed over without ending the call', async () => {
      const { flow, events, telephony } = buildFlow({ online: ['user-1'] });
      await flow.acceptInboundCall({
        callSid: 'CAcall1',
        from: caller,
        to: businessNumber,
      });

      await flow.handleRecordingReady({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://api.twilio.example.com/recordings/RE2',
        duration: 240,
        context: 'conference',
      });

      expect(events.callRecordingReady).toHaveBeenCalledWith(
        expect.objectContaining({ context: 'conference' }),
      );
      expect(events.callEnded).not.toHaveBeenCalled();
      await expect(telephony.getCallState('CAcall1')).resolves.not.toBeNull();
    });

    test('ignores a recording callback without a context', async () => {
      const { flow, events } = buildFlow();

      await flow.handleRecordingReady({
        conversationUuid: 'CAcall1',
        recordingUrl: 'https://api.twilio.example.com/recordings/RE3',
        duration: 5,
        context: undefined,
      });

      expect(events.callRecordingReady).not.toHaveBeenCalled();
    });
  });

  test('ignores webhooks for calls it does not know', async () => {
    const { flow, events } = buildFlow();

    await flow.handleCallStatus({
      conversationUuid: 'CAunknown',
      legUuid: 'CAleg9',
      status: 'completed',
    });
    await flow.handleConferenceEvent({
      conversationUuid: 'CAunknown',
      event: 'participant-leave',
      legUuid: 'CAleg9',
    });

    expect(events.callParticipantStatus).not.toHaveBeenCalled();
    expect(events.callEnded).not.toHaveBeenCalled();
  });
});
