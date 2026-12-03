import {
  type CallControlRefusal,
  type CallEndStatus,
  type CallParties,
  type CallParty,
  type CallTransferAsk,
  callLine,
  type IncomingCall,
  type TransferFailureReason,
  type UnavailableReason,
} from '@repo/dto';
import type { TeammateLookup } from '../routing/index.js';
import {
  type AddedParty,
  addedLegOf,
  addedTeammateOf,
  askedLegOf,
  type CallState,
  type LegMetadata,
  legUuidsOf,
} from './call-state.js';

/*
 * The rules behind an agent's controls over a live call: who may hold,
 * transfer, add a party or hang up, what becomes of the call when a transfer
 * falls through, and who is on the call to be told. Pure: every answer comes
 * from the state handed in, so the flow that talks to Twilio has no
 * conditions of its own worth getting wrong.
 */

/** Who is asking, and the leg of theirs the request is addressed by. */
export interface CallControlRequest {
  userId: string;
  legUuid: string;
}

export const REFUSAL_MESSAGES: Record<CallControlRefusal, string> = {
  'leg-not-found': 'That call is not known here',
  'not-on-call': 'Only the agent on the call can do that',
  'not-connected': 'The call is not connected',
  'transfer-pending': 'A transfer is already ringing for this call',
  'no-transfer-pending': 'No transfer is ringing for this call',
  'transfer-ringing': 'The teammate has not answered yet',
  'transfer-to-self': 'A call cannot be transferred to yourself',
  'target-on-call': 'That teammate is already on this call',
  'target-busy': 'That teammate is on another call',
  'target-dnd': 'That teammate does not want to be disturbed',
  'target-offline': 'That teammate is not online',
  'target-unknown': 'Nobody here by that id can take a call',
  'call-gone': 'The call has already ended',
  'provider-error': 'The phone provider did not accept the request',
  'party-ringing': 'Someone added to this call is still ringing',
  'party-on-call': 'Someone has already been added to this call',
  'call-on-hold': 'Take the call off hold before adding someone',
  'add-to-self': 'You are already on this call',
  'number-on-call': 'That number is already on this call',
  'number-is-line': 'A call cannot add the line it is on',
  'no-party': 'Nobody added to this call is there to remove',
  'call-set-aside':
    'This call is on hold while you are on another; resume it first',
  'not-set-aside': 'This call is not waiting to be resumed',
  'on-call-elsewhere': 'You are on a call in another window',
  'cannot-hold': 'Your other call cannot be put on hold right now',
  'two-calls': 'You are already on two calls',
};

/**
 * The party the agent is talking to, which is the one a hold silences: the
 * caller of an inbound call (or the number it was forwarded to), and the
 * number dialed on an outbound one.
 */
export function remoteLegOf(state: CallState): string | undefined {
  return state.direction === 'outbound'
    ? state.externalLegUuid
    : (state.callerLegUuid ?? state.externalLegUuid);
}

/**
 * The customer's number: the caller of an inbound call, the number dialed on
 * an outbound one.
 */
export function customerNumberOf(state: CallState): string {
  return state.direction === 'outbound' ? state.to : state.from;
}

/**
 * Whom a hold silences: the other party, and a party the agent added once
 * they are on the call. A party still ringing is not on the call to hear.
 */
export function holdableLegsOf(state: CallState): string[] {
  const joinedParty =
    state.addition?.stage === 'joined' ? state.addition.legUuid : undefined;
  return [remoteLegOf(state), joinedParty].filter(
    (legUuid): legUuid is string => Boolean(legUuid),
  );
}

/**
 * Whether the request comes from the agent who is talking on this call,
 * through the leg they are talking on. A leg that is only ringing, a leg of
 * another call, the leg of an agent who already handed the call over and the
 * leg of a teammate added to the call all fail.
 */
