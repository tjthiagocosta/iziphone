import { describe, expect, test } from 'vitest';
import {
  callRecordInclude,
  type PersistedCall,
  toCallRecordDto,
} from './call-record.js';

const persisted: PersistedCall = {
  id: 'call-1',
  conversationUuid: 'conversation-1',
  callerLegUuid: 'leg-caller',
  agentLegUuid: null,
  externalLegUuid: null,
  from: '+15155550104',
  to: '+15155550101',
  status: 'completed',
  duration: 42,
  transcript: null,
  direction: 'inbound',
  provider: 'TWILIO',
  userId: 'user-1',
  departmentId: null,
  user: { id: 'user-1', email: 'agent@example.com' },
  department: null,
  events: [],
  recordings: [],
  participants: [],
  createdAt: new Date('2026-03-20T00:00:00.000Z'),
  updatedAt: new Date('2026-03-20T00:04:12.000Z'),
};

/**
 * The row as Prisma returns it once Twilio has recorded the call: the column
 * is still read from the database, although the mapper has no use for it.
 */
const recorded = {
  ...persisted,
  recordingUrl:
    'https://api.twilio.com/2010-04-01/Accounts/ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Recordings/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
};

const voicemail = {
  id: 'recording-1',
  context: 'VOICEMAIL' as const,
  duration: 12,
  deletedAt: null,
  deletionReason: null,
  createdAt: new Date('2026-03-20T00:05:00.000Z'),
};

const conference = {
  ...voicemail,
  id: 'recording-2',
  context: 'CONFERENCE' as const,
  duration: 42,
};

/** The phone number row for our own leg, which the service resolves. */
const line = {
  id: 'number-1',
  phoneNumber: '+15155550101',
  label: 'Support',
};

describe('toCallRecordDto', () => {
  test('names the line the call was on', () => {
    expect(toCallRecordDto(persisted, null, line, 'ADMIN').line).toEqual(line);
    expect(toCallRecordDto(persisted, null, null, 'ADMIN').line).toBeNull();
  });

  test('publishes the timestamps as ISO strings', () => {
    expect(toCallRecordDto(persisted, null, line, 'ADMIN')).toMatchObject({
      createdAt: '2026-03-20T00:00:00.000Z',
      updatedAt: '2026-03-20T00:04:12.000Z',
    });
  });

  test('publishes no field the response shape does not describe', () => {
    const extra = { ...persisted, internalNote: 'not for the client' };

    expect(toCallRecordDto(extra, null, line, 'ADMIN')).not.toHaveProperty(
      'internalNote',
    );
  });

  test('reads a direction the API never writes as outbound', () => {
    expect(
      toCallRecordDto(
        { ...persisted, direction: 'internal' },
        null,
        line,
        'ADMIN',
      ),
    ).toMatchObject({ direction: 'outbound' });
  });

  test('never publishes the recording URL the row holds', () => {
    expect(toCallRecordDto(recorded, null, line, 'ADMIN')).not.toHaveProperty(
      'recordingUrl',
    );
  });

  test('reports a voicemail from the timeline entry, not the recording', () => {
    expect(toCallRecordDto(persisted, null, line, 'ADMIN').hasVoicemail).toBe(
      false,
    );
    expect(toCallRecordDto(recorded, null, line, 'ADMIN').hasVoicemail).toBe(
      false,
    );
    expect(
      toCallRecordDto(
        { ...persisted, events: [{ id: 'event-1' }] },
        null,
        line,
        'ADMIN',
      ).hasVoicemail,
    ).toBe(true);
  });

  test('keeps a status the API does not recognise', () => {
    expect(
      toCallRecordDto({ ...persisted, status: 'queued' }, null, line, 'ADMIN'),
    ).toMatchObject({
      status: 'queued',
    });
  });
});

