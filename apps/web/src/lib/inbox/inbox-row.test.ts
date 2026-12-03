import type { CallRecord, MessageConversationListItem } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import { callInboxItem, conversationInboxItem } from './inbox-item';
import { inboxRow } from './inbox-row';

const call: CallRecord = {
  id: 'call-1',
  conversationUuid: 'conversation-1',
  callerLegUuid: null,
  agentLegUuid: null,
  externalLegUuid: null,
  from: '+15155550104',
  to: '+15155550101',
  status: 'completed',
  duration: 125,
  transcript: null,
  direction: 'inbound',
  provider: 'TWILIO',
  userId: null,
  departmentId: null,
  user: null,
  department: null,
  contact: null,
  line: null,
  hasVoicemail: false,
  recordings: [],
  participants: [],
  createdAt: '2026-03-20T10:00:00.000Z',
  updatedAt: '2026-03-20T10:00:00.000Z',
};

const conversation: MessageConversationListItem = {
  id: 'conversation-a',
  contact: {
    id: 'contact-1',
    name: 'Jordan Blake',
    phoneNumber: '+15155550105',
  },
  sourcePhoneNumber: {
    id: 'number-1',
    phoneNumber: '+15155550101',
    label: 'Sales',
  },
  owner: null,
  unreadCount: 2,
  lastReadAt: null,
  lastMessageAt: '2026-03-20T09:00:00.000Z',
  lastMessagePreview: 'Hey, can you call me back?',
  lastMessageDirection: 'INBOUND',
  lastMessageStatus: 'DELIVERED',
  lastMessageFailureCode: null,
  isSuppressed: false,
  createdAt: '2026-03-19T09:00:00.000Z',
  updatedAt: '2026-03-20T09:00:00.000Z',
};

function rowForCall(overrides: Partial<CallRecord> = {}) {
  const item = callInboxItem({ ...call, ...overrides });
  if (!item) throw new Error('The call has no place on the inbox');
  return inboxRow(item);
}

function rowForConversation(
  overrides: Partial<MessageConversationListItem> = {},
) {
  const item = conversationInboxItem({ ...conversation, ...overrides });
  if (!item) throw new Error('The conversation has no place on the inbox');
  return inboxRow(item);
}

