import type { CallParticipantSummary } from '@repo/dto';

/*
 * Who handled a call, in words. A call's participants come from the API in
 * the order they joined it: the agent who answered or placed it, then each
 * teammate it was transferred to or who was added to it.
 */

type Participants = readonly Pick<
  CallParticipantSummary,
  'userId' | 'name' | 'joinedAs'
>[];

const OPENING = {
  ANSWERED: 'Answered by',
  PLACED: 'Placed by',
  // The call's first event never reached history, so the list starts at a
  // transfer or an add: it says so rather than crediting the teammate with
  // answering.
  TRANSFERRED: 'Transferred to',
  ADDED: 'Joined by',
} as const;

/**
 * The line on a call's card: "Answered by Alex, transferred to Jordan, then
 * to Sam", or "Answered by Alex, joined by Jordan, transferred to Sam" when
 * a teammate was added. A transfer reads "then to" only straight after
 * another transfer. Null when no agent was on the call, so the card shows
 * no line.
 *
 * An add names somebody only the first time they appear: a teammate added,
 * gone and added again, or added after they answered or took the call, was
 * on it already as far as the card is concerned. A transfer is always
 * named, because the call changing hands is news each time.
 */
export function callAgentsSentence(participants: Participants): string | null {
  const [first, ...rest] = participants;
  if (!first) {
    return null;
  }

  const named = new Set([first.userId]);
  const told = rest.filter((participant) => {
    const seen = named.has(participant.userId);
    named.add(participant.userId);
    return participant.joinedAs !== 'ADDED' || !seen;
  });

  const opening = `${OPENING[first.joinedAs]} ${first.name}`;
  const following = told.map((participant, index) => {
    if (participant.joinedAs === 'ADDED') {
      return `joined by ${participant.name}`;
    }
    const before = index === 0 ? first : told[index - 1];
    return before?.joinedAs === 'TRANSFERRED'
      ? `then to ${participant.name}`
      : `transferred to ${participant.name}`;
  });

  return [opening, ...following].join(', ');
}

/**
 * Everyone who handled a transferred call, in order, for an inbox row:
 * "Alex → Jordan → Sam". A teammate added to the call was on it beside the
 * agent rather than after them, so the chain leaves them out. Null for a
 * call that was not transferred, whose row reads as it always did. A list
 * that starts at a transfer starts with the arrow, so it does not read as
 * the teammate having answered.
 */
export function callAgentsChain(participants: Participants): string | null {
  const handlers = participants.filter(({ joinedAs }) => joinedAs !== 'ADDED');
  if (!handlers.some(({ joinedAs }) => joinedAs === 'TRANSFERRED')) {
    return null;
  }

  const names = handlers.map(({ name }) => name).join(' → ');
  return handlers[0]?.joinedAs === 'TRANSFERRED' ? `→ ${names}` : names;
}
