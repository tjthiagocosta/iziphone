/*
 * Who is on a call that has, or had, a third person, or whose host is asking
 * a teammate before handing it over. The controller says it in a roster
 * (`call_parties`), the whole list every time, and only for a call an added
 * party is or was on, or that a transfer asked first about: an ordinary
 * two-party call is sent none, though its host may read one back. The
 * softphone shows what the latest roster for the call on screen says; its
 * own request to add somebody only covers the moment before the first
 * roster about it arrives, and never makes anybody joined.
 *
 * Everything here decides; the session keeps the roster with its call, and
 * the call bar only draws what these rules return.
 */

import type {
  AddCallParty,
  CallParties,
  CallParty,
  CallPartyStatus,
  IncomingCall,
  Teammate,
  TransferFailureReason,
} from '@repo/dto';
import { formatPhoneNumber } from '../phone-number';

/**
 * Who the user is on the call: the agent in charge of it, the one they
 * added, or the teammate a transfer is asking first, who talks to the agent
 * while the customer waits and has the call only once it is handed over.
 */
export type CallRole = 'host' | 'added-teammate' | 'asked-teammate';

/** The person the host added: a teammate or an outside number, ringing or on the call. */
export type AddedParty = Extract<
  CallParty,
  { role: 'added-teammate' | 'added-number' }
>;

/** Whom the host asks the controller to add. */
export type AddTarget =
  | { kind: 'teammate'; userId: string; name: string }
  /** `phoneNumber` is E.164; `name` is how the bar shows it until a roster names it. */
  | { kind: 'number'; phoneNumber: string; name: string };

/** An add this softphone asked for and no roster has answered yet. */
export interface AddProgress {
  target: AddTarget;
  /**
   * Being asked of the controller, or ringing as far as this softphone
   * knows: confirmed, or asked without an answer, since it may be ringing
   * all the same. Either way it can be called off once it reads as ringing.
   */
  status: 'requesting' | 'ringing';
}

/** Something that happened to the people on the call, said in the bar. */
export interface RosterNotice {
  /**
   * Why an add ended without the party joining, that a party left, or that
   * the agent who asked the user first handed them the call (`party` is
   * that agent then, as the host they were).
   */
  kind: Exclude<TransferFailureReason, 'cancelled'> | 'left' | 'handed-over';
  party: CallParty;
}

/**
 * The roster to show for the call on screen, or null when this one changes
 * nothing: it is about another call (or the call is not known yet), or it is
 * not newer than the one shown. `callConversationUuid` is the call on
 * screen's conversation, as the controller names it.
 */
export function newerRoster(
  shown: CallParties | null,
  incoming: CallParties,
  callConversationUuid: string | null,
): CallParties | null {
  if (
    callConversationUuid === null ||
    incoming.conversationUuid !== callConversationUuid
  ) {
    return null;
  }
  if (
    shown !== null &&
    shown.conversationUuid === incoming.conversationUuid &&
    incoming.revision <= shown.revision
  ) {
    return null;
  }
  return incoming;
}

export function addedPartyOf(roster: CallParties | null): AddedParty | null {
  return roster?.parties.find(isAddedParty) ?? null;
}

function isAddedParty(party: CallParty): party is AddedParty {
  return party.role === 'added-teammate' || party.role === 'added-number';
}

/**
 * The roster shown, less its added party, for when the controller says
 * nobody is added and the roster that took them off was missed. It keeps
 * its call and revision, so any newer roster still replaces it.
 */
export function withoutAddedParty(
  roster: CallParties | null,
): CallParties | null {
  if (roster === null) return null;
  return {
    ...roster,
    parties: roster.parties.filter((party) => !isAddedParty(party)),
  };
}

/**
 * Whether a newer roster says what became of the add this softphone asked
 * for, so its own record of the add has nothing left to say. It does when
 * it lists an added party, says why an add ended, or no longer has a party
 * the add had rung or joined. A roster with none of that, such as a host's
 * read-back while the request is still out, is about the call before the
 * add and leaves it alone.
 */
