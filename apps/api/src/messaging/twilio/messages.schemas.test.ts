import { describe, expect, test } from 'vitest';
import { ZodError } from 'zod';
import {
  isReceivedInbound,
  normalizeTwilioInboundEvent,
  normalizeTwilioStatusEvent,
  parseTwilioListedMessage,
  parseTwilioMessagesCreateResponse,
  parseTwilioMessagesErrorResponse,
  toListedInboundEvent,
} from './messages.schemas.js';

const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const SMS_SID = `SM${'d'.repeat(32)}`;
const MMS_SID = `MM${'e'.repeat(32)}`;
const MEDIA_SID = `ME${'f'.repeat(32)}`;

/** A message in the shape the SDK lists it, client and credentials included. */
function listedMessage(overrides: Record<string, unknown> = {}) {
  return {
    sid: SMS_SID,
    accountSid: ACCOUNT_SID,
    from: '+15555550123',
    to: '+15555550100',
    body: 'Hello there',
    direction: 'inbound',
    status: 'received',
    numMedia: '0',
    dateCreated: new Date('2026-04-06T12:00:00.000Z'),
    dateSent: new Date('2026-04-06T12:00:01.000Z'),
    messagingServiceSid: null,
    price: null,
    uri: `/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/${SMS_SID}.json`,
    _version: {
      _domain: {
        twilio: { username: ACCOUNT_SID, password: 'not-a-real-twilio-token' },
      },
    },
    ...overrides,
  };
}

