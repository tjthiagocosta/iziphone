import { describe, expect, test } from 'vitest';
import {
  AddCallPartySchema,
  AnswerOfferResponseSchema,
  AnswerOfferSchema,
  AVAILABILITY_LOOKUP_MAX_USERS,
  AvailabilityLookupQuerySchema,
  CallControlRefusalSchema,
  DO_NOT_DISTURB_DURATION_MS,
  DoNotDisturbDurationSchema,
  DoNotDisturbSchema,
  HoldCallSchema,
  OutboundGrantRefusalSchema,
  OutboundGrantRequestSchema,
  OutboundGrantResponseSchema,
  OwnAvailabilityResponseSchema,
  ResumeCallSchema,
  RingingOffersResponseSchema,
  TransferCallSchema,
  VoiceCallPartyResponseSchema,
  VoiceHangupResponseSchema,
  VoiceHoldResponseSchema,
  VoiceResumeResponseSchema,
  VoiceTokenResponseSchema,
  VoiceTransferCancelResponseSchema,
  VoiceTransferCompleteResponseSchema,
  VoiceTransferResponseSchema,
} from './voice.schemas.js';

describe('VoiceTokenResponseSchema', () => {
  test('accepts the token the controller issues', () => {
    expect(
      VoiceTokenResponseSchema.parse({
        jwt: 'twilio-jwt',
        identity: 'user-1',
        provider: 'twilio',
      }),
    ).toEqual({ jwt: 'twilio-jwt', identity: 'user-1', provider: 'twilio' });
  });

  test('rejects an empty token or another provider', () => {
    expect(
      VoiceTokenResponseSchema.safeParse({
        jwt: '',
        identity: 'user-1',
        provider: 'twilio',
      }).success,
    ).toBe(false);
    expect(
      VoiceTokenResponseSchema.safeParse({
        jwt: 'x',
        identity: 'user-1',
        provider: 'vonage',
      }).success,
    ).toBe(false);
  });
});

describe('outbound grant', () => {
  test('a request names a number as a person types it and a line in E.164', () => {
    expect(
      OutboundGrantRequestSchema.parse({
        to: '(555) 555-0199',
        fromNumber: '+15555550102',
      }),
    ).toEqual({ to: '(555) 555-0199', fromNumber: '+15555550102' });
  });

  test('a request is refused without both, or with a line that is not E.164', () => {
    expect(
      OutboundGrantRequestSchema.safeParse({ fromNumber: '+15555550102' })
        .success,
    ).toBe(false);
    expect(
      OutboundGrantRequestSchema.safeParse({ to: '+15555550199' }).success,
    ).toBe(false);
    expect(
      OutboundGrantRequestSchema.safeParse({
        to: '+15555550199',
        fromNumber: '555-0102',
      }).success,
    ).toBe(false);
    expect(
      OutboundGrantRequestSchema.safeParse({
        to: '12',
        fromNumber: '+15555550102',
      }).success,
    ).toBe(false);
  });

  test('an answer carries the grant and how long it lasts', () => {
    expect(
      OutboundGrantResponseSchema.parse({
        grant: 'a-grant-token',
        expiresInSeconds: 60,
      }),
    ).toEqual({ grant: 'a-grant-token', expiresInSeconds: 60 });
    expect(
      OutboundGrantResponseSchema.safeParse({ grant: '', expiresInSeconds: 60 })
        .success,
    ).toBe(false);
    expect(
      OutboundGrantResponseSchema.safeParse({
        grant: 'a-grant-token',
        expiresInSeconds: 0,
      }).success,
    ).toBe(false);
  });

  test('an add or a removal answers with the call only', () => {
    expect(
      VoiceCallPartyResponseSchema.parse({
        success: true,
        conversationUuid: 'conv-1',
      }),
    ).toEqual({ success: true, conversationUuid: 'conv-1' });
    expect(
      VoiceCallPartyResponseSchema.safeParse({
        success: false,
        conversationUuid: 'conv-1',
      }).success,
    ).toBe(false);
  });

  test('names why a party cannot be added or removed', () => {
    for (const code of [
      'party-ringing',
      'party-on-call',
      'call-on-hold',
      'add-to-self',
      'number-on-call',
      'number-is-line',
      'no-party',
    ]) {
      expect(CallControlRefusalSchema.safeParse(code).success).toBe(true);
    }
  });

  test('refusal codes are a closed set', () => {
    expect(OutboundGrantRefusalSchema.parse('line-not-allowed')).toBe(
      'line-not-allowed',
    );
    expect(OutboundGrantRefusalSchema.safeParse('line-missing').success).toBe(
      false,
    );
  });
});

