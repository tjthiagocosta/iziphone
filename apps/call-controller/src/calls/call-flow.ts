import { randomUUID } from 'node:crypto';
import {
  type AnswerOfferResponse,
  type CallControlRefusal,
  type CallEndStatus,
  type CallParties,
  type CallTransferOutcome,
  callLine,
  type IncomingCall,
  type OutboundGrantRefusal,
  type TransferFailureReason,
  type UnavailableReason,
} from '@repo/dto';
import {
  ANSWER_GRANT,
  type CallEndedEvent,
  type CallMissedReason,
  CHANNELS,
  OUTBOUND_GRANT,
} from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import {
  allowsCallWaiting,
  type InboundCallPlan,
  longestIdleQueue,
  maskPhoneNumber,
  planInboundCall,
  type RingOrderStore,
  type RingPlan,
  type RoutingLookupService,
  ringsOneAtATime,
  roundRobinQueue,
  usableGreetingUrl,
  type VoicemailReason,
} from '../routing/index.js';
import {
  addOfferOf,
  type CallControlRequest,
  type HangupPlan,
  originIsStillTalking,
  ownLegOf,
  planHangup,
  planTransferFailure,
  planVoicemailHandover,
  readRoster,
  refuseAddParty,
  refuseHold,
  refuseRemoveParty,
  refuseTransfer,
  refuseTransferCancel,
  refuseTransferCompletion,
  refuseVoicemailTarget,
  remoteLegOf,
  rosterOf,
  type TransferFailurePlan,
  transferFailureReasonOf,
  transferOfferOf,
  transferRefusalOf,
} from './call-control.js';
import type { CallEvent, CallEventPublisher } from './call-events.js';
import {
  type AddedParty,
  addedLegOf,
  addedTeammateOf,
  askedLegOf,
  type CallParticipant,
  type CallState,
  conversationNameFor,
  hasActiveLegs,
  type LegMetadata,
  legUuidsOf,
  occupantsOf,
  type PartyAddition,
  participantOfLeg,
  removeLeg,
  talkTimeOf,
  usersLetGo,
  usersWhoStoppedTalking,
} from './call-state.js';
import {
  callsUserIsOn,
  markAside,
  planAnswerBeside,
  planResume,
  refuseResume,
  waitingBehindFor,
} from './call-waiting.js';
import {
  admitOutboundCall,
  decideOutboundGrant,
  type OutboundGrantRequest,
} from './outbound-grant.js';
import {
  isTerminalStatus,
  normalizeCallStatus,
  type ParticipantStatus,
  participantDescription,
  participantEventType,
} from './participant-status.js';
import {
  type AfterRings,
  admitAnswer,
  admitAnswerLeg,
  afterRingsEnded,
  answerTeammateRing,
  DEFAULT_RING_SECONDS,
  decideAnswer,
  endRings,
  isRingable,
  type RingPurpose,
  recordRings,
  ringingUsersOf,
  ringPurposeOf,
  ringsDue,
  ringsUser,
  ringsWithdrawn,
  ringTimeLeft,
  settleRingsOnAnswer,
  type WaitingSound,
  waitingSoundOf,
} from './ring.js';
import type {
  CallStateChange,
  CallStateUpdate,
  TelephonyService,
} from './telephony.service.js';

/*
 * The life of a call, from Twilio's first webhook to the `call:ended` event.
 * Twilio drives it: every method here answers one webhook, decides from the
 * call state what happens next and which events report it, writes the state
 * back with those events in one write, and only then acts on what it decided.
 * The agent on the call drives the rest: holding the other party and handing
 * the call to a teammate.
 *
 * A webhook, a softphone request and a socket message can all act on one
 * call at once. Every change is therefore written from the version of the
 * state it was decided on, and decided again from the current one when
 * another write landed in between (`TelephonyService.updateCallState`); a
 * pending transfer is settled by whoever clears its marker first, and the
 * ones that find it cleared step back.
 *
 * A call claims the users it occupies (`occupantsOf`), so that no other call
 * is offered to them meanwhile. The realtime layer keeps the claims; every
 * change here lets go of the users it stopped occupying. An offer claims its
 * users before their rings exist, and the state only counts a ring once it
 * is recorded, so whoever offers lets go of those whose ring never was.
 *
 * Every ring of a softphone is the controller's own (`ring.ts`): an inbound
 * call's, a transfer's and an add's. The offer a softphone shows is the
 * ring, no leg exists for it, and the softphone of whoever presses Answer
 * places the call that joins. A ring therefore ends when the state says so,
 * by a deadline this flow brings round itself, and every change that stops
 * ringing a user tells their softphones. The only calls the controller asks
 * Twilio to place are to outside numbers.
 */

/**
 * How long past a ring's deadline its check is run. A timer may fire a
 * moment early, and a check that came before the deadline would find
 * nothing due and leave the ring to the next periodic pass.
 */
const RING_CHECK_MARGIN_MS = 50;

/**
 * How many calls a reconciliation asks Twilio about at once, each with all
 * of its legs: enough that a slow Twilio does not make it crawl, few enough
 * that it leaves room under the account's limit on concurrent requests for
 * the calls being set up meanwhile.
 */
export const RECONCILE_CONCURRENCY = 4;

/** Who an offer reached, and why the others were left out. */
export interface CallOffer {
  /** Claimed for this call and shown the offer. */
  offered: string[];
  refused: Array<{ userId: string; reason: UnavailableReason }>;
}

/**
 * How an offer may reach a user who is on a call. `waitingBehind` maps a
 * user to the one call they may stay on while this one rings them as a
 * second call; the flow names only calls the user can set aside.
 */
export interface CallOfferOptions {
  waitingBehind?: ReadonlyMap<string, string>;
}

/** What the flow needs from the realtime layer, without depending on it. */
export interface CallRealtime {
  /**
   * Offer the call to those of these users who can take it now, claiming
   * each one for this call before the offer goes out: until the claim is
   * released or runs out, no other call is offered to them. A user this call
   * already claims can be offered it again.
   */
  offerCall(
    userIds: string[],
    call: IncomingCall,
    options?: CallOfferOptions,
  ): Promise<CallOffer>;
  /**
   * Claim users for this call whatever their availability, for a call they
   * placed themselves: busy or on do not disturb, an agent may still dial.
   */
  occupy(conversationUuid: string, userIds: string[]): Promise<void>;
  /** Let go of users this call no longer occupies. */
  release(conversationUuid: string, userIds: string[]): Promise<void>;
  /** Keep the claims this call holds on these users from running out. */
  renew(conversationUuid: string, userIds: string[]): Promise<void>;
  /** Remember who should hear that the call ended. */
  trackCallParticipants(
    conversationUuid: string,
    userIds: string[],
  ): Promise<void>;
  /** Tell these users' softphones how a transfer ended. */
  notifyTransferOutcome(
    userIds: string[],
    outcome: CallTransferOutcome,
  ): Promise<void>;
  /** Tell these users' softphones who is on the call now. */
  notifyCallParties(userIds: string[], parties: CallParties): Promise<void>;
  /** Tell these users' softphones that the call no longer rings them. */
  withdrawOffer(userIds: string[], conversationUuid: string): Promise<void>;
}

export type CallFlowTelephony = Pick<
  TelephonyService,
  | 'getCallState'
  | 'createCallState'
  | 'updateCallState'
  | 'liveCallIds'
  | 'forgetLiveCall'
  | 'setLegMetadata'
  | 'getLegMetadata'
  | 'deleteLegMetadata'
  | 'ensureConferenceReference'
  | 'createExternalLeg'
  | 'dialAddedNumber'
  | 'issueOutboundGrant'
  | 'takeOutboundGrant'
  | 'issueAnswerGrant'
  | 'takeAnswerGrant'
  | 'hangupConversation'
  | 'holdConversation'
  | 'muteHost'
  | 'safeHangup'
  | 'fetchLegStatus'
  | 'redirectLegToVoicemail'
  | 'buildConferenceTwiml'
  | 'buildVoicemailTwiml'
  | 'buildOutboundRefusalTwiml'
  | 'buildAnswerRefusalTwiml'
  | 'parseParticipantLabel'
>;

export interface CallFlowDependencies {
  telephony: CallFlowTelephony;
  routing: Pick<RoutingLookupService, 'lookupByPhone' | 'lookupTeammate'>;
  /**
   * The rotation a round-robin department takes turns in, and when each
   * user's last call ended, which a longest-idle department rings by.
   */
  ringOrders: Pick<
    RingOrderStore,
    'takeRoundRobinStart' | 'lastCallEnds' | 'recordCallEnds'
  >;
  events: CallEventPublisher;
  realtime: CallRealtime;
  log: FastifyBaseLogger;
  /**
   * Run `work` once, `delayMs` from now. It brings a ring's deadline round;
   * the work it is given checks the state again, so one that runs late, twice
   * or not at all (`endRingsDue` is the net under it) changes nothing wrongly.
   */
  later(delayMs: number, work: () => void): void;
}

/** What a hold, a transfer or a cancel came to. */
export type CallControlResult<T = unknown> =
  | ({ ok: true; conversationUuid: string } & T)
  | { ok: false; refusal: CallControlRefusal };

/**
 * What a hangup did: the plan carried out, or nothing, because the user has
 * no leg on the call or the call is already gone.
 */
export type HangupOutcome = HangupPlan | 'not-on-call' | 'call-gone';

/** What a grant request came to: the token to dial with, or why not. */
export type OutboundGrantResult =
  | { ok: true; grant: string; expiresInSeconds: number }
  | { ok: false; refusal: OutboundGrantRefusal };

export interface OutboundCallRequest {
  /** The agent's own Twilio client leg. */
  callSid: string;
  /** Twilio's caller, `client:<identity>` for a softphone; the browser can set it. */
  from: string | undefined;
  /** The grant token the softphone passed with the call, if it passed one. */
  grant: string | undefined;
}

export interface AnswerCallRequest {
  /** The call the softphone placed to answer. */
  callSid: string;
  /** Twilio's caller, `client:<identity>` for a softphone; the browser can set it. */
  from: string | undefined;
  /** The grant token the softphone passed with the call, if it passed one. */
  grant: string | undefined;
}

export interface InboundCallRequest {
  /** The caller's leg. */
  callSid: string;
  from: string;
  to: string;
}

export interface RecordingReadyNotice {
  conversationUuid: string;
  recordingUrl: string;
  duration?: number;
  /** `conference` for the call itself, otherwise the voicemail reason. */
  context?: string;
}

export interface TranscriptionReadyNotice {
  conversationUuid: string;
  transcript: string;
  recordingUrl?: string;
  context?: string;
}

export interface ConferenceNotice {
  conversationUuid: string;
  conferenceSid?: string;
  /** Twilio's `StatusCallbackEvent`, e.g. `participant-join`. */
  event: string;
  legUuid?: string;
  participantLabel?: string;
  duration?: number;
}

export interface CallStatusNotice {
  conversationUuid: string;
  legUuid: string;
  participantLabel?: string;
  /** Twilio's `CallStatus`. */
  status: string;
  duration?: number;
  /**
   * When Twilio says the leg ended, for an end reconciliation found late.
   * A status callback leaves it out: its arrival is the end.
   */
  endedAt?: Date;
}

export class CallFlow {
  constructor(private readonly deps: CallFlowDependencies) {}

  /**
   * An agent is about to dial a number from the softphone and asks whether
   * they may, from that line. Resolves to a grant the call is then placed on,
   * or to why not. The line's routing entry decides, without the database.
   */
  async grantOutboundCall(
    request: OutboundGrantRequest,
  ): Promise<OutboundGrantResult> {
    const { telephony, routing } = this.deps;

    const decision = decideOutboundGrant(
      request,
      await routing.lookupByPhone(request.fromNumber),
      new Date(),
    );
    if (decision.action === 'refuse') {
      this.deps.log.warn(
        {
          userId: request.userId,
          refusal: decision.reason,
          phoneNumberLast4: maskPhoneNumber(request.fromNumber),
        },
        'Refused an outbound call grant',
      );
      return { ok: false, refusal: decision.reason };
    }

    const grant = await telephony.issueOutboundGrant(decision.grant);
    return { ok: true, grant, expiresInSeconds: OUTBOUND_GRANT.TTL_SECONDS };
  }

  /**
   * An agent dialed a number from the softphone, and Twilio asks what to do
   * with their leg. Resolves to TwiML for it: the conference the other party
   * is dialed into, or the reason the call was refused. Who is calling, whom
   * and from where come from the grant the call carries; a call without a
   * usable one dials nobody and leaves no record.
   */
  async startOutboundCall(request: OutboundCallRequest): Promise<string> {
    const { callSid, from } = request;
    const { telephony, realtime } = this.deps;

    const admission = admitOutboundCall(
      request.grant ? await telephony.takeOutboundGrant(request.grant) : null,
      from,
      new Date(),
    );
    if (admission.action === 'refuse') {
      this.deps.log.warn(
        {
          conversationUuid: callSid,
          // A softphone's caller is `client:<user id>`; anything else is the
          // browser's doing and may be a number, so only its end is logged.
          caller: from?.startsWith('client:')
            ? from
            : maskPhoneNumber(from ?? ''),
          reason: admission.reason,
        },
        'Refused an outbound call',
      );
      return telephony.buildOutboundRefusalTwiml(admission.reason);
    }

    const { grant } = admission;
    const agentUserId = grant.userId;
    const agent: CallParticipant = {
      participantType: 'agent',
      participantId: agentUserId,
    };

    // Claimed without asking: an agent who is busy or on do not disturb may
    // still dial out, and nobody may offer them a call while they talk.
    // Claimed before the state exists, so that no offer lands in between;
    // without a state nothing would renew the claim or let it go.
    await realtime.occupy(callSid, [agentUserId]);
    const state = await telephony
      .createCallState(
        {
          conversationUuid: callSid,
          conversationName: conversationNameFor(callSid),
          direction: 'outbound',
          routingType: 'OUTBOUND',
          from: grant.fromNumber,
          to: grant.to,
          departmentId: grant.departmentId,
          departmentName: grant.departmentName,
          targetUserId: agentUserId,
          activeAgentUserId: agentUserId,
          agentLegUuid: callSid,
          agentLegs: { [callSid]: agentUserId },
          pendingAgentLegUuids: [],
          answered: false,
          voicemail: false,
          ending: false,
          createdAt: new Date().toISOString(),
        },
        [
          {
            channel: CHANNELS.CALL_INCOMING,
            event: {
              conversationUuid: callSid,
              from: grant.fromNumber,
              to: grant.to,
              direction: 'outbound',
              agentLegUuid: callSid,
              departmentId: grant.departmentId,
              userId: agentUserId,
            },
          },
        ],
      )
      .catch(async (error: unknown) => {
        await this.letGo(callSid, [agentUserId]);
        throw error;
      });
    await telephony.setLegMetadata(callSid, {
      conversationUuid: callSid,
      ...agent,
    });
    await realtime.trackCallParticipants(callSid, [agentUserId]);

    // The agent's leg must get its TwiML now; the outside number is dialed
    // while the agent waits in the conference.
    this.inBackground(
      telephony
        .createExternalLeg(callSid, grant.to, { fromNumber: grant.fromNumber })
        .catch(async (error) => {
          const latest = await telephony.getCallState(callSid);
          if (!latest || latest.ending) {
            return;
          }

          this.deps.log.error(
            { err: error, conversationUuid: callSid },
            'Failed to dial the outbound number',
          );
          await telephony.hangupConversation(callSid);
          await this.finalize(callSid, 'failed');
        }),
      'outbound dial',
    );

    return telephony.buildConferenceTwiml(state, agent);
  }

  /**
   * A user pressed Answer on a call that rings them. The first to press
   * gets a grant their softphone answers on, and the call is kept for them
   * for a few seconds; anybody else is told who is answering, or that the
   * call no longer rings them. Only a user the call rings gets anything: the
   * conversation id alone is no claim to the call.
   */
  async answerOffer(
    conversationUuid: string,
    userId: string,
    setAsideLeg?: string,
  ): Promise<AnswerOfferResponse> {
    const { telephony, log } = this.deps;
    const now = new Date();

    const beside = planAnswerBeside(
      userId,
      await this.callsOn(userId, conversationUuid),
      setAsideLeg,
    );
    if (beside.kind === 'refuse') {
      return { outcome: 'refused', reason: beside.reason };
    }

    const update = await this.changeCall(conversationUuid, (draft) => ({
      result: decideAnswer(draft, userId, now),
    }));
    const decision = update?.result ?? { outcome: 'gone' };
    if (decision.outcome !== 'granted') {
      return decision;
    }

    // Their ring now lasts as long as the call is kept for them, which may
    // be past the check its first deadline was given.
    this.checkRingsAt(conversationUuid, new Date(decision.until), now);
    // Before the grant: the softphone joins this call the moment it has
    // one, and nobody on the other may hear it.
    if (beside.kind === 'set-aside' && !beside.already) {
      const refusal = await this.setCallAside(beside.call, userId);
      if (refusal) {
        await this.stopKeepingFor(conversationUuid, userId);
        return { outcome: 'refused', reason: refusal };
      }
    }
    // Stamped now, not when Answer was pressed: setting the other call
    // aside may have taken a few round trips the grant should not pay for.
    const grant = await telephony.issueAnswerGrant({
      conversationUuid,
      userId,
      createdAt: new Date().toISOString(),
    });
    log.info(
      { conversationUuid, userId },
      'Agent is answering an offered call',
    );
    return {
      outcome: 'granted',
      grant,
      expiresInSeconds: ANSWER_GRANT.TTL_SECONDS,
    };
  }

