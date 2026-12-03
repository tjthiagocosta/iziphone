import { ANSWER_GRANT } from '@repo/events';
import { z } from 'zod';
import type { VoicemailReason } from '../routing/index.js';
import type { CallState } from './call-state.js';

/*
 * An inbound call's ring. Nobody places a call to a softphone to ring it:
 * the call's state names the users it is ringing and when each ring runs
 * out, the offer the softphone shows is sent over the socket, and the one
 * who presses Answer joins the call by placing a call of their own, on a
 * grant. Who is ringing, who answers, when a ring is over and what follows
 * are therefore decided here, from the call's state alone.
 *
 * Everything in this file is a decision: the functions that take a `draft`
 * change it to match what they decided and nothing else. Recording the
 * state, the timer that brings a deadline round, the grant's store and the
 * softphones are the call flow's.
 */

/** How long a member rings when the line does not say. */
export const DEFAULT_RING_SECONDS = 30;

/**
 * How long a pressed Answer keeps the call for the user who pressed it,
 * while their softphone places its call and joins. Several times what a join
 * takes, so that a slow one is not overtaken; short enough that a softphone
 * that never makes it (no microphone, no network) gives the call back to the
 * others while it still rings.
 */
export const ANSWER_HOLD_MS = 6000;

/** Record that the call rings these users from `now` for `ringSeconds`. */
export function recordRings(
  draft: CallState,
  userIds: readonly string[],
  ringSeconds: number,
  now: Date,
): void {
  const until = new Date(now.getTime() + ringSeconds * 1000).toISOString();
  const rings = { ...draft.rings };
  for (const userId of userIds) {
    rings[userId] = { until };
  }
  draft.rings = rings;
}

/** Whether the call can still be rung and answered at all. */
export function isRingable(state: CallState): boolean {
  return !state.ending && !state.answered && !state.voicemail;
}

/** The users the call is ringing. */
export function ringingUsersOf(state: CallState): string[] {
  return Object.keys(state.rings ?? {});
}

/** Milliseconds from `now` until the user's ring runs out; undefined without one. */
export function ringTimeLeft(
  state: CallState,
  userId: string,
  now: Date,
): number | undefined {
  const ring = state.rings?.[userId];
  return ring ? Date.parse(ring.until) - now.getTime() : undefined;
}

export type AnswerDecision =
  /** The call is kept for this user until `until`; they get a grant. */
  | { outcome: 'granted'; until: string }
  /**
   * Somebody pressed first and is joining. `answeringUserId` is the asking
   * user themselves when they pressed in another window.
   */
  | { outcome: 'being-answered'; answeringUserId: string }
  /** The call is not ringing this user: answered, timed out, over. */
  | { outcome: 'gone' };

/**
 * A user the call is ringing pressed Answer. The first to press keeps the
 * call for `ANSWER_HOLD_MS`; whoever presses meanwhile is told who is
 * answering. Their ring is kept going for as long as the call is kept for
 * them, so that a ring running out never cuts off an answer under way.
 *
 * Keeping the call is a courtesy between softphones, not the rule that
 * decides who has it: that is the first leg to join, as it always was.
 */
export function decideAnswer(
  draft: CallState,
  userId: string,
  now: Date,
): AnswerDecision {
  const ring = draft.rings?.[userId];
  if (!isRingable(draft) || !ring) {
    return { outcome: 'gone' };
  }

  const { answering } = draft;
  if (answering && now.getTime() < Date.parse(answering.until)) {
    return { outcome: 'being-answered', answeringUserId: answering.userId };
  }

  const until = new Date(now.getTime() + ANSWER_HOLD_MS).toISOString();
  draft.answering = { userId, until };
  if (Date.parse(ring.until) < Date.parse(until)) {
    draft.rings = { ...draft.rings, [userId]: { until } };
  }
  return { outcome: 'granted', until };
}

/** The users whose ring has run out by `now`. */
export function ringsDue(state: CallState, now: Date): string[] {
  return Object.entries(state.rings ?? {})
    .filter(([, ring]) => Date.parse(ring.until) <= now.getTime())
    .map(([userId]) => userId);
}

/**
 * These users' rings are over, however that came about: the ring is
 * forgotten, the call is no longer kept for one of them who was answering,
 * and a call their softphone placed to answer and that has not joined is
 * forgotten with it. Resolves to those legs, which are the caller's to hang
 * up: nothing reports the end of a leg that never joined.
 */
export function endRings(
  draft: CallState,
  userIds: readonly string[],
): { hangUpLegUuids: string[] } {
  const ended = new Set(userIds.filter((userId) => draft.rings?.[userId]));
  if (ended.size === 0) {
    return { hangUpLegUuids: [] };
  }

  const rings = { ...draft.rings };
  for (const userId of ended) {
    delete rings[userId];
  }
  draft.rings = Object.keys(rings).length > 0 ? rings : undefined;

  if (draft.answering && ended.has(draft.answering.userId)) {
    draft.answering = undefined;
  }

  const hangUpLegUuids = draft.pendingAgentLegUuids.filter((legUuid) => {
    const userId = draft.agentLegs[legUuid];
    return userId !== undefined && ended.has(userId);
  });
  for (const legUuid of hangUpLegUuids) {
    delete draft.agentLegs[legUuid];
  }
  draft.pendingAgentLegUuids = draft.pendingAgentLegUuids.filter(
    (legUuid) => !hangUpLegUuids.includes(legUuid),
  );

  return { hangUpLegUuids };
}

