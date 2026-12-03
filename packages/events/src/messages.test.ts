import { describe, expect, test } from 'vitest';
import { CHANNELS } from './channels.js';
import {
  CallEndedEventSchema,
  CallHoldEventSchema,
  CallIncomingEventSchema,
  CallMissedEventSchema,
  CallPartyAddedEventSchema,
  CallRecordingReadyEventSchema,
  CallSentToVoicemailEventSchema,
  CallStartedEventSchema,
  CHANNEL_SCHEMAS,
  MessageActivityNotificationSchema,
} from './messages.js';

describe('CHANNEL_SCHEMAS', () => {
  test('has a schema for every channel', () => {
    expect(Object.keys(CHANNEL_SCHEMAS).sort()).toEqual(
      Object.values(CHANNELS).sort(),
    );
  });
});

describe('CallIncomingEventSchema', () => {
  test('defaults the direction to inbound', () => {
    const parsed = CallIncomingEventSchema.parse({
      conversationUuid: 'conv-1',
      from: '+15555550100',
      to: '+15555550199',
      timestamp: '2026-04-21T12:00:00.000Z',
    });
    expect(parsed.direction).toBe('inbound');
  });

  test('accepts timestamps with a zone offset', () => {
    const result = CallIncomingEventSchema.safeParse({
      conversationUuid: 'conv-1',
      from: '+15555550100',
      to: '+15555550199',
      timestamp: '2026-04-21T09:00:00-03:00',
    });
    expect(result.success).toBe(true);
  });
});

describe('CallStartedEventSchema', () => {
  const started = {
    conversationUuid: 'conv-1',
    from: '+15555550100',
    to: '+15555550199',
    direction: 'inbound',
    timestamp: '2026-04-21T12:00:00.000Z',
  };

  test('takes a start nobody in the system answered, for a forwarded call', () => {
    const parsed = CallStartedEventSchema.parse({
      ...started,
      externalLegUuid: 'CA1',
    });
    expect(parsed.userId).toBeUndefined();
    expect(parsed.externalLegUuid).toBe('CA1');
  });

  test('carries the agent who answered', () => {
    expect(
      CallStartedEventSchema.parse({ ...started, userId: 'user-1' }).userId,
    ).toBe('user-1');
  });
});

describe('CallEndedEventSchema', () => {
  test('rejects unknown end statuses and negative durations', () => {
    const base = {
      conversationUuid: 'conv-1',
      timestamp: '2026-04-21T12:00:00.000Z',
    };
    expect(
      CallEndedEventSchema.safeParse({
        ...base,
        duration: 5,
        status: 'dropped',
      }).success,
    ).toBe(false);
    expect(
      CallEndedEventSchema.safeParse({
        ...base,
        duration: -1,
        status: 'completed',
      }).success,
    ).toBe(false);
  });
});

describe('CallMissedEventSchema', () => {
  const missed = {
    conversationUuid: 'conv-1',
    from: '+15555550100',
    timestamp: '2026-04-21T12:00:00.000Z',
  };

  test('takes a call reported without a reason for one sent to voicemail', () => {
    expect(CallMissedEventSchema.parse(missed).reason).toBe('voicemail');
  });

  test('carries a caller who hung up, and refuses a reason it does not know', () => {
    expect(
      CallMissedEventSchema.parse({ ...missed, reason: 'caller-hung-up' })
        .reason,
    ).toBe('caller-hung-up');
    expect(
      CallMissedEventSchema.safeParse({ ...missed, reason: 'declined' })
        .success,
    ).toBe(false);
  });
});

describe('CallRecordingReadyEventSchema', () => {
  test('requires a URL for the recording', () => {
    const result = CallRecordingReadyEventSchema.safeParse({
      conversationUuid: 'conv-1',
      recordingUrl: 'not a url',
      timestamp: '2026-04-21T12:00:00.000Z',
    });
    expect(result.success).toBe(false);
  });
});