describe('inboxRow for a call', () => {
  test('names the other party, whichever leg the direction puts them on', () => {
    expect(rowForCall().title).toBe('(515) 555-0104');
    expect(rowForCall({ direction: 'outbound' }).title).toBe('(515) 555-0101');
  });

  test('prefers the directory name and keys the avatar on the contact', () => {
    const row = rowForCall({
      contact: {
        id: 'contact-9',
        name: 'Riverside Supply Co',
        phoneNumber: '+15155550104',
      },
    });

    expect(row.title).toBe('Riverside Supply Co');
    expect(row.name).toBe('Riverside Supply Co');
    expect(row.identity).toBe('contact-9');
  });

  test('names the line the way a message row on it is named', () => {
    // The label first, so the same line does not read as two: a message row
    // shows the label and a call row used to show only the digits.
    expect(
      rowForCall({
        line: { id: 'number-1', phoneNumber: '+15155550101', label: 'Sales' },
      }).line,
    ).toBe('Sales');
  });

  test('names an unlabelled line by its department, then by its number', () => {
    expect(rowForCall().line).toBe('(515) 555-0101');
    expect(
      rowForCall({ department: { id: 'dept-1', name: 'Sales' } }).line,
    ).toBe('Sales');
  });

  test('offers a call back rather than a thread it cannot identify', () => {
    expect(rowForCall()).toMatchObject({
      href: null,
      callBack: { number: '+15155550104', line: '+15155550101' },
    });
  });

  test('calls back from the line the call was on, whichever way it went', () => {
    // Outbound, our line is `from` and the other party is `to`.
    expect(
      rowForCall({
        direction: 'outbound',
        from: '+15155550101',
        to: '+15155550104',
      }).callBack,
    ).toEqual({ number: '+15155550104', line: '+15155550101' });
  });

  test('calls a voicemail one, rather than a missed call with a file', () => {
    const row = rowForCall({ status: 'no-answer', hasVoicemail: true });

    expect(row).toMatchObject({ icon: 'voicemail', preview: 'Voicemail' });
    expect(rowForCall({ status: 'no-answer' }).icon).toBe('missed');
    expect(rowForCall().icon).toBe('call');
  });

  describe('the length of a voicemail', () => {
    const voicemail = {
      id: 'recording-1',
      context: 'VOICEMAIL' as const,
      duration: 13,
      deletion: null,
      createdAt: '2026-03-20T10:00:40.000Z',
    };
    /** A call nobody answered: its own length, the talk time, is 0. */
    const unanswered = {
      status: 'missed',
      duration: 0,
      hasVoicemail: true,
    } as const;

    test('is the length of its recording, on a call that has none of its own', () => {
      expect(
        rowForCall({ ...unanswered, recordings: [voicemail] }).preview,
      ).toBe('Voicemail · 0:13');
    });

    test('is not the length of the call it was left on', () => {
      // Answered, then sent to voicemail when a transfer did not go through:
      // the call was talked on for 2:05, the message is 13 seconds.
      expect(
        rowForCall({
          hasVoicemail: true,
          duration: 125,
          recordings: [voicemail],
        }).preview,
      ).toBe('Voicemail · 0:13');
      expect(
        rowForCall({ hasVoicemail: true, duration: 125, recordings: [] })
          .preview,
      ).toBe('Voicemail');
    });

    test('is left out while the recording has no known length', () => {
      expect(
        rowForCall({
          ...unanswered,
          recordings: [{ ...voicemail, duration: null }],
        }).preview,
      ).toBe('Voicemail');
      expect(
        rowForCall({
          ...unanswered,
          recordings: [{ ...voicemail, duration: 0 }],
        }).preview,
      ).toBe('Voicemail');
    });

    test('is left out when no recording was kept of the voicemail', () => {
      expect(rowForCall({ ...unanswered, recordings: [] }).preview).toBe(
        'Voicemail',
      );
    });

    test('is the voicemail’s, not the length of the recording of the call', () => {
      const conference = {
        ...voicemail,
        id: 'recording-2',
        context: 'CONFERENCE' as const,
        duration: 125,
      };

      expect(
        rowForCall({
          hasVoicemail: true,
          duration: 125,
          recordings: [conference, voicemail],
        }).preview,
      ).toBe('Voicemail · 0:13');
      expect(
        rowForCall({
          hasVoicemail: true,
          duration: 125,
          recordings: [conference],
        }).preview,
      ).toBe('Voicemail');
    });
  });

  test('previews the direction and length, or that nobody picked up', () => {
    expect(rowForCall().preview).toBe('Inbound · 2:05');
    expect(rowForCall({ direction: 'outbound', duration: null }).preview).toBe(
      'Outbound',
    );
    expect(rowForCall({ status: 'no-answer' }).preview).toBe('Missed call');
  });

  describe('the agents of the call', () => {
    const alex = {
      kind: 'agent' as const,
      userId: 'user-alex',
      name: 'Alex',
      joinedAs: 'ANSWERED' as const,
      joinedAt: '2026-03-20T10:00:05.000Z',
    };
    const jordan = {
      kind: 'agent' as const,
      userId: 'user-jordan',
      name: 'Jordan',
      joinedAs: 'TRANSFERRED' as const,
      joinedAt: '2026-03-20T10:01:00.000Z',
    };
    const sam = {
      kind: 'agent' as const,
      userId: 'user-sam',
      name: 'Sam',
      joinedAs: 'TRANSFERRED' as const,
      joinedAt: '2026-03-20T10:01:40.000Z',
    };

    test('a transferred call names everyone who handled it, in order', () => {
      expect(rowForCall({ participants: [alex, jordan] }).preview).toBe(
        'Inbound · 2:05 · Alex → Jordan',
      );
      expect(
        rowForCall({
          direction: 'outbound',
          participants: [{ ...alex, joinedAs: 'PLACED' }, jordan, sam],
        }).preview,
      ).toBe('Outbound · 2:05 · Alex → Jordan → Sam');
      expect(
        rowForCall({ duration: null, participants: [alex, jordan] }).preview,
      ).toBe('Inbound · Alex → Jordan');
    });

    test('an outside number added to a call is not in the chain, which names agents only', () => {
      const added = {
        kind: 'number' as const,
        phoneNumber: '+15555550142',
        joinedAs: 'ADDED' as const,
        joinedAt: '2026-03-20T10:00:50.000Z',
      };

      expect(rowForCall({ participants: [alex, added] }).preview).toBe(
        'Inbound · 2:05',
      );
      expect(rowForCall({ participants: [alex, added, jordan] }).preview).toBe(
        'Inbound · 2:05 · Alex → Jordan',
      );
    });

    test('a call that was not transferred reads as it always did', () => {
      expect(rowForCall({ participants: [alex] }).preview).toBe(
        'Inbound · 2:05',
      );
      expect(
        rowForCall({
          direction: 'outbound',
          duration: null,
          participants: [{ ...alex, joinedAs: 'PLACED' }],
        }).preview,
      ).toBe('Outbound');
    });
  });
});

