import type { IncomingCall } from '@repo/dto';
import {
  type CachedRouting,
  type CachedRoutingSettings,
  type EventChannel,
  readEvents,
} from '@repo/events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RingOrderStore, type TeammateLookup } from '../routing/index.js';
import { createFakeLogger } from '../test/fake-logger.js';
import { createFakeRingOrderRedis } from '../test/fake-ring-order-redis.js';
import { createFakeTelephony } from '../test/fake-telephony.js';
import type { CallEventPublisher } from './call-events.js';
import {
  CallFlow,
  type CallOffer,
  type CallOfferOptions,
} from './call-flow.js';

/*
 * Call waiting through the flow: a busy agent rung as a second call, the
 * answer that sets their call aside, and Resume, which swaps.
 */

const firstCaller = '+15555550101';
const secondCaller = '+15555550103';
const businessNumber = '+15555550102';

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

const department = (overrides: Partial<CachedRoutingSettings> = {}) =>
  ({
    type: 'DEPARTMENT',
    departmentId: 'dept-1',
    departmentName: 'Support',
    userIds: ['user-1', 'user-2'],
    orderedUsers: [
      { userId: 'user-1', order: 0 },
      { userId: 'user-2', order: 1 },
    ],
    settings: { ...settings, ...overrides },
    voiceEnabled: true,
    cachedAt: '2026-09-08T12:00:00.000Z',
  }) satisfies CachedRouting;

const directLine = (userCallWaiting: boolean) =>
  ({
    type: 'USER',
    userId: 'user-1',
    userName: 'Alex Example',
    userIds: ['user-1'],
    userCallWaiting,
    voiceEnabled: true,
    cachedAt: '2026-09-08T12:00:00.000Z',
  }) satisfies CachedRouting;

/**
 * The realtime layer as the flow sees it, deciding the way the controller's
 * availability rule does: a claim other than the call offered, and other
 * than the one call it may wait behind, makes a user busy.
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
      async (
        userIds: string[],
        call: IncomingCall,
        options?: CallOfferOptions,
      ): Promise<CallOffer> => {
        const offer: CallOffer = { offered: [], refused: [] };
        for (const userId of new Set(userIds)) {
          const behind = options?.waitingBehind?.get(userId);
          const otherCalls = [...claimsOn(userId)].filter(
            (claimed) =>
              claimed !== call.conversationUuid && claimed !== behind,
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
    renew: vi.fn(async (conversationUuid: string, userIds: string[]) => {
      for (const userId of userIds) claimsOn(userId).add(conversationUuid);
    }),
    trackCallParticipants: vi.fn(async () => undefined),
    notifyTransferOutcome: vi.fn(async () => undefined),
    notifyCallParties: vi.fn(async () => undefined),
    withdrawOffer: vi.fn(async () => undefined),
  };

  return {
    realtime,
    doNotDisturb,
    claimsOf: (userId: string) => [...claimsOn(userId)],
  };
}

function buildFlow(routing: CachedRouting, online: string[] = ['user-1']) {
  const fake = createFakeTelephony();
  /** The channels of the events the call's state writes appended, in order. */
  const appended: EventChannel[] = [];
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
      appended.push(entry.channel);
    }
  });
  const publisher = {
    callParticipantStatus: vi.fn(async () => undefined),
    callRecordingReady: vi.fn(async () => undefined),
    callTranscriptionReady: vi.fn(async () => undefined),
    announceCallEnded: vi.fn(async () => undefined),
  } satisfies CallEventPublisher;
  const { realtime, doNotDisturb, claimsOf } = createFakeRealtime(
    new Set(online),
  );
  const log = createFakeLogger();
  const flow = new CallFlow({
    telephony: fake.telephony,
    routing: {
      lookupByPhone: vi.fn(async () => routing),
      lookupTeammate: vi.fn(async (): Promise<TeammateLookup> => 'teammate'),
    },
    ringOrders: new RingOrderStore(createFakeRingOrderRedis().redis),
    events: publisher,
    realtime,
    log,
    later: vi.fn(),
  });

  return { flow, realtime, doNotDisturb, claimsOf, appended, log, ...fake };
}

type FlowContext = ReturnType<typeof buildFlow>;

/** Each call has a conference of its own, named for it. */
const conferenceOf = (conversationUuid: string) =>
  `CF${conversationUuid.slice(2)}`;

