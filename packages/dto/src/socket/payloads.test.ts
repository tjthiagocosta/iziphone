import { describe, expect, test } from 'vitest';
import {
  CallEndedSchema,
  CallOfferWithdrawnSchema,
  CallPartiesSchema,
  CallTransferOutcomeSchema,
  IncomingCallSchema,
  MessageActivitySchema,
  OwnAvailabilityEventSchema,
  UserAvailabilitySchema,
  UserSocketRegistrationSchema,
} from './payloads.js';

describe('UserSocketRegistrationSchema', () => {
  test('accepts an empty registration', () => {
    expect(UserSocketRegistrationSchema.parse({})).toEqual({});
  });

  test('drops a client-supplied userId so it can never override the session', () => {
    const parsed = UserSocketRegistrationSchema.parse({
      userId: 'someone-else',
      deviceInfo: { platform: 'web' },
    });
    expect(parsed).toEqual({ deviceInfo: { platform: 'web' } });
  });
});

describe('CallEndedSchema', () => {
  test('requires a known status and an ISO timestamp', () => {
    expect(
      CallEndedSchema.safeParse({
        conversationUuid: 'conv-1',
        status: 'hung-up',
        endedAt: '2026-04-21T12:00:00.000Z',
      }).success,
    ).toBe(false);
    expect(
      CallEndedSchema.safeParse({
        conversationUuid: 'conv-1',
        status: 'completed',
        duration: 42,
        endedAt: '2026-04-21T12:00:00.000Z',
      }).success,
    ).toBe(true);
  });
});

describe('IncomingCallSchema', () => {
  const offer = {
    conversationUuid: 'conv-1',
    from: '+15555550123',
    to: '+15555550100',
  };

  test('an ordinary offer carries nobody handing it over', () => {
    expect(IncomingCallSchema.parse(offer).transferredBy).toBeUndefined();
  });

  test('an offer that is the ring itself says so; one the provider rings says nothing', () => {
    expect(IncomingCallSchema.parse(offer).ring).toBeUndefined();
    expect(IncomingCallSchema.parse({ ...offer, ring: 'offer' }).ring).toBe(
      'offer',
    );
    expect(
      IncomingCallSchema.safeParse({ ...offer, ring: 'provider' }).success,
    ).toBe(false);
  });

  test('a transferred offer names the teammate by id', () => {
    expect(
      IncomingCallSchema.parse({
        ...offer,
        transferredBy: { userId: 'user-1' },
      }).transferredBy,
    ).toEqual({ userId: 'user-1' });
    expect(
      IncomingCallSchema.safeParse({ ...offer, transferredBy: {} }).success,
    ).toBe(false);
  });

  test('a teammate asked first is told so; a blind transfer says nothing of it', () => {
    expect(
      IncomingCallSchema.parse({
        ...offer,
        transferredBy: { userId: 'user-1', askFirst: true },
      }).transferredBy,
    ).toEqual({ userId: 'user-1', askFirst: true });
    expect(
      IncomingCallSchema.parse({
        ...offer,
        transferredBy: { userId: 'user-1' },
      }).transferredBy?.askFirst,
    ).toBeUndefined();
    expect(
      IncomingCallSchema.safeParse({
        ...offer,
        transferredBy: { userId: 'user-1', askFirst: 'yes' },
      }).success,
    ).toBe(false);
  });
});

describe('CallOfferWithdrawnSchema', () => {
  test('names the call that stopped ringing, and nothing else', () => {
    expect(
      CallOfferWithdrawnSchema.parse({
        conversationUuid: 'conv-1',
        answeredBy: 'user-2',
      }),
    ).toEqual({ conversationUuid: 'conv-1' });
    expect(CallOfferWithdrawnSchema.safeParse({}).success).toBe(false);
  });
});

describe('IncomingCallSchema addedBy', () => {
  const offer = {
    conversationUuid: 'conv-1',
    from: '+15555550123',
    to: '+15555550100',
  };

  test('an offer to join a call names the agent adding the teammate by id', () => {
    const parsed = IncomingCallSchema.parse({
      ...offer,
      addedBy: { userId: 'user-1' },
    });
    expect(parsed.addedBy).toEqual({ userId: 'user-1' });
    expect(parsed.transferredBy).toBeUndefined();
    expect(IncomingCallSchema.parse(offer).addedBy).toBeUndefined();
    expect(
      IncomingCallSchema.safeParse({ ...offer, addedBy: {} }).success,
    ).toBe(false);
  });
});