describe('answering an offered call', () => {
  test('a granted answer carries the grant and how long it lasts', () => {
    const granted = {
      outcome: 'granted',
      grant: 'an-answer-grant',
      expiresInSeconds: 10,
    };

    expect(AnswerOfferResponseSchema.parse(granted)).toEqual(granted);
    expect(
      AnswerOfferResponseSchema.safeParse({ ...granted, grant: '' }).success,
    ).toBe(false);
    expect(
      AnswerOfferResponseSchema.safeParse({ outcome: 'granted' }).success,
    ).toBe(false);
  });

  test('an answer somebody else got to first names who is answering, by id', () => {
    const beingAnswered = {
      outcome: 'being-answered',
      answeringUserId: 'user-2',
    };

    expect(AnswerOfferResponseSchema.parse(beingAnswered)).toEqual(
      beingAnswered,
    );
    expect(
      AnswerOfferResponseSchema.safeParse({ outcome: 'being-answered' })
        .success,
    ).toBe(false);
  });

  test('a call that no longer rings the user is gone, and that is all', () => {
    expect(AnswerOfferResponseSchema.parse({ outcome: 'gone' })).toEqual({
      outcome: 'gone',
    });
    expect(
      AnswerOfferResponseSchema.safeParse({ outcome: 'refused' }).success,
    ).toBe(false);
  });

  test('an answer refused while on another call says why, from a closed set', () => {
    for (const reason of [
      'on-call-elsewhere',
      'cannot-hold',
      'two-calls',
      'provider-error',
    ]) {
      expect(
        AnswerOfferResponseSchema.parse({ outcome: 'refused', reason }),
      ).toEqual({ outcome: 'refused', reason });
    }
    expect(
      AnswerOfferResponseSchema.safeParse({
        outcome: 'refused',
        reason: 'busy',
      }).success,
    ).toBe(false);
  });

  test('an answer may name the leg of the call the window sets aside, and only a leg', () => {
    expect(AnswerOfferSchema.parse({})).toEqual({});
    expect(AnswerOfferSchema.parse({ setAside: 'CAleg1' })).toEqual({
      setAside: 'CAleg1',
    });
    expect(AnswerOfferSchema.safeParse({ setAside: '' }).success).toBe(false);
    expect(AnswerOfferSchema.safeParse({ setAside: 1 }).success).toBe(false);
  });

  test('the calls ringing a user are read back as the offers they were sent', () => {
    const offer = {
      conversationUuid: 'conv-1',
      from: '+15555550123',
      to: '+15555550100',
    };

    expect(RingingOffersResponseSchema.parse({ offers: [offer] })).toEqual({
      offers: [offer],
    });
    expect(RingingOffersResponseSchema.parse({ offers: [] })).toEqual({
      offers: [],
    });
    expect(RingingOffersResponseSchema.safeParse({}).success).toBe(false);
  });
});

describe('VoiceHangupResponseSchema', () => {
  test('accepts a hangup with or without a conversation', () => {
    expect(
      VoiceHangupResponseSchema.parse({ success: true, legUuid: 'CA1' }),
    ).toEqual({ success: true, legUuid: 'CA1' });
    expect(
      VoiceHangupResponseSchema.parse({
        success: true,
        legUuid: 'CA1',
        conversationUuid: 'conv-1',
      }).conversationUuid,
    ).toBe('conv-1');
  });

  test('rejects a failed hangup', () => {
    expect(
      VoiceHangupResponseSchema.safeParse({ success: false, legUuid: 'CA1' })
        .success,
    ).toBe(false);
  });
});