  /**
   * The softphone of a user who pressed Answer placed its call, and Twilio
   * asks what to do with it. Resolves to TwiML for it: the conference of the
   * call its grant names, or the reason it was turned away. The leg is
   * recorded as on its way; joining the conference is what answers the call.
   */
  async joinOfferedCall(request: AnswerCallRequest): Promise<string> {
    const { callSid, from } = request;
    const { telephony, log } = this.deps;

    const admission = admitAnswer(
      request.grant ? await telephony.takeAnswerGrant(request.grant) : null,
      from,
      new Date(),
    );
    if (admission.action === 'refuse') {
      log.warn(
        {
          legUuid: callSid,
          caller: from?.startsWith('client:')
            ? from
            : maskPhoneNumber(from ?? ''),
          reason: admission.reason,
        },
        'Refused a call placed to answer an offered call',
      );
      return telephony.buildAnswerRefusalTwiml(admission.reason);
    }

    const { conversationUuid, userId } = admission.grant;
    const agent: CallParticipant = {
      participantType: 'agent',
      participantId: userId,
    };
    // Before the leg is recorded: whoever forgets the leg forgets this too.
    await telephony.setLegMetadata(callSid, { conversationUuid, ...agent });
    const update = await this.changeCall(conversationUuid, (draft) => ({
      result: admitAnswerLeg(draft, userId, callSid),
    }));
    if (!update?.result || !update.after) {
      await telephony.deleteLegMetadata([callSid]);
      log.info(
        { conversationUuid, userId, legUuid: callSid },
        'A call placed to answer found the call no longer ringing its user',
      );
      return telephony.buildAnswerRefusalTwiml('no-longer-ringing');
    }

    return telephony.buildConferenceTwiml(update.after, agent);
  }

  /**
   * The calls ringing this user now, oldest first, as the offers their
   * softphone was sent: for one that connects in the middle of a ring.
   */
  async ringingOffersOf(userId: string): Promise<IncomingCall[]> {
    const { telephony } = this.deps;
    const now = new Date();

    const states = await Promise.all(
      (await telephony.liveCallIds()).map((conversationUuid) =>
        telephony.getCallState(conversationUuid),
      ),
    );
    return states
      .flatMap((state) => {
        const purpose = state ? ringPurposeOf(state, userId) : undefined;
        // A ring past its deadline is over, even before the check that ends
        // it has run: answering it would only be told it is gone.
        return state && purpose && (ringTimeLeft(state, userId, now) ?? 0) > 0
          ? [{ state, purpose }]
          : [];
      })
      .sort(
        (a, b) => Date.parse(a.state.createdAt) - Date.parse(b.state.createdAt),
      )
      .map(({ state, purpose }) => offerOfRing(state, purpose));
  }

  /**
   * What the caller of this call, waiting in its conference for an agent,
   * should hear now. Twilio asks again at every loop of the wait.
   */
  async waitingSoundOf(conversationUuid: string): Promise<WaitingSound> {
    return waitingSoundOf(
      await this.deps.telephony.getCallState(conversationUuid),
    );
  }

  /**
   * End every ring whose time is up, on every call still going, and move
   * each call on as its routing says. The timer set when a ring starts does
   * this for one call at its deadline; this is the pass that finds a
   * deadline the timer missed, because the controller restarted or another
   * instance recorded the ring. One call that fails does not keep the
   * others from being looked at.
   */
  async endRingsDue(): Promise<void> {
    const { telephony, log } = this.deps;

    for (const conversationUuid of await telephony.liveCallIds()) {
      try {
        await this.endDueRingsOf(conversationUuid);
      } catch (error) {
        log.warn(
          { err: error, conversationUuid },
          'Failed to end the rings of a call that ran out',
        );
      }
    }
  }

  /** Someone called one of our numbers. Resolves to TwiML for the caller's leg. */
  async acceptInboundCall(request: InboundCallRequest): Promise<string> {
    const { callSid, from, to } = request;
    const { telephony, routing } = this.deps;

    const caller: CallParticipant = {
      participantType: 'caller',
      participantId: from,
    };
    const base: Omit<CallState, 'version'> = {
      conversationUuid: callSid,
      conversationName: conversationNameFor(callSid),
      direction: 'inbound',
      routingType: 'DEPARTMENT',
      from,
      to,
      callerLegUuid: callSid,
      agentLegs: {},
      pendingAgentLegUuids: [],
      answered: false,
      voicemail: false,
      ending: false,
      createdAt: new Date().toISOString(),
    };

    const routed = await routing.lookupByPhone(to);
    if (!routed) {
      const state = await telephony.createCallState(
        { ...base, voicemail: true },
        [
          {
            channel: CHANNELS.CALL_INCOMING,
            event: {
              conversationUuid: callSid,
              from,
              to,
              direction: 'inbound',
              callerLegUuid: callSid,
            },
          },
        ],
      );
      await telephony.setLegMetadata(callSid, {
        conversationUuid: callSid,
        ...caller,
      });
      this.deps.log.warn(
        { conversationUuid: callSid, phoneNumberLast4: maskPhoneNumber(to) },
        'Inbound call to a number with no routing',
      );
      return telephony.buildVoicemailTwiml(state, 'missing-routing');
    }

    const plan = planInboundCall(routed);
    const ringQueue =
      plan.action === 'ring'
        ? await this.ringQueueOf(callSid, plan)
        : undefined;
    const configuredGreeting = routed.settings?.voicemailGreetingUrl;
    const voicemailGreetingUrl = usableGreetingUrl(configuredGreeting);
    if (configuredGreeting && !voicemailGreetingUrl) {
      // Otherwise a greeting the admin can see configured would go unplayed
      // with nothing to say why. The value is whatever the cache held, not
      // necessarily a URL, so only its length is logged.
      this.deps.log.warn(
        {
          conversationUuid: callSid,
          departmentId: routed.departmentId,
          greetingUrlLength: configuredGreeting.length,
        },
        'Ignoring a voicemail greeting that is not an http(s) URL',
      );
    }

    const state = await telephony.createCallState(
      {
        ...base,
        routingType: routed.type,
        departmentId: routed.departmentId,
        departmentName: routed.departmentName,
        targetUserId: routed.userId,
        targetUserName: routed.userName,
        routingQueue: ringQueue,
        currentQueueIndex: 0,
        ringStrategy: plan.action === 'ring' ? plan.strategy : undefined,
        ringDuration: routed.settings?.ringDuration,
        voicemailGreetingUrl,
      },
      [
        {
          channel: CHANNELS.CALL_INCOMING,
          event: {
            conversationUuid: callSid,
            from,
            to,
            direction: 'inbound',
            callerLegUuid: callSid,
            departmentId: routed.departmentId,
            userId: routed.userId,
          },
        },
      ],
    );
    await telephony.setLegMetadata(callSid, {
      conversationUuid: callSid,
      ...caller,
    });

    switch (plan.action) {
      case 'voicemail':
        return this.voicemailInsteadOfRinging(state, plan.reason);
      case 'forward':
        this.forwardToExternalNumber(state, plan);
        return telephony.buildConferenceTwiml(state, caller);
      case 'ring': {
        // Busy and do-not-disturb members are left out like offline ones,
        // so a line whose people are all taken answers with its fallback
        // at once rather than ringing anybody.
        const ringing = ringsOneAtATime(plan.strategy)
          ? await this.ringNextInOrder(callSid)
          : (await this.ringAllAtOnce(state, ringQueue ?? [])).length > 0 ||
            (allowsCallWaiting(routed) &&
              (await this.ringBehindCalls(state, ringQueue ?? [])).length > 0);

        return ringing
          ? telephony.buildConferenceTwiml(state, caller, {
              waitsForAnAgent: true,
            })
          : this.voicemailInsteadOfRinging(state, plan.whenNobodyIsAvailable);
      }
    }
  }

  /** Twilio finished a recording; only voicemail recordings end the call. */
  async handleRecordingReady(notice: RecordingReadyNotice): Promise<void> {
    if (!notice.context) {
      return;
    }

    const context = recordingContextOf(notice.context);
    await this.deps.events.callRecordingReady({
      conversationUuid: notice.conversationUuid,
      recordingUrl: notice.recordingUrl,
      duration: notice.duration,
      context,
    });

    if (context !== 'voicemail') {
      return;
    }

    await this.finalize(notice.conversationUuid, 'completed');
  }

  async handleTranscriptionReady(
    notice: TranscriptionReadyNotice,
  ): Promise<void> {
    await this.deps.events.callTranscriptionReady({
      conversationUuid: notice.conversationUuid,
      transcript: notice.transcript.trim(),
      recordingUrl: notice.recordingUrl,
      context: notice.context ? recordingContextOf(notice.context) : undefined,
    });
  }

