import type {
  CallDirection,
  OpenHoursRoutingType,
  RoutingTargetType,
} from '@repo/dto';
import type { CallParticipantType } from '@repo/events';

/*
 * Everything the controller remembers about a live call. A call is a Twilio
 * conference; each person in it is a leg (a Twilio call SID). The state lives
 * in Redis for the duration of the call and is deleted when it is finalized.
 * Every write is made from the version it read and refused if another write
 * landed in between; see `TelephonyService.updateCallState`.
 */

export interface CallParticipant {
  participantType: CallParticipantType;
  participantId: string;
}

/** Which conversation a leg belongs to and who is on it, keyed by leg id. */
export interface LegMetadata extends CallParticipant {
  conversationUuid: string;
}

/** Who the agent on a call may add to it: a teammate or an outside number. */
export type AddedParty = AddedTeammate | AddedNumber;
export interface AddedTeammate {
  kind: 'teammate';
  userId: string;
}
export interface AddedNumber {
  kind: 'number';
  phoneNumber: string;
}

/**
 * The one party the agent hosting a call has added to it, from the moment
 * the add is asked for until the party is gone. Each stage holds only what
 * is true of it: no leg before one exists, no join time before a join.
 *
 * - `dialing`: an outside number's add is taken, so that a second add at the
 *   same moment is refused; its leg is being placed.
 * - `ringing`: a teammate's ring is in `rings`, with no leg (`ring.ts`); an
 *   outside number's leg is out.
 * - `joined`: the party is on the call, beside the host and the customer.
 *
 * An added teammate is not the call's agent: once joined their leg is here
 * and not in `agentLegs`, and the host keeps `activeAgentUserId` and
 * `agentLegUuid`. The call their softphone places to answer is in
 * `agentLegs` while it is on its way, like any answer's.
 */
export type PartyAddition = Omit<AddRequest, 'party'> &
  (
    | { party: AddedTeammate; stage: 'ringing' }
    | { party: AddedNumber; stage: 'dialing' }
    | { party: AddedNumber; stage: 'ringing'; legUuid: string }
    | { party: AddedParty; stage: 'joined'; legUuid: string; joinedAt: string }
  );

/** One request to add a party, the same through every stage of it. */
export interface AddRequest {
  /**
   * Tells this add from a later one of the same party, so that what is
   * left of one that failed never settles the next.
   */
  id: string;
  party: AddedParty;
  /** The agent hosting the call, who asked for the add. */
  addedBy: string;
}

export interface CallState {
  /**
   * Grows with every write. A change decided on an older version is refused
   * and decided again on the current one.
   */
  version: number;
  conversationUuid: string;
  /** The Twilio conference friendly name; see `conversationNameFor`. */
  conversationName: string;
  conferenceSid?: string;
  direction: CallDirection;
  routingType: RoutingTargetType | 'OUTBOUND';
  /**
   * The provider's caller and callee, so which is our line swaps with the
   * direction: on an inbound call the caller dialed `to`; on an outbound one
   * the agent called from `from`, the line it was granted on, never from a
   * user id. `callLine` in `@repo/dto` has the rule.
   */
  from: string;
  to: string;
  departmentId?: string;
  departmentName?: string;
  targetUserId?: string;
  targetUserName?: string;
  /** The agent currently talking to the remote party. */
  activeAgentUserId?: string;
  callerLegUuid?: string;
  agentLegUuid?: string;
  externalLegUuid?: string;
  /** Every agent leg dialed for this call, leg id to user id. */
  agentLegs: Record<string, string>;
  /**
   * Agent legs that have not joined yet: the call a softphone placed to
   * answer, on its way into the conference.
   */
  pendingAgentLegUuids: string[];
  /**
   * The users the call is ringing, user id to when their ring runs out:
   * those an inbound call rings before anybody answers, or, on a call
   * already answered, the teammate a transfer or an add rings. A ring is the
   * controller's own: no leg exists for it, and the softphone shows the
   * offer it was sent. See `ring.ts`.
   */
  rings?: Record<string, { until: string }>;
  /**
   * The user who pressed Answer and is joining, and until when the call is
   * kept for them; whoever presses meanwhile is told who is answering.
   */
  answering?: { userId: string; until: string };
  /**
   * The users an inbound call may ring. In the order they are rung in for a
   * department that rings one member at a time, decided when the call came
   * in (`ring-order.ts` in routing).
   */
  routingQueue?: string[];
  currentQueueIndex?: number;
  ringStrategy?: OpenHoursRoutingType;
  /**
   * The first ring of an inbound call ended with nobody answering: the whole
   * ring of everybody at once, or the first member's of a ring in turn. The
   * caller waiting heard a ringing tone until then, and hears hold music
   * from then on (`waitingSoundOf`).
   */
  firstRingEnded?: boolean;
  /** Seconds each member rings before their ring is given up on. */
  ringDuration?: number;
  /**
   * The called number's own voicemail greeting, already checked to be an
   * http(s) URL. Kept here because the webhook that sends a ringing caller
   * to voicemail is not the one that looked the routing up.
   */
  voicemailGreetingUrl?: string;
  answered: boolean;
  /**
   * When somebody first answered, on this controller's clock: an agent on an
   * inbound call, the number dialed or forwarded to otherwise. Absent on a
   * call answered under a controller that did not record it.
   */
  answeredAt?: string;
  /** The caller has been sent to voicemail; nobody will pick up. */
  voicemail: boolean;
  /** The other party is on hold, by the hold button or by a pending transfer. */
  held?: boolean;
  /**
   * The agent on the call set it aside to talk on another: everybody they
   * talk to here is on hold (`held` too), and their own leg stays, muted, so
   * that the other call is not heard or recorded here. Only Resume brings
   * the call back. See `call-waiting.ts`.
   */
  hostAside?: true;
  /**
   * The teammate a transfer is for. Set for as long as it is undecided:
   * while their ring is in `rings`, and, asked first, while they talk.
   */
  pendingTransferToUserId?: string;
  transferInitiatedBy?: string;
  /** The leg of the agent handing the call over, until they leave. */
  transferOriginLegUuid?: string;
  /**
   * The pending transfer asks the teammate first: once they answer they talk
   * to the agent handing the call over, on a leg of theirs in `agentLegs`
   * that is neither pending nor `agentLegUuid` (`askedLegOf`), and the call
   * changes hands only when that agent completes it or leaves. Set and
   * cleared with `pendingTransferToUserId`.
   */
  transferAsksFirst?: boolean;
  /** The party the agent on the call added to it; see `PartyAddition`. */
  addition?: PartyAddition;
  /** A hangup was requested; remaining legs are being torn down. */
  ending: boolean;
  endingRequestedAt?: string;
  endingRequestedBy?: string;
  createdAt: string;
}