/** What becomes of a call some of whose rings just ended. */
export type AfterRings =
  /** Somebody is still ringing, or the call needs nobody rung any more. */
  | { next: 'none' }
  /** A ring one at a time moves on to whoever is next in the order. */
  | { next: 'ring-next' }
  /** Nobody is left to answer. */
  | { next: 'voicemail'; reason: VoicemailReason };

/**
 * Decide what follows the end of a ring, once `endRings` has taken it out.
 * A ring one at a time has its place in the order moved on here, in the
 * write that ended the ring, so that two ends never ring the same member.
 */
export function afterRingsEnded(draft: CallState): AfterRings {
  if (!isRingable(draft) || ringingUsersOf(draft).length > 0) {
    return { next: 'none' };
  }

  if (draft.ringStrategy === 'FIXED_ORDER') {
    draft.currentQueueIndex = (draft.currentQueueIndex ?? 0) + 1;
    return { next: 'ring-next' };
  }
  return { next: 'voicemail', reason: 'routing-timeout' };
}

/**
 * The users a change stopped ringing: those with a ring before it and none
 * after. `after` is null when the change ended the call. Their softphones
 * are told, so that the card goes when the ring does.
 */
export function ringsWithdrawn(
  before: CallState,
  after: CallState | null,
): string[] {
  const stillRinging = new Set(after ? ringingUsersOf(after) : []);
  return ringingUsersOf(before).filter((userId) => !stillRinging.has(userId));
}

// The answer grant -----------------------------------------------------------

/*
 * The softphone of the user who pressed Answer places a call carrying a
 * grant, and Twilio's webhook brings it back. Which call is answered and by
 * whom are read from the grant, which only that user could have obtained;
 * the call's own parameters are the browser's to set and prove nothing.
 */

export interface AnswerGrant {
  conversationUuid: string;
  userId: string;
  createdAt: string;
}

/** Why a softphone's call to answer was turned away; the agent hears it. */
export type AnswerRefusal =
  | 'no-grant'
  | 'grant-expired'
  | 'wrong-caller'
  /** The call stopped ringing this user while their softphone was calling. */
  | 'no-longer-ringing';

const ANSWER_REFUSAL_MESSAGES: Record<AnswerRefusal, string> = {
  'no-grant':
    'The call was not answered. Please answer it again from the softphone.',
  'grant-expired':
    'The call was not answered. Answering took too long. Please try again.',
  'wrong-caller':
    'The call was not answered. It did not come from the softphone that answered it.',
  'no-longer-ringing': 'That call is no longer ringing.',
};

export function answerRefusalMessage(reason: AnswerRefusal): string {
  return ANSWER_REFUSAL_MESSAGES[reason];
}

export type AnswerAdmission =
  | { action: 'refuse'; reason: AnswerRefusal }
  | { action: 'join'; grant: AnswerGrant };

const CLIENT_SCHEME = 'client:';

/**
 * Whether the call Twilio is asking about answers the call its grant names.
 * `grant` is what was kept for the token the call carries, taken back in the
 * same step so that a grant serves one call; null covers a token never
 * issued, used already, or expired. The age check repeats what the store's
 * TTL does, so that the rule holds on its own. As for an outbound call,
 * `from` proves nothing when it matches and is refused when it does not.
 */
export function admitAnswer(
  grant: AnswerGrant | null,
  from: string | undefined,
  now: Date,
): AnswerAdmission {
  if (!grant) {
    return { action: 'refuse', reason: 'no-grant' };
  }
  const expiresAt =
    Date.parse(grant.createdAt) + ANSWER_GRANT.TTL_SECONDS * 1000;
  if (!(now.getTime() < expiresAt)) {
    return { action: 'refuse', reason: 'grant-expired' };
  }
  if (from !== `${CLIENT_SCHEME}${grant.userId}`) {
    return { action: 'refuse', reason: 'wrong-caller' };
  }
  return { action: 'join', grant };
}

const StoredAnswerGrantSchema = z.object({
  conversationUuid: z.string().min(1),
  userId: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
});

/** A grant as it comes back from the store, or null when it is not one. */
export function parseStoredAnswerGrant(value: unknown): AnswerGrant | null {
  const parsed = StoredAnswerGrantSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The softphone's own call arrived with a good grant: it is recorded as a
 * leg of the user's that has not joined yet, if the call still rings them.
 * Their ring stays until the leg joins, so that the ring's deadline still
 * governs a leg that never does. Resolves to whether the leg was taken.
 */
export function admitAnswerLeg(
  draft: CallState,
  userId: string,
  legUuid: string,
): boolean {
  if (!isRingable(draft) || !draft.rings?.[userId]) {
    return false;
  }

  draft.agentLegs[legUuid] = userId;
  if (!draft.pendingAgentLegUuids.includes(legUuid)) {
    draft.pendingAgentLegUuids.push(legUuid);
  }
  return true;
}

/**
 * Somebody answered: the call rings nobody and is kept for nobody, and the
 * calls other softphones placed to answer it lost. Resolves to those legs,
 * forgotten here because nothing reports the end of a leg that never
 * joined, and the caller's to hang up.
 */
export function settleRingsOnAnswer(
  draft: CallState,
  answeredLegUuid: string,
): { losingLegUuids: string[] } {
  draft.rings = undefined;
  draft.answering = undefined;

  const losingLegUuids = Object.keys(draft.agentLegs).filter(
    (legUuid) => legUuid !== answeredLegUuid,
  );
  for (const legUuid of losingLegUuids) {
    delete draft.agentLegs[legUuid];
  }
  draft.pendingAgentLegUuids = draft.pendingAgentLegUuids.filter(
    (legUuid) => !losingLegUuids.includes(legUuid),
  );
  return { losingLegUuids };
}