  /** A conference status callback: someone joined or left the call. */
  async handleConferenceEvent(notice: ConferenceNotice): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid, legUuid } = notice;

    if (notice.conferenceSid) {
      await telephony.ensureConferenceReference(
        conversationUuid,
        notice.conferenceSid,
      );
    }

    const joined = notice.event === 'participant-join';
    const left = notice.event === 'participant-leave';
    if ((!joined && !left) || !legUuid) {
      return;
    }

    const state = await telephony.getCallState(conversationUuid);
    if (!state) {
      return;
    }

    const participant = await this.resolveParticipant(
      state,
      legUuid,
      notice.participantLabel,
    );
    if (!participant) {
      return;
    }

    if (joined) {
      await telephony.setLegMetadata(legUuid, {
        conversationUuid,
        ...participant,
      });
      await this.onParticipantJoined(conversationUuid, participant, legUuid);
      return;
    }

    if (!legUuidsOf(state).includes(legUuid)) {
      return;
    }

    // Leaving the conference for voicemail is not hanging up: the caller,
    // or the number an agent dialed and sent to a teammate's voicemail, is
    // still on the line recording. Their own status callback ends the call.
    if (
      (participant.participantType === 'caller' ||
        legUuid === remoteLegOf(state)) &&
      state.voicemail &&
      !state.ending
    ) {
      return;
    }

    await this.onLegEnded(
      conversationUuid,
      participant,
      legUuid,
      'completed',
      notice.duration,
    );
  }

  /** A call status callback for one leg (initiated, ringing, answered, ended). */
  async handleCallStatus(notice: CallStatusNotice): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid, legUuid } = notice;

    const status = normalizeCallStatus(notice.status);
    if (!status) {
      return;
    }

    const state = await telephony.getCallState(conversationUuid);
    if (!state) {
      return;
    }

    const participant = await this.resolveParticipant(
      state,
      legUuid,
      notice.participantLabel,
    );
    if (!participant) {
      return;
    }

    // A leg's progress changes nothing of the call, so it has no write to
    // ride on and is appended by itself.
    if (!isTerminalStatus(status)) {
      const { event } = participantStatusEvent(
        conversationUuid,
        legUuid,
        participant,
        status,
        notice.duration,
      );
      await this.deps.events.callParticipantStatus(event);
      return;
    }

    // Twilio reports a leg's end twice (conference leave and call status);
    // a leg the call no longer tracks has already been handled. A transfer
    // stops tracking a ring its teammate lost earlier before it is gone, so
    // what is still known about such a leg is forgotten here.
    if (!legUuidsOf(state).includes(legUuid)) {
      await telephony.deleteLegMetadata([legUuid]);
      return;
    }

    await this.onLegEnded(
      conversationUuid,
      participant,
      legUuid,
      status,
      notice.duration,
      notice.endedAt,
    );
  }

  /**
   * Keep the claims of every call still going from running out: each call's
   * current occupants are renewed, and claimed again if their claim already
   * ran out. A call whose state is gone leaves the live set, and whatever it
   * still claimed runs out on its own. One call that fails does not keep the
   * others from being renewed. Twilio is not asked anything, so nothing it
   * does can hold a renewal up.
   */
  async renewClaims(): Promise<void> {
    const { telephony, log } = this.deps;
    const conversationUuids = await telephony.liveCallIds();

    for (const conversationUuid of conversationUuids) {
      try {
        await this.renewCall(conversationUuid);
      } catch (error) {
        log.warn(
          { err: error, conversationUuid },
          'Failed to renew the claims of a call',
        );
      }
    }
  }

  /**
   * Ask Twilio about every leg of every call still going, and handle a leg
   * it says is over as its lost status callback would have been: a call
   * nobody is left on ends, and lets its users go. `RECONCILE_CONCURRENCY`
   * calls are asked about at a time, and a leg Twilio says nothing of within
   * `LEG_STATUS_TIMEOUT_MS` is left for the next reconciliation, so a Twilio
   * that is slow or unreachable makes this slow, never endless. One call
   * that fails does not keep the others from being reconciled. Once `signal`
   * is aborted no further call is started, and this resolves when the calls
   * already under way are done, so that a controller that is stopping lets
   * them finish instead of cutting one off between its write and what acts
   * on it.
   */
  async reconcileWithTwilio(signal?: AbortSignal): Promise<void> {
    const { telephony, log } = this.deps;
    const waiting = await telephony.liveCallIds();
    const nextCall = () => (signal?.aborted ? undefined : waiting.shift());

    const reconcileWaitingCalls = async (): Promise<void> => {
      for (
        let conversationUuid = nextCall();
        conversationUuid !== undefined;
        conversationUuid = nextCall()
      ) {
        try {
          await this.reconcileCall(conversationUuid);
        } catch (error) {
          log.warn(
            { err: error, conversationUuid },
            'Failed to reconcile a call with Twilio',
          );
        }
      }
    };

    await Promise.all(
      Array.from({ length: RECONCILE_CONCURRENCY }, reconcileWaitingCalls),
    );
  }

  private async reconcileCall(conversationUuid: string): Promise<void> {
    const { telephony } = this.deps;

    const state = await telephony.getCallState(conversationUuid);
    if (!state) {
      return;
    }

    const legs = await Promise.all(
      legUuidsOf(state).map(async (legUuid) => ({
        legUuid,
        ...(await telephony.fetchLegStatus(legUuid)),
      })),
    );
    // One leg at a time: each is decided on what the one before it left. In
    // the order Twilio says they ended, so that the call ends when its first
    // leg did; a leg Twilio gives no end for goes last.
    const endOf = (leg: { endedAt?: Date }) =>
      leg.endedAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const inOrderOfEnd = [...legs].sort((a, b) =>
      endOf(a) === endOf(b) ? 0 : endOf(a) - endOf(b),
    );
    for (const { legUuid, status, duration, endedAt } of inOrderOfEnd) {
      const normalized = normalizeCallStatus(status);
      if (normalized && isTerminalStatus(normalized)) {
        await this.handleCallStatus({
          conversationUuid,
          legUuid,
          status,
          duration,
          endedAt,
        });
      }
    }
  }

  private async renewCall(conversationUuid: string): Promise<void> {
    const { telephony, realtime } = this.deps;

    const state = await telephony.getCallState(conversationUuid);
    if (!state) {
      await telephony.forgetLiveCall(conversationUuid);
      return;
    }

    const occupants = occupantsOf(state);
    if (occupants.length === 0) {
      return;
    }
    await realtime.renew(conversationUuid, occupants);

    // A renewal claims its users whether or not they still hold a claim, so
    // one that crossed a change letting somebody go has claimed them back.
    // The change released them before or after; if before, its version is
    // already here.
    const now = await telephony.getCallState(conversationUuid);
    if (now?.version !== state.version) {
      await this.letGo(conversationUuid, usersLetGo(state, now));
    }
  }

  // Call control -------------------------------------------------------------

  /**
   * An agent hangs up. That ends the call only for the agent talking to the
   * other party; anyone else with a leg on it takes only themselves off, and
   * whoever is on the call stays connected (`planHangup`). The softphone
   * names the leg it is on, once the route has checked the leg is this
   * user's. The API's command names only the call, and the leg is then the
   * one the call tracks for them. A user with no leg on the call changes
   * nothing: being able to see a call is no claim to it.
   */
  async hangUp(
    conversationUuid: string,
    userId: string,
    legUuid?: string,
  ): Promise<HangupOutcome> {
    const { telephony, log } = this.deps;

    const state = await telephony.getCallState(conversationUuid);
    if (!state) {
      return 'call-gone';
    }

    const ownLegUuid = legUuid ?? ownLegOf(state, userId);
    if (!ownLegUuid) {
      // A user the call only rings has no leg, and can turn it down.
      if (ringsUser(state, userId)) {
        await this.declineOfferedCall(conversationUuid, userId);
        log.info(
          { conversationUuid, userId, plan: 'decline-offer' },
          'Agent hung up',
        );
        return 'decline-offer';
      }
      log.warn(
        { conversationUuid, userId },
        'Ignored a hangup from a user with no leg on the call',
      );
      return 'not-on-call';
    }

    const plan = planHangup(state, { userId, legUuid: ownLegUuid });
    switch (plan) {
      case 'end-call':
        await this.endCall(conversationUuid, userId);
        break;
      case 'decline-offer':
        await this.declineOfferedCall(conversationUuid, userId);
        break;
      case 'release-leg':
        await telephony.safeHangup(ownLegUuid);
        break;
    }

    log.info({ conversationUuid, userId, plan }, 'Agent hung up');
    return plan;
  }

  /**
   * End the call for everybody on it: every leg is hung up. Whether the one
   * asking may do that is `hangUp`'s to decide, not this method's. The call
   * is marked as ending first, so the webhooks that follow tear it down
   * instead of routing it anywhere else, and a transfer still ringing is
   * called off, which lets its teammate go. Resolves to the call as it is
   * now, or to null when it is already gone.
   */
  async endCall(
    conversationUuid: string,
    initiatedBy?: string,
  ): Promise<CallState | null> {
    const update = await this.changeCall(conversationUuid, (draft) => {
      let unjoinedLegUuids: string[] = [];
      if (!draft.ending) {
        draft.ending = true;
        draft.endingRequestedAt = new Date().toISOString();
        draft.endingRequestedBy = initiatedBy;
        // Nobody is rung any more, a transfer's or an add's teammate
        // included, and a call a softphone placed to answer is forgotten
        // here: it never joined, so nothing would report it gone and the
        // call would wait for it.
        unjoinedLegUuids = endRings(
          draft,
          ringingUsersOf(draft),
        ).hangUpLegUuids;
        draft.pendingTransferToUserId = undefined;
        draft.transferInitiatedBy = undefined;
        draft.transferOriginLegUuid = undefined;
        draft.transferAsksFirst = undefined;
        // An add with no leg is called off: a teammate whose ring just
        // ended, or a number whose leg is hung up when it is dialed. A
        // party whose leg is out or on the call keeps it in the state until
        // it is gone, like everybody else's.
        if (draft.addition && !('legUuid' in draft.addition)) {
          draft.addition = undefined;
        }
      }
      return { result: unjoinedLegUuids };
    });
    if (!update) {
      return null;
    }

    const { telephony } = this.deps;
    await Promise.all(
      update.result.map((legUuid) => telephony.safeHangup(legUuid)),
    );
    await telephony.deleteLegMetadata(update.result);
    await telephony.hangupConversation(conversationUuid);

    return update.after;
  }

  /**
   * The agent brings back a call they set aside to take another. The call
   * they are talking on, which this window names (`setAsideLeg`), is set
   * aside first, so Resume swaps the two; a call already set aside stays so.
   * Resolves with the call set aside, if one was. A Resume that cannot
   * bring the call back leaves the agent where they were: the other call
   * the swap set aside is taken back, as far as Twilio allows.
   */
  async resumeCall(
    request: CallControlRequest,
    setAsideLeg?: string,
  ): Promise<CallControlResult<{ setAside?: string }>> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    const refusal = refuseResume(call.state, call.leg, request);
    if (refusal) {
      return { ok: false, refusal };
    }

    const { conversationUuid } = call.state;
    const plan = planResume(
      request.userId,
      await this.callsOn(request.userId, conversationUuid),
      setAsideLeg,
    );
    if (plan.kind === 'refuse') {
      return { ok: false, refusal: plan.reason };
    }

    let setAside: CallState | undefined;
    if (plan.kind === 'set-aside' && !plan.already) {
      const failure = await this.setCallAside(plan.call, request.userId);
      if (failure) {
        return { ok: false, refusal: failure };
      }
      setAside = plan.call;
    }

    const failure = await this.bringCallBack(call.state, request.userId);
    if (failure) {
      if (setAside) {
        await this.takeBackSetAside(setAside, request.userId);
      }
      return { ok: false, refusal: failure };
    }
    return setAside
      ? { ok: true, conversationUuid, setAside: setAside.conversationUuid }
      : { ok: true, conversationUuid };
  }

  /** The agent on the call holds the other party, or brings them back. */
  async holdCall(
    request: CallControlRequest,
    hold: boolean,
  ): Promise<CallControlResult<{ held: boolean }>> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    const refusal = refuseHold(call.state, call.leg, request);
    if (refusal) {
      return { ok: false, refusal };
    }

    const { conversationUuid } = call.state;
    try {
      // A hold is decided on who is on the call; an add taken while Twilio
      // holds would bring in somebody the hold missed.
      const decidedOn = hold
        ? { additionId: call.state.addition?.id ?? null }
        : undefined;
      const held = await this.setHold(
        conversationUuid,
        hold,
        request.userId,
        decidedOn,
      );
      if (held === 'parties-changed') {
        return { ok: false, refusal: 'party-ringing' };
      }
      return held === null
        ? { ok: false, refusal: 'call-gone' }
        : { ok: true, conversationUuid, held };
    } catch (error) {
      this.deps.log.warn(
        { err: error, conversationUuid, hold },
        'Failed to change the hold on a call',
      );
      return { ok: false, refusal: 'provider-error' };
    }
  }

  /**
   * The agent on the call hands it to a teammate: the other party waits on
   * hold while the teammate's softphone rings. The ring is the offer, as for
   * an inbound call (`ring.ts`): it is recorded in the write that marks the
   * transfer and runs for the line's ring time. Resolves once it rings; how
   * it ends is told to both softphones when the teammate joins, turns it
   * down or does not answer in time. A teammate who is offline, busy or on
   * do not disturb is refused here, whatever the softphone showed when the
   * agent picked them, before anybody is held.
   *
   * Asking first, the teammate who answers talks to the agent while the
   * other party stays on hold, and the call is handed over only when the
   * agent completes the transfer (`completeAskedTransfer`) or leaves. The
   * agent's softphone is sent the call's roster as the ask goes.
   */
  async transferCall(
    request: CallControlRequest,
    targetUserId: string,
    askFirst = false,
  ): Promise<CallControlResult<{ targetUserId: string }>> {
    const { telephony, realtime, log } = this.deps;

    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    // Checked, marked and rung in one write, so that of two requests at
    // once only one finds the call free to hand over, and a decline or an
    // Answer that comes straight back from the offer finds the transfer and
    // the ring it belongs to.
    const { conversationUuid } = call.state;
    const ring = teammateRingOf(call.state, new Date());
    const marked = await this.changeCall<{
      refusal: CallControlRefusal | null;
    }>(conversationUuid, (draft) => {
      const refusal = refuseTransfer(draft, call.leg, request, targetUserId);
      if (refusal) {
        return { result: { refusal } };
      }

      draft.pendingTransferToUserId = targetUserId;
      draft.transferInitiatedBy = request.userId;
      draft.transferOriginLegUuid = request.legUuid;
      if (askFirst) {
        draft.transferAsksFirst = true;
      }
      recordRings(draft, [targetUserId], ring.seconds, ring.from);
      return { result: { refusal: null } };
    });
    if (!marked?.after) {
      return { ok: false, refusal: 'call-gone' };
    }
    if (marked.result.refusal) {
      return { ok: false, refusal: marked.result.refusal };
    }

    this.checkRingsAt(conversationUuid, ring.until, ring.from);

    // The call is marked from here on, and a marked call refuses holds and
    // further transfers and lets its agent leave without ending it. Whatever
    // throws below therefore takes the mark back before it answers.
    //
    // The offer claims the teammate, whom the call counts as occupied from
    // the mark on, so whichever change settles the transfer lets them go; a
    // claim that lands after such a change is let go here.
    let offered = false;
    try {
      const offer = await realtime.offerCall(
        [targetUserId],
        transferOfferOf(marked.after, request.userId),
      );
      offered = offer.offered.length > 0;
      if (!offered) {
        // Nothing was held and nobody was told, so nobody needs to hear of
        // it; the caller is still rescued if the agent left in the meantime.
        await this.failPendingTransfer(conversationUuid, targetUserId, null);
        return {
          ok: false,
          refusal: transferRefusalOf(offer.refused[0]?.reason ?? 'offline'),
        };
      }

      // A teammate who answered would walk into the conversation the agent
      // is still having, so the other party is held before anything else.
      const held = await this.setHold(conversationUuid, true, request.userId);
      if (held !== true) {
        await this.failPendingTransfer(
          conversationUuid,
          targetUserId,
          'unavailable',
        );
        return {
          ok: false,
          refusal: held === null ? 'call-gone' : 'provider-error',
        };
      }

      // The teammate may have declined, or the agent cancelled, while Twilio
      // was holding. Whoever did has settled the transfer; what is left is
      // the hold that landed after they did. A teammate quick enough to
      // answer a blind transfer before the hold landed has the call, and the
      // resume their answer brought may have come before the hold, so the
      // other party is brought back again. Asked first, a teammate who
      // answered talks to the agent with the other party on hold, as they
      // should.
      const latest = await telephony.getCallState(conversationUuid);
      const stillPending =
        latest?.pendingTransferToUserId === targetUserId &&
        latest.transferInitiatedBy === request.userId;
      if (!stillPending) {
        if (latest && !latest.ending && !latest.pendingTransferToUserId) {
          await this.resumeAfterTransfer(conversationUuid);
        }
        if (latest?.activeAgentUserId !== targetUserId) {
          return { ok: false, refusal: 'no-transfer-pending' };
        }
      }

      // The roster the join sent already says a teammate who answered.
      if (askFirst && stillPending && !askedLegOf(latest)) {
        await this.tellParties(marked.before, latest);
      }
    } catch (error) {
      log.warn(
        { err: error, conversationUuid, targetUserId },
        'Failed to ring the teammate a call is being transferred to',
      );
      await this.failPendingTransfer(
        conversationUuid,
        targetUserId,
        'unavailable',
      );
      return { ok: false, refusal: 'provider-error' };
    } finally {
      if (offered) {
        await this.letGoUnlessOccupied(conversationUuid, targetUserId);
      }
    }

    log.info(
      { conversationUuid, targetUserId, initiatedBy: request.userId, askFirst },
      'Transfer is ringing',
    );
    return { ok: true, conversationUuid, targetUserId };
  }

  /**
   * The agent who started a transfer takes the call back while it rings, or,
   * asking first, while they talk to the teammate, whose leg is hung up.
   */
  async cancelTransfer(
    request: CallControlRequest,
  ): Promise<CallControlResult> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    const { state } = call;
    const refusal = refuseTransferCancel(state, call.leg, request);
    if (refusal || !state.pendingTransferToUserId) {
      return { ok: false, refusal: refusal ?? 'no-transfer-pending' };
    }

    const { conversationUuid } = state;
    const cancelled = await this.failPendingTransfer(
      conversationUuid,
      state.pendingTransferToUserId,
      'cancelled',
    );

    // The teammate answered, or their leg ended, a moment before this.
    return cancelled
      ? { ok: true, conversationUuid }
      : { ok: false, refusal: 'no-transfer-pending' };
  }

  /**
   * The agent who asked a teammate first, and has talked to them, hands them
   * the call. The teammate becomes the call's agent in the write that
   * reports the transfer; then the other party comes off hold to talk to
   * them, and the agent is told and released, as when a blind transfer is
   * answered. Of a completion and anything else settling the ask at the same
   * moment (a cancel, the teammate leaving), whichever writes first wins.
   */
  async completeAskedTransfer(
    request: CallControlRequest,
  ): Promise<CallControlResult<{ targetUserId: string }>> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    const { conversationUuid } = call.state;
    const update = await this.changeCall<
      | { refusal: CallControlRefusal }
      | { refusal: null; handover: TransferHandover }
    >(conversationUuid, (draft) => {
      const refusal = refuseTransferCompletion(draft, call.leg, request);
      const teammate = draft.pendingTransferToUserId;
      const legUuid = askedLegOf(draft);
      if (refusal || !teammate || !legUuid) {
        return { result: { refusal: refusal ?? 'transfer-ringing' } };
      }

      const { handover, event } = handOver(draft, {
        fromUserId: request.userId,
        toUserId: teammate,
        legUuid,
      });
      return { result: { refusal: null, handover }, events: [event] };
    });
    if (!update?.after) {
      return { ok: false, refusal: 'call-gone' };
    }
    const outcome = update.result;
    if (outcome.refusal !== null) {
      return { ok: false, refusal: outcome.refusal };
    }

    await this.completeTransfer(update.before, outcome.handover);

    this.deps.log.info(
      {
        conversationUuid,
        targetUserId: outcome.handover.toUserId,
        initiatedBy: request.userId,
      },
      'Agent handed the call to the teammate they asked first',
    );
    return {
      ok: true,
      conversationUuid,
      targetUserId: outcome.handover.toUserId,
    };
  }

  /**
   * The agent on the call sends the other party to a teammate's voicemail
   * instead of ringing them through. Refused as a blind transfer is, except
   * that nobody is rung, so the teammate's availability does not matter: a
   * teammate on do not disturb, busy or offline can still be left a
   * message. The other party leaves the message, and the agent leaves the
   * call, told the transfer completed. Works on a call in either direction:
   * the teammate named is whom the message is for.
   *
   * Since nobody is rung, the API is asked whether the teammate is one the
   * transfer picker lists, before anything is written or redirected; the
   * call's own rules are checked first so that a refused transfer costs no
   * request, and again in the write, which is what decides.
   */
  async transferToVoicemail(
    request: CallControlRequest,
    targetUserId: string,
  ): Promise<CallControlResult<{ targetUserId: string }>> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }
    const refusedByCall = refuseTransfer(
      call.state,
      call.leg,
      request,
      targetUserId,
    );
    if (refusedByCall) {
      return { ok: false, refusal: refusedByCall };
    }
    const refusedTarget = refuseVoicemailTarget(
      await this.deps.routing.lookupTeammate(targetUserId),
    );
    if (refusedTarget) {
      return { ok: false, refusal: refusedTarget };
    }

    return this.sendToVoicemail(
      call.state.conversationUuid,
      request,
      (draft) => {
        const refusal = refuseTransfer(draft, call.leg, request, targetUserId);
        return refusal
          ? { refusal }
          : { refusal: null, toUserId: targetUserId };
      },
    );
  }

  /**
   * The agent who asked a teammate first, and is talking to them, sends the
   * other party to that teammate's voicemail instead of handing the call
   * over. Refused as completing is: only the agent who asked, and only once
   * the teammate answered; while the ask rings, the agent cancels first.
   * Both agents leave the call: the teammate's leg is released and they are
   * told the ask is over (`left`); the agent who asked is told the transfer
   * completed. The API is not asked about the teammate: they answered the
   * offer from a softphone signed in as them, which only a user can do.
   */
  async sendAskToVoicemail(
    request: CallControlRequest,
  ): Promise<CallControlResult<{ targetUserId: string }>> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    return this.sendToVoicemail(
      call.state.conversationUuid,
      request,
      (draft) => {
        const refusal = refuseTransferCompletion(draft, call.leg, request);
        const teammate = draft.pendingTransferToUserId;
        if (refusal || !teammate || !askedLegOf(draft)) {
          return { refusal: refusal ?? 'transfer-ringing' };
        }
        return { refusal: null, toUserId: teammate };
      },
    );
  }

  /**
   * Decide, in one write with the event that reports it, that the other
   * party goes to the chosen teammate's voicemail, then act on it: the
   * other party is redirected, and the agents on the call are told and
   * released.
   */
  private async sendToVoicemail(
    conversationUuid: string,
    request: CallControlRequest,
    choose: (
      draft: CallState,
    ) => { refusal: CallControlRefusal } | { refusal: null; toUserId: string },
  ): Promise<CallControlResult<{ targetUserId: string }>> {
    const update = await this.changeCall<
      | { refusal: CallControlRefusal }
      | { refusal: null; handover: VoicemailHandover }
    >(conversationUuid, (draft) => {
      const chosen = choose(draft);
      if (chosen.refusal !== null) {
        return { result: { refusal: chosen.refusal } };
      }
      const decided = decideVoicemailHandover(
        draft,
        request.userId,
        chosen.toUserId,
      );
      return decided
        ? {
            result: { refusal: null, handover: decided.handover },
            events: decided.events,
          }
        : { result: { refusal: 'not-connected' } };
    });
    if (!update?.after) {
      return { ok: false, refusal: 'call-gone' };
    }
    const outcome = update.result;
    if (outcome.refusal !== null) {
      return { ok: false, refusal: outcome.refusal };
    }

    const redirected = await this.followVoicemailHandover(
      conversationUuid,
      outcome.handover,
    );
    if (!redirected) {
      return { ok: false, refusal: 'provider-error' };
    }

    this.deps.log.info(
      {
        conversationUuid,
        targetUserId: outcome.handover.toUserId,
        initiatedBy: request.userId,
        fromAsk: outcome.handover.askedTeammate !== undefined,
      },
      "Agent sent the other party to a teammate's voicemail",
    );
    return {
      ok: true,
      conversationUuid,
      targetUserId: outcome.handover.toUserId,
    };
  }

  /**
   * What follows the write that sent the other party to a teammate's
   * voicemail. The other party is redirected first, so that they are not
   * left alone in the conference while the agents go. The agent who sent
   * them is told the transfer completed only once the redirect took, and an
   * asked teammate is told the ask is over; then every agent leg is
   * released. A redirect Twilio refused ends the call, as the other party
   * hanging up then would: their leg is hung up, and its end is reported as
   * the call's. A leg already gone is no refusal: Twilio reports its end,
   * which ends the call. Answers whether the redirect took.
   */
  private async followVoicemailHandover(
    conversationUuid: string,
    handover: VoicemailHandover,
  ): Promise<boolean> {
    const { telephony, log } = this.deps;

    let redirected = true;
    try {
      // No line's greeting: the message is the teammate's.
      await telephony.redirectLegToVoicemail(
        handover.voicemailLegUuid,
        { conversationUuid },
        'teammate-voicemail',
      );
    } catch (error) {
      redirected = false;
      log.warn(
        { err: error, conversationUuid },
        "Failed to send the other party to a teammate's voicemail; the call ends",
      );
    }

    if (redirected) {
      await this.tellTransferOutcome([handover.fromUserId], {
        conversationUuid,
        targetUserId: handover.toUserId,
        status: 'completed',
      });
    }
    if (handover.askedTeammate) {
      await this.tellTransferOutcome([handover.askedTeammate], {
        conversationUuid,
        targetUserId: handover.askedTeammate,
        status: 'failed',
        reason: 'left',
      });
    }

    await Promise.all(
      handover.releasedLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );

    if (!redirected) {
      await this.endCall(conversationUuid);
    }
    return redirected;
  }

  /**
   * Who is on the call, for a softphone that may have missed a roster: the
   * one it would have been sent, read from the call as it is now.
   */
  async readCallParties(
    request: CallControlRequest,
  ): Promise<CallControlResult<{ roster: CallParties }>> {
    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    const read = readRoster(call.state, call.leg, request);
    return read.ok
      ? {
          ok: true,
          conversationUuid: call.state.conversationUuid,
          roster: read.roster,
        }
      : read;
  }

  /**
   * The agent on the call adds a third person to it: a teammate, rung by
   * the offer the way a transfer rings them (`ring.ts`), or an outside
   * number, dialed from the line the call is on. Nobody is held while they
   * ring, and the agent stays the call's agent. Resolves once they ring. Who
   * is on the call reaches the softphones as it changes (`call_parties`),
   * with the reason when the party does not join. A teammate who is
   * offline, busy or on do not disturb is refused here, whatever the
   * softphone showed.
   */
  async addParty(
    request: CallControlRequest,
    party: AddedParty,
  ): Promise<CallControlResult> {
    const { log } = this.deps;

    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    // Checked and taken in one write, so that of two adds at once only one
    // finds the call free, and a decline or an Answer that comes straight
    // back from the offer finds the add, and the ring, it belongs to.
    const { conversationUuid } = call.state;
    const id = randomUUID();
    const ring = teammateRingOf(call.state, new Date());
    const taken = await this.changeCall<{
      refusal: CallControlRefusal | null;
    }>(conversationUuid, (draft) => {
      const refusal = refuseAddParty(draft, call.leg, request, party);
      if (refusal) {
        return { result: { refusal } };
      }

      const addedBy = request.userId;
      if (party.kind === 'number') {
        draft.addition = { id, party, addedBy, stage: 'dialing' };
        return { result: { refusal: null } };
      }

      draft.addition = { id, party, addedBy, stage: 'ringing' };
      recordRings(draft, [party.userId], ring.seconds, ring.from);
      return { result: { refusal: null } };
    });
    if (!taken?.after) {
      return { ok: false, refusal: 'call-gone' };
    }
    if (taken.result.refusal) {
      return { ok: false, refusal: taken.result.refusal };
    }

    const take = { before: taken.before, after: taken.after };
    const teammate = party.kind === 'teammate' ? party.userId : undefined;
    const added =
      party.kind === 'teammate'
        ? await this.ringAddedTeammate(take, id, party.userId, {
            ...ring,
            addedBy: request.userId,
          })
        : await this.dialAddedNumber(take, id, party.phoneNumber);
    if (added.ok) {
      log.info(
        {
          conversationUuid,
          partyKind: party.kind,
          teammate,
          addedBy: request.userId,
        },
        'A party being added to a call is ringing',
      );
    }
    return added;
  }

  /**
   * The add of a teammate is taken, with their ring: offer them the call.
   * The offer claims them, and the add counts them as occupied from the
   * moment it is taken, so whichever change settles it lets them go; a
   * claim that lands after such a change is let go here, as for a transfer.
   */
  private async ringAddedTeammate(
    taken: AddTaken,
    id: string,
    teammate: string,
    ring: TeammateRing & { addedBy: string },
  ): Promise<CallControlResult> {
    const { telephony, realtime, log } = this.deps;
    const { conversationUuid } = taken.after;

    this.checkRingsAt(conversationUuid, ring.until, ring.from);
    let offered = false;
    try {
      const offer = await realtime.offerCall(
        [teammate],
        addOfferOf(taken.after, ring.addedBy),
      );
      offered = offer.offered.length > 0;
      if (!offered) {
        // Nobody was rung or told, so nobody needs to hear of it.
        await this.failAddition(conversationUuid, id, null);
        return {
          ok: false,
          refusal: transferRefusalOf(offer.refused[0]?.reason ?? 'offline'),
        };
      }

      // A teammate who answered, or turned it down, at once has been told
      // by whoever settled it; only an add still ringing is told here.
      const latest = await telephony.getCallState(conversationUuid);
      if (latest?.addition?.id === id && latest.addition.stage === 'ringing') {
        await this.tellParties(taken.before, latest);
      }
      return latest && !latest.ending
        ? { ok: true, conversationUuid }
        : { ok: false, refusal: 'call-gone' };
    } catch (error) {
      log.warn(
        { err: error, conversationUuid, teammate },
        'Failed to ring the teammate being added to a call',
      );
      const failed = await this.failAddition(
        conversationUuid,
        id,
        'unavailable',
      );
      return { ok: false, refusal: failed ? 'provider-error' : 'call-gone' };
    } finally {
      if (offered) {
        await this.letGoUnlessOccupied(conversationUuid, teammate);
      }
    }
  }

  /**
   * The add of an outside number is taken: dial it from the line the call
   * is on, and record its leg as ringing.
   */
  private async dialAddedNumber(
    taken: AddTaken,
    id: string,
    phoneNumber: string,
  ): Promise<CallControlResult> {
    const { telephony, log } = this.deps;
    const { conversationUuid } = taken.after;

    try {
      const legUuid = await telephony.dialAddedNumber(
        conversationUuid,
        phoneNumber,
        { fromNumber: callLine(taken.after) },
      );

      const ring = await this.changeCall(conversationUuid, (draft) =>
        decideAddRinging(draft, id, legUuid),
      );
      const ringRecorded =
        ring?.result === 'ringing' || ring?.result === 'answered-already';
      if (!ring || !ringRecorded) {
        // Called off or ended while it was being dialed: whoever did has
        // settled the add, and the leg is all that is left. The add itself
        // was taken, and how it ended has reached the softphones as
        // `call_parties`; only a call that ended refuses.
        await telephony.safeHangup(legUuid);
        const callGoesOn = Boolean(ring?.after && !ring.after.ending);
        return callGoesOn
          ? { ok: true, conversationUuid }
          : { ok: false, refusal: 'call-gone' };
      }

      if (ring.result === 'ringing') {
        await this.tellParties(ring.before, ring.after);
      }
      return { ok: true, conversationUuid };
    } catch (error) {
      log.warn(
        { err: error, conversationUuid, partyKind: 'number' },
        'Failed to ring the party being added to a call',
      );
      const failed = await this.failAddition(
        conversationUuid,
        id,
        'unavailable',
      );
      return { ok: false, refusal: failed ? 'provider-error' : 'call-gone' };
    }
  }

  /**
   * The agent on the call takes the party they added off it. One still
   * ringing is called off at once and told why; one on the call is hung up,
   * and their leg's end does the rest, as when they leave by themselves:
   * the call goes on, or ends when the agent is left alone on it.
   */
  async removeParty(request: CallControlRequest): Promise<CallControlResult> {
    const { telephony, log } = this.deps;

    const call = await this.loadControlledCall(request);
    if (!call.ok) {
      return call;
    }

    const { conversationUuid } = call.state;
    const update = await this.changeCall<
      | { refusal: CallControlRefusal }
      | { refusal: null; removed: PartyAddition; hangUpLegUuids: string[] }
    >(conversationUuid, (draft) => {
      const refusal = refuseRemoveParty(draft, call.leg, request);
      const removed = draft.addition;
      if (refusal || !removed) {
        return { result: { refusal: refusal ?? 'no-party' } };
      }

      // One on the call stays in the state until their leg is gone.
      const off = settleAdditionOff(draft);
      const hangUpLegUuids = off
        ? off.hangUpLegUuids
        : 'legUuid' in removed
          ? [removed.legUuid]
          : [];
      return { result: { refusal: null, removed, hangUpLegUuids } };
    });
    if (!update?.after) {
      return { ok: false, refusal: 'call-gone' };
    }
    const outcome = update.result;
    if (outcome.refusal !== null) {
      return { ok: false, refusal: outcome.refusal };
    }

    const { removed, hangUpLegUuids } = outcome;
    await Promise.all(
      hangUpLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );
    if (removed.stage !== 'joined') {
      await telephony.deleteLegMetadata(hangUpLegUuids);
      await this.tellParties(update.before, update.after, 'cancelled');
    }

    log.info(
      { conversationUuid, userId: request.userId, stage: removed.stage },
      'Agent removed the party they added to the call',
    );
    return { ok: true, conversationUuid };
  }

  /**
   * A softphone turned down a call it was offered. Turning down a transfer
   * sends the other party back to the agent who is handing them over. Any
   * other offer means "stop ringing me" and nothing more: only this user's
   * ring ends, and the ring goes on as the department's routing says, so one
   * member cannot hang up on a caller everybody else is still being
   * offered. Once somebody has answered, the offer is stale.
   *
   * Only a user this call is actually ringing may decline it: the conversation
   * id alone is no claim to the call.
   */
  async declineOfferedCall(
    conversationUuid: string,
    userId: string,
  ): Promise<void> {
    const { telephony, log } = this.deps;

    const state = await telephony.getCallState(conversationUuid);
    if (!state) {
      return;
    }

    if (state.pendingTransferToUserId === userId) {
      await this.failPendingTransfer(conversationUuid, userId, 'declined');
      return;
    }

    // Turning down an add fails that add and nothing else: the agent and the
    // other party talk on as they were.
    if (state.addition && addedTeammateOf(state) === userId) {
      if (state.addition.stage !== 'joined') {
        await this.failAddition(
          conversationUuid,
          state.addition.id,
          'declined',
        );
      }
      return;
    }

    if (state.answered) {
      return;
    }

    // Their ring, and nothing else, in the write that decides what follows:
    // the next member of a fixed order, or the caller to voicemail once
    // nobody is left, which is what a ring that ran out comes to as well.
    // The write lets them go, so a user who turned a call down is free for
    // the next one at once.
    const update = await this.changeCall(conversationUuid, (draft) => {
      if (!isRingable(draft) || !draft.rings?.[userId]) {
        return { result: null };
      }
      const { hangUpLegUuids } = endRings(draft, [userId]);
      return { result: { hangUpLegUuids, after: afterRingsEnded(draft) } };
    });
    const declined = update?.result;
    if (!declined) {
      this.refuseDecline(update?.after ?? state, userId);
      return;
    }

    log.info(
      { conversationUuid, userId },
      'Agent declined an offered call; their ring ends and the call goes on',
    );
    await this.followRingsEnded(
      conversationUuid,
      declined.hangUpLegUuids,
      declined.after,
    );
  }

  /**
   * A decline with no ring of this user's to end: their ring is already
   * over, or has not begun, or they are nothing to do with the call.
   * Nothing changes either way; what differs is whether it deserves attention,
   * so somebody this call could have rung is not reported as an outsider. No
   * phone number is logged: the numbers here are the caller's, and the sender
   * may be a stranger to them.
   */
  private refuseDecline(state: CallState, userId: string): void {
    const inTheRing =
      state.targetUserId === userId ||
      (state.routingQueue ?? []).includes(userId) ||
      Object.values(state.agentLegs).includes(userId);
    const context = { conversationUuid: state.conversationUuid, userId };

    if (inTheRing) {
      this.deps.log.info(
        context,
        'Ignored a decline from a member this call is not ringing',
      );
      return;
    }

    this.deps.log.warn(
      context,
      'Refused a decline from a user this call never rang',
    );
  }

  private async loadControlledCall(
    request: CallControlRequest,
  ): Promise<
    | { ok: true; state: CallState; leg: LegMetadata }
    | { ok: false; refusal: CallControlRefusal }
  > {
    const { telephony } = this.deps;

    const leg = await telephony.getLegMetadata(request.legUuid);
    if (!leg) {
      return { ok: false, refusal: 'leg-not-found' };
    }

    const state = await telephony.getCallState(leg.conversationUuid);
    return state
      ? { ok: true, state, leg }
      : { ok: false, refusal: 'call-gone' };
  }

  /**
   * Hold or resume the other party and record it. Twilio is asked even when
   * the state already says so: the flag can trail a request that is still in
   * flight, and an agent must never be told the other party is waiting while
   * they can in fact hear. Resolves to what Twilio answered, or to null when
   * the party is gone.
   */
  private async setHold(
    conversationUuid: string,
    hold: boolean,
    userId?: string,
    decidedOn?: HoldDecidedOn,
  ): Promise<boolean | null | 'parties-changed'> {
    const held = await this.deps.telephony.holdConversation(
      conversationUuid,
      hold,
    );
    if (held === null) {
      return null;
    }

    // The line has changed by now, so that is the answer even when writing
    // it down fails: an agent told the hold did not happen would talk to
    // someone who hears music. The timeline misses the entry, and the flag
    // is put right by the next hold or resume.
    let recorded: HoldRecord = 'recorded';
    try {
      recorded = await this.recordHold(
        conversationUuid,
        held,
        userId,
        decidedOn,
      );
    } catch (error) {
      this.deps.log.error(
        { err: error, conversationUuid, held },
        'Failed to record a hold that Twilio has applied',
      );
    }
    if (recorded === 'recorded') {
      return held;
    }

    // An add was taken while Twilio was holding, so the hold missed the
    // party it brings: it is taken back rather than leave the agent told
    // the call waits while somebody on it can hear them.
    try {
      await this.deps.telephony.holdConversation(conversationUuid, false);
    } catch (error) {
      this.deps.log.error(
        { err: error, conversationUuid },
        'Failed to take back a hold that an add overtook',
      );
    }
    return 'parties-changed';
  }

  /**
   * Only the write that changes the flag tells the timeline. A hold decided
   * on who was on the call is not recorded once that has changed.
   */
  private async recordHold(
    conversationUuid: string,
    held: boolean,
    userId?: string,
    decidedOn?: HoldDecidedOn,
  ): Promise<HoldRecord> {
    const update = await this.changeCall<HoldRecord>(
      conversationUuid,
      (draft) => {
        if (draft.ending) {
          return { result: 'recorded' };
        }
        if (
          held &&
          decidedOn &&
          (draft.addition?.id ?? null) !== decidedOn.additionId
        ) {
          return { result: 'parties-changed' };
        }
        if (Boolean(draft.held) === held) {
          return { result: 'recorded' };
        }
        draft.held = held;
        const event = {
          conversationUuid,
          userId,
          legUuid: remoteLegOf(draft),
        };
        return {
          result: 'recorded',
          events: [
            held
              ? { channel: CHANNELS.CALL_HELD, event }
              : { channel: CHANNELS.CALL_RESUMED, event },
          ],
        };
      },
    );
    return update?.result ?? 'recorded';
  }

  /**
   * A transfer settled with the other party still on hold: let them talk
   * again. It must not throw, because what follows it (telling the agents,
   * releasing a leg) still has to happen when Twilio refuses.
   */
  private async resumeAfterTransfer(conversationUuid: string): Promise<void> {
    try {
      await this.setHold(conversationUuid, false);
    } catch (error) {
      this.deps.log.error(
        { err: error, conversationUuid },
        'Failed to take the other party off hold after a transfer',
      );
    }
  }

  /** A softphone that misses this still has its call; it only lacks the reason. */
  private async tellTransferOutcome(
    userIds: Array<string | undefined>,
    outcome: CallTransferOutcome,
  ): Promise<void> {
    const recipients = userIds.filter((userId): userId is string =>
      Boolean(userId),
    );

    try {
      await this.deps.realtime.notifyTransferOutcome(recipients, outcome);
    } catch (error) {
      this.deps.log.warn(
        { err: error, conversationUuid: outcome.conversationUuid },
        'Failed to tell the softphones how a transfer ended',
      );
    }
  }

  /**
   * The transfer to this teammate is off: they declined, did not answer,
   * could not be rung, or the agent cancelled, while it rang or, asking
   * first, while the two talked. Their legs are hung up and the other party
   * goes where `planTransferFailure` says. Resolves to false when the
   * transfer had already been settled by someone else. A `null` reason is
   * for a transfer that fell through before the other party was held or the
   * teammate was offered it: no hold to end, nobody to tell.
   */
  private async failPendingTransfer(
    conversationUuid: string,
    targetUserId: string,
    reason: TransferFailureReason | null,
  ): Promise<boolean> {
    const update = await this.changeCall(conversationUuid, (draft) => {
      if (draft.ending || draft.pendingTransferToUserId !== targetUserId) {
        return { result: null };
      }
      return { result: settleTransferOff(draft, targetUserId) };
    });
    const off = update?.result;
    if (!update || !off) {
      return false;
    }

    await this.actOnTransferOff(update.before, off, reason);
    return true;
  }

  /**
   * What follows the write that called a transfer off: the teammate's legs
   * still up are hung up, the other party goes where the plan says, and both
   * softphones hear why. An agent who asked first and has the other party
   * back is also sent the roster, which no longer has the ask.
   */
  private async actOnTransferOff(
    before: CallState,
    off: TransferOff,
    reason: TransferFailureReason | null,
  ): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid } = before;
    const { targetUserId } = off;

    await Promise.all(
      off.unjoinedLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );
    await telephony.deleteLegMetadata(off.unjoinedLegUuids);
    switch (off.plan) {
      case 'return-to-agent':
        await Promise.all(
          off.teammateLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
        );
        if (reason) {
          await this.resumeAfterTransfer(conversationUuid);
        }
        break;
      // Both of these hang up the teammate's legs with every other agent leg.
      case 'voicemail':
        await this.routeCallerToVoicemail(conversationUuid, 'routing-timeout');
        break;
      case 'end-call':
        await this.endCall(conversationUuid);
        break;
    }

    if (reason) {
      await this.tellTransferOutcome([off.initiatedBy, targetUserId], {
        conversationUuid,
        targetUserId,
        status: 'failed',
        reason,
      });
      if (off.askedFirst && off.plan === 'return-to-agent') {
        await this.tellPartiesNow(before);
      }
    }

    this.deps.log.info(
      { conversationUuid, targetUserId, reason, plan: off.plan },
      'Transfer did not go through',
    );
  }

  /**
   * This add is off before the party joined: they turned it down, did not
   * answer in time, or could not be rung. The call goes on as it was; a
   * teammate's ring ends, a leg already ringing is hung up, and the change
   * lets a teammate go. Resolves to false when the add was settled already,
   * or when the call is ending, whose legs are being hung up and whose last
   * leg to go must still be in the state to end it. A `null` reason is for
   * an add nobody was told of.
   */
  private async failAddition(
    conversationUuid: string,
    id: string,
    reason: TransferFailureReason | null,
  ): Promise<boolean> {
    const update = await this.changeCall(conversationUuid, (draft) => {
      if (draft.ending || draft.addition?.id !== id) {
        return { result: null };
      }
      return { result: settleAdditionOff(draft) };
    });
    const failed = update?.result;
    if (!update || !failed) {
      return false;
    }

    await this.actOnAdditionOff(update, failed, reason);
    return true;
  }

  /**
   * What follows the write that called an add off before the party joined:
   * the legs left of it are hung up, and the softphones are told why.
   */
  private async actOnAdditionOff(
    update: CallStateUpdate<unknown>,
    off: AdditionOff,
    reason: TransferFailureReason | null,
  ): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid } = update.before;

    await Promise.all(
      off.hangUpLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );
    await telephony.deleteLegMetadata(off.hangUpLegUuids);
    if (reason) {
      await this.tellParties(update.before, update.after, reason);
    }

    this.deps.log.info(
      { conversationUuid, partyKind: off.removed.party.kind, reason },
      'A party being added to a call did not join',
    );
  }

  /**
   * Tell the softphones who is on the call after this change: the agent
   * hosting it, a teammate on it before or after, a teammate whose add
   * ended without them joining (their offer goes by `call_offer_withdrawn`,
   * sent with the write that ended the ring; the roster is a second word for
   * a softphone that also closes its card on it), and a teammate a transfer
   * asks who answered, before or after. A teammate still ringing
   * hears nothing until they join. Nothing is sent for a change that ended
   * the call: `call_ended` says so. A softphone that misses this still has
   * its call, and can read who is on it back.
   */
  private async tellParties(
    before: CallState,
    after: CallState | null,
    reason?: TransferFailureReason,
  ): Promise<void> {
    if (!after) {
      return;
    }

    const stillRinging =
      after.addition && after.addition.stage !== 'joined'
        ? addedTeammateOf(after)
        : undefined;
    const askedAndTalking = (state: CallState) =>
      askedLegOf(state) ? state.pendingTransferToUserId : undefined;
    const recipients = [
      ...new Set(
        [
          after.activeAgentUserId,
          addedTeammateOf(before),
          addedTeammateOf(after),
          askedAndTalking(before),
          askedAndTalking(after),
        ].filter(
          (userId): userId is string =>
            userId !== undefined && userId !== stillRinging,
        ),
      ),
    ];
    if (recipients.length === 0) {
      return;
    }

    try {
      await this.deps.realtime.notifyCallParties(
        recipients,
        rosterOf(after, reason),
      );
    } catch (error) {
      this.deps.log.warn(
        { err: error, conversationUuid: after.conversationUuid },
        'Failed to tell the softphones who is on a call',
      );
    }
  }

  /**
   * `tellParties` with the call as it is now, after the work that followed
   * the change: a hold or resume moves the revision on, and the roster says
   * whether it took. It must not throw, like `tellParties`.
   */
  private async tellPartiesNow(before: CallState): Promise<void> {
    let now: CallState | null;
    try {
      now = await this.deps.telephony.getCallState(before.conversationUuid);
    } catch (error) {
      this.deps.log.warn(
        { err: error, conversationUuid: before.conversationUuid },
        'Failed to read a call to tell the softphones who is on it',
      );
      return;
    }
    await this.tellParties(before, now);
  }

  /**
   * The write that made the teammate the agent reported the transfer: they
   * answered it, or, asked first, the agent completed it or left. The other
   * party comes off hold to talk to them, and only then is the agent who
   * handed the call over released: told first, because their softphone sees
   * a released leg as any other hangup. A teammate who was asked first is
   * sent the roster naming them host, whose `held` says whether the resume
   * took: when Twilio refused it, the call still says it is on hold, and
   * their own Resume brings the other party back.
   */
  private async completeTransfer(
    before: CallState,
    transfer: TransferHandover,
  ): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid } = before;

    await this.resumeAfterTransfer(conversationUuid);
    await this.tellTransferOutcome([transfer.initiatedBy], {
      conversationUuid,
      targetUserId: transfer.toUserId,
      status: 'completed',
    });
    if (transfer.askedFirst) {
      await this.tellPartiesNow(before);
    }

    await Promise.all(
      transfer.releasedLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );
  }

  /**
   * A leg is gone: forget it, tell the API, then act on what that means for
   * the call. Twilio reports a leg's end more than once (conference leave,
   * call status, and a reconciliation that finds it over), and two reports
   * can each read the leg as still there. Only the one whose write took the
   * leg out of the call tells the API, in that write, so the timeline has it
   * once, and a write that fails tells it nothing and leaves the leg for the
   * next report.
   */
  private async onLegEnded(
    conversationUuid: string,
    participant: CallParticipant,
    legUuid: string,
    status: CallEndStatus,
    duration: number | undefined,
    reportedEnd?: Date,
  ): Promise<void> {
    const { telephony } = this.deps;
    // Whichever of Twilio's two reports of this end came first; the other
    // finds the leg gone and changes nothing. An end found late by
    // reconciliation brings the time Twilio says it happened.
    const endedAt = reportedEnd ?? new Date();
    await telephony.deleteLegMetadata([legUuid]);

    const update = await this.changeCall(conversationUuid, (draft) => {
      const change = decideLegEnded(draft, participant, legUuid, status);
      const plan = change.result;
      if (plan.kind === 'ignored') {
        return change;
      }

      const events: CallEvent[] = [
        participantStatusEvent(
          conversationUuid,
          legUuid,
          participant,
          status,
          duration,
        ),
        ...(change.events ?? []),
      ];
      if (plan.kind === 'ended') {
        events.push(endedEvent(plan.final, status, endedAt, duration));
        if (plan.callerGaveUp) {
          events.push(missedEvent(plan.final, 'caller-hung-up'));
        }
      }
      return { ...change, events };
    });
    const plan = update?.result;
    if (!update || !plan || plan.kind === 'ignored') {
      return;
    }

    switch (plan.kind) {
      case 'forgotten':
        return;
      case 'ended':
        await Promise.all(
          plan.hangUpLegUuids.map((other) => telephony.safeHangup(other)),
        );
        await telephony.deleteLegMetadata(legUuidsOf(plan.final));
        return;
      case 'rings-ended':
        await this.followRingsEnded(
          conversationUuid,
          plan.hangUpLegUuids,
          plan.after,
        );
        return;
      case 'voicemail':
        await this.routeCallerToVoicemail(conversationUuid, plan.reason);
        return;
      case 'transfer-fell-through':
        await this.failPendingTransfer(
          conversationUuid,
          plan.targetUserId,
          plan.reason,
        );
        return;
      case 'add-fell-through':
        await this.failAddition(conversationUuid, plan.id, plan.reason);
        return;
      case 'ask-off':
        await this.actOnTransferOff(update.before, plan.off, 'left');
        return;
      case 'handed-over':
        await this.completeTransfer(update.before, plan.handover);
        return;
      case 'parties-changed':
        await this.tellParties(update.before, update.after, plan.reason);
        return;
    }
  }

  // A second call -----------------------------------------------------------

  /**
   * Every call going on now, as its state reads: what a second call is
   * decided on, since only the calls know who can set theirs aside.
   */
  private async liveCallStates(): Promise<CallState[]> {
    const { telephony } = this.deps;
    const states = await Promise.all(
      (await telephony.liveCallIds()).map((conversationUuid) =>
        telephony.getCallState(conversationUuid),
      ),
    );
    return states.filter((state): state is CallState => state !== null);
  }

  /** The calls besides `except` that the user is on now. */
  private async callsOn(userId: string, except: string): Promise<CallState[]> {
    return callsUserIsOn(userId, await this.liveCallStates(), except);
  }

  /**
   * Ring, as a second call, those of these users who are on a call they
   * could set aside, for a call that found none of them free and whose
   * number lets it. Resolves to the users whose ring the call recorded.
   */
  private async ringBehindCalls(
    state: CallState,
    userIds: string[],
  ): Promise<string[]> {
    const waitingBehind = waitingBehindFor(
      userIds,
      await this.liveCallStates(),
      state.conversationUuid,
    );
    if (waitingBehind.size === 0) {
      return [];
    }
    const offer = await this.deps.realtime.offerCall(
      [...waitingBehind.keys()],
      ringOfferOf(state),
      { waitingBehind },
    );
    return this.startRings(state, offer.offered);
  }

  /**
   * Set the call aside for the agent to talk on another: everybody they
   * talk to on it is held, then their own leg muted, then it is recorded.
   * Resolves to why it could not be, with the call as it was, or to null
   * once it is aside, or once it is over and there is nothing to set aside.
   */
  private async setCallAside(
    state: CallState,
    userId: string,
  ): Promise<'cannot-hold' | 'provider-error' | null> {
    const { conversationUuid } = state;
    const { telephony, log } = this.deps;

    let held: boolean | null | 'parties-changed';
    try {
      held = await this.setHold(conversationUuid, true, userId, {
        additionId: state.addition?.id ?? null,
      });
    } catch (error) {
      log.warn(
        { err: error, conversationUuid },
        'Failed to hold a call to set it aside',
      );
      return 'provider-error';
    }
    if (held === 'parties-changed') {
      return 'cannot-hold';
    }
    if (held === null) {
      return null;
    }

    let muted: boolean | null = false;
    try {
      muted = held ? await telephony.muteHost(conversationUuid, true) : false;
    } catch (error) {
      log.warn(
        { err: error, conversationUuid },
        "Failed to mute the agent's leg on a call being set aside",
      );
    }
    if (muted === null) {
      return null;
    }
    if (!muted) {
      await this.undoSetAside(state, userId);
      return 'provider-error';
    }

    // Decided again on the call as it is now: a transfer or an add taken
    // while Twilio was busy would otherwise find its agent gone.
    let marked: CallStateUpdate<boolean> | null;
    try {
      marked = await this.changeCall(conversationUuid, (draft) => ({
        result: markAside(draft, userId, true),
      }));
    } catch (error) {
      // Unrecorded, the call could never be resumed, so what Twilio
      // applied is taken back and the agent refused as for Twilio itself.
      // The write may have landed before the error reached us, so the
      // mark is cleared too.
      log.warn(
        { err: error, conversationUuid },
        'Failed to record a call set aside',
      );
      await this.takeBackSetAside(state, userId);
      return 'provider-error';
    }
    if (marked && !marked.result) {
      await this.undoSetAside(state, userId);
      return 'cannot-hold';
    }
    return null;
  }

  /**
   * Take back what setting the call aside applied, as far as it went: the
   * agent's leg unmuted, and everybody resumed unless the call was on hold
   * before or a transfer now holds it. Each is tried whether or not the
   * other worked, and a failure is only logged: the agent is refused either
   * way, and the call is left as close to how it was as Twilio allows.
   */
  private async undoSetAside(state: CallState, userId: string): Promise<void> {
    const { conversationUuid } = state;
    const { telephony, log } = this.deps;

    try {
      await telephony.muteHost(conversationUuid, false);
    } catch (error) {
      log.error(
        { err: error, conversationUuid },
        "Failed to unmute the agent's leg on a call that could not be set aside",
      );
    }
    if (state.held) {
      return;
    }
    try {
      const latest = await telephony.getCallState(conversationUuid);
      if (latest && !latest.pendingTransferToUserId) {
        await this.setHold(conversationUuid, false, userId);
      }
    } catch (error) {
      log.error(
        { err: error, conversationUuid },
        'Failed to take back the hold of a call that could not be set aside',
      );
    }
  }

  /**
   * Take back a set-aside that went through, for a swap that could not
   * finish: what Twilio applied is undone, then the mark cleared. The mark
   * goes last so that, if the write fails, a Resume on the call still
   * finds it aside and brings it back.
   */
  private async takeBackSetAside(
    state: CallState,
    userId: string,
  ): Promise<void> {
    const { conversationUuid } = state;
    await this.undoSetAside(state, userId);
    try {
      await this.changeCall(conversationUuid, (draft) => ({
        result: markAside(draft, userId, false),
      }));
    } catch (error) {
      this.deps.log.error(
        { err: error, conversationUuid },
        'Failed to record that a call is no longer set aside',
      );
    }
  }

  /**
   * Bring back a call the agent set aside: their leg unmuted, then everybody
   * they talk to resumed, then it is recorded. Resolves to why it could not
   * be, with the call still aside, or to null once it is back.
   */
  private async bringCallBack(
    state: CallState,
    userId: string,
  ): Promise<'call-gone' | 'provider-error' | null> {
    const { conversationUuid } = state;
    const { telephony, log } = this.deps;

    try {
      const muted = await telephony.muteHost(conversationUuid, false);
      if (muted === null) {
        return 'call-gone';
      }
      if (muted) {
        return 'provider-error';
      }
    } catch (error) {
      log.warn(
        { err: error, conversationUuid },
        "Failed to unmute the agent's leg on a call set aside",
      );
      return 'provider-error';
    }

    let held: boolean | null | 'parties-changed' = true;
    try {
      held = await this.setHold(conversationUuid, false, userId);
    } catch (error) {
      log.warn(
        { err: error, conversationUuid },
        'Failed to resume a call set aside',
      );
    }
    if (held === null) {
      return 'call-gone';
    }
    if (held !== false) {
      // Nobody hears the agent here, so their leg is muted again rather
      // than have this call record the other one.
      await telephony
        .muteHost(conversationUuid, true)
        .catch((error: unknown) => {
          log.error(
            { err: error, conversationUuid },
            "Failed to mute the agent's leg again on a call that stayed aside",
          );
        });
      return 'provider-error';
    }

    await this.changeCall(conversationUuid, (draft) => ({
      result: markAside(draft, userId, false),
    }));
    return null;
  }

  /**
   * The call is no longer kept for the user who pressed Answer and was
   * refused: the next to press gets it.
   */
  private async stopKeepingFor(
    conversationUuid: string,
    userId: string,
  ): Promise<void> {
    await this.changeCall(conversationUuid, (draft) => {
      if (draft.answering?.userId === userId) {
        draft.answering = undefined;
      }
      return { result: undefined };
    });
  }

  // Ringing ------------------------------------------------------------------

  /**
   * The users an inbound call rings, in the order it rings them when it
   * rings one at a time. A round-robin call takes its department's next
   * turn here, so every call that reaches the ring moves the rotation on,
   * whoever answers and whether anybody does; a longest-idle call orders
   * its members by their last call once, now, for the whole call. When the
   * order cannot be read, the call rings the member order from the first
   * member, as a fixed order would: a caller rung in the wrong order is
   * better off than one who reaches the voice fallback.
   */
  private async ringQueueOf(
    conversationUuid: string,
    plan: RingPlan,
  ): Promise<string[]> {
    const { ringOrders, log } = this.deps;

    try {
      switch (plan.strategy) {
        case 'ROUND_ROBIN': {
          const { departmentId, memberOrder } = plan.rotation;
          return roundRobinQueue(
            memberOrder,
            plan.userIds,
            await ringOrders.takeRoundRobinStart(departmentId, memberOrder),
          );
        }
        case 'LONGEST_IDLE':
          return longestIdleQueue(
            plan.userIds,
            await ringOrders.lastCallEnds(plan.userIds),
          );
        default:
          return plan.userIds;
      }
    } catch (error) {
      log.warn(
        { err: error, conversationUuid, strategy: plan.strategy },
        'Could not read the ring order; ringing the member order from the first member',
      );
      return plan.userIds;
    }
  }

  /**
   * Ring everybody who can take the call. Resolves to the users whose ring
   * the call recorded: nobody, when it ended while they were being offered
   * it.
   */
  private async ringAllAtOnce(
    state: CallState,
    userIds: string[],
  ): Promise<string[]> {
    const offer = await this.deps.realtime.offerCall(
      userIds,
      ringOfferOf(state),
    );
    return this.startRings(state, offer.offered);
  }

  /**
   * Ring the next user in the queue who can take the call. Resolves to false
   * when nobody is left, or when the call no longer needs anybody rung.
   */
  private async ringNextInOrder(conversationUuid: string): Promise<boolean> {
    const { telephony, realtime } = this.deps;

    const start = await telephony.getCallState(conversationUuid);
    const queue = start?.routingQueue ?? [];

    for (
      let index = start?.currentQueueIndex ?? 0;
      index < queue.length;
      index += 1
    ) {
      const userId = queue[index];
      if (!userId) {
        continue;
      }

      const turn = await this.changeCall(conversationUuid, (draft) => {
        if (!isRingable(draft)) {
          return { result: false };
        }
        draft.currentQueueIndex = index;
        return { result: true };
      });
      if (!turn?.result || !turn.after) {
        return false;
      }

      const offer = await realtime.offerCall([userId], ringOfferOf(turn.after));
      // When the call ended meanwhile no ring is recorded, and the next turn
      // finds it so and stops.
      if ((await this.startRings(turn.after, offer.offered)).length > 0) {
        return true;
      }
    }

    return false;
  }

  /**
   * Record the rings of the users the call was just offered to, and set the
   * check that ends them when their time is up. Resolves to the users whose
   * ring the call recorded: all of them, or nobody when it stopped needing
   * anybody rung meanwhile. The offer claimed them and showed them a card
   * before any ring existed, and the call lets go only of whom it records,
   * so those left out are let go, and their card taken back, here.
   */
  private async startRings(
    state: CallState,
    offered: string[],
  ): Promise<string[]> {
    if (offered.length === 0) {
      return [];
    }
    const { conversationUuid } = state;
    const ringSeconds = state.ringDuration ?? DEFAULT_RING_SECONDS;

    let rung: string[] = [];
    let startedAt = new Date();
    try {
      const update = await this.changeCall(conversationUuid, (draft) => {
        if (!isRingable(draft)) {
          return { result: false };
        }
        startedAt = new Date();
        recordRings(draft, offered, ringSeconds, startedAt);
        return { result: true };
      });
      if (update?.result) {
        rung = offered;
      }
    } finally {
      if (rung.length === 0) {
        await this.letGo(conversationUuid, offered);
        await this.withdrawOffers(conversationUuid, offered);
      }
    }

    if (rung.length > 0) {
      this.checkRingsAt(
        conversationUuid,
        new Date(startedAt.getTime() + ringSeconds * 1000),
        startedAt,
      );
    }
    return rung;
  }

  /** Set the check of a call's rings for the moment one of them runs out. */
  private checkRingsAt(conversationUuid: string, at: Date, now: Date): void {
    const delayMs =
      Math.max(0, at.getTime() - now.getTime()) + RING_CHECK_MARGIN_MS;
    this.deps.later(delayMs, () => {
      this.inBackground(
        this.endDueRingsOf(conversationUuid),
        'check of the rings that ran out',
      );
    });
  }

  /**
   * End the rings of this call whose time is up, in one write that also
   * decides what follows, then act on it. A check that finds nothing due
   * (the ring was answered, declined, or kept going for an answer under
   * way) changes nothing.
   */
  private async endDueRingsOf(conversationUuid: string): Promise<void> {
    const now = new Date();
    const update = await this.changeCall<RingsRunOut | null>(
      conversationUuid,
      (draft) => {
        const due = ringsDue(draft, now);
        if (due.length === 0) {
          return { result: null };
        }
        if (draft.answered) {
          return {
            result: {
              kind: 'teammate',
              userIds: due,
              ends: due.map((userId) => endTeammateRing(draft, userId)),
            },
          };
        }
        const { hangUpLegUuids } = endRings(draft, due);
        return {
          result: {
            kind: 'incoming',
            userIds: due,
            hangUpLegUuids,
            after: afterRingsEnded(draft),
          },
        };
      },
    );
    const ended = update?.result;
    if (!update || !ended) {
      return;
    }

    this.deps.log.info(
      { conversationUuid, userIds: ended.userIds },
      'A ring ran out with no answer',
    );
    if (ended.kind === 'incoming') {
      await this.followRingsEnded(
        conversationUuid,
        ended.hangUpLegUuids,
        ended.after,
      );
      return;
    }
    // What a teammate who did not answer in time comes to is what it came
    // to when Twilio gave up ringing them: the transfer or the add is off.
    for (const end of ended.ends) {
      switch (end.kind) {
        case 'transfer':
          await this.actOnTransferOff(update.before, end.off, 'no-answer');
          break;
        case 'add':
          await this.actOnAdditionOff(update, end.off, 'no-answer');
          break;
        case 'stale':
          await Promise.all(
            end.hangUpLegUuids.map((legUuid) =>
              this.deps.telephony.safeHangup(legUuid),
            ),
          );
          await this.deps.telephony.deleteLegMetadata(end.hangUpLegUuids);
          break;
      }
    }
  }

  /**
   * Act on rings that ended without an answer: hang up the calls their
   * softphones had placed to answer, and move the call on.
   */
  private async followRingsEnded(
    conversationUuid: string,
    hangUpLegUuids: string[],
    after: AfterRings,
  ): Promise<void> {
    const { telephony } = this.deps;

    await Promise.all(
      hangUpLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );
    await telephony.deleteLegMetadata(hangUpLegUuids);

    switch (after.next) {
      case 'none':
        return;
      case 'ring-next':
        if (await this.ringNextInOrder(conversationUuid)) {
          return;
        }
        await this.routeCallerToVoicemail(conversationUuid, 'routing-timeout');
        return;
      case 'voicemail':
        await this.routeCallerToVoicemail(conversationUuid, after.reason);
        return;
    }
  }

  private forwardToExternalNumber(
    state: CallState,
    plan: Extract<InboundCallPlan, { action: 'forward' }>,
  ): void {
    const { telephony } = this.deps;
    const { conversationUuid } = state;

    this.inBackground(
      telephony
        .createExternalLeg(conversationUuid, plan.phoneNumber, {
          fromNumber: state.to,
          ringingTimer: plan.ringDuration,
        })
        .catch(async (error) => {
          const latest = await telephony.getCallState(conversationUuid);
          if (!latest || latest.ending) {
            return;
          }

          this.deps.log.error(
            { err: error, conversationUuid },
            'Failed to forward the call to the external number',
          );
          await this.routeCallerToVoicemail(
            conversationUuid,
            'closed-hours-external',
          );
        }),
      'forward to external number',
    );
  }

  // Voicemail and teardown ---------------------------------------------------

  /**
   * Nobody can take the call before it was even offered: answer with
   * voicemail. A call that ended, or began to, while its ring was being set
   * up is not reported missed here: whoever ended it reports its end, and a
   * caller who hung up reports it missed with it.
   */
  private async voicemailInsteadOfRinging(
    state: CallState,
    reason: VoicemailReason,
  ): Promise<string> {
    const update = await this.changeCall(state.conversationUuid, (draft) => {
      if (draft.ending) {
        return { result: false };
      }
      draft.voicemail = true;
      return { result: true, events: [missedEvent(draft, 'voicemail')] };
    });

    return this.deps.telephony.buildVoicemailTwiml(
      update?.after ?? state,
      reason,
    );
  }

  /**
   * The caller is already in the conference: pull them out into voicemail.
   * Written first and acted on after, so the legs it hangs up find nothing
   * left to decide when Twilio reports them gone. An unanswered call still
   * ringing somebody waits for them instead.
   */
  private async routeCallerToVoicemail(
    conversationUuid: string,
    reason: VoicemailReason,
  ): Promise<void> {
    const { telephony } = this.deps;

    const update = await this.changeCall(conversationUuid, (draft) => {
      const stillRinging =
        !draft.answered &&
        (draft.pendingAgentLegUuids.length > 0 ||
          ringingUsersOf(draft).length > 0);
      if (
        !draft.callerLegUuid ||
        draft.ending ||
        draft.voicemail ||
        stillRinging
      ) {
        return { result: null };
      }

      const events: CallEvent[] = [];
      // A call an agent talked on was not missed, even when the transfer
      // that followed fell through and voicemail is where the caller ends up.
      if (!draft.answered) {
        events.push(missedEvent(draft, 'voicemail'));
      }
      // Leaving the conference for voicemail is what ends a hold, so there
      // is no participant to resume; the timeline still hears of it.
      if (draft.held) {
        events.push({
          channel: CHANNELS.CALL_RESUMED,
          event: { conversationUuid, legUuid: draft.callerLegUuid },
        });
      }

      const hangUpLegUuids = [
        ...Object.keys(draft.agentLegs),
        ...(draft.externalLegUuid ? [draft.externalLegUuid] : []),
      ];
      draft.voicemail = true;
      draft.rings = undefined;
      draft.answering = undefined;
      draft.pendingAgentLegUuids = [];
      draft.agentLegs = {};
      draft.agentLegUuid = undefined;
      draft.externalLegUuid = undefined;
      draft.held = false;
      return { result: hangUpLegUuids, events };
    });
    const hangUpLegUuids = update?.result;
    const state = update?.after;
    if (!hangUpLegUuids || !state?.callerLegUuid) {
      return;
    }

    await Promise.all(
      hangUpLegUuids.map((legUuid) => telephony.safeHangup(legUuid)),
    );

    await telephony.redirectLegToVoicemail(state.callerLegUuid, state, reason);
  }

  /**
   * End the call from outside a leg's own report: a voicemail was left, or
   * the number an agent dialed could not be. Only the one who removes the
   * state reports the end, so it is reported once.
   */
  private async finalize(
    conversationUuid: string,
    status: CallEndStatus,
  ): Promise<void> {
    const endedAt = new Date();
    const update = await this.changeCall(conversationUuid, (draft) => ({
      result: undefined,
      remove: true,
      events: [endedEvent(draft, status, endedAt)],
    }));
    if (update) {
      await this.deps.telephony.deleteLegMetadata(legUuidsOf(update.before));
    }
  }

  // Participants -------------------------------------------------------------

  private async onParticipantJoined(
    conversationUuid: string,
    participant: CallParticipant,
    legUuid: string,
  ): Promise<void> {
    const { telephony } = this.deps;
    const joinedAt = new Date().toISOString();
    // Every join is reported, a repeated one too, as it always was; it rides
    // on the join's own write, which only checks the state when it changes
    // nothing of it.
    const answered = participantStatusEvent(
      conversationUuid,
      legUuid,
      participant,
      'answered',
    );

    switch (participant.participantType) {
      case 'caller': {
        await this.changeCall(conversationUuid, (draft) => {
          draft.callerLegUuid = legUuid;
          return { result: undefined, events: [answered] };
        });
        return;
      }

      case 'agent':
      case 'external': {
        const update = await this.changeCall(conversationUuid, (draft) => {
          const change = decidePartyJoined(
            draft,
            participant,
            legUuid,
            joinedAt,
          );
          return { ...change, events: [answered, ...(change.events ?? [])] };
        });
        const party = update?.result;
        if (!update || !party) {
          return;
        }

        switch (party.kind) {
          case 'added':
            await this.onAddedPartyJoined(
              update,
              legUuid,
              party.join,
              participant,
            );
            return;
          case 'agent':
            await this.onAgentJoined(
              update,
              legUuid,
              participant.participantId,
              party.join,
            );
            return;
          case 'external':
            if (party.join === 'unreported') {
              this.deps.log.warn(
                { conversationUuid },
                'An outbound call was answered with no agent on it; the start is not reported',
              );
            }
            if (party.join === 'stray') {
              this.deps.log.info(
                { conversationUuid, legUuid },
                'Released an outside number that joined a call it is no party of',
              );
              await telephony.safeHangup(legUuid);
            }
            return;
        }
      }
    }
  }

  /**
   * The party the agent added joined, as the write that recorded it
   * reported, or joined too late: the call is ending, and their leg goes
   * with everybody else's.
   */
  private async onAddedPartyJoined(
    update: CallStateUpdate<unknown>,
    legUuid: string,
    join: AddedPartyJoin,
    participant: CallParticipant,
  ): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid } = update.before;
    switch (join.kind) {
      case 'joined':
        // Calls the teammate's other windows placed to answer lost.
        await Promise.all(
          join.losingLegUuids.map((other) => telephony.safeHangup(other)),
        );
        await telephony.deleteLegMetadata(join.losingLegUuids);
        await this.tellParties(update.before, update.after);
        this.deps.log.info(
          {
            conversationUuid,
            legUuid,
            participantType: participant.participantType,
          },
          'A party added to a call joined it',
        );
        return;
      case 'too-late':
        await telephony.safeHangup(legUuid);
        return;
      case 'repeated':
        return;
    }
  }

  private async onAgentJoined(
    update: CallStateUpdate<unknown>,
    legUuid: string,
    agentUserId: string,
    joined: AgentJoin,
  ): Promise<void> {
    const { telephony } = this.deps;
    const { conversationUuid } = update.before;

    if (joined.kind === 'intruder') {
      this.deps.log.info(
        { conversationUuid, legUuid, agentUserId },
        'Released an agent who joined a call that was not theirs to take',
      );
      await telephony.safeHangup(legUuid);
      return;
    }

    // First to join wins: the calls other softphones, or the same user's
    // other windows, placed to answer are hung up, and were forgotten by the
    // write that recorded the answer.
    if (joined.losingLegUuids.length > 0) {
      await Promise.all(
        joined.losingLegUuids.map((other) => telephony.safeHangup(other)),
      );
      await telephony.deleteLegMetadata(joined.losingLegUuids);
    }

    if (joined.kind === 'asked') {
      if (!joined.repeated) {
        await this.tellParties(update.before, update.after);
        this.deps.log.info(
          { conversationUuid, legUuid, agentUserId },
          'The teammate a transfer asks first answered',
        );
      }
      return;
    }

    if (joined.transfer) {
      await this.completeTransfer(update.before, joined.transfer);
    }
  }

  private async resolveParticipant(
    state: CallState,
    legUuid: string,
    participantLabel: string | undefined,
  ): Promise<CallParticipant | null> {
    const labeled = this.deps.telephony.parseParticipantLabel(participantLabel);
    if (labeled) {
      return labeled;
    }

    const metadata = await this.deps.telephony.getLegMetadata(legUuid);
    if (metadata) {
      return {
        participantType: metadata.participantType,
        participantId: metadata.participantId,
      };
    }

    return participantOfLeg(state, legUuid);
  }

  // Claims -------------------------------------------------------------------

  /**
   * Change the call's state, with the events that report the change, then
   * tell the softphones of an end it wrote and let go of whoever the change
   * stopped occupying, so a user is free for another call the moment this
   * one no longer needs them rather than when the claim runs out. Whoever
   * the change took off the call after talking on it has just ended their
   * last call, which is what a longest-idle department rings by.
   */
  private async changeCall<R>(
    conversationUuid: string,
    decide: (draft: CallState) => CallStateChange<R>,
  ): Promise<CallStateUpdate<R> | null> {
    const update = await this.deps.telephony.updateCallState(
      conversationUuid,
      decide,
    );
    if (!update) {
      return null;
    }

    for (const appended of update.appended) {
      if (appended.channel === CHANNELS.CALL_ENDED) {
        await this.announceEnd(appended.event);
      }
    }
    if (update.after !== update.before) {
      await this.recordCallEnds(
        conversationUuid,
        usersWhoStoppedTalking(update.before, update.after),
      );
      await this.letGo(
        conversationUuid,
        usersLetGo(update.before, update.after),
      );
      await this.withdrawOffers(
        conversationUuid,
        ringsWithdrawn(update.before, update.after),
      );
    }
    return update;
  }

  private async announceEnd(event: CallEndedEvent): Promise<void> {
    try {
      await this.deps.events.announceCallEnded(event);
    } catch (error) {
      // Not retried: the end is in the stream, which is what history reads.
      // The softphones only lose the early notice; an offer still goes when
      // its ring stops, and history catches up on its next refresh.
      this.deps.log.warn(
        { err: error, conversationUuid: event.conversationUuid },
        'Failed to announce the end of a call to the softphones',
      );
    }
  }

  private async recordCallEnds(
    conversationUuid: string,
    userIds: string[],
  ): Promise<void> {
    if (userIds.length === 0) {
      return;
    }

    try {
      await this.deps.ringOrders.recordCallEnds(userIds);
    } catch (error) {
      // Not retried: the call is over for them either way. A lost end only
      // leaves an older one on record, so a longest-idle department rings
      // them a little sooner than it should until their next call ends.
      this.deps.log.warn(
        { err: error, conversationUuid, userIds },
        'Failed to record when users last ended a call',
      );
    }
  }

  private async letGo(
    conversationUuid: string,
    userIds: string[],
  ): Promise<void> {
    if (userIds.length === 0) {
      return;
    }

    try {
      await this.deps.realtime.release(conversationUuid, userIds);
    } catch (error) {
      // Not retried: the call no longer renews these claims, so they run
      // out on their own and the users are free again within their lifetime.
      this.deps.log.warn(
        { err: error, conversationUuid, userIds },
        'Failed to release users from a call',
      );
    }
  }

  /**
   * Let go of a user an offer claimed, unless the call occupies them: the
   * change that settled what they were offered for may have landed before
   * the claim did, and let go of nobody.
   */
  private async letGoUnlessOccupied(
    conversationUuid: string,
    userId: string,
  ): Promise<void> {
    let state: CallState | null;
    try {
      state = await this.deps.telephony.getCallState(conversationUuid);
    } catch (error) {
      // Not retried: a claim the call does not renew runs out on its own.
      this.deps.log.warn(
        { err: error, conversationUuid, userId },
        'Failed to read a call to let go of a user its offer claimed',
      );
      return;
    }
    if (!state || !occupantsOf(state).includes(userId)) {
      await this.letGo(conversationUuid, [userId]);
    }
  }

  private async withdrawOffers(
    conversationUuid: string,
    userIds: string[],
  ): Promise<void> {
    if (userIds.length === 0) {
      return;
    }

    try {
      await this.deps.realtime.withdrawOffer(userIds, conversationUuid);
    } catch (error) {
      // Not retried: the ring is over in the state, which is what decides
      // who may answer. The offer carries no deadline, so the card stays,
      // ringing, until the call ends, another offer takes its place, the
      // user presses Answer (told the call is gone) or Decline, or the
      // socket reconnects and reads back the rings still running.
      this.deps.log.warn(
        { err: error, conversationUuid, userIds },
        'Failed to tell softphones that a call no longer rings them',
      );
    }
  }

  /** Work that outlives the webhook response; a failure must not go unnoticed. */
  private inBackground(work: Promise<unknown>, description: string): void {
    work.catch((error: unknown) => {
      this.deps.log.error({ err: error }, `Background ${description} failed`);
    });
  }
}