export function rosterAnswersAdd({
  before,
  after,
  asked,
}: {
  before: CallParties | null;
  after: CallParties;
  asked: AddProgress | null;
}): boolean {
  if (asked === null) return false;
  return (
    addedPartyOf(after) !== null ||
    after.reason !== undefined ||
    addedPartyOf(before) !== null ||
    asked.status === 'ringing'
  );
}

/**
 * The roster shown, less what it said about an ask, for when the user starts
 * a transfer: no transfer was going on, so any ask it names is one that
 * ended with the roster saying so missed, and must not stand for the new
 * one. It keeps its call and revision, so any newer roster still replaces
 * it.
 */
export function withoutAsk(roster: CallParties | null): CallParties | null {
  if (roster?.ask === undefined) return roster;
  const { ask: _ended, ...rest } = roster;
  return rest;
}

function customerOf(roster: CallParties | null): CallParty | null {
  return roster?.parties.find((party) => party.role === 'customer') ?? null;
}

/** The party an add asked for, as a roster would list them while they ring. */
export function partyOfTarget(target: AddTarget): AddedParty {
  return target.kind === 'teammate'
    ? { role: 'added-teammate', userId: target.userId, status: 'ringing' }
    : {
        role: 'added-number',
        phoneNumber: target.phoneNumber,
        status: 'ringing',
      };
}

/** The body of the request that adds `target`. */
export function addRequestOf(target: AddTarget): AddCallParty {
  return target.kind === 'teammate'
    ? { userId: target.userId }
    : { phoneNumber: target.phoneNumber };
}

/**
 * What a newer roster tells the user, against the one shown before it.
 * `asked` is the add this softphone is waiting on, which names the party
 * when no earlier roster did. `removalAsked` is true once the user asked to
 * take the added party off: they need no telling that it worked.
 */
export function rosterNoticeOf({
  before,
  after,
  asked,
  removalAsked,
}: {
  before: CallParties | null;
  after: CallParties;
  asked: AddTarget | null;
  removalAsked: boolean;
}): RosterNotice | null {
  const addedBefore = addedPartyOf(before);
  const addedAfter = addedPartyOf(after);

  if (after.reason !== undefined) {
    // Only the host cancels an add; they know.
    if (after.reason === 'cancelled' || addedAfter !== null) return null;
    const party = addedBefore ?? (asked && partyOfTarget(asked));
    return party ? { kind: after.reason, party } : null;
  }

  if (addedBefore?.status === 'on-call' && addedAfter === null) {
    return removalAsked ? null : { kind: 'left', party: addedBefore };
  }

  const customerBefore = customerOf(before);
  if (customerBefore !== null && customerOf(after) === null) {
    return { kind: 'left', party: customerBefore };
  }
  return null;
}

/**
 * Who the user is on the call on screen. A roster that names them says, and
 * one whose ask is about them makes them the teammate being asked; before
 * either, the offer says: one that added them makes them the added
 * teammate, one that asked them first the asked teammate, and anybody else
 * is the host of their call.
 */
export function roleOnCall({
  roster,
  offer,
  userId,
}: {
  roster: CallParties | null;
  offer: IncomingCall | null;
  userId: string | undefined;
}): CallRole {
  const self = roster?.parties.find(
    (party) => 'userId' in party && party.userId === userId,
  );
  if (self?.role === 'host' || self?.role === 'added-teammate') {
    return self.role;
  }
  if (roster?.ask !== undefined && roster.ask.userId === userId) {
    return 'asked-teammate';
  }
  if (offer?.addedBy) {
    return 'added-teammate';
  }
  return offer?.transferredBy?.askFirst ? 'asked-teammate' : 'host';
}

/** The transfer this user started, as the rules about an ask need it. */
export interface OwnTransfer {
  targetUserId: string;
  targetName: string;
  askFirst: boolean;
}

/**
 * Where an ask this user started stands: the teammate still ringing, or on
 * the line with the user, which only a roster whose ask names them as
 * `on-call` says. Null for a blind transfer, or none.
 */
