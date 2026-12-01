import type { CallParticipantSummary } from '@repo/dto';

/*
 * Who handled a call, in words. A call's participants come from the API in
 * the order they joined it: the agent who answered or placed it, then each
 * teammate it was transferred to.
 */

type Participants = readonly Pick<
  CallParticipantSummary,
  'name' | 'joinedAs'
>[];

const OPENING = {
  ANSWERED: 'Answered by',
  PLACED: 'Placed by',
  // The call's first event never reached history, so the list starts at a
  // transfer: it says so rather than crediting the teammate with answering.
  TRANSFERRED: 'Transferred to',
} as const;

/**
 * The line on a call's card: "Answered by Alex, transferred to Jordan, then
 * to Sam". Null when no agent was on the call, so the card shows no line.
 */
export function callAgentsSentence(participants: Participants): string | null {
  const [first, ...rest] = participants;
  if (!first) {
    return null;
  }

  const opening = `${OPENING[first.joinedAs]} ${first.name}`;
  const handovers = rest.map((participant, index) =>
    // A list that starts at a transfer has already said "transferred to".
    index === 0 && first.joinedAs !== 'TRANSFERRED'
      ? `transferred to ${participant.name}`
      : `then to ${participant.name}`,
  );

  return [opening, ...handovers].join(', ');
}

/**
 * Everyone who handled a transferred call, in order, for an inbox row:
 * "Alex → Jordan → Sam". Null for a call that was not transferred, whose row
 * reads as it always did. A list that starts at a transfer starts with the
 * arrow, so it does not read as the teammate having answered.
 */
export function callAgentsChain(participants: Participants): string | null {
  if (!participants.some(({ joinedAs }) => joinedAs === 'TRANSFERRED')) {
    return null;
  }

  const names = participants.map(({ name }) => name).join(' → ');
  return participants[0]?.joinedAs === 'TRANSFERRED' ? `→ ${names}` : names;
}