/** The teammate who answered a transfer, and what is left of the agent handing it over. */
interface TransferHandover {
  fromUserId: string;
  toUserId: string;
  answeredLegUuid: string;
  initiatedBy: string | undefined;
  /** The leg handing the call over, and any second ring of the teammate. */
  releasedLegUuids: string[];
  /** The transfer asked the teammate first, whose offer said the call was not theirs yet. */
  askedFirst: boolean;
}

type AgentJoin =
  | { kind: 'intruder' }
  /**
   * The teammate a transfer asks first answered, and talks to the agent who
   * asked; `repeated` when Twilio reported the same join again.
   */
  | { kind: 'asked'; repeated: boolean; losingLegUuids: string[] }
  | {
      kind: 'joined';
      /** The first answer of an inbound call, which stops everybody else's ring. */
      firstAnswer: boolean;
      /** The calls other softphones placed to answer, to hang up. */
      losingLegUuids: string[];
      transfer: TransferHandover | null;
    };

/**
 * The teammate a transfer rang takes the call on `legUuid`, and the write
 * reports it with `call:transferred`. Changes `draft` to match.
 */
function handOver(
  draft: CallState,
  to: { fromUserId: string; toUserId: string; legUuid: string },
): { handover: TransferHandover; event: CallEvent } {
  const { fromUserId, toUserId, legUuid } = to;
  const handover: TransferHandover = {
    fromUserId,
    toUserId,
    answeredLegUuid: legUuid,
    initiatedBy: draft.transferInitiatedBy,
    releasedLegUuids: Object.keys(draft.agentLegs).filter(
      (other) => other !== legUuid,
    ),
    askedFirst: draft.transferAsksFirst === true,
  };

  draft.agentLegUuid = legUuid;
  draft.activeAgentUserId = toUserId;
  draft.pendingAgentLegUuids = draft.pendingAgentLegUuids.filter(
    (pending) => pending !== legUuid,
  );
  // Cleared in the same write that makes the teammate the agent, so a
  // webhook delivered twice completes the transfer once, and a decline or
  // a cancel arriving now finds nothing left to undo. The released legs
  // stay until Twilio reports them gone: the agent handing over is on the
  // call, and not to be offered another, until theirs has left.
  draft.pendingTransferToUserId = undefined;
  draft.transferInitiatedBy = undefined;
  draft.transferOriginLegUuid = undefined;
  draft.transferAsksFirst = undefined;

  return {
    handover,
    event: {
      channel: CHANNELS.CALL_TRANSFERRED,
      event: {
        conversationUuid: draft.conversationUuid,
        fromUserId,
        toUserId,
        agentLegUuid: legUuid,
      },
    },
  };
}

