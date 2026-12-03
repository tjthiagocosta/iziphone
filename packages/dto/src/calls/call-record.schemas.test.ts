import { describe, expect, test } from 'vitest';
import {
  CallRecordSchema,
  RecordingDeletedResponseSchema,
} from './call.schemas.js';

const record = {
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
  userId: null,
  departmentId: 'dept-1',
  user: null,
  department: { id: 'dept-1', name: 'Support' },
  contact: null,
  line: null,
  hasVoicemail: true,
  recordings: [
    {
      id: 'recording-1',
      context: 'VOICEMAIL',
      duration: 21,
      deletion: null,
      createdAt: '2026-03-20T00:04:12.000Z',
    },
  ],
  participants: [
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
      name: 'jordan@example.com',
      joinedAs: 'TRANSFERRED',
      joinedAt: '2026-03-20T00:01:40.000Z',
    },
  ],
  createdAt: '2026-03-20T00:00:00.000Z',
  updatedAt: '2026-03-20T00:04:12.000Z',
};

describe('CallRecordSchema', () => {
  test('describes a call without a recording URL', () => {
    expect(CallRecordSchema.parse(record)).toEqual(record);
  });

  test('says what became of a recording that was deleted', () => {
    const parsed = CallRecordSchema.parse({
      ...record,
      recordings: [
        {
          ...record.recordings[0],
          deletion: {
            reason: 'RETENTION_POLICY',
            at: '2026-06-20T00:00:00.000Z',
          },
        },
      ],
    });

    expect(parsed.recordings[0]?.deletion).toEqual({
      reason: 'RETENTION_POLICY',
      at: '2026-06-20T00:00:00.000Z',
    });
  });

  test('refuses a deletion reason nobody could have written', () => {
    expect(
      CallRecordSchema.safeParse({
        ...record,
        recordings: [
          {
            ...record.recordings[0],
            deletion: { reason: 'EXPIRED', at: '2026-06-20T00:00:00.000Z' },
          },
        ],
      }).success,
    ).toBe(false);
  });

  test('names every agent who was on the call, in order', () => {
    expect(
      CallRecordSchema.parse(record).participants.map((participant) =>
        participant.kind === 'agent'
          ? `${participant.joinedAs} ${participant.name}`
          : participant.phoneNumber,
      ),
    ).toEqual(['ANSWERED Alex Rivera', 'TRANSFERRED jordan@example.com']);
  });

  test('names the teammate whose voicemail the call was sent to', () => {
    const parsed = CallRecordSchema.parse({
      ...record,
      participants: [
        record.participants[0],
        {
          kind: 'agent',
          userId: 'user-2',
          name: 'Jordan Lee',
          joinedAs: 'VOICEMAIL',
          joinedAt: '2026-03-20T00:01:40.000Z',
        },
      ],
    });

    expect(
      parsed.participants.map((participant) =>
        participant.kind === 'agent'
          ? `${participant.joinedAs} ${participant.name}`
          : participant.phoneNumber,
      ),
    ).toEqual(['ANSWERED Alex Rivera', 'VOICEMAIL Jordan Lee']);
  });

  test('accepts a call no agent was on', () => {
    expect(
      CallRecordSchema.parse({ ...record, participants: [] }).participants,
    ).toEqual([]);
  });

  test('refuses a call that does not say who was on it', () => {
    const { participants: _participants, ...withoutParticipants } = record;

    expect(CallRecordSchema.safeParse(withoutParticipants).success).toBe(false);
  });

  test.each([
    { field: 'joinedAs', value: 'RANG' },
    { field: 'joinedAt', value: 'yesterday' },
    { field: 'name', value: undefined },
  ])('refuses a participant whose $field is $value', ({ field, value }) => {
    expect(
      CallRecordSchema.safeParse({
        ...record,
        participants: [{ ...record.participants[0], [field]: value }],
      }).success,
    ).toBe(false);
  });

  describe('an outside number added to the call', () => {
    const added = {
      kind: 'number',
      phoneNumber: '+15555550142',
      joinedAs: 'ADDED',
      joinedAt: '2026-03-20T00:02:10.000Z',
    };

    test('is named beside the agents, by its number and with no user', () => {
      expect(
        CallRecordSchema.parse({
          ...record,
          participants: [record.participants[0], added],
        }).participants[1],
      ).toEqual(added);
    });

    test.each([
      { field: 'joinedAs', value: 'ANSWERED' },
      { field: 'joinedAs', value: 'TRANSFERRED' },
      { field: 'phoneNumber', value: undefined },
    ])('is refused when its $field is $value', ({ field, value }) => {
      expect(
        CallRecordSchema.safeParse({
          ...record,
          participants: [{ ...added, [field]: value }],
        }).success,
      ).toBe(false);
    });
  });

  test('refuses a participant that says neither what it is nor who', () => {
    const { kind: _kind, ...unsaid } = record.participants[0] ?? {};

    for (const participant of [
      unsaid,
      { ...unsaid, kind: 'caller' },
      {
        kind: 'agent',
        joinedAs: 'ADDED',
        joinedAt: '2026-03-20T00:02:10.000Z',
      },
      {
        kind: 'number',
        joinedAs: 'ADDED',
        joinedAt: '2026-03-20T00:02:10.000Z',
      },
    ]) {
      expect(
        CallRecordSchema.safeParse({ ...record, participants: [participant] })
          .success,
      ).toBe(false);
    }
  });

  test('reads a participant as the one thing its kind says, never both', () => {
    const both = {
      ...record.participants[0],
      phoneNumber: '+15555550142',
    };

    expect(
      CallRecordSchema.parse({ ...record, participants: [both] })
        .participants[0],
    ).toEqual(record.participants[0]);
  });

  test('drops a recording URL an older API still sends', () => {
    const parsed = CallRecordSchema.parse({
      ...record,
      recordingUrl:
        'https://api.twilio.com/2010-04-01/Accounts/ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Recordings/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    expect(parsed).not.toHaveProperty('recordingUrl');
    expect(parsed.hasVoicemail).toBe(true);
  });
});

describe('RecordingDeletedResponseSchema', () => {
  test('describes the deletion a delete answered with', () => {
    const reply = {
      id: 'recording-1',
      deletion: { reason: 'MANUAL', at: '2026-06-20T00:00:00.000Z' },
    };

    expect(RecordingDeletedResponseSchema.parse(reply)).toEqual(reply);
  });

  test('has no shape for a recording whose audio is still there', () => {
    expect(
      RecordingDeletedResponseSchema.safeParse({
        id: 'recording-1',
        deletion: null,
      }).success,
    ).toBe(false);
  });
});