describe('twilio-messages.schemas', () => {
  test('should parse a valid send response payload', () => {
    const parsed = parseTwilioMessagesCreateResponse({
      sid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      status: 'queued',
    });

    expect(parsed.sid).toBe('SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });

  test('should parse a valid error response payload', () => {
    const parsed = parseTwilioMessagesErrorResponse({
      code: 20429,
      message: 'Too Many Requests',
      more_info: 'https://www.twilio.com/docs/api/errors/20429',
      status: 429,
    });

    expect(parsed.code).toBe(20429);
  });

  test('should normalize an inbound MMS webhook payload', () => {
    const parsed = normalizeTwilioInboundEvent({
      MessageSid: 'MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      From: '+15555550123',
      To: '+15555550100',
      Body: 'Photo',
      DateCreated: 'Mon, 06 Apr 2026 12:00:00 +0000',
      OptOutType: 'STOP',
      NumMedia: '1',
      MediaUrl0:
        'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/Media/MEcccccccccccccccccccccccccccccccc',
      MediaContentType0: 'image/png',
    });

    expect(parsed).toEqual({
      provider: 'TWILIO',
      channel: 'MMS',
      providerMessageId: 'MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      providerTimestamp: '2026-04-06T12:00:00.000Z',
      from: '+15555550123',
      to: '+15555550100',
      body: 'Photo',
      keyword: 'STOP',
      media: [
        {
          url: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/Media/MEcccccccccccccccccccccccccccccccc',
          mimeType: 'image/png',
          fileName: 'MEcccccccccccccccccccccccccccccccc',
        },
      ],
      rawPayload: expect.objectContaining({ Body: 'Photo' }),
    });
  });

  test('should normalize national numbers and blank bodies on inbound payloads', () => {
    const parsed = normalizeTwilioInboundEvent({
      SmsSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      From: '(555) 555-0123',
      To: ['+15555550100'],
      Body: '   ',
    });

    expect(parsed).toMatchObject({
      channel: 'SMS',
      providerMessageId: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      from: '+15555550123',
      to: '+15555550100',
      body: null,
      keyword: null,
      media: [],
    });
  });

  test.each(['55501', 'EXAMPLECO'])(
    'should keep the sender %j on an inbound payload as it was sent',
    (from) => {
      // Refusing these answers the webhook 400, and Twilio does not retry a
      // 4xx, so the message would be gone for good.
      const parsed = normalizeTwilioInboundEvent({
        MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        From: from,
        To: '+15555550100',
        Body: 'Your code is 4321',
      });

      expect(parsed).toMatchObject({ from, to: '+15555550100' });
    },
  );

  test('should reject inbound payloads without a message id or a destination number', () => {
    expect(() =>
      normalizeTwilioInboundEvent({ From: '+15555550123', To: '+15555550100' }),
    ).toThrow(ZodError);
    expect(() =>
      normalizeTwilioInboundEvent({
        MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        From: '+15555550123',
        To: 'not-a-number',
      }),
    ).toThrow(ZodError);
  });

  test('should reject an inbound sender too long to be an address', () => {
    expect(() =>
      normalizeTwilioInboundEvent({
        MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        From: 'E'.repeat(65),
        To: '+15555550100',
      }),
    ).toThrow(ZodError);
  });

  test('should normalize a status webhook payload', () => {
    const parsed = normalizeTwilioStatusEvent({
      MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      From: '+15555550100',
      To: '+15555550123',
      MessageStatus: 'undelivered',
      DateCreated: 'Mon, 06 Apr 2026 12:00:05 +0000',
      NumMedia: '1',
      ErrorCode: '30003',
      ErrorMessage: 'Unreachable destination handset',
      ChannelStatusMessage: 'Carrier delivery failure',
    });

    expect(parsed).toEqual({
      provider: 'TWILIO',
      channel: 'MMS',
      providerMessageId: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      providerTimestamp: '2026-04-06T12:00:05.000Z',
      from: '+15555550100',
      to: '+15555550123',
      providerStatus: 'undeliverable',
      clientReference: null,
      errorCode: '30003',
      errorText: 'Unreachable destination handset',
      errorType: 'Carrier delivery failure',
      rawPayload: expect.objectContaining({ MessageStatus: 'undelivered' }),
    });
  });

  test.each([
    ['queued', 'submitted'],
    ['accepted', 'submitted'],
    ['sending', 'submitted'],
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['read', 'delivered'],
    ['undelivered', 'undeliverable'],
    ['failed', 'rejected'],
    ['canceled', 'rejected'],
    ['scheduled', 'submitted'],
  ])('should read a %s callback as %s', (twilioStatus, providerStatus) => {
    expect(
      normalizeTwilioStatusEvent({
        MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        From: '+15555550100',
        To: '+15555550123',
        MessageStatus: twilioStatus,
      }).providerStatus,
    ).toBe(providerStatus);
  });

  test('should date a status callback without a time of its own by when it arrived', () => {
    const parsed = normalizeTwilioStatusEvent(
      {
        MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        From: '+15555550100',
        To: '+15555550123',
        MessageStatus: 'delivered',
      },
      new Date('2026-04-06T12:00:07.000Z'),
    );

    expect(parsed.providerTimestamp).toBe('2026-04-06T12:00:07.000Z');
  });

  test('should reject status payloads without a status', () => {
    expect(() =>
      normalizeTwilioStatusEvent({
        MessageSid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toThrow(ZodError);
  });

  describe('a message listed for the catch-up', () => {
    test('is a missed text only once it is an incoming text Twilio finished receiving', () => {
      expect(isReceivedInbound(listedMessage())).toBe(true);
      expect(
        isReceivedInbound(listedMessage({ direction: 'outbound-api' })),
      ).toBe(false);
      expect(
        isReceivedInbound(listedMessage({ direction: 'outbound-reply' })),
      ).toBe(false);
      expect(isReceivedInbound(listedMessage({ status: 'receiving' }))).toBe(
        false,
      );
      expect(isReceivedInbound(null)).toBe(false);
    });

    test('becomes the event the webhook would have delivered for an SMS', () => {
      const event = toListedInboundEvent(
        parseTwilioListedMessage(listedMessage()),
        [],
      );

      expect(event).toEqual({
        provider: 'TWILIO',
        channel: 'SMS',
        providerMessageId: SMS_SID,
        providerTimestamp: '2026-04-06T12:00:00.000Z',
        from: '+15555550123',
        to: '+15555550100',
        body: 'Hello there',
        keyword: null,
        media: [],
        rawPayload: {
          sid: SMS_SID,
          accountSid: ACCOUNT_SID,
          from: '+15555550123',
          to: '+15555550100',
          body: 'Hello there',
          direction: 'inbound',
          status: 'received',
          numMedia: 0,
          dateCreated: '2026-04-06T12:00:00.000Z',
          messagingServiceSid: null,
          media: [],
        },
      });
    });

    test('keeps the client and its credentials out of the stored payload', () => {
      const event = toListedInboundEvent(
        parseTwilioListedMessage(listedMessage()),
        [],
      );
      const stored = JSON.stringify(event.rawPayload);

      expect(stored).not.toContain('_version');
      expect(stored).not.toContain('not-a-real-twilio-token');
      expect(stored).not.toContain('dateSent');
    });

    test('points an MMS at the media URLs the webhook carries, without .json', () => {
      const message = parseTwilioListedMessage(
        listedMessage({ sid: MMS_SID, numMedia: '1', body: '' }),
      );
      const event = toListedInboundEvent(message, [
        {
          sid: MEDIA_SID,
          parentSid: MMS_SID,
          contentType: 'image/jpeg',
          accountSid: ACCOUNT_SID,
          uri: `/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/${MMS_SID}/Media/${MEDIA_SID}.json`,
        },
      ]);

      expect(event).toMatchObject({
        channel: 'MMS',
        body: null,
        media: [
          {
            url: `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/${MMS_SID}/Media/${MEDIA_SID}`,
            mimeType: 'image/jpeg',
            fileName: MEDIA_SID,
          },
        ],
      });
      expect(event.rawPayload.media).toEqual([
        { sid: MEDIA_SID, contentType: 'image/jpeg' },
      ]);
    });

    test('reads the sender and the line with the webhook’s rules', () => {
      expect(
        parseTwilioListedMessage(
          listedMessage({ from: 'EXAMPLECO', to: '(555) 555-0100' }),
        ),
      ).toMatchObject({ from: 'EXAMPLECO', to: '+15555550100' });
    });

    test.each([
      ['a sid that is not a message', { sid: 'not-a-sid' }],
      ['a line that is not a number', { to: 'EXAMPLECO' }],
      ['no creation date', { dateCreated: null }],
      ['an invalid creation date', { dateCreated: new Date('nope') }],
      ['a media count that is not a count', { numMedia: 'two' }],
    ])('rejects a resource with %s', (_case, overrides) => {
      expect(() => parseTwilioListedMessage(listedMessage(overrides))).toThrow(
        ZodError,
      );
    });

    test('rejects media that belongs to another message', () => {
      const message = parseTwilioListedMessage(
        listedMessage({ sid: MMS_SID, numMedia: '1' }),
      );

      expect(() =>
        toListedInboundEvent(message, [
          { sid: MEDIA_SID, parentSid: SMS_SID, contentType: 'image/jpeg' },
        ]),
      ).toThrow(ZodError);
    });
  });
});