/**
 * The teammate a transfer asks first answered while the agent who asked is
 * still on the call: their leg joins the agent's conversation, the other
 * party stays on hold, and the call stays the agent's. Their ring is over.
 * A second leg of theirs while one already talks is turned away. Changes
 * `draft` to match.
 */
function decideAskAnswered(
  draft: CallState,
  agentUserId: string,
  legUuid: string,
): CallStateChange<AgentJoin> {
  const talkingOn = askedLegOf(draft);
  if (talkingOn !== undefined) {
    return {
      result:
        talkingOn === legUuid
          ? { kind: 'asked', repeated: true, losingLegUuids: [] }
          : { kind: 'intruder' },
    };
  }

  const { losingLegUuids } = answerTeammateRing(draft, agentUserId, legUuid);
  return { result: { kind: 'asked', repeated: false, losingLegUuids } };
}

/**
 * An agent's leg joined the conference: they take the call, or finish a
 * transfer, or talk to the agent who asks them first, or are turned away.
 * Changes `draft` to match.
 */
function decideAgentJoined(
  draft: CallState,
  agentUserId: string,
  legUuid: string,
  joinedAt: string,
): CallStateChange<AgentJoin> {
  const wasAnswered = draft.answered;
  const previousAgentUserId = draft.activeAgentUserId;
  const isKnownLeg = legUuid in draft.agentLegs;
  // The teammate a transfer rings answers it on the call their softphone
  // placed from the offer (`joinOfferedCall`), still on its way in; a second
  // report of the join an ask is talking on is theirs too. Any other leg of
  // theirs is one whose ring is over.
  const answersTransfer =
    draft.pendingTransferToUserId === agentUserId &&
    ((draft.pendingAgentLegUuids.includes(legUuid) &&
      draft.agentLegs[legUuid] === agentUserId) ||
      askedLegOf(draft) === legUuid);

  // An inbound call nobody has answered is answered only on a leg it took
  // from a softphone it was ringing (`joinOfferedCall`). Any other leg is
  // one the call gave up on, whose join crossed that: its ring ran out, the
  // caller went to voicemail, or the call is ending.
  if (!wasAnswered && draft.direction === 'inbound' && !isKnownLeg) {
    return { result: { kind: 'intruder' } };
  }

  // Someone already has this call and it is not being handed to this agent:
  // they answered a moment after somebody else did, on a leg the call has
  // forgotten, or a transfer whose ring ended as they picked up. Taking the
  // call over would leave two agents on it and end it for everyone when this
  // one hangs up. The agent's own second answer, from another window, on a
  // leg the call has forgotten, is turned away the same.
  if (
    wasAnswered &&
    !answersTransfer &&
    previousAgentUserId !== undefined &&
    (previousAgentUserId !== agentUserId || !isKnownLeg)
  ) {
    return { result: { kind: 'intruder' } };
  }

  // Asked first by an agent who has since left, the teammate has nobody to
  // talk to first and takes the call outright, as on a blind transfer.
  if (
    answersTransfer &&
    draft.transferAsksFirst &&
    originIsStillTalking(draft)
  ) {
    return decideAskAnswered(draft, agentUserId, legUuid);
  }

  // A transfer is only ever pending on a call already answered, so this
  // join is never also the call's first answer.
  if (answersTransfer && previousAgentUserId) {
    const { losingLegUuids } = answerTeammateRing(draft, agentUserId, legUuid);
    const { handover, event } = handOver(draft, {
      fromUserId: draft.transferInitiatedBy ?? previousAgentUserId,
      toUserId: agentUserId,
      legUuid,
    });
    return {
      result: {
        kind: 'joined',
        firstAnswer: false,
        losingLegUuids,
        transfer: handover,
      },
      events: [event],
    };
  }

  draft.agentLegUuid = legUuid;
  draft.activeAgentUserId = agentUserId;
  draft.pendingAgentLegUuids = draft.pendingAgentLegUuids.filter(
    (pending) => pending !== legUuid,
  );

  const firstAnswer = !wasAnswered && draft.direction === 'inbound';
  const losingLegUuids: string[] = [];
  if (firstAnswer) {
    draft.answered = true;
    draft.answeredAt = joinedAt;
    losingLegUuids.push(...settleRingsOnAnswer(draft, legUuid).losingLegUuids);
  }

  const events: CallEvent[] = [];
  if (firstAnswer) {
    events.push({
      channel: CHANNELS.CALL_STARTED,
      event: {
        conversationUuid: draft.conversationUuid,
        from: draft.from,
        to: draft.to,
        userId: agentUserId,
        departmentId: draft.departmentId,
        direction: draft.direction,
        agentLegUuid: legUuid,
        externalLegUuid: draft.externalLegUuid,
      },
    });
  }

  return {
    result: {
      kind: 'joined',
      firstAnswer,
      losingLegUuids,
      transfer: null,
    },
    events,
  };
}