export function isHost(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): boolean {
  const ownsLeg =
    leg.participantType === 'agent' &&
    leg.participantId === request.userId &&
    leg.conversationUuid === state.conversationUuid;
  const isTalking =
    state.agentLegUuid === request.legUuid &&
    state.activeAgentUserId === request.userId;

  return ownsLeg && isTalking;
}

/**
 * Both checks every control shares: the request comes from the agent
 * hosting the call (`isHost`), and somebody is on the call to talk to: the
 * other party, or, once the other party has left, a party the agent added.
 */
function refuseUnlessOnConnectedCall(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): CallControlRefusal | null {
  if (!isHost(state, leg, request)) {
    return 'not-on-call';
  }

  if (
    !state.answered ||
    state.ending ||
    state.voicemail ||
    holdableLegsOf(state).length === 0
  ) {
    return 'not-connected';
  }

  // Only Resume brings back a call the agent set aside for another.
  if (state.hostAside) {
    return 'call-set-aside';
  }

  return null;
}

/**
 * Why a party being added keeps the call from changing hands: one still
 * ringing would join a call that is no longer the agent's, and one on the
 * call is a conversation the agent cannot hand over.
 */
function refuseWhileAdding(state: CallState): CallControlRefusal | null {
  switch (state.addition?.stage) {
    case undefined:
      return null;
    case 'joined':
      return 'party-on-call';
    default:
      return 'party-ringing';
  }
}

/**
 * Whether a teammate is on the call: talking on it, added to it and joined,
 * or with a leg that joined it and has not dropped yet. A call their
 * softphone placed to answer and that has not joined is not on the call.
 */
function isOnCall(state: CallState, userId: string): boolean {
  const hasJoined = Object.entries(state.agentLegs).some(
    ([legUuid, legUserId]) =>
      legUserId === userId && !state.pendingAgentLegUuids.includes(legUuid),
  );
  const isAddedAndJoined =
    addedTeammateOf(state) === userId && state.addition?.stage === 'joined';

  return state.activeAgentUserId === userId || hasJoined || isAddedAndJoined;
}

export function refuseHold(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): CallControlRefusal | null {
  const refusal = refuseUnlessOnConnectedCall(state, leg, request);
  if (refusal) {
    return refusal;
  }

  // The transfer holds the other party itself and releases them when it
  // settles; a resume in between would let them hear the agent again while
  // the agent's screen still says they are waiting.
  if (state.pendingTransferToUserId) {
    return 'transfer-pending';
  }

  // A party who answers while the call is on hold would hear the music, and
  // one who answers after a resume walks into a call they were not told
  // about; only a party on the call is held with it.
  return state.addition && state.addition.stage !== 'joined'
    ? 'party-ringing'
    : null;
}

/**
 * Whether the agent on the call may hand it to this teammate now, blind,
 * asking first, or into the teammate's voicemail. The teammate's
 * availability is not a rule of the call: a transfer that rings them is
 * refused when the offer cannot reach them, and one to their voicemail
 * rings nobody, so it does not matter there.
 */
export function refuseTransfer(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
  targetUserId: string,
): CallControlRefusal | null {
  const refusal = refuseUnlessOnConnectedCall(state, leg, request);
  if (refusal) {
    return refusal;
  }

  if (state.pendingTransferToUserId) {
    return 'transfer-pending';
  }

  const adding = refuseWhileAdding(state);
  if (adding) {
    return adding;
  }

  if (targetUserId === request.userId) {
    return 'transfer-to-self';
  }

  return isOnCall(state, targetUserId) ? 'target-on-call' : null;
}

/**
 * Whether a call can be sent to this user's voicemail, from what the API
 * said about them. Nobody is rung, so nothing else proves the user is real:
 * a user the transfer picker would not list is refused, and so is any user
 * while the API cannot be asked, as a request Twilio would not take is.
 */
export function refuseVoicemailTarget(
  lookup: TeammateLookup,
): CallControlRefusal | null {
  switch (lookup) {
    case 'teammate':
      return null;
    case 'unknown':
      return 'target-unknown';
    case 'unreachable':
      return 'provider-error';
  }
}