export function askStageOf(
  transfer: OwnTransfer | null,
  roster: CallParties | null,
): CallPartyStatus | null {
  if (!transfer?.askFirst) return null;
  const ask = roster?.ask;
  return ask?.userId === transfer.targetUserId && ask.status === 'on-call'
    ? 'on-call'
    : 'ringing';
}

/**
 * What a newer roster for the call says about an ask this user started:
 * `seen` when its ask is this one, and `settled` when it has no ask after
 * one with it was seen (`askSeen`). That is the ask ending without the
 * outcome that said so having arrived: a handover sends the agent who
 * asked no roster, so it is an ask called off, or one the teammate left. A
 * roster with no ask before any with it says nothing, since it can be a
 * read asked for before the ask began.
 */
export function askNewsOf({
  transfer,
  askSeen,
  roster,
}: {
  transfer: OwnTransfer;
  askSeen: boolean;
  roster: CallParties;
}): 'seen' | 'settled' | null {
  if (!transfer.askFirst) return null;
  if (roster.ask?.userId === transfer.targetUserId) return 'seen';
  return askSeen && roster.ask === undefined ? 'settled' : null;
}

/** A newer roster for the call on screen, against the one shown before it. */
export interface RosterChange {
  before: CallParties | null;
  after: CallParties;
  /** The offer the call rang in with; null for a call this user placed. */
  offer: IncomingCall | null;
  userId: string | undefined;
}

/**
 * Whether a newer roster makes the user the call's host: it names them
 * host, and they were not before it. That is how the teammate of an ask
 * learns the call was handed to them.
 */
export function makesHost({
  before,
  after,
  offer,
  userId,
}: RosterChange): boolean {
  return (
    roleOnCall({ roster: before, offer, userId }) !== 'host' &&
    roleOnCall({ roster: after, offer, userId }) === 'host'
  );
}

/**
 * The notice for a roster that hands the user the call an ask offered them,
 * naming the agent who asked: from the ask they talked about, or, when that
 * agent left while the user still rang and no roster named the ask since,
 * from the offer. Null for any other roster.
 */
export function handoverNoticeOf(change: RosterChange): RosterNotice | null {
  const { before, offer, userId } = change;
  if (
    roleOnCall({ roster: before, offer, userId }) !== 'asked-teammate' ||
    !makesHost(change)
  ) {
    return null;
  }
  const askedBy = before?.ask?.askedBy ?? offer?.transferredBy?.userId;
  return askedBy === undefined
    ? null
    : {
        kind: 'handed-over',
        party: { role: 'host', userId: askedBy, status: 'on-call' },
      };
}

/**
 * Whether the call is on hold for the user once a roster is shown. Its
 * `held` is taken as the truth in three cases: when it makes the user the
 * host, who had no hold of their own until then; when it settles an ask
 * whose outcome was missed; and when it names the user the added teammate,
 * who has no hold button and is held only by the host. Otherwise the
 * softphone's own hold stands, so a roster that crossed the user's own hold
 * or resume on its way never undoes it.
 */
export function holdAfterRoster({
  isOnHold,
  roster,
  makesUserHost,
  settlesAsk,
  isAddedTeammate,
}: {
  isOnHold: boolean;
  roster: CallParties;
  makesUserHost: boolean;
  settlesAsk: boolean;
  isAddedTeammate: boolean;
}): boolean {
  return makesUserHost || settlesAsk || isAddedTeammate
    ? roster.held === true
    : isOnHold;
}

/**
 * Whom the user talks to while the customer waits on hold for an ask: the
 * teammate they asked, once a roster says that teammate is on the line, or,
 * for the teammate being asked, the agent asking them ("A teammate" when
 * the directory does not have them). Null when no ask has two agents
 * talking.
 */
export function talkingToOnHold({
  role,
  transfer,
  roster,
  offer,
  teammates,
}: {
  role: CallRole;
  transfer: OwnTransfer | null;
  roster: CallParties | null;
  offer: IncomingCall | null;
  teammates: readonly Teammate[];
}): string | null {
  if (role === 'asked-teammate') {
    const askedBy = roster?.ask?.askedBy ?? offer?.transferredBy?.userId;
    if (askedBy === undefined) return null;
    return (
      teammates.find((teammate) => teammate.id === askedBy)?.name ??
      'A teammate'
    );
  }
  return transfer !== null && askStageOf(transfer, roster) === 'on-call'
    ? transfer.targetName
    : null;
}