describe('MessageActivityNotificationSchema', () => {
  const notification = {
    kind: 'received' as const,
    conversationId: 'conversation-1',
    userIds: ['user-1', 'user-2'],
  };

  test('carries ids and an audience, and nothing else', () => {
    expect(MessageActivityNotificationSchema.parse(notification)).toEqual(
      notification,
    );
    expect(
      MessageActivityNotificationSchema.parse({
        ...notification,
        body: 'Hello there',
        from: '+15555550123',
      }),
    ).toEqual(notification);
  });

  test('refuses an audience of nobody, which would address every socket', () => {
    expect(
      MessageActivityNotificationSchema.safeParse({
        ...notification,
        userIds: [],
      }).success,
    ).toBe(false);
  });

  test('refuses a kind the browser has no rule for', () => {
    expect(
      MessageActivityNotificationSchema.safeParse({
        ...notification,
        kind: 'deleted',
      }).success,
    ).toBe(false);
  });
});

describe('CallHoldEventSchema', () => {
  test('is the shape of both the held and the resumed channel', () => {
    expect(CHANNEL_SCHEMAS[CHANNELS.CALL_HELD]).toBe(CallHoldEventSchema);
    expect(CHANNEL_SCHEMAS[CHANNELS.CALL_RESUMED]).toBe(CallHoldEventSchema);
  });

  test('needs no agent, for a resume the controller did by itself', () => {
    const base = {
      conversationUuid: 'conv-1',
      timestamp: '2026-04-21T12:00:00.000Z',
    };
    expect(CallHoldEventSchema.parse(base)).toEqual(base);
    expect(
      CallHoldEventSchema.parse({ ...base, userId: 'user-1', legUuid: 'CA1' })
        .userId,
    ).toBe('user-1');
  });
});

describe('CallPartyAddedEventSchema', () => {
  const base = {
    conversationUuid: 'conv-1',
    addedBy: 'user-1',
    legUuid: 'CA2',
    timestamp: '2026-04-21T12:00:00.000Z',
  };

  test('names a teammate by id, or an outside number', () => {
    expect(
      CallPartyAddedEventSchema.parse({
        ...base,
        party: { kind: 'teammate', userId: 'user-2' },
      }).party,
    ).toEqual({ kind: 'teammate', userId: 'user-2' });
    expect(
      CallPartyAddedEventSchema.parse({
        ...base,
        party: { kind: 'number', phoneNumber: '+15555550142' },
      }).party,
    ).toEqual({ kind: 'number', phoneNumber: '+15555550142' });
  });

  test('refuses a party that is neither, and an add with no leg or nobody adding', () => {
    expect(
      CallPartyAddedEventSchema.safeParse({
        ...base,
        party: { kind: 'teammate', phoneNumber: '+15555550142' },
      }).success,
    ).toBe(false);
    const { legUuid: _leg, ...withoutLeg } = base;
    expect(
      CallPartyAddedEventSchema.safeParse({
        ...withoutLeg,
        party: { kind: 'teammate', userId: 'user-2' },
      }).success,
    ).toBe(false);
    const { addedBy: _by, ...withoutHost } = base;
    expect(
      CallPartyAddedEventSchema.safeParse({
        ...withoutHost,
        party: { kind: 'teammate', userId: 'user-2' },
      }).success,
    ).toBe(false);
  });
});

describe('CallSentToVoicemailEventSchema', () => {
  const sent = {
    conversationUuid: 'conv-1',
    fromUserId: 'user-1',
    toUserId: 'user-2',
    legUuid: 'CA1',
    timestamp: '2026-04-21T12:00:00.000Z',
  };

  test('names the agent who sent it, the teammate whose voicemail takes it and the leg that records it', () => {
    expect(CallSentToVoicemailEventSchema.parse(sent)).toEqual(sent);
    expect(CHANNEL_SCHEMAS['call:sent-to-voicemail']).toBe(
      CallSentToVoicemailEventSchema,
    );
  });

  test('refuses one with nobody to leave the message for, nobody sending it or no leg', () => {
    for (const key of ['toUserId', 'fromUserId', 'legUuid'] as const) {
      const { [key]: _missing, ...incomplete } = sent;
      expect(CallSentToVoicemailEventSchema.safeParse(incomplete).success).toBe(
        false,
      );
    }
  });
});