/**
 * Whether the agent on the call may add this party to it now. One party at
 * a time, so three people at most; never while a transfer rings or the call
 * is on hold; never the agent themselves, a teammate already on the call,
 * the other party's own number or the line the call is on. A number comes
 * in E.164.
 */
export function refuseAddParty(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
  party: AddedParty,
): CallControlRefusal | null {
  const refusal = refuseUnlessOnConnectedCall(state, leg, request);
  if (refusal) {
    return refusal;
  }

  if (state.pendingTransferToUserId) {
    return 'transfer-pending';
  }

  const adding = refuseWhileAdding(state);
  if (adding) {
    return adding;
  }

  if (state.held) {
    return 'call-on-hold';
  }

  if (party.kind === 'teammate') {
    if (party.userId === request.userId) {
      return 'add-to-self';
    }
    return isOnCall(state, party.userId) ? 'target-on-call' : null;
  }

  if (party.phoneNumber === customerNumberOf(state)) {
    return 'number-on-call';
  }
  return party.phoneNumber === callLine(state) ? 'number-is-line' : null;
}

/**
 * Whether the agent on the call may take the party they added off it,
 * ringing or on the call. Not once the call is ending: its legs are being
 * hung up already, and the last one to go is what ends it.
 */
export function refuseRemoveParty(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): CallControlRefusal | null {
  if (!isHost(state, leg, request)) {
    return 'not-on-call';
  }
  if (state.ending) {
    return 'not-connected';
  }
  if (state.hostAside) {
    return 'call-set-aside';
  }
  return state.addition ? null : 'no-party';
}

export function refuseTransferCancel(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): CallControlRefusal | null {
  const refusal = refuseUnlessOnConnectedCall(state, leg, request);
  if (refusal) {
    return refusal;
  }

  return state.pendingTransferToUserId &&
    state.transferInitiatedBy === request.userId
    ? null
    : 'no-transfer-pending';
}

/**
 * Whether the agent who asked a teammate first may hand them the call now:
 * only they, from the leg they are talking on, and only once the teammate
 * has answered. A blind transfer completes on its own when its teammate
 * answers, so until then it reads as ringing too.
 */
export function refuseTransferCompletion(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): CallControlRefusal | null {
  const refusal = refuseTransferCancel(state, leg, request);
  if (refusal) {
    return refusal;
  }

  return askedLegOf(state) ? null : 'transfer-ringing';
}

/**
 * The leg a hangup that names only the call is about: the one the user is
 * talking on, else one the call still tracks for them, which is a ring of
 * theirs or the leg of an agent who handed the call over and has not dropped
 * yet. Undefined for a user with no leg on the call: being able to see a call
 * is no claim to it.
 */
export function ownLegOf(state: CallState, userId: string): string | undefined {
  if (state.agentLegUuid && state.activeAgentUserId === userId) {
    return state.agentLegUuid;
  }

  const addedLegUuid = addedLegOf(state);
  if (addedLegUuid && addedTeammateOf(state) === userId) {
    return addedLegUuid;
  }

  // A leg that joined before a ring: after an answer, a ring still listed
  // is one that lost and is already being hung up.
  const ownLegUuids = Object.keys(state.agentLegs).filter(
    (legUuid) => state.agentLegs[legUuid] === userId,
  );
  return (
    ownLegUuids.find(
      (legUuid) => !state.pendingAgentLegUuids.includes(legUuid),
    ) ?? ownLegUuids[0]
  );
}

