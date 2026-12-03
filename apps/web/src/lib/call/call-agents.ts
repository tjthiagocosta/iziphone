import type { CallParticipantSummary } from '@repo/dto';
import { formatPhoneNumber } from '../phone-number';

/*
 * Who handled a call, in words. A call's participants come from the API in
 * the order they joined it: the agent who answered or placed it, then each
 * teammate it was transferred to, each teammate or outside number that was
 * added to it, and the teammate whose voicemail the other party was sent
 * to. That teammate was never on the line, so they are named for the
 * message, never as somebody who handled the call.
 */

type Participant = CallParticipantSummary;
type Agent = Extract<Participant, { kind: 'agent' }>;
type Participants = readonly Participant[];

function isVoicemail(participant: Participant): boolean {
  return participant.joinedAs === 'VOICEMAIL';
}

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
} as const;

function voicemailOf(participant: Participant): string {
  return `${nameOf(participant)}'s voicemail`;
}

/** How a list that starts at this participant reads. */
function openingOf(participant: Participant): string {
  // The agent who sent the call there comes first in any call the history
  // has whole; a list can start here only as it can start at a transfer.
  return participant.joinedAs === 'VOICEMAIL'
    ? `Sent to ${voicemailOf(participant)}`
    : `${OPENING[participant.joinedAs]} ${nameOf(participant)}`;
}

/**
 * The line on a call's card: "Answered by Alex, transferred to Jordan, then
 * to Sam", or "Answered by Alex, joined by Jordan, transferred to Sam" when
 * a teammate was added, and "Answered by Alex, joined by (555) 010-0142"
 * when an outside number was. A call sent to a teammate's voicemail ends
 * with it: "Answered by Alex, sent to Jordan's voicemail". A transfer reads
 * "then to" only straight after another transfer. Null when nobody was on
 * the call, so the card shows no line.
 *
 * An add names somebody only the first time they appear: a teammate or a
 * number added, gone and added again, or a teammate added after they
 * answered or took the call, was on it already as far as the card is
 * concerned. A transfer is always named, because the call changing hands is
 * news each time, and so is a voicemail, since the message is.
 */
export function callAgentsSentence(participants: Participants): string | null {
  const [first, ...rest] = participants;
  if (!first) {
    return null;
  }

  // A teammate whose voicemail took the call was not on it, so it is not
  // what makes a later add of theirs old news.
  const named = new Set(isVoicemail(first) ? [] : [identityOf(first)]);
  const told = rest.filter((participant) => {
    if (isVoicemail(participant)) {
      return true;
    }
    const seen = named.has(identityOf(participant));
    named.add(identityOf(participant));
    return participant.joinedAs !== 'ADDED' || !seen;
  });

  const opening = openingOf(first);
  const following = told.map((participant, index) => {
    if (participant.joinedAs === 'ADDED') {
      return `joined by ${nameOf(participant)}`;
    }
    if (isVoicemail(participant)) {
      return `sent to ${voicemailOf(participant)}`;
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
 * "Alex → Jordan → Sam", and where a call was sent to a teammate's
 * voicemail, that voicemail last: "Alex → Jordan's voicemail". Whoever was
 * added to the call, a teammate or an outside number, was on it beside the
 * agent rather than after them, so the chain leaves them out. Null for a
 * call that went to nobody after its first agent, whose row reads as it
 * always did. A list that starts at a transfer or a voicemail starts with
 * the arrow, so it does not read as the teammate having answered.
 */
export function callAgentsChain(participants: Participants): string | null {
  const handlers = participants.filter(
    (participant): participant is Agent =>
      participant.kind === 'agent' && participant.joinedAs !== 'ADDED',
  );
  if (
    !handlers.some(
      ({ joinedAs }) => joinedAs === 'TRANSFERRED' || joinedAs === 'VOICEMAIL',
    )
  ) {
    return null;
  }

  const names = handlers
    .map((handler) =>
      isVoicemail(handler) ? voicemailOf(handler) : handler.name,
    )
    .join(' → ');
  const opener = handlers[0]?.joinedAs;
  return opener === 'ANSWERED' || opener === 'PLACED' ? names : `→ ${names}`;
}