/**
 * The people on the call on screen, as its list shows them, or null for an
 * ordinary call. The roster when there is one; before it, an added teammate
 * still knows from their offer who added them to which customer's call.
 */
export function peopleOnCall({
  roster,
  offer,
  userId,
}: {
  roster: CallParties | null;
  offer: IncomingCall | null;
  userId: string | undefined;
}): readonly CallParty[] | null {
  if (roster !== null) {
    return roster.parties;
  }
  if (!offer?.addedBy || userId === undefined) {
    return null;
  }
  return [
    { role: 'customer', phoneNumber: offer.from, status: 'on-call' },
    { role: 'host', userId: offer.addedBy.userId, status: 'on-call' },
    { role: 'added-teammate', userId, status: 'on-call' },
  ];
}

/**
 * Whether the bar offers the list of people: while somebody is added,
 * ringing or on the call, and once the customer has left. A roster that
 * only says an add did not go through leaves an ordinary call.
 */
export function showsPeople(people: readonly CallParty[] | null): boolean {
  if (people === null) return false;
  return (
    people.some(isAddedParty) ||
    !people.some((party) => party.role === 'customer')
  );
}

/**
 * Who the call is with, as the bar names them: everybody on it but the
 * user, the customer first. Somebody still ringing is not on it yet.
 */
export function callWith(
  people: readonly CallParty[],
  userId: string | undefined,
): CallParty[] {
  return people.filter(
    (party) =>
      party.status === 'on-call' &&
      !('userId' in party && party.userId === userId),
  );
}

/**
 * The party being added and still ringing: from the roster once one says
 * so, and from this softphone's request until then.
 */
export function partyBeingAdded(
  roster: CallParties | null,
  asked: AddProgress | null,
): AddedParty | null {
  const added = addedPartyOf(roster);
  if (added) {
    return added.status === 'ringing' ? added : null;
  }
  return asked && partyOfTarget(asked.target);
}

/**
 * The outside number added to the call, on it or ringing, as the people on
 * it, the add being asked for or the notice about it say; the bar looks its
 * contact up. The notice keeps the number once the roster has dropped it,
 * so "declined" and "left" still name the contact.
 */
export function addedNumberOf(
  people: readonly CallParty[] | null,
  beingAdded: AddedParty | null,
  notice: RosterNotice | null,
): string | null {
  for (const party of [
    ...(people ?? []),
    ...(beingAdded ? [beingAdded] : []),
    ...(notice ? [notice.party] : []),
  ]) {
    if (party.role === 'added-number') return party.phoneNumber;
  }
  return null;
}

/** What the controls of the call bar may do now. The controller still decides. */
export interface CallControls {
  canHold: boolean;
  canTransfer: boolean;
  canAdd: boolean;
  /** Take the added party off: call off a ring, or remove one on the call. */
  canRemoveParty: boolean;
  /** Call off the transfer this user started, ringing or talking. */
  canCancelTransfer: boolean;
  /**
   * Complete takes Transfer's place: an ask this user started has its
   * teammate on the line. It stays there, if it cannot be pressed, while a
   * complete or a cancel is out.
   */
  offersComplete: boolean;
  /** Hand the call to the teammate an ask has on the line. */
  canCompleteTransfer: boolean;
}

export interface CallControlState {
  isConnected: boolean;
  isOnHold: boolean;
  isHoldPending: boolean;
  isTransferring: boolean;
  /**
   * The controller confirmed the transfer on screen, or may have, and
   * nothing about it is being asked of it now. Before it confirms, it may
   * not have a transfer to call off yet.
   */
  isTransferOpen: boolean;
  /** Where an ask this user started stands (`askStageOf`). */
  askStage: CallPartyStatus | null;
  roster: CallParties | null;
  addition: AddProgress | null;
  isRemovingParty: boolean;
}