describe('inboxRow for a conversation', () => {
  test('opens the thread and shows which line it is on', () => {
    expect(rowForConversation()).toMatchObject({
      title: 'Jordan Blake',
      identity: 'contact-1',
      line: 'Sales',
      href: '/app/conversations/conversation-a',
      callBack: null,
      unreadCount: 2,
    });
  });

  test('falls back to the number for an unlabelled line and unnamed contact', () => {
    const row = rowForConversation({
      contact: { id: 'contact-1', name: null, phoneNumber: '+15155550105' },
      sourcePhoneNumber: {
        id: 'number-1',
        phoneNumber: '+15155550101',
        label: null,
      },
    });

    expect(row.title).toBe('(515) 555-0105');
    expect(row.line).toBe('(515) 555-0101');
    // With no name the avatar shows the end of the number.
    expect(row).toMatchObject({ name: null, fallback: '05' });
  });

  test('marks our own last message so a reply is not read as theirs', () => {
    expect(
      rowForConversation({ lastMessageDirection: 'OUTBOUND' }).preview,
    ).toBe('You: Hey, can you call me back?');
  });

  test('says a last message of ours Twilio did not send failed', () => {
    expect(
      rowForConversation({
        lastMessageDirection: 'OUTBOUND',
        lastMessageStatus: 'REJECTED',
        lastMessageFailureCode: '30008',
      }),
    ).toMatchObject({
      preview: 'Message failed: Hey, can you call me back?',
      isFailed: true,
    });
  });

  test.each([
    'recipient_suppressed',
    'provider_transport_error',
    'provider_temporary_error',
  ])(
    'says a last message of ours refused here with %s failed',
    (failureCode) => {
      expect(
        rowForConversation({
          lastMessageDirection: 'OUTBOUND',
          lastMessageStatus: 'FAILED',
          lastMessageFailureCode: failureCode,
        }),
      ).toMatchObject({
        preview: 'Message failed: Hey, can you call me back?',
        isFailed: true,
      });
    },
  );

  test.each(['FAILED', 'EXPIRED'] as const)(
    'says a last message of ours that is %s was undelivered',
    (status) => {
      expect(
        rowForConversation({
          lastMessageDirection: 'OUTBOUND',
          lastMessageStatus: status,
          lastMessageFailureCode: '30003',
        }),
      ).toMatchObject({
        preview: 'Undelivered: Hey, can you call me back?',
        isFailed: true,
      });
    },
  );

  test('says nothing of failure for a last message that is on its way or arrived', () => {
    for (const status of ['PENDING', 'ACCEPTED', 'DELIVERED'] as const) {
      expect(
        rowForConversation({
          lastMessageDirection: 'OUTBOUND',
          lastMessageStatus: status,
        }),
      ).toMatchObject({
        preview: 'You: Hey, can you call me back?',
        isFailed: false,
      });
    }
    expect(rowForConversation().isFailed).toBe(false);
  });
});