describe('CallPartiesSchema', () => {
  const roster = {
    conversationUuid: 'conv-1',
    revision: 7,
    parties: [
      { role: 'customer', phoneNumber: '+15555550123', status: 'on-call' },
      { role: 'host', userId: 'user-1', status: 'on-call' },
      { role: 'added-teammate', userId: 'user-2', status: 'ringing' },
    ],
  };

  test('lists everybody on the call by role, with ids and numbers only', () => {
    expect(CallPartiesSchema.parse(roster)).toEqual(roster);
    expect(
      CallPartiesSchema.parse({
        ...roster,
        parties: [
          { role: 'host', userId: 'user-1', status: 'on-call' },
          {
            role: 'added-number',
            phoneNumber: '+15555550142',
            status: 'on-call',
            name: 'Someone',
          },
        ],
      }).parties[1],
    ).toEqual({
      role: 'added-number',
      phoneNumber: '+15555550142',
      status: 'on-call',
    });
  });

  test('says why an add ended without the party joining, with the transfer reasons', () => {
    expect(
      CallPartiesSchema.parse({ ...roster, reason: 'declined' }).reason,
    ).toBe('declined');
    expect(
      CallPartiesSchema.safeParse({ ...roster, reason: 'hung-up' }).success,
    ).toBe(false);
  });

  test('refuses a party with the wrong kind of id for its role, or an unknown status', () => {
    expect(
      CallPartiesSchema.safeParse({
        ...roster,
        parties: [
          { role: 'host', phoneNumber: '+15555550123', status: 'on-call' },
        ],
      }).success,
    ).toBe(false);
    expect(
      CallPartiesSchema.safeParse({
        ...roster,
        parties: [{ role: 'host', userId: 'user-1', status: 'held' }],
      }).success,
    ).toBe(false);
  });

  test('says whether the call is on hold, and leaves it out otherwise', () => {
    expect(CallPartiesSchema.parse({ ...roster, held: true }).held).toBe(true);
    expect(CallPartiesSchema.parse(roster).held).toBeUndefined();
    expect(
      CallPartiesSchema.safeParse({ ...roster, held: 'yes' }).success,
    ).toBe(false);
  });

  test('carries the teammate a transfer asks first beside the parties, not among them', () => {
    const asking = {
      ...roster,
      parties: roster.parties.slice(0, 2),
      held: true,
      ask: { askedBy: 'user-1', userId: 'user-2', status: 'on-call' },
    };

    expect(CallPartiesSchema.parse(asking)).toEqual(asking);
    expect(CallPartiesSchema.parse(roster).ask).toBeUndefined();
    for (const ask of [
      { askedBy: 'user-1', userId: 'user-2', status: 'held' },
      { askedBy: 'user-1', status: 'ringing' },
      { userId: 'user-2', status: 'ringing' },
    ]) {
      expect(CallPartiesSchema.safeParse({ ...roster, ask }).success).toBe(
        false,
      );
    }
  });
});

describe('MessageActivitySchema', () => {
  test('names the conversation and what happened to it, nothing more', () => {
    expect(
      MessageActivitySchema.parse({
        kind: 'received',
        conversationId: 'conversation-1',
        body: 'Hello there',
        from: '+15555550123',
      }),
    ).toEqual({ kind: 'received', conversationId: 'conversation-1' });
  });

  test('rejects an empty conversation id and an unknown kind', () => {
    expect(
      MessageActivitySchema.safeParse({ kind: 'received', conversationId: '' })
        .success,
    ).toBe(false);
    expect(
      MessageActivitySchema.safeParse({
        kind: 'read',
        conversationId: 'conversation-1',
      }).success,
    ).toBe(false);
  });
});

describe('CallTransferOutcomeSchema', () => {
  const outcome = { conversationUuid: 'conv-1', targetUserId: 'user-2' };

  test('accepts a completed transfer and a failed one with its reason', () => {
    expect(
      CallTransferOutcomeSchema.parse({ ...outcome, status: 'completed' }),
    ).toEqual({ ...outcome, status: 'completed' });
    expect(
      CallTransferOutcomeSchema.parse({
        ...outcome,
        status: 'failed',
        reason: 'declined',
      }).reason,
    ).toBe('declined');
  });

  test('says when the teammate an ask was talking to left before the handover', () => {
    expect(
      CallTransferOutcomeSchema.parse({
        ...outcome,
        status: 'failed',
        reason: 'left',
      }).reason,
    ).toBe('left');
  });

  test('rejects an unknown status or reason', () => {
    expect(
      CallTransferOutcomeSchema.safeParse({ ...outcome, status: 'ringing' })
        .success,
    ).toBe(false);
    expect(
      CallTransferOutcomeSchema.safeParse({
        ...outcome,
        status: 'failed',
        reason: 'busy',
      }).success,
    ).toBe(false);
  });
});

describe('UserAvailabilitySchema', () => {
  test('carries the user, the state and the revision, and nothing else', () => {
    expect(
      UserAvailabilitySchema.parse({
        userId: 'user-1',
        state: 'busy',
        revision: 7,
        conversationUuid: 'conv-1',
      }),
    ).toEqual({ userId: 'user-1', state: 'busy', revision: 7 });
  });

  test('rejects an unknown state or a revision that is not a count', () => {
    expect(
      UserAvailabilitySchema.safeParse({
        userId: 'user-1',
        state: 'away',
        revision: 1,
      }).success,
    ).toBe(false);
    expect(
      UserAvailabilitySchema.safeParse({
        userId: 'user-1',
        state: 'dnd',
        revision: 1.5,
      }).success,
    ).toBe(false);
  });
});

describe('OwnAvailabilityEventSchema', () => {
  test("carries when the user's own do not disturb ends, or null", () => {
    expect(
      OwnAvailabilityEventSchema.parse({
        userId: 'user-1',
        state: 'dnd',
        revision: 4,
        doNotDisturbUntil: '2026-12-03T15:45:00.000Z',
      }),
    ).toEqual({
      userId: 'user-1',
      state: 'dnd',
      revision: 4,
      doNotDisturbUntil: '2026-12-03T15:45:00.000Z',
    });
    expect(
      OwnAvailabilityEventSchema.parse({
        userId: 'user-1',
        state: 'available',
        revision: 5,
        doNotDisturbUntil: null,
      }).doNotDisturbUntil,
    ).toBeNull();
  });

  test('rejects an end that is not a moment', () => {
    expect(
      OwnAvailabilityEventSchema.safeParse({
        userId: 'user-1',
        state: 'dnd',
        revision: 4,
        doNotDisturbUntil: 'later',
      }).success,
    ).toBe(false);
  });

  test('is not what a teammate lookup reports', () => {
    expect(
      UserAvailabilitySchema.parse({
        userId: 'user-1',
        state: 'dnd',
        revision: 4,
        doNotDisturbUntil: '2026-12-03T15:45:00.000Z',
      }),
    ).toEqual({ userId: 'user-1', state: 'dnd', revision: 4 });
  });
});