describe('the recordings a call publishes', () => {
  const call = { ...persisted, recordings: [voicemail, conference] };

  test('tells an agent about the voicemail and not about the conference', () => {
    const record = toCallRecordDto(call, null, line, 'AGENT');

    expect(record.recordings.map((recording) => recording.id)).toEqual([
      'recording-1',
    ]);
  });

  test('tells the roles that may listen about both', () => {
    for (const role of ['SUPERVISOR', 'ADMIN'] as const) {
      const record = toCallRecordDto(call, null, line, role);

      expect(record.recordings.map((recording) => recording.id)).toEqual([
        'recording-1',
        'recording-2',
      ]);
    }
  });

  test('publishes a deletion with the reason the row holds', () => {
    const deleted = {
      ...voicemail,
      deletedAt: new Date('2026-04-01T09:30:00.000Z'),
      deletionReason: 'RETENTION_POLICY' as const,
    };

    expect(
      toCallRecordDto(
        { ...persisted, recordings: [deleted] },
        null,
        line,
        'AGENT',
      ).recordings[0]?.deletion,
    ).toEqual({
      reason: 'RETENTION_POLICY',
      at: '2026-04-01T09:30:00.000Z',
    });
  });

  test('reads a deletion recorded without a reason as a manual one', () => {
    const deleted = {
      ...voicemail,
      deletedAt: new Date('2026-04-01T09:30:00.000Z'),
    };

    expect(
      toCallRecordDto(
        { ...persisted, recordings: [deleted] },
        null,
        line,
        'AGENT',
      ).recordings[0]?.deletion?.reason,
    ).toBe('MANUAL');
  });
});