describe('call control bodies', () => {
  test('require a target user for transfers', () => {
    expect(TransferCallSchema.safeParse({}).success).toBe(false);
    expect(TransferCallSchema.safeParse({ targetUserId: '  ' }).success).toBe(
      false,
    );
    expect(TransferCallSchema.parse({ targetUserId: ' user-2 ' })).toEqual({
      targetUserId: 'user-2',
    });
  });

  test('ask the teammate first only when the transfer says so', () => {
    expect(
      TransferCallSchema.parse({ targetUserId: 'user-2', askFirst: true }),
    ).toEqual({ targetUserId: 'user-2', askFirst: true });
    expect(
      TransferCallSchema.parse({ targetUserId: 'user-2' }).askFirst,
    ).toBeUndefined();
    expect(
      TransferCallSchema.safeParse({ targetUserId: 'user-2', askFirst: 'yes' })
        .success,
    ).toBe(false);
  });

  test("send to the teammate's voicemail only when the transfer says so, and never asking first too", () => {
    expect(
      TransferCallSchema.parse({ targetUserId: 'user-2', toVoicemail: true }),
    ).toEqual({ targetUserId: 'user-2', toVoicemail: true });
    expect(
      TransferCallSchema.parse({ targetUserId: 'user-2' }).toVoicemail,
    ).toBeUndefined();
    expect(
      TransferCallSchema.parse({
        targetUserId: 'user-2',
        askFirst: false,
        toVoicemail: true,
      }),
    ).toEqual({ targetUserId: 'user-2', askFirst: false, toVoicemail: true });
    expect(
      TransferCallSchema.safeParse({
        targetUserId: 'user-2',
        askFirst: true,
        toVoicemail: true,
      }).success,
    ).toBe(false);
    expect(
      TransferCallSchema.safeParse({ targetUserId: 'user-2', toVoicemail: 1 })
        .success,
    ).toBe(false);
  });

  test('add a teammate by id or a number as typed, and never both', () => {
    expect(AddCallPartySchema.parse({ userId: ' user-2 ' })).toEqual({
      userId: 'user-2',
    });
    expect(AddCallPartySchema.parse({ phoneNumber: '(555) 555-0142' })).toEqual(
      { phoneNumber: '(555) 555-0142' },
    );
    expect(
      AddCallPartySchema.safeParse({
        userId: 'user-2',
        phoneNumber: '+15555550142',
      }).success,
    ).toBe(false);
    expect(AddCallPartySchema.safeParse({}).success).toBe(false);
    expect(AddCallPartySchema.safeParse({ userId: '  ' }).success).toBe(false);
    expect(
      AddCallPartySchema.safeParse({ phoneNumber: 'call me' }).success,
    ).toBe(false);
  });

  test('require a boolean hold flag', () => {
    expect(HoldCallSchema.safeParse({}).success).toBe(false);
    expect(HoldCallSchema.safeParse({ hold: 'yes' }).success).toBe(false);
    expect(HoldCallSchema.parse({ hold: false })).toEqual({ hold: false });
  });
});

describe('call control responses', () => {
  test('a hold answer says whether the other party is held now', () => {
    expect(
      VoiceHoldResponseSchema.parse({
        success: true,
        conversationUuid: 'conv-1',
        held: true,
      }).held,
    ).toBe(true);
    expect(
      VoiceHoldResponseSchema.safeParse({
        success: true,
        conversationUuid: 'conv-1',
      }).success,
    ).toBe(false);
  });

  test('a transfer answer names the teammate who is ringing', () => {
    expect(
      VoiceTransferResponseSchema.safeParse({
        success: true,
        conversationUuid: 'conv-1',
      }).success,
    ).toBe(false);
    expect(
      VoiceTransferResponseSchema.parse({
        success: true,
        conversationUuid: 'conv-1',
        targetUserId: 'user-2',
      }).targetUserId,
    ).toBe('user-2');
  });

  test('a completion answer names the teammate who has the call now', () => {
    expect(
      VoiceTransferCompleteResponseSchema.parse({
        success: true,
        conversationUuid: 'conv-1',
        targetUserId: 'user-2',
      }),
    ).toEqual({
      success: true,
      conversationUuid: 'conv-1',
      targetUserId: 'user-2',
    });
    expect(
      VoiceTransferCompleteResponseSchema.safeParse({
        success: true,
        conversationUuid: 'conv-1',
      }).success,
    ).toBe(false);
  });

  test('names a completion asked for before the teammate answered', () => {
    expect(CallControlRefusalSchema.parse('transfer-ringing')).toBe(
      'transfer-ringing',
    );
  });

  test('a cancel answer is only ever a success', () => {
    expect(
      VoiceTransferCancelResponseSchema.safeParse({
        success: false,
        conversationUuid: 'conv-1',
      }).success,
    ).toBe(false);
  });

  test('an add or a removal answers with the call only', () => {
    expect(
      VoiceCallPartyResponseSchema.parse({
        success: true,
        conversationUuid: 'conv-1',
      }),
    ).toEqual({ success: true, conversationUuid: 'conv-1' });
    expect(
      VoiceCallPartyResponseSchema.safeParse({
        success: false,
        conversationUuid: 'conv-1',
      }).success,
    ).toBe(false);
  });

  test('names why a party cannot be added or removed', () => {
    for (const code of [
      'party-ringing',
      'party-on-call',
      'call-on-hold',
      'add-to-self',
      'number-on-call',
      'number-is-line',
      'no-party',
    ]) {
      expect(CallControlRefusalSchema.safeParse(code).success).toBe(true);
    }
  });

  test('refusal codes are a closed set', () => {
    expect(CallControlRefusalSchema.safeParse('target-offline').success).toBe(
      true,
    );
    expect(CallControlRefusalSchema.safeParse('busy').success).toBe(false);
  });

  test('names why a teammate cannot be handed a call', () => {
    expect(CallControlRefusalSchema.safeParse('target-busy').success).toBe(
      true,
    );
    expect(CallControlRefusalSchema.safeParse('target-dnd').success).toBe(true);
  });
});