const CONFERENCE_NAME_PREFIX = 'call-';

export function conversationNameFor(conversationUuid: string): string {
  return `${CONFERENCE_NAME_PREFIX}${conversationUuid}`;
}

/** The inverse of `conversationNameFor`, for Twilio's `FriendlyName` field. */
export function parseConversationName(
  conversationName: string,
): string | undefined {
  if (!conversationName.startsWith(CONFERENCE_NAME_PREFIX)) {
    return undefined;
  }

  return conversationName.slice(CONFERENCE_NAME_PREFIX.length) || undefined;
}

/** The added party's leg, once there is one: dialed, or joined. */
export function addedLegOf(state: CallState): string | undefined {
  return state.addition && 'legUuid' in state.addition
    ? state.addition.legUuid
    : undefined;
}

/** The teammate the call is adding or has added, at any stage. */
export function addedTeammateOf(state: CallState): string | undefined {
  return state.addition?.party.kind === 'teammate'
    ? state.addition.party.userId
    : undefined;
}

/**
 * The leg the teammate a transfer is asking talks to the agent on, once they
 * have answered: theirs, joined, and not the leg of the agent on the call.
 * Undefined while they ring, and for a blind transfer.
 */
export function askedLegOf(state: CallState): string | undefined {
  const teammate = state.pendingTransferToUserId;
  if (!state.transferAsksFirst || !teammate) {
    return undefined;
  }

  return Object.keys(state.agentLegs).find(
    (legUuid) =>
      state.agentLegs[legUuid] === teammate &&
      legUuid !== state.agentLegUuid &&
      !state.pendingAgentLegUuids.includes(legUuid),
  );
}

/** Every leg id the state refers to, without duplicates or blanks. */
export function legUuidsOf(state: CallState): string[] {
  const legs = new Set([
    state.callerLegUuid,
    state.agentLegUuid,
    state.externalLegUuid,
    ...Object.keys(state.agentLegs),
    ...state.pendingAgentLegUuids,
    addedLegOf(state),
  ]);

  return [...legs].filter((legUuid): legUuid is string => Boolean(legUuid));
}

export function hasActiveLegs(state: CallState): boolean {
  return legUuidsOf(state).length > 0;
}

/**
 * How long the call was talked on, in whole seconds: from its first answer
 * to `endedAt`, hold and transfers included. A call nobody answered was not
 * talked on however long it rang or sat in voicemail, so it is 0. Undefined
 * for a call answered under a controller that did not record when.
 *
 * Not Twilio's `CallDuration`: Twilio reports a leg's end twice, once
 * without one, and the caller's leg it times includes the ring.
 */
export function talkTimeOf(
  state: CallState,
  endedAt: Date,
): number | undefined {
  if (!state.answered) {
    return 0;
  }
  if (!state.answeredAt) {
    return undefined;
  }
  const talked = endedAt.getTime() - Date.parse(state.answeredAt);
  return Math.max(0, Math.round(talked / 1000));
}