/** A call to the business number comes in from `from`. */
async function callsIn(
  { flow }: FlowContext,
  conversationUuid: string,
  from: string,
): Promise<string> {
  return flow.acceptInboundCall({
    callSid: conversationUuid,
    from,
    to: businessNumber,
  });
}

/**
 * The user's softphone answers the call on the grant it was given, and its
 * call joins the call's conference. Resolves to its leg.
 */
async function joinsOn(
  { flow, twilio }: FlowContext,
  userId: string,
  conversationUuid: string,
  grant: string,
): Promise<string> {
  const legUuid = twilio.placeCall();
  await flow.joinOfferedCall({
    callSid: legUuid,
    from: `client:${userId}`,
    grant,
  });
  await flow.handleConferenceEvent({
    conversationUuid,
    conferenceSid: conferenceOf(conversationUuid),
    event: 'participant-join',
    legUuid,
    participantLabel: `agent|${userId}|nonce`,
  });
  return legUuid;
}

/** The user presses Answer, naming the leg of the call they are on, and joins. */
async function answers(
  context: FlowContext,
  userId: string,
  conversationUuid: string,
  setAsideLeg?: string,
): Promise<string> {
  const answer = await context.flow.answerOffer(
    conversationUuid,
    userId,
    setAsideLeg,
  );
  if (answer.outcome !== 'granted') {
    throw new Error(`The answer was not granted: ${JSON.stringify(answer)}`);
  }
  return joinsOn(context, userId, conversationUuid, answer.grant);
}

/** The caller of the call hangs up, and Twilio says their leg left. */
async function callerLeaves(
  { flow }: FlowContext,
  conversationUuid: string,
): Promise<void> {
  await flow.handleConferenceEvent({
    conversationUuid,
    conferenceSid: conferenceOf(conversationUuid),
    event: 'participant-leave',
    legUuid: conversationUuid,
    participantLabel: 'caller|x|nonce',
  });
}

/**
 * User-1 talks on CAcall1 (their leg CAleg1) and CAcall2 rings them behind
 * it, on their own number with call waiting on.
 */
async function secondCallRinging() {
  const context = buildFlow(directLine(true));
  await callsIn(context, 'CAcall1', firstCaller);
  const firstLeg = await answers(context, 'user-1', 'CAcall1');
  await callsIn(context, 'CAcall2', secondCaller);
  return { ...context, firstLeg };
}

/** User-1 answered CAcall2 behind CAcall1, which is set aside. */
async function onTwoCalls() {
  const context = await secondCallRinging();
  const secondLeg = await answers(
    context,
    'user-1',
    'CAcall2',
    context.firstLeg,
  );
  context.twilio.participantUpdates.length = 0;
  return { ...context, secondLeg };
}