/**
 * Who was on the call when the agent's hold was decided: the id of the party
 * they had added, or null for none. A transfer's own hold needs none, since
 * a transfer and an add are never under way together.
 */
interface HoldDecidedOn {
  additionId: string | null;
}

/** `parties-changed`: an add was taken since the hold was decided. */
type HoldRecord = 'recorded' | 'parties-changed';

type AddedPartyJoin =
  /**
   * The party is on the call now. A teammate's other windows' calls to
   * answer lost, and are to be hung up.
   */
  | { kind: 'joined'; losingLegUuids: string[] }
  /** Twilio reported the same join again. */
  | { kind: 'repeated' }
  /** The call is ending: the leg is hung up with the others. */
  | { kind: 'too-late' };

type PartyJoin =
  | { kind: 'added'; join: AddedPartyJoin }
  | { kind: 'agent'; join: AgentJoin }
  | { kind: 'external'; join: ExternalJoin };

/**
 * A teammate's or an outside number's leg joined the conference. The party
 * the agent added is told apart first, by their leg once it is recorded, by
 * who they are while a number is still being dialed, or, for a teammate, by
 * the call their softphone placed to answer, because neither is the call's
 * agent nor its other party. Changes `draft` to match.
 */
function decidePartyJoined(
  draft: CallState,
  participant: CallParticipant,
  legUuid: string,
  joinedAt: string,
): CallStateChange<PartyJoin> {
  const added = decideAddedPartyJoined(draft, participant, legUuid, joinedAt);
  if (added) {
    return { ...added, result: { kind: 'added', join: added.result } };
  }

  if (participant.participantType === 'agent') {
    const change = decideAgentJoined(
      draft,
      participant.participantId,
      legUuid,
      joinedAt,
    );
    return { ...change, result: { kind: 'agent', join: change.result } };
  }

  const change = decideExternalJoined(
    draft,
    participant.participantId,
    legUuid,
    joinedAt,
  );
  return { ...change, result: { kind: 'external', join: change.result } };
}