/**
 * What a hangup request from an agent with a leg on the call means. It ends
 * the call only for the agent talking to the other party, who would otherwise
 * be left on a line with nobody. Anyone else takes only themselves off, and
 * whoever is on the call stays connected:
 *
 * - while a transfer rings, the agent handing the call over may leave and the
 *   teammate may turn it down, and the other party stays on the line;
 * - a teammate a transfer asked first who answered takes only their own leg
 *   off, and its end calls the transfer off;
 * - once it is answered, the agent who handed it over has a leg that is no
 *   longer the call's, and a hangup they sent a moment too late releases
 *   that leg instead of ending the call for the teammate;
 * - before anybody answered, an agent the call is ringing can only turn it
 *   down, as a decline does: the caller goes on ringing everybody else;
 * - a teammate the agent is adding can only turn it down too, until they
 *   join; once on the call they take only themselves off, and the agent and
 *   the other party talk on.
 */
export type HangupPlan = 'end-call' | 'release-leg' | 'decline-offer';

export function planHangup(
  state: CallState,
  request: CallControlRequest,
): HangupPlan {
  if (state.ending) {
    return 'end-call';
  }

  if (state.pendingTransferToUserId) {
    if (askedLegOf(state) === request.legUuid) {
      return 'release-leg';
    }
    const isRingingTarget =
      state.pendingTransferToUserId === request.userId &&
      state.agentLegUuid !== request.legUuid;

    return isRingingTarget ? 'decline-offer' : 'release-leg';
  }

  const isRingingAddition =
    addedTeammateOf(state) === request.userId &&
    state.addition?.stage !== 'joined' &&
    state.agentLegUuid !== request.legUuid;
  if (isRingingAddition) {
    return 'decline-offer';
  }

  const isTalking =
    state.agentLegUuid === request.legUuid ||
    state.activeAgentUserId === request.userId;
  if (isTalking) {
    return 'end-call';
  }

  return state.answered ? 'release-leg' : 'decline-offer';
}

/**
 * What sending the other party to a teammate's voicemail does to the legs
 * of the call. The other party's leg is redirected to the voicemail: the
 * caller of an inbound call, the number dialed on an outbound one. Every
 * other leg is released: the agent's, a teammate's an ask is talking to,
 * and a call a softphone placed to answer that has not joined.
 */
export interface VoicemailHandoverPlan {
  voicemailLegUuid: string;
  releasedLegUuids: string[];
}

/** Null when the other party has no leg left to send anywhere. */
export function planVoicemailHandover(
  state: CallState,
): VoicemailHandoverPlan | null {
  const voicemailLegUuid = remoteLegOf(state);
  if (!voicemailLegUuid) {
    return null;
  }

  return {
    voicemailLegUuid,
    releasedLegUuids: legUuidsOf(state).filter(
      (legUuid) => legUuid !== voicemailLegUuid,
    ),
  };
}

/**
 * Where the other party goes when the teammate cannot be reached. Back to
 * the agent who started the transfer if they are still there. If they left
 * in the meantime nobody is: a caller gets voicemail, and a number we dialed
 * has nothing to leave a message for, so that call ends.
 */
export type TransferFailurePlan = 'return-to-agent' | 'voicemail' | 'end-call';

export function planTransferFailure(state: CallState): TransferFailurePlan {
  if (originIsStillTalking(state)) {
    return 'return-to-agent';
  }

  return state.direction === 'inbound' && state.callerLegUuid
    ? 'voicemail'
    : 'end-call';
}

/**
 * Whether the agent who started the pending transfer is still on the call.
 * `removeLeg` forgets the origin leg when they leave.
 */
export function originIsStillTalking(state: CallState): boolean {
  return (
    state.transferOriginLegUuid !== undefined &&
    state.agentLegUuid === state.transferOriginLegUuid
  );
}

/** Why a teammate who could not be offered a transfer was refused. */
export function transferRefusalOf(
  reason: UnavailableReason,
): CallControlRefusal {
  switch (reason) {
    case 'busy':
      return 'target-busy';
    case 'dnd':
      return 'target-dnd';
    case 'offline':
      return 'target-offline';
  }
}