describe('call waiting', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('who is rung', () => {
    test("a call to the user's own number rings them behind the call they are on", async () => {
      const context = await secondCallRinging();

      expect(context.realtime.offerCall).toHaveBeenLastCalledWith(
        ['user-1'],
        expect.objectContaining({ conversationUuid: 'CAcall2' }),
        { waitingBehind: new Map([['user-1', 'CAcall1']]) },
      );
      await expect(
        context.telephony.getCallState('CAcall2'),
      ).resolves.toMatchObject({ rings: { 'user-1': expect.anything() } });
      expect(context.claimsOf('user-1').sort()).toEqual(['CAcall1', 'CAcall2']);
    });

    test('with their own call waiting off, the caller goes to voicemail', async () => {
      const context = buildFlow(directLine(false));
      await callsIn(context, 'CAcall1', firstCaller);
      await answers(context, 'user-1', 'CAcall1');

      const twiml = await callsIn(context, 'CAcall2', secondCaller);

      expect(twiml).toContain('The person you are calling is unavailable');
      expect(context.realtime.offerCall).toHaveBeenCalledTimes(2);
      expect(context.claimsOf('user-1')).toEqual(['CAcall1']);
    });

    test('a department with call waiting rings its busy members only when nobody is free', async () => {
      const context = buildFlow(department({ callWaiting: true }), [
        'user-1',
        'user-2',
      ]);
      await callsIn(context, 'CAcall1', firstCaller);
      await answers(context, 'user-1', 'CAcall1');

      // user-2 is free, so user-1 is not rung behind their call.
      await callsIn(context, 'CAcall2', secondCaller);
      expect(context.claimsOf('user-1')).toEqual(['CAcall1']);
      expect(context.claimsOf('user-2')).toEqual(['CAcall2']);
      await answers(context, 'user-2', 'CAcall2');

      // Now both are on a call: the third call rings both, behind theirs.
      await callsIn(context, 'CAcall3', '+15555550104');
      await expect(
        context.telephony.getCallState('CAcall3'),
      ).resolves.toMatchObject({
        rings: { 'user-1': expect.anything(), 'user-2': expect.anything() },
      });
    });

    test('a department without call waiting, or ringing one at a time, sends the caller to voicemail', async () => {
      for (const routing of [
        department(),
        department({ callWaiting: true, openHoursRoutingType: 'FIXED_ORDER' }),
      ]) {
        const context = buildFlow(routing);
        await callsIn(context, 'CAcall1', firstCaller);
        await answers(context, 'user-1', 'CAcall1');

        const twiml = await callsIn(context, 'CAcall2', secondCaller);

        expect(twiml).toContain('Nobody is available right now');
        expect(context.claimsOf('user-1')).toEqual(['CAcall1']);
      }
    });

    test('a busy user with do not disturb on is not rung behind their call', async () => {
      const context = buildFlow(directLine(true));
      await callsIn(context, 'CAcall1', firstCaller);
      await answers(context, 'user-1', 'CAcall1');
      context.doNotDisturb.add('user-1');

      const twiml = await callsIn(context, 'CAcall2', secondCaller);

      expect(twiml).toContain('The person you are calling is unavailable');
    });

    test('a user whose call has a transfer ringing is not rung behind it', async () => {
      const context = buildFlow(department({ callWaiting: true }), [
        'user-1',
        'user-2',
      ]);
      await callsIn(context, 'CAcall1', firstCaller);
      const firstLeg = await answers(context, 'user-1', 'CAcall1');
      await expect(
        context.flow.transferCall(
          { userId: 'user-1', legUuid: firstLeg },
          'user-2',
        ),
      ).resolves.toMatchObject({ ok: true });

      const twiml = await callsIn(context, 'CAcall2', secondCaller);

      expect(twiml).toContain('Nobody is available right now');
    });

    test('a user already on two calls is never rung a third time', async () => {
      const context = await onTwoCalls();

      const twiml = await callsIn(context, 'CAcall3', '+15555550104');

      expect(twiml).toContain('The person you are calling is unavailable');
    });
  });

  describe('answering behind a call', () => {
    test('holds the other call, mutes the agent there, then grants the answer', async () => {
      const context = await secondCallRinging();

      const answer = await context.flow.answerOffer(
        'CAcall2',
        'user-1',
        context.firstLeg,
      );

      expect(answer).toMatchObject({ outcome: 'granted' });
      expect(context.twilio.participantUpdates).toEqual([
        {
          conferenceSid: 'CFcall1',
          legUuid: 'CAcall1',
          params: expect.objectContaining({ hold: true }),
        },
        {
          conferenceSid: 'CFcall1',
          legUuid: context.firstLeg,
          params: { muted: true },
        },
      ]);
      await expect(
        context.telephony.getCallState('CAcall1'),
      ).resolves.toMatchObject({ held: true, hostAside: true });
      expect(context.appended).toContain('call:held');
    });

    test('a window that does not name the call it is on is refused, and changes nothing', async () => {
      const context = await secondCallRinging();

      await expect(
        context.flow.answerOffer('CAcall2', 'user-1'),
      ).resolves.toEqual({ outcome: 'refused', reason: 'on-call-elsewhere' });

      expect(context.twilio.participantUpdates).toEqual([]);
      const second = await context.telephony.getCallState('CAcall2');
      expect(second?.answering).toBeUndefined();
      expect(second?.rings?.['user-1']).toBeDefined();
    });

    test('a call that cannot be set aside now refuses the answer', async () => {
      const context = await secondCallRinging();
      await context.telephony.updateCallState('CAcall1', (draft) => {
        draft.addition = {
          id: 'add-1',
          addedBy: 'user-1',
          party: { kind: 'number', phoneNumber: '+15555550105' },
          stage: 'dialing',
        };
        return { result: undefined };
      });

      await expect(
        context.flow.answerOffer('CAcall2', 'user-1', context.firstLeg),
      ).resolves.toEqual({ outcome: 'refused', reason: 'cannot-hold' });
      expect(context.twilio.participantUpdates).toEqual([]);
    });

    test('a mute Twilio refuses takes the hold back and refuses the answer, leaving the call to answer again', async () => {
      const context = await secondCallRinging();
      context.twilio.failHoldOf(context.firstLeg, { status: 500 });

      await expect(
        context.flow.answerOffer('CAcall2', 'user-1', context.firstLeg),
      ).resolves.toEqual({ outcome: 'refused', reason: 'provider-error' });

      // The hold went through; it is the mute after it that Twilio refused.
      expect(context.twilio.holds()).toEqual([true, false]);
      expect(context.log.warn).toHaveBeenCalledWith(
        expect.anything(),
        "Failed to mute the agent's leg on a call being set aside",
      );
      const first = await context.telephony.getCallState('CAcall1');
      expect(first?.held).toBe(false);
      expect(first?.hostAside).toBeUndefined();
      expect(
        (await context.telephony.getCallState('CAcall2'))?.answering,
      ).toBeUndefined();

      context.twilio.failHoldOf(context.firstLeg, undefined);
      await expect(
        context.flow.answerOffer('CAcall2', 'user-1', context.firstLeg),
      ).resolves.toMatchObject({ outcome: 'granted' });
    });

    test('a set-aside that cannot be recorded is taken back and refuses the answer', async () => {
      const context = await secondCallRinging();
      // The write that records the call aside comes after the mute, the
      // second thing Twilio is asked.
      let asked = 0;
      context.twilio.whileHolding(async () => {
        asked += 1;
        if (asked === 2) {
          context.failNextCallStateWrite(new Error('Redis is unreachable'));
        }
      });

      await expect(
        context.flow.answerOffer('CAcall2', 'user-1', context.firstLeg),
      ).resolves.toEqual({ outcome: 'refused', reason: 'provider-error' });

      expect(
        context.twilio.participantUpdates.map(({ legUuid, params }) => [
          legUuid,
          'muted' in params ? { muted: params.muted } : { hold: params.hold },
        ]),
      ).toEqual([
        ['CAcall1', { hold: true }],
        [context.firstLeg, { muted: true }],
        [context.firstLeg, { muted: false }],
        ['CAcall1', { hold: false }],
      ]);
      const first = await context.telephony.getCallState('CAcall1');
      expect(first?.held).toBe(false);
      expect(first?.hostAside).toBeUndefined();
      expect(
        (await context.telephony.getCallState('CAcall2'))?.answering,
      ).toBeUndefined();
    });

    test('a set-aside recorded although the write reported a failure is taken back, mark and all', async () => {
      const context = await secondCallRinging();
      // The write after the mute lands, then the connection drops before
      // its answer comes back.
      let asked = 0;
      let dropAnswer = false;
      context.twilio.whileHolding(async () => {
        asked += 1;
        dropAnswer = asked === 2;
      });
      context.afterEveryCallStateWrite(async () => {
        if (dropAnswer) {
          dropAnswer = false;
          throw new Error('Connection closed');
        }
      });

      await expect(
        context.flow.answerOffer('CAcall2', 'user-1', context.firstLeg),
      ).resolves.toEqual({ outcome: 'refused', reason: 'provider-error' });

      expect(
        context.twilio.participantUpdates.map(({ legUuid, params }) => [
          legUuid,
          'muted' in params ? { muted: params.muted } : { hold: params.hold },
        ]),
      ).toEqual([
        ['CAcall1', { hold: true }],
        [context.firstLeg, { muted: true }],
        [context.firstLeg, { muted: false }],
        ['CAcall1', { hold: false }],
      ]);
      const first = await context.telephony.getCallState('CAcall1');
      expect(first?.held).toBe(false);
      expect(first?.hostAside).toBeUndefined();
    });

    test('the answer grant is stamped once the other call is aside', async () => {
      const context = await secondCallRinging();
      const issued = vi.spyOn(context.telephony, 'issueAnswerGrant');
      vi.useFakeTimers({
        now: new Date('2026-09-08T12:00:00.000Z'),
        toFake: ['Date'],
      });
      context.twilio.whileHolding(async () => {
        vi.setSystemTime(Date.now() + 3_000);
      });

      await expect(
        context.flow.answerOffer('CAcall2', 'user-1', context.firstLeg),
      ).resolves.toMatchObject({ outcome: 'granted' });

      expect(issued).toHaveBeenCalledWith(
        expect.objectContaining({ createdAt: '2026-09-08T12:00:06.000Z' }),
      );
    });

    test('a call already set aside is only named, and nothing is asked of Twilio', async () => {
      const context = await onTwoCalls();
      await callerLeaves(context, 'CAcall2');
      await callsIn(context, 'CAcall3', '+15555550104');

      await expect(
        context.flow.answerOffer('CAcall3', 'user-1', context.firstLeg),
      ).resolves.toMatchObject({ outcome: 'granted' });
      expect(context.twilio.participantUpdates).toEqual([]);
    });
  });

  describe('two calls', () => {
    test('a call set aside refuses every control but Resume and End', async () => {
      const context = await onTwoCalls();
      const onFirst = { userId: 'user-1', legUuid: context.firstLeg };

      await expect(context.flow.holdCall(onFirst, false)).resolves.toEqual({
        ok: false,
        refusal: 'call-set-aside',
      });
      await expect(
        context.flow.transferCall(onFirst, 'user-2'),
      ).resolves.toEqual({ ok: false, refusal: 'call-set-aside' });
      await expect(
        context.flow.addParty(onFirst, {
          kind: 'number',
          phoneNumber: '+15555550105',
        }),
      ).resolves.toEqual({ ok: false, refusal: 'call-set-aside' });
      await expect(context.flow.cancelTransfer(onFirst)).resolves.toEqual({
        ok: false,
        refusal: 'call-set-aside',
      });
      await expect(
        context.flow.completeAskedTransfer(onFirst),
      ).resolves.toEqual({ ok: false, refusal: 'call-set-aside' });
      await expect(context.flow.removeParty(onFirst)).resolves.toEqual({
        ok: false,
        refusal: 'call-set-aside',
      });
      expect(context.twilio.participantUpdates).toEqual([]);
      expect(context.twilio.created).toEqual([]);
    });

    test("the agent's End on the call set aside ends it, and leaves the call talked on as it is", async () => {
      const context = await onTwoCalls();

      await expect(
        context.flow.hangUp('CAcall1', 'user-1', context.firstLeg),
      ).resolves.toBe('end-call');

      await expect(
        context.telephony.getCallState('CAcall1'),
      ).resolves.toMatchObject({ ending: true });
      const hungUp = context.twilio.updates
        .filter(({ params }) => params.status === 'completed')
        .map(({ legUuid }) => legUuid);
      expect(hungUp).toEqual(
        expect.arrayContaining(['CAcall1', context.firstLeg]),
      );
      expect(hungUp).not.toContain('CAcall2');
      expect(hungUp).not.toContain(context.secondLeg);
      expect(context.twilio.participantUpdates).toEqual([]);
      const second = await context.telephony.getCallState('CAcall2');
      expect(second).toMatchObject({ answered: true });
      expect(second?.ending).toBeFalsy();
      expect(second?.hostAside).toBeUndefined();
    });

    test('Resume swaps: the call talked on is set aside, then the other brought back', async () => {
      const context = await onTwoCalls();

      await expect(
        context.flow.resumeCall(
          { userId: 'user-1', legUuid: context.firstLeg },
          context.secondLeg,
        ),
      ).resolves.toEqual({
        ok: true,
        conversationUuid: 'CAcall1',
        setAside: 'CAcall2',
      });

      expect(
        context.twilio.participantUpdates.map(
          ({ conferenceSid, legUuid, params }) => [
            conferenceSid,
            legUuid,
            'muted' in params ? { muted: params.muted } : { hold: params.hold },
          ],
        ),
      ).toEqual([
        ['CFcall2', 'CAcall2', { hold: true }],
        ['CFcall2', context.secondLeg, { muted: true }],
        ['CFcall1', context.firstLeg, { muted: false }],
        ['CFcall1', 'CAcall1', { hold: false }],
      ]);
      const first = await context.telephony.getCallState('CAcall1');
      expect(first?.held).toBe(false);
      expect(first?.hostAside).toBeUndefined();
      await expect(
        context.telephony.getCallState('CAcall2'),
      ).resolves.toMatchObject({ held: true, hostAside: true });
    });

    test('when the call talked on ends, the other waits for Resume', async () => {
      const context = await onTwoCalls();

      await callerLeaves(context, 'CAcall2');

      await expect(
        context.telephony.getCallState('CAcall1'),
      ).resolves.toMatchObject({ held: true, hostAside: true });
      expect(context.twilio.participantUpdates).toEqual([]);

      await expect(
        context.flow.resumeCall({
          userId: 'user-1',
          legUuid: context.firstLeg,
        }),
      ).resolves.toEqual({ ok: true, conversationUuid: 'CAcall1' });
      const first = await context.telephony.getCallState('CAcall1');
      expect(first?.held).toBe(false);
      expect(first?.hostAside).toBeUndefined();
    });

    test('the call set aside ending leaves the call talked on as it is', async () => {
      const context = await onTwoCalls();

      await callerLeaves(context, 'CAcall1');

      await expect(
        context.telephony.getCallState('CAcall2'),
      ).resolves.toMatchObject({ answered: true });
      expect(
        (await context.telephony.getCallState('CAcall2'))?.hostAside,
      ).toBeUndefined();
    });

    test('Resume refuses a call not set aside, and a swap the window does not name', async () => {
      const context = await onTwoCalls();

      await expect(
        context.flow.resumeCall({
          userId: 'user-1',
          legUuid: context.secondLeg,
        }),
      ).resolves.toEqual({ ok: false, refusal: 'not-set-aside' });
      await expect(
        context.flow.resumeCall({
          userId: 'user-1',
          legUuid: context.firstLeg,
        }),
      ).resolves.toEqual({ ok: false, refusal: 'on-call-elsewhere' });
      expect(context.twilio.participantUpdates).toEqual([]);
    });

    test('a resume Twilio refuses leaves the call aside, with the agent muted there again', async () => {
      const context = await onTwoCalls();
      await callerLeaves(context, 'CAcall2');
      context.twilio.failHoldOf('CAcall1', { status: 500 });

      await expect(
        context.flow.resumeCall({
          userId: 'user-1',
          legUuid: context.firstLeg,
        }),
      ).resolves.toEqual({ ok: false, refusal: 'provider-error' });

      expect(
        context.twilio.participantUpdates.map(({ params }) => params),
      ).toEqual([{ muted: false }, { muted: true }]);
      await expect(
        context.telephony.getCallState('CAcall1'),
      ).resolves.toMatchObject({ held: true, hostAside: true });
    });

    test('a swap whose call set aside lost its caller takes the swap back, leaving the agent talking where they were', async () => {
      const context = await onTwoCalls();
      // The caller on CAcall1 hung up; Twilio no longer has their leg.
      context.twilio.failHoldOf(
        'CAcall1',
        Object.assign(new Error('Participant not found'), { status: 404 }),
      );

      await expect(
        context.flow.resumeCall(
          { userId: 'user-1', legUuid: context.firstLeg },
          context.secondLeg,
        ),
      ).resolves.toEqual({ ok: false, refusal: 'call-gone' });

      expect(
        context.twilio.participantUpdates
          .filter(({ conferenceSid }) => conferenceSid === 'CFcall2')
          .map(({ legUuid, params }) => [
            legUuid,
            'muted' in params ? { muted: params.muted } : { hold: params.hold },
          ]),
      ).toEqual([
        ['CAcall2', { hold: true }],
        [context.secondLeg, { muted: true }],
        [context.secondLeg, { muted: false }],
        ['CAcall2', { hold: false }],
      ]);
      const second = await context.telephony.getCallState('CAcall2');
      expect(second?.held).toBe(false);
      expect(second?.hostAside).toBeUndefined();
    });

    test('a swap Twilio refuses on the call set aside takes the swap back, and that call stays aside', async () => {
      const context = await onTwoCalls();
      context.twilio.failHoldOf(context.firstLeg, { status: 500 });

      await expect(
        context.flow.resumeCall(
          { userId: 'user-1', legUuid: context.firstLeg },
          context.secondLeg,
        ),
      ).resolves.toEqual({ ok: false, refusal: 'provider-error' });

      expect(
        context.twilio.participantUpdates.map(
          ({ conferenceSid, legUuid, params }) => [
            conferenceSid,
            legUuid,
            'muted' in params ? { muted: params.muted } : { hold: params.hold },
          ],
        ),
      ).toEqual([
        ['CFcall2', 'CAcall2', { hold: true }],
        ['CFcall2', context.secondLeg, { muted: true }],
        ['CFcall2', context.secondLeg, { muted: false }],
        ['CFcall2', 'CAcall2', { hold: false }],
      ]);
      const second = await context.telephony.getCallState('CAcall2');
      expect(second?.held).toBe(false);
      expect(second?.hostAside).toBeUndefined();
      await expect(
        context.telephony.getCallState('CAcall1'),
      ).resolves.toMatchObject({ held: true, hostAside: true });
    });
  });
});