describe('availability', () => {
  test('a lookup takes a comma-separated list of user ids, once each', () => {
    expect(
      AvailabilityLookupQuerySchema.parse({ userIds: 'user-1, user-2,user-1' }),
    ).toEqual({ userIds: ['user-1', 'user-2'] });
  });

  test('a lookup refuses no ids at all and too many at once', () => {
    expect(
      AvailabilityLookupQuerySchema.safeParse({ userIds: ' , ' }).success,
    ).toBe(false);
    const tooMany = Array.from(
      { length: AVAILABILITY_LOOKUP_MAX_USERS + 1 },
      (_, index) => `user-${index}`,
    ).join(',');
    expect(
      AvailabilityLookupQuerySchema.safeParse({ userIds: tooMany }).success,
    ).toBe(false);
  });

  test('do not disturb is switched with a boolean only', () => {
    expect(DoNotDisturbSchema.parse({ doNotDisturb: true })).toEqual({
      doNotDisturb: true,
    });
    expect(DoNotDisturbSchema.parse({ doNotDisturb: false })).toEqual({
      doNotDisturb: false,
    });
    expect(DoNotDisturbSchema.safeParse({ doNotDisturb: 'on' }).success).toBe(
      false,
    );
  });

  test.each(DoNotDisturbDurationSchema.options)(
    'do not disturb can be turned on for %s',
    (duration) => {
      expect(
        DoNotDisturbSchema.parse({ doNotDisturb: true, duration }),
      ).toEqual({ doNotDisturb: true, duration });
    },
  );

  test('do not disturb is turned on only for one of the offered durations', () => {
    for (const duration of ['45m', 90, '', null]) {
      expect(
        DoNotDisturbSchema.safeParse({ doNotDisturb: true, duration }).success,
      ).toBe(false);
    }
  });

  test('turning do not disturb off carries no duration', () => {
    expect(
      DoNotDisturbSchema.parse({ doNotDisturb: false, duration: '1h' }),
    ).toEqual({ doNotDisturb: false });
  });

  test('turning do not disturb off still refuses a duration not offered', () => {
    for (const duration of ['bogus', '45m', 90, null]) {
      expect(
        DoNotDisturbSchema.safeParse({ doNotDisturb: false, duration }).success,
      ).toBe(false);
    }
  });

  test('the durations last from half an hour to a week', () => {
    expect(DO_NOT_DISTURB_DURATION_MS).toEqual({
      '30m': 30 * 60_000,
      '1h': 60 * 60_000,
      '2h': 2 * 60 * 60_000,
      '4h': 4 * 60 * 60_000,
      '24h': 24 * 60 * 60_000,
      '1w': 7 * 24 * 60 * 60_000,
    });
  });

  test('the own availability says when do not disturb ends, or null', () => {
    const availability = { userId: 'user-1', state: 'dnd', revision: 3 };
    expect(
      OwnAvailabilityResponseSchema.parse({
        availability,
        doNotDisturb: true,
        doNotDisturbUntil: '2026-12-03T15:45:00.000Z',
      }).doNotDisturbUntil,
    ).toBe('2026-12-03T15:45:00.000Z');
    expect(
      OwnAvailabilityResponseSchema.parse({
        availability,
        doNotDisturb: true,
        doNotDisturbUntil: null,
      }).doNotDisturbUntil,
    ).toBeNull();
    expect(
      OwnAvailabilityResponseSchema.safeParse({
        availability,
        doNotDisturb: true,
        doNotDisturbUntil: 'in an hour',
      }).success,
    ).toBe(false);
    expect(
      OwnAvailabilityResponseSchema.safeParse({
        availability,
        doNotDisturb: true,
      }).success,
    ).toBe(false);
  });
});

describe('resuming a call set aside', () => {
  test('the request may name the leg of the call to set aside in its place', () => {
    expect(ResumeCallSchema.parse({})).toEqual({});
    expect(ResumeCallSchema.parse({ setAside: 'CAleg2' })).toEqual({
      setAside: 'CAleg2',
    });
    expect(ResumeCallSchema.safeParse({ setAside: '' }).success).toBe(false);
  });

  test('the response names the call set aside, when there was one', () => {
    const swapped = {
      success: true,
      conversationUuid: 'CAcall1',
      setAside: 'CAcall2',
    };

    expect(VoiceResumeResponseSchema.parse(swapped)).toEqual(swapped);
    expect(
      VoiceResumeResponseSchema.parse({
        success: true,
        conversationUuid: 'CAcall1',
      }),
    ).toEqual({ success: true, conversationUuid: 'CAcall1' });
  });

  test('a call set aside has refusals of its own', () => {
    for (const code of [
      'call-set-aside',
      'not-set-aside',
      'on-call-elsewhere',
      'cannot-hold',
      'two-calls',
    ]) {
      expect(CallControlRefusalSchema.safeParse(code).success).toBe(true);
    }
  });
});