/**
 * The added party's leg joined, or null when the leg is not theirs. A join
 * reported again changes nothing, and is not reported twice.
 */
function decideAddedPartyJoined(
  draft: CallState,
  participant: CallParticipant,
  legUuid: string,
  joinedAt: string,
): CallStateChange<AddedPartyJoin> | null {
  const { addition } = draft;
  if (!addition) {
    return null;
  }

  const { party } = addition;
  const isTheParty =
    party.kind === 'teammate'
      ? participant.participantType === 'agent' &&
        participant.participantId === party.userId
      : participant.participantType === 'external' &&
        participant.participantId === party.phoneNumber;
  // Twilio can report a number's join before the flow has recorded its leg.
  const answersTheDial =
    addition.stage === 'dialing' &&
    isTheParty &&
    !legUuidsOf(draft).includes(legUuid);
  // A teammate answers on the call their softphone placed from the offer,
  // still on its way in; any other leg of theirs is one whose ring is over.
  const answersTheRing =
    addition.stage === 'ringing' &&
    party.kind === 'teammate' &&
    isTheParty &&
    draft.pendingAgentLegUuids.includes(legUuid) &&
    draft.agentLegs[legUuid] === party.userId;
  if (addedLegOf(draft) !== legUuid && !answersTheDial && !answersTheRing) {
    return null;
  }

  if (draft.ending) {
    return { result: { kind: 'too-late' } };
  }
  if (addition.stage === 'joined') {
    return { result: { kind: 'repeated' } };
  }

  // The added teammate's leg is the add's, not one of the call's agents'.
  let losingLegUuids: string[] = [];
  if (answersTheRing) {
    losingLegUuids = answerTeammateRing(
      draft,
      party.userId,
      legUuid,
    ).losingLegUuids;
    delete draft.agentLegs[legUuid];
  }
  draft.addition = {
    id: addition.id,
    party,
    addedBy: addition.addedBy,
    stage: 'joined',
    legUuid,
    joinedAt,
  };
  return {
    result: { kind: 'joined', losingLegUuids },
    events: [
      {
        channel: CHANNELS.CALL_PARTY_ADDED,
        event: {
          conversationUuid: draft.conversationUuid,
          addedBy: addition.addedBy,
          legUuid,
          party,
        },
      },
    ],
  };
}

/**
 * The leg dialed for this number's add is out: it rings, unless the add was
 * called off or ended meanwhile, or the number already answered on it.
 */
function decideAddRinging(
  draft: CallState,
  id: string,
  legUuid: string,
): CallStateChange<'ringing' | 'answered-already' | 'gone'> {
  const { addition } = draft;
  if (draft.ending || addition?.id !== id) {
    return { result: 'gone' };
  }
  if (addition.stage !== 'dialing') {
    return {
      result: addedLegOf(draft) === legUuid ? 'answered-already' : 'gone',
    };
  }

  draft.addition = {
    id: addition.id,
    party: addition.party,
    addedBy: addition.addedBy,
    stage: 'ringing',
    legUuid,
  };
  return { result: 'ringing' };
}

/**
 * `unreported` is an outbound call's first answer with no agent on it, whose
 * start is not reported; `stray` is an outside number that is not the
 * call's other party.
 */
type ExternalJoin = 'started' | 'unreported' | 'answered-before' | 'stray';

/**
 * The outside number's leg joined the conference: the call is answered, if
 * it was not yet. Changes `draft` to match.
 */
function decideExternalJoined(
  draft: CallState,
  phoneNumber: string,
  legUuid: string,
  joinedAt: string,
): CallStateChange<ExternalJoin> {
  // A number added to the call that answers after its add was called off is
  // nobody's leg, and must never be taken for the other party. On an
  // outbound call the leg decides first: the one recorded for the number the
  // agent dialed, or any while none is recorded yet (the join can come
  // before the record), so an ordinary answer never hangs on how Twilio
  // echoes the label back; the number decides only when another leg is
  // recorded. An inbound call has an outside leg only when it was
  // forwarded, with no agent on it.
  const isOtherParty =
    draft.direction === 'outbound'
      ? draft.externalLegUuid === undefined ||
        draft.externalLegUuid === legUuid ||
        phoneNumber === draft.to
      : draft.activeAgentUserId === undefined;
  if (!isOtherParty) {
    return { result: 'stray' };
  }

  const firstAnswer = !draft.answered;
  if (firstAnswer) {
    draft.answeredAt = joinedAt;
  }
  draft.answered = true;
  draft.externalLegUuid = legUuid;
  if (!firstAnswer) {
    return { result: 'answered-before' };
  }

  // An inbound call has an outside leg only when routing forwarded it, and
  // nobody in the system is on it: the number it was forwarded to answered,
  // so the start names no agent.
  if (draft.direction === 'inbound') {
    return {
      result: 'started',
      events: [
        {
          channel: CHANNELS.CALL_STARTED,
          event: {
            conversationUuid: draft.conversationUuid,
            from: draft.from,
            to: draft.to,
            departmentId: draft.departmentId,
            direction: 'inbound',
            externalLegUuid: legUuid,
          },
        },
      ],
    };
  }

  // An outbound call's state names the agent who placed it from the moment
  // it is created, and a transfer, which needs the call answered first, only
  // ever names another; a start naming nobody would read as an answer by an
  // outside number.
  const agentUserId = draft.activeAgentUserId ?? draft.targetUserId;
  if (!agentUserId) {
    return { result: 'unreported' };
  }
  return {
    result: 'started',
    events: [
      {
        channel: CHANNELS.CALL_STARTED,
        event: {
          conversationUuid: draft.conversationUuid,
          from: draft.from,
          to: draft.to,
          userId: agentUserId,
          departmentId: draft.departmentId,
          direction: 'outbound',
          agentLegUuid: draft.agentLegUuid,
          externalLegUuid: legUuid,
        },
      },
    ],
  };
}

/** A leg's progress or end, as the timeline reports it. */
function participantStatusEvent(
  conversationUuid: string,
  legUuid: string,
  participant: CallParticipant,
  status: ParticipantStatus,
  duration?: number,
): Extract<CallEvent, { channel: 'call:participant-status' }> {
  return {
    channel: CHANNELS.CALL_PARTICIPANT_STATUS,
    event: {
      conversationUuid,
      legUuid,
      participantType: participant.participantType,
      participantId: participant.participantId,
      status,
      eventType: participantEventType(participant.participantType, status),
      description: participantDescription(
        participant.participantType,
        participant.participantId,
        status,
      ),
      duration,
    },
  };
}