describe('the agents a call names', () => {
  const alex = {
    joinedAs: 'ANSWERED' as const,
    joinedAt: new Date('2026-03-20T00:00:05.000Z'),
    user: { id: 'user-1', name: 'Alex Rivera', email: 'alex@example.com' },
    phoneNumber: null,
  };
  const jordan = {
    joinedAs: 'TRANSFERRED' as const,
    joinedAt: new Date('2026-03-20T00:01:40.000Z'),
    user: { id: 'user-2', name: 'Jordan Hale', email: 'jordan@example.com' },
    phoneNumber: null,
  };
  const sam = {
    joinedAs: 'TRANSFERRED' as const,
    joinedAt: new Date('2026-03-20T00:03:10.000Z'),
    user: { id: 'user-3', name: 'Sam Okafor', email: 'sam@example.com' },
    phoneNumber: null,
  };

  test('reads them in the order they joined, earliest first', () => {
    expect(callRecordInclude.participants.orderBy).toEqual([
      { joinedAt: 'asc' },
      { id: 'asc' },
    ]);
  });

  test('publishes each one in the order read, with how and when they joined', () => {
    const record = toCallRecordDto(
      { ...persisted, participants: [alex, jordan, sam] },
      null,
      line,
      'AGENT',
    );

    expect(record.participants).toEqual([
      {
        kind: 'agent',
        userId: 'user-1',
        name: 'Alex Rivera',
        joinedAs: 'ANSWERED',
        joinedAt: '2026-03-20T00:00:05.000Z',
      },
      {
        kind: 'agent',
        userId: 'user-2',
        name: 'Jordan Hale',
        joinedAs: 'TRANSFERRED',
        joinedAt: '2026-03-20T00:01:40.000Z',
      },
      {
        kind: 'agent',
        userId: 'user-3',
        name: 'Sam Okafor',
        joinedAs: 'TRANSFERRED',
        joinedAt: '2026-03-20T00:03:10.000Z',
      },
    ]);
  });

  test.each([
    { name: null, as: 'no name' },
    { name: '   ', as: 'a blank name' },
  ])('names a user with $as by their email', ({ name }) => {
    const record = toCallRecordDto(
      {
        ...persisted,
        participants: [{ ...alex, user: { ...alex.user, name } }],
      },
      null,
      line,
      'AGENT',
    );

    expect(record.participants[0]).toMatchObject({
      kind: 'agent',
      name: 'alex@example.com',
    });
  });

  test('still names a user who has since been deleted', () => {
    // A deleted user keeps their row; nothing filters participants on it.
    expect(callRecordInclude.participants.select.user).toEqual({
      select: { id: true, name: true, email: true },
    });
    expect(callRecordInclude.participants).not.toHaveProperty('where');

    const deleted = {
      ...jordan,
      user: { ...jordan.user, deletedAt: new Date() },
    };
    expect(
      toCallRecordDto(
        { ...persisted, participants: [alex, deleted] },
        null,
        line,
        'AGENT',
      ).participants,
    ).toMatchObject([{ name: 'Alex Rivera' }, { name: 'Jordan Hale' }]);
  });

  describe('a teammate whose voicemail the call was sent to', () => {
    const jordansVoicemail = {
      ...jordan,
      joinedAs: 'VOICEMAIL' as const,
    };

    test('is published as an agent who joined by voicemail, after the agent who sent it', () => {
      const record = toCallRecordDto(
        {
          ...persisted,
          participants: [alex, jordansVoicemail],
          recordings: [voicemail],
        },
        null,
        line,
        'AGENT',
      );

      expect(record.participants).toEqual([
        expect.objectContaining({ userId: 'user-1', joinedAs: 'ANSWERED' }),
        {
          kind: 'agent',
          userId: 'user-2',
          name: 'Jordan Hale',
          joinedAs: 'VOICEMAIL',
          joinedAt: '2026-03-20T00:01:40.000Z',
        },
      ]);
      // An agent may hear a voicemail of a call they may see.
      expect(record.recordings.map((recording) => recording.id)).toEqual([
        'recording-1',
      ]);
    });
  });

  describe('an outside number added to the call', () => {
    const added = {
      joinedAs: 'ADDED' as const,
      joinedAt: new Date('2026-03-20T00:02:10.000Z'),
      user: null,
      phoneNumber: '+15555550142',
    };

    test('is published by its number, with no user, in the order it joined', () => {
      const record = toCallRecordDto(
        { ...persisted, participants: [alex, added, sam] },
        null,
        line,
        'AGENT',
      );

      expect(record.participants.map(({ kind }) => kind)).toEqual([
        'agent',
        'number',
        'agent',
      ]);
      expect(record.participants[1]).toEqual({
        kind: 'number',
        phoneNumber: '+15555550142',
        joinedAs: 'ADDED',
        joinedAt: '2026-03-20T00:02:10.000Z',
      });
    });

    test('is the same for every role that can see the call', () => {
      for (const role of ['AGENT', 'SUPERVISOR', 'ADMIN'] as const) {
        expect(
          toCallRecordDto(
            { ...persisted, participants: [added] },
            null,
            line,
            role,
          ).participants,
        ).toHaveLength(1);
      }
    });
  });

  test('leaves out a row that names neither a user nor a number', () => {
    // The subscriber cannot write one; a call that held one is still listed.
    const nobody = { ...alex, user: null, phoneNumber: null };

    expect(
      toCallRecordDto(
        { ...persisted, participants: [alex, nobody, jordan] },
        null,
        line,
        'AGENT',
      ).participants,
    ).toMatchObject([{ userId: 'user-1' }, { userId: 'user-2' }]);
  });

  test('reads a row that names a user as the agent, whatever else it holds', () => {
    const both = { ...alex, phoneNumber: '+15555550142' };

    expect(
      toCallRecordDto(
        { ...persisted, participants: [both] },
        null,
        line,
        'AGENT',
      ).participants,
    ).toEqual([
      {
        kind: 'agent',
        userId: 'user-1',
        name: 'Alex Rivera',
        joinedAs: 'ANSWERED',
        joinedAt: '2026-03-20T00:00:05.000Z',
      },
    ]);
  });

  test('names nobody on a call no agent was on', () => {
    expect(
      toCallRecordDto(persisted, null, line, 'AGENT').participants,
    ).toEqual([]);
  });
});