/**
 * Why a teammate's leg ended without an answer, from Twilio's final status.
 * Twilio reports a rejected call as busy or as no-answer, so only `busy` is
 * read as a decline here; a decline the softphone reports itself is exact.
 */
export function transferFailureReasonOf(
  status: CallEndStatus,
): TransferFailureReason {
  switch (status) {
    case 'busy':
      return 'declined';
    case 'no-answer':
      return 'no-answer';
    default:
      return 'unavailable';
  }
}

/**
 * What a teammate is shown while a call already under way rings them: the
 * customer as the caller, exactly as for a call routed to them, on the line
 * the call is on.
 */
function offerOfCallInProgress(state: CallState): IncomingCall {
  const customer = customerNumberOf(state);

  return {
    conversationUuid: state.conversationUuid,
    from: customer,
    to: callLine(state),
    callerId: customer,
    routingType:
      state.routingType === 'OUTBOUND' ? undefined : state.routingType,
    departmentId: state.departmentId,
    departmentName: state.departmentName,
    metadata: { provider: 'twilio' },
  };
}

/**
 * What the teammate is shown while a transfer rings: who is handing it over,
 * and whether they are asking first, which makes the call not theirs yet.
 * The offer is the ring itself, answered on a grant (`ring.ts`).
 */
export function transferOfferOf(
  state: CallState,
  initiatedBy: string,
): IncomingCall {
  return {
    ...offerOfCallInProgress(state),
    transferredBy: state.transferAsksFirst
      ? { userId: initiatedBy, askFirst: true }
      : { userId: initiatedBy },
  };
}

/**
 * What a teammate being added is shown: who is adding them. The offer is
 * the ring itself, answered on a grant (`ring.ts`).
 */
export function addOfferOf(state: CallState, addedBy: string): IncomingCall {
  return {
    ...offerOfCallInProgress(state),
    addedBy: { userId: addedBy },
  };
}

/**
 * Who is on the call now, for the softphones of the agent hosting it and of
 * a teammate added to it: the other party while their leg is there, the host
 * while they talk on it, and the added party, ringing until they join.
 */
export function callPartiesOf(state: CallState): CallParty[] {
  const parties: CallParty[] = [];

  if (remoteLegOf(state)) {
    parties.push({
      role: 'customer',
      phoneNumber: customerNumberOf(state),
      status: 'on-call',
    });
  }
  if (state.agentLegUuid && state.activeAgentUserId) {
    parties.push({
      role: 'host',
      userId: state.activeAgentUserId,
      status: 'on-call',
    });
  }

  const { addition } = state;
  if (addition) {
    const status = addition.stage === 'joined' ? 'on-call' : 'ringing';
    parties.push(
      addition.party.kind === 'teammate'
        ? { role: 'added-teammate', userId: addition.party.userId, status }
        : {
            role: 'added-number',
            phoneNumber: addition.party.phoneNumber,
            status,
          },
    );
  }

  return parties;
}

/**
 * The transfer asking a teammate first, while it is under way: who asked,
 * whom, and whether the teammate still rings or talks to them.
 */
function transferAskOf(state: CallState): CallTransferAsk | undefined {
  const { pendingTransferToUserId: userId, transferInitiatedBy: askedBy } =
    state;
  if (!state.transferAsksFirst || !userId || !askedBy) {
    return undefined;
  }
  return {
    askedBy,
    userId,
    status: askedLegOf(state) ? 'on-call' : 'ringing',
  };
}

/**
 * The roster of the call as it is now, the `call_parties` a softphone is
 * sent or reads back: who is on it (`callPartiesOf`), whether they are on
 * hold, and the transfer asking a teammate first. `reason` belongs to the
 * change that is being told, never to a roster read back.
 */
export function rosterOf(
  state: CallState,
  reason?: TransferFailureReason,
): CallParties {
  const ask = transferAskOf(state);
  return {
    conversationUuid: state.conversationUuid,
    revision: state.version,
    parties: callPartiesOf(state),
    reason,
    ...(state.held ? { held: true } : {}),
    ...(ask ? { ask } : {}),
  };
}