/**
 * The host's controls, mirroring what the controller refuses: nothing while
 * a transfer or a hold is being asked, an ask included, which can only be
 * called off or, once its teammate is on the line, completed; no hold while
 * an add rings, since
 * the controller cannot hold somebody who is not there yet; no transfer
 * while anybody is added; one person added at a time, and nobody added to a
 * call on hold.
 */
export function callControls(state: CallControlState): CallControls {
  const added = addedPartyOf(state.roster);
  const isAdding = state.addition !== null || added?.status === 'ringing';
  const isFree =
    state.isConnected && !state.isTransferring && !state.isHoldPending;
  const offersComplete = state.askStage === 'on-call';

  return {
    canHold: isFree && !isAdding,
    canTransfer: isFree && !isAdding && added === null,
    canAdd:
      isFree &&
      !state.isOnHold &&
      state.addition === null &&
      added === null &&
      !state.isRemovingParty,
    canRemoveParty:
      state.isConnected &&
      !state.isRemovingParty &&
      (added !== null || state.addition?.status === 'ringing'),
    canCancelTransfer: state.isTransferOpen,
    offersComplete,
    canCompleteTransfer:
      state.isConnected && state.isTransferOpen && offersComplete,
  };
}

/**
 * Whether a roster withdraws the offer of a call the user was being added
 * to: it is about that call and they are not on it, because the host called
 * the add off or it rang out.
 */
export function withdrawsOffer(
  offer: IncomingCall,
  roster: CallParties,
  userId: string | undefined,
): boolean {
  return (
    offer.addedBy !== undefined &&
    offer.conversationUuid === roster.conversationUuid &&
    !roster.parties.some(
      (party) => 'userId' in party && party.userId === userId,
    )
  );
}

/** What naming the people on a call takes. */
export interface PartyNames {
  userId: string | undefined;
  teammates: readonly Teammate[];
  /** The customer's contact name, when one of the user's contacts has the number. */
  customerName: string | null;
  /** The same for an added number. */
  addedNumberName: string | null;
}

/**
 * A person on the call by name: "You" for the user, a teammate from the
 * directory ("A teammate" when it does not have them), a number by its
 * contact's name or, failing that, the number itself.
 */
export function partyName(party: CallParty, names: PartyNames): string {
  switch (party.role) {
    case 'host':
    case 'added-teammate':
      if (party.userId === names.userId) return 'You';
      return (
        names.teammates.find((teammate) => teammate.id === party.userId)
          ?.name ?? 'A teammate'
      );
    case 'customer':
      return names.customerName ?? formatPhoneNumber(party.phoneNumber);
    case 'added-number':
      return names.addedNumberName ?? formatPhoneNumber(party.phoneNumber);
  }
}

/** The number to show under a person's name; a teammate has none. */
export function partyNumber(party: CallParty): string | null {
  return 'phoneNumber' in party ? formatPhoneNumber(party.phoneNumber) : null;
}

/**
 * The words of a notice, or null when there is nothing to say: the user is
 * not told that they themselves left.
 */
export function rosterNoticeText(
  notice: RosterNotice,
  names: PartyNames,
): string | null {
  const { party } = notice;
  if ('userId' in party && party.userId === names.userId) {
    return null;
  }
  const name = partyName(party, names);
  if (notice.kind === 'handed-over') {
    return `${name} transferred the call to you`;
  }
  return notice.kind === 'left'
    ? `${name} left the call`
    : notJoinedText(notice.kind, name);
}

/**
 * Why somebody who was rung for a call did not join it, a transfer's
 * teammate or an added party alike, or that the teammate an ask had on the
 * line left. A reason the controller did not give reads as not reached; a
 * cancel is the user's own doing and says nothing.
 */
export function notJoinedText(
  reason: TransferFailureReason | undefined,
  name: string,
): string | null {
  switch (reason) {
    case 'declined':
      return `${name} declined the call`;
    case 'no-answer':
      return `${name} did not answer`;
    case 'left':
      return `${name} left the call`;
    case 'cancelled':
      return null;
    default:
      return `${name} could not be reached`;
  }
}