/** Nobody answered the call: the API lists it as missed. */
function missedEvent(state: CallState, reason: CallMissedReason): CallEvent {
  return {
    channel: CHANNELS.CALL_MISSED,
    event: {
      conversationUuid: state.conversationUuid,
      from: state.from,
      to: state.to,
      departmentId: state.departmentId,
      userId: state.targetUserId,
      reason,
    },
  };
}

/**
 * The call is over, as of `endedAt`, as it was left: how long it was talked
 * on. Twilio's `reported` figure counts only for a call answered under a
 * controller that did not record when.
 */
function endedEvent(
  state: CallState,
  status: CallEndStatus,
  endedAt: Date,
  reported?: number,
): CallEvent {
  return {
    channel: CHANNELS.CALL_ENDED,
    event: {
      conversationUuid: state.conversationUuid,
      duration: talkTimeOf(state, endedAt) ?? reported ?? 0,
      status,
      callerLegUuid: state.callerLegUuid,
      agentLegUuid: state.agentLegUuid,
      externalLegUuid: state.externalLegUuid,
    },
  };
}

/** The other party sent to a teammate's voicemail, and who leaves with it. */
interface VoicemailHandover {
  fromUserId: string;
  toUserId: string;
  /** The other party's leg, redirected to the voicemail. */
  voicemailLegUuid: string;
  /** Every agent leg of the call: the sender's and an asked teammate's. */
  releasedLegUuids: string[];
  /** The teammate an ask was talking to, who leaves the call too. */
  askedTeammate: string | undefined;
}

/**
 * The other party goes to the voicemail of `toUserId`: nobody is left on
 * the call to take it, nobody is rung, and an ask under way is settled. The
 * write reports it with `call:sent-to-voicemail`, and a hold the redirect
 * ends with `call:resumed`. Null when the other party has no leg to send.
 * Changes `draft` to match.
 */
function decideVoicemailHandover(
  draft: CallState,
  fromUserId: string,
  toUserId: string,
): { handover: VoicemailHandover; events: CallEvent[] } | null {
  const plan = planVoicemailHandover(draft);
  if (!plan) {
    return null;
  }

  const { conversationUuid } = draft;
  const handover: VoicemailHandover = {
    fromUserId,
    toUserId,
    voicemailLegUuid: plan.voicemailLegUuid,
    releasedLegUuids: plan.releasedLegUuids,
    askedTeammate: askedLegOf(draft)
      ? draft.pendingTransferToUserId
      : undefined,
  };
  const events: CallEvent[] = [
    {
      channel: CHANNELS.CALL_SENT_TO_VOICEMAIL,
      event: {
        conversationUuid,
        fromUserId,
        toUserId,
        legUuid: plan.voicemailLegUuid,
      },
    },
  ];
  // Leaving the conference for voicemail is what ends a hold, so there is
  // no participant to resume; the timeline still hears of it.
  if (draft.held) {
    events.push({
      channel: CHANNELS.CALL_RESUMED,
      event: { conversationUuid, legUuid: plan.voicemailLegUuid },
    });
  }

  // Only the other party's leg stays, and its end is what ends the call:
  // on an outbound call it is the number dialed.
  draft.voicemail = true;
  draft.held = false;
  draft.rings = undefined;
  draft.answering = undefined;
  draft.agentLegs = {};
  draft.pendingAgentLegUuids = [];
  // Nobody talks on the call any more, so the agent who sent it is no longer
  // the one whose hangup would end it.
  draft.agentLegUuid = undefined;
  draft.activeAgentUserId = undefined;
  if (draft.callerLegUuid !== plan.voicemailLegUuid) {
    draft.callerLegUuid = undefined;
  }
  if (draft.externalLegUuid !== plan.voicemailLegUuid) {
    draft.externalLegUuid = undefined;
  }
  draft.pendingTransferToUserId = undefined;
  draft.transferInitiatedBy = undefined;
  draft.transferOriginLegUuid = undefined;
  draft.transferAsksFirst = undefined;

  return { handover, events };
}

/** A pending transfer that was called off, and what is left to undo. */
interface TransferOff {
  targetUserId: string;
  plan: TransferFailurePlan;
  initiatedBy: string | undefined;
  /** The leg an ask talks on, still up and on the call until it is gone. */
  teammateLegUuids: string[];
  /**
   * The calls the teammate's softphones placed to answer and that have not
   * joined: forgotten with the ring, and hung up whatever the plan.
   */
  unjoinedLegUuids: string[];
  /** The transfer asked first, so the agent who asked is shown the roster. */
  askedFirst: boolean;
}

/**
 * The pending transfer to `targetUserId` is off: forget it, and the
 * teammate's ring with it, in the write that decides where the other party
 * goes. Changes `draft` to match.
 */
function settleTransferOff(
  draft: CallState,
  targetUserId: string,
): TransferOff {
  const plan = planTransferFailure(draft);
  const { hangUpLegUuids: unjoinedLegUuids } = endRings(draft, [targetUserId]);
  const off: TransferOff = {
    targetUserId,
    plan,
    initiatedBy: draft.transferInitiatedBy,
    teammateLegUuids: Object.entries(draft.agentLegs)
      .filter(
        ([legUuid, userId]) =>
          userId === targetUserId && legUuid !== draft.agentLegUuid,
      )
      .map(([legUuid]) => legUuid),
    unjoinedLegUuids,
    askedFirst: draft.transferAsksFirst === true,
  };
  draft.pendingTransferToUserId = undefined;
  draft.transferInitiatedBy = undefined;
  draft.transferOriginLegUuid = undefined;
  draft.transferAsksFirst = undefined;
  return off;
}

/** Rings whose time ran out, ended in one write, and what follows. */
type RingsRunOut =
  /** An inbound call's: the call moves on as `after` says. */
  | {
      kind: 'incoming';
      userIds: string[];
      hangUpLegUuids: string[];
      after: AfterRings;
    }
  /** An answered call's: the teammate a transfer or an add rang. */
  | { kind: 'teammate'; userIds: string[]; ends: TeammateRingEnd[] };

/** What the end of a teammate's ring on an answered call called off. */
type TeammateRingEnd =
  | { kind: 'transfer'; off: TransferOff }
  | { kind: 'add'; off: AdditionOff }
  /** A ring nothing under way is waiting on any more. */
  | { kind: 'stale'; hangUpLegUuids: string[] };

/**
 * The ring of a teammate on an answered call is over without an answer:
 * what it was for is off, in the same write. Changes `draft` to match.
 */
function endTeammateRing(draft: CallState, userId: string): TeammateRingEnd {
  const purpose = ringPurposeOf(draft, userId);
  if (purpose?.kind === 'transfer') {
    return { kind: 'transfer', off: settleTransferOff(draft, userId) };
  }
  const off = purpose?.kind === 'add' ? settleAdditionOff(draft) : null;
  if (off) {
    return { kind: 'add', off };
  }
  return {
    kind: 'stale',
    hangUpLegUuids: endRings(draft, [userId]).hangUpLegUuids,
  };
}

/** An add called off before the party joined, and what is left of it. */
interface AdditionOff {
  removed: PartyAddition;
  /**
   * The outside number's leg, out and not joined, or the calls the
   * teammate's softphones placed to answer and that have not joined.
   */
  hangUpLegUuids: string[];
}

/**
 * The add under way is off before the party joined: forget it, and a
 * teammate's ring with it. Null when there is no add, or its party is on
 * the call. Changes `draft` to match.
 */
function settleAdditionOff(draft: CallState): AdditionOff | null {
  const removed = draft.addition;
  if (!removed || removed.stage === 'joined') {
    return null;
  }

  draft.addition = undefined;
  if (removed.party.kind === 'teammate') {
    const { hangUpLegUuids } = endRings(draft, [removed.party.userId]);
    return { removed, hangUpLegUuids };
  }
  return {
    removed,
    hangUpLegUuids: 'legUuid' in removed ? [removed.legUuid] : [],
  };
}

type LegEndPlan =
  /** The call no longer tracks the leg: its end was handled already. */
  | { kind: 'ignored' }
  /** The leg is forgotten and the call goes on as it was. */
  | { kind: 'forgotten' }
  /** The call is over. `final` is what it was left as, for the report. */
  | {
      kind: 'ended';
      final: CallState;
      hangUpLegUuids: string[];
      /** The caller gave up waiting: the call is reported missed too. */
      callerGaveUp: boolean;
    }
  /**
   * A call a softphone placed to answer ended before it joined: that
   * member's ring is over, and the call moves on as `after` says.
   */
  | { kind: 'rings-ended'; hangUpLegUuids: string[]; after: AfterRings }
  /** Nobody is left to answer. */
  | { kind: 'voicemail'; reason: VoicemailReason }
  /** The teammate a transfer rang is gone without answering. */
  | {
      kind: 'transfer-fell-through';
      targetUserId: string;
      reason: TransferFailureReason;
    }
  /** The teammate being added is gone without answering. */
  | { kind: 'add-fell-through'; id: string; reason: TransferFailureReason }
  /**
   * The teammate a transfer asked first left the conversation with the
   * agent who asked, before the call was handed to them: the transfer is
   * off, and the other party comes back to that agent.
   */
  | { kind: 'ask-off'; off: TransferOff }
  /**
   * The agent who asked a teammate first left while the two talked: the
   * call is the teammate's, in the write that took the agent's leg off.
   */
  | { kind: 'handed-over'; handover: TransferHandover }
  /**
   * Somebody left a call with a party added to it, and it goes on with who
   * is left: the added party (`reason` when they never joined), or the
   * other party while the added one talks on with the agent.
   */
  | { kind: 'parties-changed'; reason?: TransferFailureReason };

/**
 * A leg is gone: forget it, and decide what becomes of the call. Changes
 * `draft` to match; an `ended` plan removes the state.
 */
function decideLegEnded(
  draft: CallState,
  participant: CallParticipant,
  legUuid: string,
  status: CallEndStatus,
): CallStateChange<LegEndPlan> {
  if (!legUuidsOf(draft).includes(legUuid)) {
    return { result: { kind: 'ignored' } };
  }

  // While a hangup is in progress, legs drop one by one; the last one ends it.
  if (draft.ending) {
    removeLeg(draft, legUuid);
    return hasActiveLegs(draft)
      ? { result: { kind: 'forgotten' } }
      : {
          result: {
            kind: 'ended',
            final: draft,
            hangUpLegUuids: [],
            callerGaveUp: false,
          },
          remove: true,
        };
  }

  // The added party leaving takes only themselves off, unless the agent is
  // then alone on the call.
  const { addition } = draft;
  if (addition && addedLegOf(draft) === legUuid) {
    removeLeg(draft, legUuid);
    if (!remoteLegOf(draft)) {
      return {
        result: {
          kind: 'ended',
          final: draft,
          hangUpLegUuids: legUuidsOf(draft),
          callerGaveUp: false,
        },
        remove: true,
      };
    }
    return {
      result: {
        kind: 'parties-changed',
        reason:
          addition.stage === 'joined'
            ? undefined
            : transferFailureReasonOf(status),
      },
    };
  }

  // The other party leaving a call the added party is on leaves the agent
  // and the added party talking. While the added party only rings, nobody
  // is left to talk to, and the call ends with their ring.
  const isOtherParty =
    participant.participantType === 'caller' ||
    (participant.participantType === 'external' &&
      draft.direction === 'outbound');
  if (isOtherParty && addition?.stage === 'joined') {
    removeLeg(draft, legUuid);
    return { result: { kind: 'parties-changed' } };
  }

  // The caller hanging up ends the call as it stood, their leg included.
  // Before anybody answered, and before voicemail took them, they gave up
  // waiting: the call was missed, and nothing else will report it. One sent
  // to voicemail was reported missed on the way there.
  if (participant.participantType === 'caller') {
    return {
      result: {
        kind: 'ended',
        final: draft,
        hangUpLegUuids: legUuidsOf(draft).filter((other) => other !== legUuid),
        callerGaveUp:
          draft.direction === 'inbound' && !draft.answered && !draft.voicemail,
      },
      remove: true,
    };
  }

  const wasActiveAgent = draft.agentLegUuid === legUuid;
  const wasAskedLeg = askedLegOf(draft) === legUuid;
  removeLeg(draft, legUuid);
  const everyOtherLeg = legUuidsOf(draft);

  switch (participant.participantType) {
    case 'external':
      if (draft.direction === 'outbound') {
        return {
          result: {
            kind: 'ended',
            final: draft,
            hangUpLegUuids: everyOtherLeg,
            callerGaveUp: false,
          },
          remove: true,
        };
      }
      if (!draft.answered && draft.callerLegUuid) {
        return {
          result: { kind: 'voicemail', reason: 'closed-hours-external' },
        };
      }
      return {
        result: {
          kind: 'ended',
          final: draft,
          hangUpLegUuids: [],
          callerGaveUp: false,
        },
        remove: true,
      };

    case 'agent': {
      if (!draft.answered) {
        // The agent who dialed out is gone before the number answered, and
        // nobody else is on an outbound call: the ring is stopped rather
        // than answered into an empty conference.
        if (draft.direction === 'outbound') {
          return {
            result: {
              kind: 'ended',
              final: draft,
              hangUpLegUuids: everyOtherLeg,
              callerGaveUp: false,
            },
            remove: true,
          };
        }
        // The only agent leg an unanswered inbound call has is one a
        // softphone placed to answer. It is gone without joining, so that
        // member is not going to answer: their ring ends with it.
        const { hangUpLegUuids } = endRings(draft, [participant.participantId]);
        return {
          result: {
            kind: 'rings-ended',
            hangUpLegUuids,
            after: afterRingsEnded(draft),
          },
        };
      }

      if (wasAskedLeg) {
        return {
          result: {
            kind: 'ask-off',
            off: settleTransferOff(draft, participant.participantId),
          },
        };
      }

      // The agent who asked left the teammate they were talking to: the
      // teammate has the call now, as if the agent had completed it.
      const askedLeg = askedLegOf(draft);
      const teammate = draft.pendingTransferToUserId;
      if (wasActiveAgent && askedLeg && teammate) {
        const { handover, event } = handOver(draft, {
          fromUserId: draft.transferInitiatedBy ?? participant.participantId,
          toUserId: teammate,
          legUuid: askedLeg,
        });
        return { result: { kind: 'handed-over', handover }, events: [event] };
      }

      if (wasActiveAgent && !draft.pendingTransferToUserId) {
        return {
          result: {
            kind: 'ended',
            final: draft,
            hangUpLegUuids: everyOtherLeg,
            callerGaveUp: false,
          },
          remove: true,
        };
      }

      // The call the teammate's softphone placed to answer a transfer or an
      // add ended before it joined, so they are not going to answer: what
      // they were rung for is off, as when an inbound ring's answer never
      // joins. Another such call of theirs still on its way keeps it alive.
      const agentUserId = participant.participantId;
      const stillJoining = Object.values(draft.agentLegs).includes(agentUserId);
      if (draft.pendingTransferToUserId === agentUserId && !stillJoining) {
        return {
          result: {
            kind: 'transfer-fell-through',
            targetUserId: agentUserId,
            reason: transferFailureReasonOf(status),
          },
        };
      }
      if (
        draft.addition?.stage === 'ringing' &&
        addedTeammateOf(draft) === agentUserId &&
        !stillJoining
      ) {
        return {
          result: {
            kind: 'add-fell-through',
            id: draft.addition.id,
            reason: transferFailureReasonOf(status),
          },
        };
      }
      return { result: { kind: 'forgotten' } };
    }
  }
}

/**
 * Recording callbacks carry the voicemail reason or `conference`. The API
 * only distinguishes voicemails from recordings of the call itself.
 */
function recordingContextOf(context: string): 'voicemail' | 'conference' {
  return context === 'conference' ? 'conference' : 'voicemail';
}

/** The write that took an add: the call before it, and as it left it. */
interface AddTaken {
  before: CallState;
  after: CallState;
}

/** When the ring of a teammate a call is handed or added to starts and ends. */
interface TeammateRing {
  from: Date;
  seconds: number;
  until: Date;
}

/**
 * A teammate's ring on this call, started `from`: as long as a member of
 * the line rings for an inbound call.
 */
function teammateRingOf(state: CallState, from: Date): TeammateRing {
  const seconds = state.ringDuration ?? DEFAULT_RING_SECONDS;
  return { from, seconds, until: new Date(from.getTime() + seconds * 1000) };
}

/** The offer an inbound call rings a user by; see `IncomingCallSchema`. */
function ringOfferOf(state: CallState): IncomingCall {
  return incomingCallOf(state);
}

/** The offer a user's softphone was sent for the ring it is, to read back. */
function offerOfRing(state: CallState, purpose: RingPurpose): IncomingCall {
  switch (purpose.kind) {
    case 'incoming':
      return ringOfferOf(state);
    case 'transfer':
      return transferOfferOf(state, purpose.initiatedBy);
    case 'add':
      return addOfferOf(state, purpose.addedBy);
  }
}

function incomingCallOf(state: CallState): IncomingCall {
  return {
    conversationUuid: state.conversationUuid,
    from: state.from,
    to: state.to,
    callerId: state.from,
    routingType:
      state.routingType === 'OUTBOUND' ? undefined : state.routingType,
    departmentId: state.departmentId,
    departmentName: state.departmentName,
    userId: state.targetUserId,
    userName: state.targetUserName,
    metadata: { provider: 'twilio' },
  };
}