/**
 * Who on a call is sent its roster when it changes, and may read it back:
 * the agent hosting it, a teammate added to it once they joined, and a
 * teammate a transfer asks once they answered.
 */
function mayReadRoster(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): boolean {
  if (isHost(state, leg, request)) {
    return true;
  }

  const ownsLeg =
    leg.participantType === 'agent' &&
    leg.participantId === request.userId &&
    leg.conversationUuid === state.conversationUuid;
  const isAddedAndJoined =
    state.addition?.stage === 'joined' &&
    addedTeammateOf(state) === request.userId &&
    state.addition.legUuid === request.legUuid;
  const isAskedAndTalking =
    state.pendingTransferToUserId === request.userId &&
    askedLegOf(state) === request.legUuid;

  return ownsLeg && (isAddedAndJoined || isAskedAndTalking);
}

/**
 * Who is on the call, read back by a softphone that may have missed a
 * roster: the same roster, at the same revision, that it would have been
 * sent. Anybody else is refused, as for any other control.
 */
export function readRoster(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): { ok: true; roster: CallParties } | { ok: false; refusal: 'not-on-call' } {
  return mayReadRoster(state, leg, request)
    ? { ok: true, roster: rosterOf(state) }
    : { ok: false, refusal: 'not-on-call' };
}

/** What Twilio answered for one leg a hold or resume asked about. */
export type LegHoldAnswer =
  | { legUuid: string; answer: 'held' | 'resumed' }
  /** Twilio no longer has the leg in the conference. */
  | { legUuid: string; answer: 'gone' }
  | { legUuid: string; answer: 'failed'; error: unknown };

/**
 * What a hold or resume of everybody on the call came to. `undoLegUuids`
 * are legs a hold reached although it did not reach everybody, to be taken
 * off hold again.
 */
export type HoldSettlement =
  /** Nobody was left on the call to hold or resume. */
  | { kind: 'gone' }
  | { kind: 'settled'; held: boolean; undoLegUuids: string[] }
  /** Twilio refused, and nobody was left held who was not before. */
  | { kind: 'failed'; error: unknown; undoLegUuids: string[] };

/**
 * A hold or resume of two legs can go through for one and not the other.
 * The rule that settles it: the agent is never told the call is on hold
 * while somebody on it can hear them. A hold that did not reach everybody is
 * undone for the legs it reached, and answered as no hold. A resume that
 * brought anybody back is answered as a resume, even with a leg still held:
 * the agent hears that one is missing, and holding and resuming again
 * brings them back. A leg Twilio no longer has is left out of both.
 */
export function settleHold(
  hold: boolean,
  answers: readonly LegHoldAnswer[],
): HoldSettlement {
  const present = answers.filter(({ answer }) => answer !== 'gone');
  if (present.length === 0) {
    return { kind: 'gone' };
  }

  const failure = present.find(
    (leg): leg is Extract<LegHoldAnswer, { answer: 'failed' }> =>
      leg.answer === 'failed',
  );
  const legsThatAnswered = (answer: 'held' | 'resumed') =>
    present
      .filter((leg) => leg.answer === answer)
      .map(({ legUuid }) => legUuid);

  if (hold) {
    const heldLegs = legsThatAnswered('held');
    if (heldLegs.length === present.length) {
      return { kind: 'settled', held: true, undoLegUuids: [] };
    }
    return failure
      ? { kind: 'failed', error: failure.error, undoLegUuids: heldLegs }
      : { kind: 'settled', held: false, undoLegUuids: heldLegs };
  }

  if (legsThatAnswered('resumed').length > 0) {
    return { kind: 'settled', held: false, undoLegUuids: [] };
  }
  return failure
    ? { kind: 'failed', error: failure.error, undoLegUuids: [] }
    : { kind: 'settled', held: true, undoLegUuids: [] };
}
