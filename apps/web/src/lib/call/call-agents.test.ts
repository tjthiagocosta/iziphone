import type { CallJoinedAs } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import { callAgentsChain, callAgentsSentence } from './call-agents';

function on(...agents: Array<[CallJoinedAs, string]>) {
  return agents.map(([joinedAs, name]) => ({ joinedAs, name }));
}

describe('callAgentsSentence', () => {
  test('names the agent who answered', () => {
    expect(callAgentsSentence(on(['ANSWERED', 'Alex']))).toBe(
      'Answered by Alex',
    );
  });

  test('names the agent who placed an outbound call', () => {
    expect(callAgentsSentence(on(['PLACED', 'Alex']))).toBe('Placed by Alex');
  });

  test('names the teammate a call was transferred to', () => {
    expect(
      callAgentsSentence(on(['ANSWERED', 'Alex'], ['TRANSFERRED', 'Jordan'])),
    ).toBe('Answered by Alex, transferred to Jordan');
  });

  test('names every agent of a call transferred twice, in order', () => {
    expect(
      callAgentsSentence(
        on(
          ['PLACED', 'Alex'],
          ['TRANSFERRED', 'Jordan'],
          ['TRANSFERRED', 'Sam'],
        ),
      ),
    ).toBe('Placed by Alex, transferred to Jordan, then to Sam');
  });

  test('says "then to" for each handover after the first', () => {
    expect(
      callAgentsSentence(
        on(
          ['ANSWERED', 'Alex'],
          ['TRANSFERRED', 'Jordan'],
          ['TRANSFERRED', 'Sam'],
          ['TRANSFERRED', 'Riley'],
        ),
      ),
    ).toBe(
      'Answered by Alex, transferred to Jordan, then to Sam, then to Riley',
    );
  });

  test('names an agent the call came back to again', () => {
    expect(
      callAgentsSentence(
        on(
          ['ANSWERED', 'Alex'],
          ['TRANSFERRED', 'Jordan'],
          ['TRANSFERRED', 'Alex'],
        ),
      ),
    ).toBe('Answered by Alex, transferred to Jordan, then to Alex');
  });

  test('says nothing of a call no agent was on', () => {
    expect(callAgentsSentence([])).toBeNull();
  });

  test('does not credit a teammate with answering when the list starts at a transfer', () => {
    expect(callAgentsSentence(on(['TRANSFERRED', 'Jordan']))).toBe(
      'Transferred to Jordan',
    );
    expect(
      callAgentsSentence(on(['TRANSFERRED', 'Jordan'], ['TRANSFERRED', 'Sam'])),
    ).toBe('Transferred to Jordan, then to Sam');
  });
});

describe('callAgentsChain', () => {
  test('names everyone on a transferred call, in order', () => {
    expect(
      callAgentsChain(on(['ANSWERED', 'Alex'], ['TRANSFERRED', 'Jordan'])),
    ).toBe('Alex → Jordan');
    expect(
      callAgentsChain(
        on(
          ['PLACED', 'Alex'],
          ['TRANSFERRED', 'Jordan'],
          ['TRANSFERRED', 'Sam'],
        ),
      ),
    ).toBe('Alex → Jordan → Sam');
    expect(
      callAgentsChain(
        on(
          ['ANSWERED', 'Alex'],
          ['TRANSFERRED', 'Jordan'],
          ['TRANSFERRED', 'Alex'],
        ),
      ),
    ).toBe('Alex → Jordan → Alex');
  });

  test('is nothing for a call that was not transferred', () => {
    expect(callAgentsChain(on(['ANSWERED', 'Alex']))).toBeNull();
    expect(callAgentsChain(on(['PLACED', 'Alex']))).toBeNull();
    expect(callAgentsChain([])).toBeNull();
  });

  test('starts with the arrow when the list starts at a transfer', () => {
    expect(callAgentsChain(on(['TRANSFERRED', 'Jordan']))).toBe('→ Jordan');
    expect(
      callAgentsChain(on(['TRANSFERRED', 'Jordan'], ['TRANSFERRED', 'Sam'])),
    ).toBe('→ Jordan → Sam');
  });
});
