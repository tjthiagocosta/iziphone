import type { CallJoinedAs, CallParticipantSummary } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import { callAgentsChain, callAgentsSentence } from './call-agents';

const JOINED_AT = '2026-03-20T10:00:00.000Z';

/**
 * Who was on a call, in the order given. An agent's name stands in for
 * their user id: one name, one person. A bare string is an outside number
 * that was added.
 */
function on(
  ...participants: Array<[CallJoinedAs, string] | string>
): CallParticipantSummary[] {
  return participants.map((participant) =>
    typeof participant === 'string'
      ? {
          kind: 'number',
          phoneNumber: participant,
          joinedAs: 'ADDED',
          joinedAt: JOINED_AT,
        }
      : {
          kind: 'agent',
          userId: participant[1],
          name: participant[1],
          joinedAs: participant[0],
          joinedAt: JOINED_AT,
        },
  );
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

  test('names a teammate added to the call as joining it', () => {
    expect(
      callAgentsSentence(on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'])),
    ).toBe('Answered by Alex, joined by Jordan');
  });

  test('a transfer after an add is "transferred to", and "then to" only after another transfer', () => {
    expect(
      callAgentsSentence(
        on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'], ['TRANSFERRED', 'Sam']),
      ),
    ).toBe('Answered by Alex, joined by Jordan, transferred to Sam');
    expect(
      callAgentsSentence(
        on(
          ['PLACED', 'Alex'],
          ['TRANSFERRED', 'Jordan'],
          ['ADDED', 'Sam'],
          ['TRANSFERRED', 'Riley'],
        ),
      ),
    ).toBe(
      'Placed by Alex, transferred to Jordan, joined by Sam, transferred to Riley',
    );
  });

  test('names a teammate added twice once', () => {
    expect(
      callAgentsSentence(
        on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'], ['ADDED', 'Jordan']),
      ),
    ).toBe('Answered by Alex, joined by Jordan');
  });

  test('does not name an add of somebody already on the call, but always names a transfer', () => {
    expect(
      callAgentsSentence(
        on(['ANSWERED', 'Alex'], ['TRANSFERRED', 'Jordan'], ['ADDED', 'Alex']),
      ),
    ).toBe('Answered by Alex, transferred to Jordan');
    expect(
      callAgentsSentence(
        on(
          ['ANSWERED', 'Alex'],
          ['ADDED', 'Jordan'],
          ['TRANSFERRED', 'Jordan'],
        ),
      ),
    ).toBe('Answered by Alex, joined by Jordan, transferred to Jordan');
  });

  test('does not credit an added teammate with answering when the list starts at the add', () => {
    expect(callAgentsSentence(on(['ADDED', 'Jordan']))).toBe(
      'Joined by Jordan',
    );
  });

  describe("a teammate's voicemail the call was sent to", () => {
    test('ends the line after any opening', () => {
      expect(
        callAgentsSentence(on(['ANSWERED', 'Alex'], ['VOICEMAIL', 'Jordan'])),
      ).toBe("Answered by Alex, sent to Jordan's voicemail");
      expect(
        callAgentsSentence(on(['PLACED', 'Alex'], ['VOICEMAIL', 'Jordan'])),
      ).toBe("Placed by Alex, sent to Jordan's voicemail");
      expect(
        callAgentsSentence(
          on(['TRANSFERRED', 'Alex'], ['VOICEMAIL', 'Jordan']),
        ),
      ).toBe("Transferred to Alex, sent to Jordan's voicemail");
      expect(
        callAgentsSentence(on(['ADDED', 'Alex'], ['VOICEMAIL', 'Jordan'])),
      ).toBe("Joined by Alex, sent to Jordan's voicemail");
    });

    test('follows a transfer', () => {
      expect(
        callAgentsSentence(
          on(
            ['ANSWERED', 'Alex'],
            ['TRANSFERRED', 'Jordan'],
            ['VOICEMAIL', 'Sam'],
          ),
        ),
      ).toBe(
        "Answered by Alex, transferred to Jordan, sent to Sam's voicemail",
      );
      expect(
        callAgentsSentence(
          on(
            ['PLACED', 'Alex'],
            ['TRANSFERRED', 'Jordan'],
            ['TRANSFERRED', 'Sam'],
            ['VOICEMAIL', 'Riley'],
          ),
        ),
      ).toBe(
        "Placed by Alex, transferred to Jordan, then to Sam, sent to Riley's voicemail",
      );
    });

    test('follows an add, and is named even for somebody added before', () => {
      expect(
        callAgentsSentence(
          on(
            ['ANSWERED', 'Alex'],
            ['ADDED', 'Jordan'],
            ['VOICEMAIL', 'Jordan'],
          ),
        ),
      ).toBe("Answered by Alex, joined by Jordan, sent to Jordan's voicemail");
    });

    test('is not somebody on the call, so a later add of theirs is still named', () => {
      expect(
        callAgentsSentence(
          on(
            ['ANSWERED', 'Alex'],
            ['VOICEMAIL', 'Jordan'],
            ['ADDED', 'Jordan'],
          ),
        ),
      ).toBe("Answered by Alex, sent to Jordan's voicemail, joined by Jordan");
      expect(
        callAgentsSentence(on(['VOICEMAIL', 'Jordan'], ['ADDED', 'Jordan'])),
      ).toBe("Sent to Jordan's voicemail, joined by Jordan");
    });

    test('does not credit the teammate with answering when the list starts there', () => {
      expect(callAgentsSentence(on(['VOICEMAIL', 'Jordan']))).toBe(
        "Sent to Jordan's voicemail",
      );
    });
  });

  describe('an outside number added to the call', () => {
    test('is named as joining it, by its number as the card shows numbers', () => {
      expect(callAgentsSentence(on(['ANSWERED', 'Alex'], '+15555550142'))).toBe(
        'Answered by Alex, joined by (555) 555-0142',
      );
      expect(callAgentsSentence(on(['PLACED', 'Alex'], '+15555550142'))).toBe(
        'Placed by Alex, joined by (555) 555-0142',
      );
    });

    test('is named among teammates in the order everybody joined', () => {
      expect(
        callAgentsSentence(
          on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'], '+15555550142'),
        ),
      ).toBe('Answered by Alex, joined by Jordan, joined by (555) 555-0142');
      expect(
        callAgentsSentence(
          on(
            ['ANSWERED', 'Alex'],
            '+15555550142',
            ['TRANSFERRED', 'Jordan'],
            ['TRANSFERRED', 'Sam'],
          ),
        ),
      ).toBe(
        'Answered by Alex, joined by (555) 555-0142, transferred to Jordan, then to Sam',
      );
      expect(
        callAgentsSentence(
          on(['PLACED', 'Alex'], ['TRANSFERRED', 'Jordan'], '+15555550142'),
        ),
      ).toBe('Placed by Alex, transferred to Jordan, joined by (555) 555-0142');
    });

    test('is named once when it was added, went and was added again', () => {
      expect(
        callAgentsSentence(
          on(['ANSWERED', 'Alex'], '+15555550142', '+15555550142'),
        ),
      ).toBe('Answered by Alex, joined by (555) 555-0142');
    });

    test('is each named when two different numbers were added', () => {
      expect(
        callAgentsSentence(
          on(['ANSWERED', 'Alex'], '+15555550142', '+15555550143'),
        ),
      ).toBe(
        'Answered by Alex, joined by (555) 555-0142, joined by (555) 555-0143',
      );
    });

    test('is not credited with answering when the list starts at the add', () => {
      expect(callAgentsSentence(on('+15555550142'))).toBe(
        'Joined by (555) 555-0142',
      );
    });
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

  test('leaves out a teammate added to the call, who handled it beside the agent', () => {
    expect(
      callAgentsChain(on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'])),
    ).toBeNull();
    expect(
      callAgentsChain(
        on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'], ['TRANSFERRED', 'Sam']),
      ),
    ).toBe('Alex → Sam');
    expect(
      callAgentsChain(on(['ADDED', 'Jordan'], ['TRANSFERRED', 'Sam'])),
    ).toBe('→ Sam');
  });

  test('leaves out an outside number added to the call, and names agents only', () => {
    expect(
      callAgentsChain(on(['ANSWERED', 'Alex'], '+15555550142')),
    ).toBeNull();
    expect(
      callAgentsChain(
        on(['ANSWERED', 'Alex'], '+15555550142', ['TRANSFERRED', 'Sam']),
      ),
    ).toBe('Alex → Sam');
    expect(callAgentsChain(on('+15555550142', ['TRANSFERRED', 'Sam']))).toBe(
      '→ Sam',
    );
  });

  test('starts with the arrow when the list starts at a transfer', () => {
    expect(callAgentsChain(on(['TRANSFERRED', 'Jordan']))).toBe('→ Jordan');
    expect(
      callAgentsChain(on(['TRANSFERRED', 'Jordan'], ['TRANSFERRED', 'Sam'])),
    ).toBe('→ Jordan → Sam');
  });

  describe("a teammate's voicemail the call was sent to", () => {
    test('ends the chain as their voicemail, not as them', () => {
      expect(
        callAgentsChain(on(['ANSWERED', 'Alex'], ['VOICEMAIL', 'Jordan'])),
      ).toBe("Alex → Jordan's voicemail");
      expect(
        callAgentsChain(on(['PLACED', 'Alex'], ['VOICEMAIL', 'Jordan'])),
      ).toBe("Alex → Jordan's voicemail");
    });

    test('follows a transfer', () => {
      expect(
        callAgentsChain(
          on(
            ['ANSWERED', 'Alex'],
            ['TRANSFERRED', 'Jordan'],
            ['VOICEMAIL', 'Sam'],
          ),
        ),
      ).toBe("Alex → Jordan → Sam's voicemail");
    });

    test('leaves out whoever was added', () => {
      expect(
        callAgentsChain(
          on(['ANSWERED', 'Alex'], ['ADDED', 'Jordan'], '+15555550142', [
            'VOICEMAIL',
            'Sam',
          ]),
        ),
      ).toBe("Alex → Sam's voicemail");
    });

    test('starts with the arrow when the list starts there', () => {
      expect(callAgentsChain(on(['VOICEMAIL', 'Jordan']))).toBe(
        "→ Jordan's voicemail",
      );
      expect(
        callAgentsChain(on(['ADDED', 'Alex'], ['VOICEMAIL', 'Jordan'])),
      ).toBe("→ Jordan's voicemail");
    });
  });
});
