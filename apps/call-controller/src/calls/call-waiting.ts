import type { AnswerOfferRefusal, CallControlRefusal } from '@repo/dto';
import {
  type CallControlRequest,
  holdableLegsOf,
  isHost,
} from './call-control.js';
import { type CallState, type LegMetadata, occupantsOf } from './call-state.js';

/*
 * The rules of a second call: who may be rung while on a call, and what an
 * answer or a resume sets aside. An agent has two calls at most, both in one
 * window: the one they talk on, and one set aside (`CallState.hostAside`),
 * whose other parties are on hold while the agent's own leg stays on it,
 * muted. Pure: the flow reads the calls, decides here, then asks Twilio.
 */

/**
 * Whether the user could set this call aside to take another: they are the
 * agent talking on it, it is connected, and nothing on it is under way that
 * a hold would break (a transfer or an ask, or a party being added). A call
 * already set aside qualifies, so that a call can ring behind it.
 */
export function maySetAside(state: CallState, userId: string): boolean {
  const addition = state.addition?.stage;
  return (
    state.activeAgentUserId === userId &&
    Boolean(state.agentLegUuid) &&
    state.answered &&
    !state.ending &&
    !state.voicemail &&
    !state.pendingTransferToUserId &&
    !state.transferOriginLegUuid &&
    (addition === undefined || addition === 'joined') &&
    holdableLegsOf(state).length > 0
  );
}

/**
 * For each of these users who is on exactly one call besides `forCall`, and
 * could set it aside, that call: `forCall` may ring them as a second call
 * behind it. A user on two calls, or on one they cannot set aside, is left
 * out, as is everybody on no call (they are rung the ordinary way).
 */
export function waitingBehindFor(
  userIds: readonly string[],
  liveCalls: readonly CallState[],
  forCall: string,
): Map<string, string> {
  const waitingBehind = new Map<string, string>();
  for (const userId of new Set(userIds)) {
    const occupying = liveCalls.filter(
      (call) =>
        call.conversationUuid !== forCall && occupantsOf(call).includes(userId),
    );
    const [only] = occupying;
    if (occupying.length === 1 && only && maySetAside(only, userId)) {
      waitingBehind.set(userId, only.conversationUuid);
    }
  }
  return waitingBehind;
}

/**
 * The calls besides `except` that the user is on: talking on as its agent,
 * or joined as a teammate. A call only ringing them, and one ending, are
 * not calls they are on.
 */
export function callsUserIsOn(
  userId: string,
  liveCalls: readonly CallState[],
  except: string,
): CallState[] {
  return liveCalls.filter((call) => {
    if (call.conversationUuid === except || call.ending || call.voicemail) {
      return false;
    }
    const talking =
      call.activeAgentUserId === userId && Boolean(call.agentLegUuid);
    const joinedLeg = Object.entries(call.agentLegs).some(
      ([legUuid, legUser]) =>
        legUser === userId && !call.pendingAgentLegUuids.includes(legUuid),
    );
    const joinedAsAdded =
      call.addition?.stage === 'joined' &&
      call.addition.party.kind === 'teammate' &&
      call.addition.party.userId === userId;
    return talking || joinedLeg || joinedAsAdded;
  });
}

/**
 * What answering a call takes, given the calls the user is on. On none, a
 * plain answer. On one, it is set aside first, which the window that
 * carries it must ask for by naming the user's own leg on it (`setAsideLeg`),
 * so that both calls are always in one window; `already` when it is set
 * aside and only waits. On two, nothing more is taken.
 */
export type SetAsidePlan =
  | { kind: 'alone' }
  | { kind: 'set-aside'; call: CallState; already: boolean }
  | { kind: 'refuse'; reason: Extract<AnswerOfferRefusal, CallControlRefusal> };

export function planAnswerBeside(
  userId: string,
  callsOn: readonly CallState[],
  setAsideLeg: string | undefined,
): SetAsidePlan {
  const [only] = callsOn;
  if (!only) {
    return { kind: 'alone' };
  }
  if (callsOn.length > 1) {
    return { kind: 'refuse', reason: 'two-calls' };
  }
  if (!maySetAside(only, userId)) {
    return { kind: 'refuse', reason: 'cannot-hold' };
  }
  if (setAsideLeg !== only.agentLegUuid) {
    return { kind: 'refuse', reason: 'on-call-elsewhere' };
  }
  return { kind: 'set-aside', call: only, already: only.hostAside === true };
}

/**
 * What resuming a call set aside takes, given the other calls the user is
 * on. The request comes through the user's own leg on the call resumed, so
 * a call already set aside beside it needs no naming and stays as it is;
 * the one they talk on is set aside first, as for an answer: Resume is the
 * swap.
 */
export function planResume(
  userId: string,
  callsOn: readonly CallState[],
  setAsideLeg: string | undefined,
): SetAsidePlan {
  const [only] = callsOn;
  if (only && callsOn.length === 1 && only.hostAside) {
    return { kind: 'alone' };
  }
  return planAnswerBeside(userId, callsOn, setAsideLeg);
}

/**
 * Why a resume is refused: only the agent talking on the call, through the
 * leg they talk on, brings it back, and only a call they set aside.
 */
export function refuseResume(
  state: CallState,
  leg: LegMetadata,
  request: CallControlRequest,
): CallControlRefusal | null {
  if (!isHost(state, leg, request)) {
    return 'not-on-call';
  }
  if (!state.answered || state.ending || state.voicemail) {
    return 'not-connected';
  }
  return state.hostAside ? null : 'not-set-aside';
}

/**
 * Record that the agent set the call aside, or brought it back, once Twilio
 * has. Set aside only while the rule still lets them, since a transfer or an
 * add may have been taken meanwhile; brought back only by the agent still
 * talking on it. Resolves to whether it changed the call. Mutates `draft`;
 * callers save it.
 */
export function markAside(
  draft: CallState,
  userId: string,
  aside: boolean,
): boolean {
  if (aside) {
    if (!maySetAside(draft, userId)) {
      return false;
    }
    draft.hostAside = true;
    return true;
  }
  if (draft.ending || draft.activeAgentUserId !== userId) {
    return false;
  }
  draft.hostAside = undefined;
  return true;
}