/**
 * The users this call keeps from being offered another: the agent talking on
 * it (on hold or not, and from the moment they dial out), everybody whose leg
 * joined it and has not dropped yet (the agent who handed it to a teammate,
 * until their leg is gone), everybody it is still ringing before anyone
 * answers, and the teammate a transfer or an add is ringing. Once nobody will
 * pick up (voicemail) it keeps nobody. Ending changes none of this: each
 * keeps their place until their leg drops.
 */
export function occupantsOf(state: CallState): string[] {
  if (state.voicemail) {
    return [];
  }

  const talking = state.agentLegUuid ? state.activeAgentUserId : undefined;
  const joined = Object.entries(state.agentLegs)
    .filter(([legUuid]) => !state.pendingAgentLegUuids.includes(legUuid))
    .map(([, userId]) => userId);
  // The answer ended the call's own rings. A teammate a transfer or an add
  // rings on an answered call is kept as its target below, whether or not
  // their call to answer is on its way.
  const ringing = state.answered
    ? []
    : [
        ...Object.keys(state.rings ?? {}),
        ...state.pendingAgentLegUuids.map(
          (legUuid) => state.agentLegs[legUuid],
        ),
      ];
  const users = new Set(
    [
      talking,
      ...joined,
      ...ringing,
      state.pendingTransferToUserId,
      addedTeammateOf(state),
    ].filter((userId): userId is string => Boolean(userId)),
  );

  return [...users];
}

/**
 * The users talking on the call: once it is answered, everybody whose leg
 * joined it and has not left, the agent who placed it, a teammate an ask
 * brought on and one who was added. Nobody talks on a call before it is
 * answered: not a user whose call to answer has not joined, not one who was
 * only rung, and not the agent whose placed call is still ringing out.
 */
export function talkersOf(state: CallState): string[] {
  if (!state.answered) {
    return [];
  }

  const joined = Object.entries(state.agentLegs)
    .filter(([legUuid]) => !state.pendingAgentLegUuids.includes(legUuid))
    .map(([, userId]) => userId);
  const { addition } = state;
  const added =
    addition?.stage === 'joined' && addition.party.kind === 'teammate'
      ? [addition.party.userId]
      : [];

  return [...new Set([...joined, ...added])];
}

/**
 * Who a change to the call took off it after talking on it: the users whose
 * last call has just ended. `after` is null when the change ended the call.
 */
export function usersWhoStoppedTalking(
  before: CallState,
  after: CallState | null,
): string[] {
  const stillTalking = new Set(after ? talkersOf(after) : []);
  return talkersOf(before).filter((userId) => !stillTalking.has(userId));
}

/**
 * Who a change to the call let go: everybody it occupied, or had a leg on,
 * before the change and no longer occupies after it. `after` is null when the
 * change ended the call.
 */
export function usersLetGo(
  before: CallState,
  after: CallState | null,
): string[] {
  const stillOccupied = new Set(after ? occupantsOf(after) : []);
  const legsAfter = after?.agentLegs ?? {};
  const candidates = new Set([
    ...occupantsOf(before),
    ...Object.entries(before.agentLegs)
      .filter(([legUuid]) => !(legUuid in legsAfter))
      .map(([, userId]) => userId),
  ]);

  return [...candidates].filter((userId) => !stillOccupied.has(userId));
}

/** Forget a leg that has left the call. Mutates `state`; callers save it. */
export function removeLeg(state: CallState, legUuid: string): void {
  delete state.agentLegs[legUuid];
  state.pendingAgentLegUuids = state.pendingAgentLegUuids.filter(
    (pending) => pending !== legUuid,
  );

  if (state.callerLegUuid === legUuid) state.callerLegUuid = undefined;
  if (state.agentLegUuid === legUuid) state.agentLegUuid = undefined;
  if (state.externalLegUuid === legUuid) state.externalLegUuid = undefined;
  if (state.transferOriginLegUuid === legUuid) {
    state.transferOriginLegUuid = undefined;
  }
  if (addedLegOf(state) === legUuid) state.addition = undefined;
}

/** Find who a leg belongs to from the state alone. */
export function participantOfLeg(
  state: CallState,
  legUuid: string,
): CallParticipant | null {
  if (state.callerLegUuid === legUuid) {
    return { participantType: 'caller', participantId: state.from };
  }

  if (state.externalLegUuid === legUuid) {
    return { participantType: 'external', participantId: state.to };
  }

  if (state.addition && addedLegOf(state) === legUuid) {
    const { party } = state.addition;
    return party.kind === 'teammate'
      ? { participantType: 'agent', participantId: party.userId }
      : { participantType: 'external', participantId: party.phoneNumber };
  }

  const agentUserId = state.agentLegs[legUuid];
  return agentUserId
    ? { participantType: 'agent', participantId: agentUserId }
    : null;
}
