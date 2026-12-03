import type { CallParticipantSummary } from '@repo/dto';
import { formatPhoneNumber } from '../phone-number';

/*
 * Who handled a call, in words. A call's participants come from the API in
 * the order they joined it: the agent who answered or placed it, then each
 * teammate it was transferred to, and each teammate or outside number that
 * was added to it.
 */

type Participant = CallParticipantSummary;
type Agent = Extract<Participant, { kind: 'agent' }>;
type Participants = readonly Participant[];

/** One person or number, however often they joined. */
function identityOf(participant: Participant): string {
  return participant.kind === 'agent'
    ? participant.userId
    : participant.phoneNumber;
}

/** An agent by name; an outside number as the card shows any number. */
function nameOf(participant: Participant): string {
  return participant.kind === 'agent'
    ? participant.name
    : formatPhoneNumber(participant.phoneNumber);
}

const OPENING = {
  ANSWERED: 'Answered by',
  PLACED: 'Placed by',
  // The call's first event never reached history, so the list starts at a
  // transfer or an add: it says so rather than crediting the teammate with
  // answering.
  TRANSFERRED: 'Transferred to',
  ADDED: 'Joined by',
  VOICEMAIL: 'Voicemail for',
} as const;

/**
 * The line on a call's card: "Answered by Alex, transferred to Jordan, then
 * to Sam", or "Answered by Alex, joined by Jordan, transferred to Sam" when
 * a teammate was added, and "Answered by Alex, joined by (555) 010-0142"
 * when an outside number was. A transfer reads "then to" only straight after
 * another transfer. Null when nobody was on the call, so the card shows no
 * line.
 *
 * An add names somebody only the first time they appear: a teammate or a
 * number added, gone and added again, or a teammate added after they
 * answered or took the call, was on it already as far as the card is
 * concerned. A transfer is always named, because the call changing hands is
 * news each time.
 */
export function callAgentsSentence(participants: Participants): string | null {
  const [first, ...rest] = participants;
  if (!first) {
    return null;
  }

  const named = new Set([identityOf(first)]);
  const told = rest.filter((participant) => {
    const seen = named.has(identityOf(participant));
    named.add(identityOf(participant));
    return participant.joinedAs !== 'ADDED' || !seen;
  });

  const opening = `${OPENING[first.joinedAs]} ${nameOf(first)}`;
  const following = told.map((participant, index) => {
    if (participant.joinedAs === 'ADDED') {
      return `joined by ${nameOf(participant)}`;
    }
    const before = index === 0 ? first : told[index - 1];
    return before?.joinedAs === 'TRANSFERRED'
      ? `then to ${nameOf(participant)}`
      : `transferred to ${nameOf(participant)}`;
  });

  return [opening, ...following].join(', ');
}

/**
 * Every agent who handled a transferred call, in order, for an inbox row:
 * "Alex → Jordan → Sam". Whoever was added to the call, a teammate or an
 * outside number, was on it beside the agent rather than after them, so the
 * chain leaves them out. Null for a call that was not transferred, whose row
 * reads as it always did. A list that starts at a transfer starts with the
 * arrow, so it does not read as the teammate having answered.
 */
export function callAgentsChain(participants: Participants): string | null {
  const handlers = participants.filter(
    (participant): participant is Agent =>
      participant.kind === 'agent' && participant.joinedAs !== 'ADDED',
  );
  if (!handlers.some(({ joinedAs }) => joinedAs === 'TRANSFERRED')) {
    return null;
  }

  const names = handlers.map(({ name }) => name).join(' → ');
  return handlers[0]?.joinedAs === 'TRANSFERRED' ? `→ ${names}` : names;
}
