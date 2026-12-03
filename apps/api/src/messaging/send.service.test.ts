import type { PrismaClient } from '@repo/db';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { MessageConversationService } from './conversation.service.js';
import { MessagingMediaError } from './media.service.js';
import { MessageSendService } from './send.service.js';
import type { MessageSenderService } from './sender.service.js';
import { normalizeTwilioStatusEvent } from './twilio/messages.schemas.js';
import {
  TwilioMessagesApiError,
  TwilioMessagesTransportError,
} from './twilio/messages.service.js';

const SENDER_NUMBER = '+15555550100';
const CONTACT_NUMBER = '+15555550123';

describe('MessageSendService', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  test('should create a conversation-backed outbound message for a raw number send', async () => {
    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: '(555) 555-0123',
      body: 'Hello there',
      idempotencyKey: 'sms-1',
    });

    expect(harness.conversationService.findOrCreateFor).toHaveBeenCalledWith(
      CONTACT_NUMBER,
      { id: 'phone-1', userId: 'user-1', departmentId: null },
      expect.any(Object),
    );
    expect(harness.messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'PENDING',
          direction: 'OUTBOUND',
          channel: 'SMS',
          clientReference: 'sms-1',
        }),
      }),
    );
    expect(harness.transport.sendSms).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      outcome: 'sent',
      conversationId: 'conversation-1',
      message: {
        id: 'message-1',
        conversationId: 'conversation-1',
        direction: 'OUTBOUND',
        channel: 'SMS',
        status: 'ACCEPTED',
        body: 'Hello there',
        from: SENDER_NUMBER,
        to: CONTACT_NUMBER,
        failureCode: null,
        failureReason: null,
        // Twilio taking the request is not the carrier taking the text.
        sentAt: null,
        deliveredAt: null,
        failedAt: null,
        createdAt: '2026-04-02T12:00:00.000Z',
        attachments: [],
      },
    });
  });

  test('should send within an existing conversation without creating a new conversation', async () => {
    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-2',
    });

    expect(
      harness.conversationService.getAccessibleRecordForUser,
    ).toHaveBeenCalledWith('user-1', 'conversation-1', expect.any(Object));
    expect(harness.conversationService.findOrCreateFor).not.toHaveBeenCalled();
    expect(result.outcome).toBe('sent');
  });

  test('should send from a department-owned sender', async () => {
    harness.senderService.getAllowedSmsSender.mockResolvedValueOnce({
      id: 'phone-2',
      phoneNumber: '+15555550111',
      label: 'Billing',
      isPrimary: true,
      smsEnabled: true,
      mmsEnabled: true,
      userId: null,
      departmentId: 'department-1',
    });
    harness.conversationService.findOrCreateFor.mockResolvedValueOnce(
      buildConversation({
        id: 'conversation-2',
        contactId: 'contact-2',
        sourcePhoneNumberId: 'phone-2',
        userId: null,
        departmentId: 'department-1',
        contact: {
          id: 'contact-2',
          name: 'Customer',
          phoneNumber: '+15555550124',
        },
        sourcePhoneNumber: {
          id: 'phone-2',
          phoneNumber: '+15555550111',
          label: 'Billing',
          userId: null,
          departmentId: 'department-1',
        },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-2',
      to: '+15555550124',
      body: 'Hello from billing',
      idempotencyKey: 'sms-department-1',
    });

    expect(harness.conversationService.findOrCreateFor).toHaveBeenCalledWith(
      '+15555550124',
      { id: 'phone-2', userId: null, departmentId: 'department-1' },
      expect.any(Object),
    );
    expect(result).toMatchObject({
      outcome: 'sent',
      message: { from: '+15555550111' },
    });
  });

  test('should send a valid outbound MMS', async () => {
    const result = await harness.service.sendMms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Photo',
      attachmentIds: ['prepared-1'],
      idempotencyKey: 'mms-1',
    });

    expect(harness.mediaService.getPreparedMediaForSend).toHaveBeenCalledWith(
      'user-1',
      'prepared-1',
    );
    expect(harness.transport.sendMms).toHaveBeenCalledWith({
      from: SENDER_NUMBER,
      to: CONTACT_NUMBER,
      text: 'Photo',
      clientReference: 'mms-1',
      mediaUrl: 'https://api.example.com/media/prepared-1',
      mediaType: 'image/png',
    });
    expect(
      harness.mediaService.promotePreparedMediaToMessage,
    ).toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: 'sent',
      message: {
        channel: 'MMS',
        attachments: [expect.objectContaining({ id: 'media-1' })],
      },
    });
  });

  test('should refuse sends when the sender is not allowed', async () => {
    harness.senderService.getAllowedSmsSender.mockResolvedValueOnce(null);

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-404',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-3',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'sender_not_found',
      detail: 'Sender number not found',
    });
    expect(harness.messageCreate).not.toHaveBeenCalled();
  });

  test('should refuse MMS sends when the sender is not MMS-capable', async () => {
    harness.senderService.getAllowedMmsSender.mockResolvedValueOnce(null);

    const result = await harness.service.sendMms('user-1', {
      fromPhoneNumberId: 'phone-404',
      to: CONTACT_NUMBER,
      body: 'Photo',
      attachmentIds: ['prepared-1'],
      idempotencyKey: 'mms-2',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'sender_not_found',
      detail: 'Sender number not found',
    });
  });

  test('should refuse MMS sends when the attachment cannot be used', async () => {
    harness.mediaService.getPreparedMediaForSend.mockRejectedValueOnce(
      new MessagingMediaError('expired', 'Prepared media has expired'),
    );

    const result = await harness.service.sendMms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Photo',
      attachmentIds: ['prepared-1'],
      idempotencyKey: 'mms-expired',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'attachment_unavailable',
      detail: 'Prepared media has expired',
    });
    expect(harness.transport.sendMms).not.toHaveBeenCalled();
  });

  test('should refuse sends when the conversation sender does not match', async () => {
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        sourcePhoneNumberId: 'phone-2',
        sourcePhoneNumber: {
          id: 'phone-2',
          phoneNumber: '+15555550150',
          label: 'Sales',
          userId: 'user-1',
          departmentId: null,
        },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-4',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'sender_mismatch',
      detail: 'Conversation sender does not match fromPhoneNumberId',
    });
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test('should refuse a reply in a thread started before the line changed hands', async () => {
    // The line moved from one department to another and the sender is in
    // both: they can still read the old thread and still send on the line,
    // but a message now belongs to the new department's thread.
    harness.senderService.getAllowedSmsSender.mockResolvedValueOnce({
      ...buildSender({ mmsEnabled: true }),
      userId: null,
      departmentId: 'dept-support',
    });
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        userId: null,
        departmentId: 'dept-sales',
        sourcePhoneNumber: {
          ...buildConversation().sourcePhoneNumber,
          userId: null,
          departmentId: 'dept-support',
        },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-reassigned',
    });

    expect(result).toMatchObject({
      outcome: 'refused',
      reason: 'line_reassigned',
    });
    expect(harness.messageCreate).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test('should judge the thread by who holds the line when the message is filed', async () => {
    // The sender was looked up while the line was still the user's own; it
    // was reassigned before the send transaction read the thread and its line.
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        sourcePhoneNumber: {
          ...buildConversation().sourcePhoneNumber,
          userId: 'user-2',
          departmentId: null,
        },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-reassigned-meanwhile',
    });

    expect(result).toMatchObject({
      outcome: 'refused',
      reason: 'line_reassigned',
    });
    expect(harness.messageCreate).not.toHaveBeenCalled();
  });

  test('should refuse a reply on a line nobody holds any more without suggesting a new conversation', async () => {
    // Given up after the sender was looked up: there is no owner whose
    // conversation a new message could start, so the refusal says so.
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        sourcePhoneNumber: {
          ...buildConversation().sourcePhoneNumber,
          userId: null,
          departmentId: null,
        },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-line-given-up',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'line_reassigned',
      detail: 'This number is no longer assigned to anyone; nothing was sent',
    });
    expect(harness.messageCreate).not.toHaveBeenCalled();
  });

  test('should answer a retried reply that was already sent, though the line changed hands since', async () => {
    harness.setStoredMessage(
      buildStoredMessage({
        status: 'ACCEPTED',
        sentAt: new Date('2026-04-02T12:00:05.000Z'),
      }),
    );
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        sourcePhoneNumber: {
          ...buildConversation().sourcePhoneNumber,
          userId: 'user-2',
          departmentId: null,
        },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-retried-reply',
    });

    expect(result).toMatchObject({
      outcome: 'deduplicated',
      conversationId: 'conversation-1',
      message: { status: 'ACCEPTED' },
    });
    expect(harness.messageCreate).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test('should answer a retried new message from the thread its first attempt was filed in', async () => {
    // The first attempt went to another of the reader's threads with this
    // contact on this line, the one its owner had before a handover.
    harness.setStoredMessage(
      buildStoredMessage({
        conversationId: 'conversation-before-handover',
        status: 'ACCEPTED',
        sentAt: new Date('2026-04-02T12:00:05.000Z'),
      }),
      'sms-retried-new-message',
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-retried-new-message',
    });

    expect(result).toMatchObject({
      outcome: 'deduplicated',
      conversationId: 'conversation-before-handover',
      message: { status: 'ACCEPTED' },
    });
    expect(harness.conversationService.findOrCreateFor).not.toHaveBeenCalled();
    expect(harness.messageCreate).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test('should refuse a retried new message whose first attempt sits in a thread the writer cannot read', async () => {
    // The first attempt went out in somebody else's thread with this contact
    // on this line; sending the retry would reach the contact twice, and
    // answering it would show that thread.
    harness.setStoredMessage(
      buildStoredMessage({
        conversationId: 'conversation-of-user-2',
        status: 'ACCEPTED',
        sentAt: new Date('2026-04-02T12:00:05.000Z'),
      }),
      'sms-retried-new-message',
      'user-2',
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-retried-new-message',
    });

    expect(result).toMatchObject({
      outcome: 'refused',
      reason: 'draft_already_sent',
    });
    expect(result).not.toHaveProperty('message');
    expect(harness.conversationService.findOrCreateFor).not.toHaveBeenCalled();
    expect(harness.messageCreate).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test.each(['FAILED', 'REJECTED'] as const)(
    'should send a retried new message whose first attempt, %s, sits in a thread the writer cannot read',
    async (status) => {
      // The writer cannot see that failure, and a refusal would keep the draft
      // on its key for good.
      harness.setStoredMessage(
        buildStoredMessage({
          conversationId: 'conversation-of-user-2',
          status,
          sentAt: null,
        }),
        'sms-retried-new-message',
        'user-2',
      );

      const result = await harness.service.sendSms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to: CONTACT_NUMBER,
        body: 'Hello there',
        idempotencyKey: 'sms-retried-new-message',
      });

      expect(result.outcome).toBe('sent');
      expect(harness.transport.sendSms).toHaveBeenCalledTimes(1);
    },
  );

  test.each([
    {
      other: 'contact',
      to: '+15555550145',
      idempotencyKey: 'sms-retried-new-message',
    },
    { other: 'draft', to: CONTACT_NUMBER, idempotencyKey: 'sms-another-draft' },
  ])(
    'should send a new message whose key was only used with another $other',
    async ({ to, idempotencyKey }) => {
      harness.setStoredMessage(
        buildStoredMessage({
          conversationId: 'conversation-before-handover',
          status: 'ACCEPTED',
          sentAt: new Date('2026-04-02T12:00:05.000Z'),
        }),
        'sms-retried-new-message',
      );

      const result = await harness.service.sendSms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to,
        body: 'Hello there',
        idempotencyKey,
      });

      expect(result.outcome).toBe('sent');
      expect(harness.transport.sendSms).toHaveBeenCalledTimes(1);
    },
  );

  test('should judge a new message by who holds the line when it is filed', async () => {
    // The same race on a new message: the sender was looked up as the line's
    // owner, and by the time the send transaction reads the line it belongs
    // to somebody else. Nothing may be filed under anybody.
    harness.setLine({ id: 'phone-1', userId: 'user-2', departmentId: null });

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-new-reassigned-meanwhile',
    });

    expect(result).toMatchObject({
      outcome: 'refused',
      reason: 'line_reassigned',
    });
    expect(harness.conversationService.findOrCreateFor).not.toHaveBeenCalled();
    expect(harness.messageCreate).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test.each([
    ['given up', { id: 'phone-1', userId: null, departmentId: null }],
    ['released or deleted', null],
  ])(
    'should refuse a new message on a line %s while it was being sent',
    async (_, line) => {
      harness.setLine(line);

      const result = await harness.service.sendSms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to: CONTACT_NUMBER,
        body: 'Hello there',
        idempotencyKey: 'sms-new-line-gone-meanwhile',
      });

      // Nobody took the line over, so the refusal does not say it changed
      // hands.
      expect(result).toEqual({
        outcome: 'refused',
        reason: 'line_reassigned',
        detail: 'This number is no longer assigned to anyone; nothing was sent',
      });
      expect(
        harness.conversationService.findOrCreateFor,
      ).not.toHaveBeenCalled();
      expect(harness.transport.sendSms).not.toHaveBeenCalled();
    },
  );

  test('should read the line in the send transaction, as an active line', async () => {
    await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-line-read',
    });

    expect(harness.phoneNumberFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'phone-1', deletedAt: null, status: 'ACTIVE' },
      }),
    );
  });

  test('should refuse sends when the conversation is not accessible', async () => {
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      null,
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-403',
      body: 'Hello there',
      idempotencyKey: 'sms-inaccessible',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'conversation_not_found',
      detail: 'Message conversation not found',
    });
  });

  test('should persist a failed message and skip the provider for suppressed recipients', async () => {
    harness.messageSuppressionFindFirst.mockResolvedValueOnce({
      keyword: 'STOP',
      reason: 'Recipient requested opt-out',
    });

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-5',
    });

    expect(result).toMatchObject({
      outcome: 'suppressed',
      conversationId: 'conversation-1',
      message: {
        status: 'FAILED',
        failureCode: 'recipient_suppressed',
        failureReason: 'Recipient requested opt-out',
      },
    });
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
    expect(harness.storedMessage()).toMatchObject({
      status: 'FAILED',
      failureCode: 'recipient_suppressed',
    });
  });

  test('should refuse invalid raw destination numbers before touching the conversation', async () => {
    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: 'abc',
      body: 'Hello there',
      idempotencyKey: 'sms-invalid-destination',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'invalid_destination',
      detail:
        'Phone number must be a valid E.164 or 10-digit North American number',
    });
    expect(harness.conversationService.findOrCreateFor).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test('should refuse a reply to a sender the provider cannot deliver to', async () => {
    // A service that texts from its own name has no address an answer could go
    // to, so the send is refused here instead of at the provider.
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        contact: { id: 'contact-3', name: null, phoneNumber: 'EXAMPLECO' },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'Hello there',
      idempotencyKey: 'sms-undeliverable',
    });

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'undeliverable_destination',
      detail: 'This sender cannot receive replies',
    });
    expect(harness.messageCreate).not.toHaveBeenCalled();
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  test('should allow a reply to a short code', async () => {
    harness.conversationService.getAccessibleRecordForUser.mockResolvedValueOnce(
      buildConversation({
        contact: { id: 'contact-4', name: null, phoneNumber: '55501' },
      }),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      conversationId: 'conversation-1',
      body: 'STOP',
      idempotencyKey: 'sms-short-code',
    });

    expect(result.outcome).toBe('sent');
    expect(harness.transport.sendSms).toHaveBeenCalledWith(
      expect.objectContaining({ to: '55501' }),
    );
  });

  test('should persist rejected provider responses', async () => {
    harness.transport.sendSms.mockRejectedValueOnce(
      new TwilioMessagesApiError(
        'The destination number is not reachable via Twilio',
        {
          request: {
            To: CONTACT_NUMBER,
            From: SENDER_NUMBER,
            Body: 'Hello there',
          },
          responseStatus: 400,
          responseBody: JSON.stringify({
            code: 21614,
            message: 'The destination number is not reachable via Twilio',
            more_info: 'https://www.twilio.com/docs/api/errors/21614',
            status: 400,
          }),
          responseHeaders: {
            'twilio-request-id': 'request-6',
          },
          requestId: 'request-6',
          error: {
            code: 21614,
            message: 'The destination number is not reachable via Twilio',
            more_info: 'https://www.twilio.com/docs/api/errors/21614',
            status: 400,
          },
        },
      ),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-6',
    });

    expect(result).toMatchObject({
      outcome: 'provider_rejected',
      reason: 'The destination number is not reachable via Twilio',
      message: { status: 'REJECTED', failureCode: '21614' },
    });
    expect(harness.storedMessage()).toMatchObject({
      status: 'REJECTED',
      failureCode: '21614',
      failureReason: 'The destination number is not reachable via Twilio',
    });
    expect(harness.messageUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          providerPayload: expect.objectContaining({
            responseStatus: 400,
            error: expect.objectContaining({ code: '21614' }),
          }),
        }),
      }),
    );
  });

  test.each([
    { responseStatus: 429, code: 20429, message: 'Too Many Requests' },
    { responseStatus: 503, code: 20503, message: 'Service Unavailable' },
  ])(
    'should persist a send Twilio answered $responseStatus as failed under a code of its own, keeping what Twilio answered',
    async ({ responseStatus, code, message }) => {
      const responseBody = JSON.stringify({
        code,
        message,
        status: responseStatus,
      });
      harness.transport.sendSms.mockRejectedValueOnce(
        new TwilioMessagesApiError(message, {
          request: {},
          responseStatus,
          responseBody,
          responseHeaders: {},
          requestId: `request-${responseStatus}`,
          error: { code, message, status: responseStatus },
        }),
      );

      const result = await harness.service.sendSms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to: CONTACT_NUMBER,
        body: 'Hello there',
        idempotencyKey: `sms-${responseStatus}`,
      });

      expect(result).toMatchObject({
        outcome: 'provider_failed',
        reason: message,
        message: {
          status: 'FAILED',
          failureCode: 'provider_temporary_error',
          failureReason: message,
          sentAt: null,
        },
      });
      expect(harness.storedMessage()).toMatchObject({
        status: 'FAILED',
        failureCode: 'provider_temporary_error',
        failureReason: message,
      });
      expect(harness.messageUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            providerPayload: expect.objectContaining({
              responseStatus,
              requestId: `request-${responseStatus}`,
              error: expect.objectContaining({
                code: String(code),
                responseBody,
              }),
            }),
          }),
        }),
      );
    },
  );

  test('should persist failed transport errors', async () => {
    harness.transport.sendSms.mockRejectedValueOnce(
      new TwilioMessagesTransportError(
        'Twilio Messages API returned invalid JSON',
        {
          request: {
            To: CONTACT_NUMBER,
            From: SENDER_NUMBER,
            Body: 'Hello there',
          },
          responseBody: 'not-json',
          responseStatus: 502,
        },
      ),
    );

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-7',
    });

    expect(result).toMatchObject({
      outcome: 'provider_failed',
      reason: 'Twilio Messages API returned invalid JSON',
    });
    expect(harness.storedMessage()).toMatchObject({
      status: 'FAILED',
      failureCode: 'provider_transport_error',
      failureReason: 'Twilio Messages API returned invalid JSON',
    });
  });

  test('should propagate unexpected errors without marking the message failed', async () => {
    harness.transport.sendSms.mockRejectedValueOnce(new TypeError('boom'));

    await expect(
      harness.service.sendSms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to: CONTACT_NUMBER,
        body: 'Hello there',
        idempotencyKey: 'sms-unexpected',
      }),
    ).rejects.toThrow('boom');

    expect(harness.storedMessage()).toMatchObject({ status: 'PENDING' });
  });

  test('should not mark a message failed when media promotion fails after provider acceptance', async () => {
    harness.mediaService.promotePreparedMediaToMessage.mockRejectedValueOnce(
      new Error('disk full'),
    );

    await expect(
      harness.service.sendMms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to: CONTACT_NUMBER,
        body: 'Photo',
        attachmentIds: ['prepared-1'],
        idempotencyKey: 'mms-promotion-failure',
      }),
    ).rejects.toThrow('disk full');

    expect(harness.transport.sendMms).toHaveBeenCalledTimes(1);
    expect(harness.storedMessage()).toMatchObject({
      status: 'ACCEPTED',
      failureCode: null,
    });
  });

  test('should return an existing message on idempotent replay and avoid a second provider call', async () => {
    const first = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-8',
    });
    const second = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-8',
    });

    expect(first.outcome).toBe('sent');
    expect(second).toMatchObject({
      outcome: 'deduplicated',
      message: { status: 'ACCEPTED' },
    });
    expect(harness.transport.sendSms).toHaveBeenCalledTimes(1);
  });

  test('should reload the existing message when a duplicate token races on create', async () => {
    // Another request with the same key files its message after this one
    // looked for it and before this one's insert.
    harness.messageCreate.mockImplementationOnce(async () => {
      harness.setStoredMessage(
        buildStoredMessage({
          status: 'ACCEPTED',
          sentAt: new Date('2026-04-02T12:00:05.000Z'),
        }),
        'sms-9',
      );
      throw { code: 'P2002' };
    });

    const result = await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-9',
    });

    expect(result).toMatchObject({
      outcome: 'deduplicated',
      message: { status: 'ACCEPTED' },
    });
    expect(harness.transport.sendSms).not.toHaveBeenCalled();
  });

  describe('a status callback that arrived before the send stored its id', () => {
    const SMS_SID = buildAccepted('SMS').providerMessageId;
    const send = (idempotencyKey: string) =>
      harness.service.sendSms('user-1', {
        fromPhoneNumberId: 'phone-1',
        to: CONTACT_NUMBER,
        body: 'Hello there',
        idempotencyKey,
      });
    /** A status callback's form body as Twilio posts it. */
    const callback = (
      fields: Record<string, string>,
    ): Record<string, string> => ({
      MessageSid: SMS_SID,
      From: SENDER_NUMBER,
      To: CONTACT_NUMBER,
      ...fields,
    });

    test('should end the message delivered when the early callback said so', async () => {
      harness.addOrphanedStatus(
        callback({
          MessageStatus: 'delivered',
          DateUpdated: 'Thu, 02 Apr 2026 12:00:01 +0000',
        }),
        new Date('2026-04-02T12:00:02.000Z'),
      );

      const result = await send('sms-orphan-delivered');

      expect(result).toMatchObject({
        outcome: 'sent',
        message: {
          status: 'DELIVERED',
          deliveredAt: '2026-04-02T12:00:01.000Z',
          // A delivered text was sent, though no "sent" report came.
          sentAt: '2026-04-02T12:00:01.000Z',
        },
      });
      expect(harness.providerEvents()).toEqual([
        expect.objectContaining({
          processingState: 'PROCESSED',
          processingError: null,
          messageId: 'message-1',
        }),
      ]);
    });

    test('should end the message failed, with its code, when the early callback said it failed', async () => {
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'undelivered', ErrorCode: '30006' }),
        new Date('2026-04-02T12:00:01.000Z'),
      );

      const result = await send('sms-orphan-failed');

      expect(result).toMatchObject({
        outcome: 'sent',
        message: { status: 'FAILED', failureCode: '30006' },
      });
    });

    test('should date a sent report by when it arrived and read the text as sent', async () => {
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'sent' }),
        new Date('2026-04-02T12:00:01.000Z'),
      );

      const result = await send('sms-orphan-sent');

      expect(result).toMatchObject({
        message: { status: 'ACCEPTED', sentAt: '2026-04-02T12:00:01.000Z' },
      });
    });

    test('should keep a delivery that arrived before a sent report, both undated', async () => {
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'delivered' }),
        new Date('2026-04-02T12:00:01.000Z'),
      );
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'sent' }),
        new Date('2026-04-02T12:00:02.000Z'),
      );

      const result = await send('sms-orphan-delivered-then-sent');

      expect(result).toMatchObject({
        message: {
          status: 'DELIVERED',
          // The callback's arrival, not the moment it was replayed.
          deliveredAt: '2026-04-02T12:00:01.000Z',
        },
      });
      expect(harness.providerEvents()).toEqual([
        expect.objectContaining({
          processingState: 'PROCESSED',
          processingError: null,
          messageId: 'message-1',
        }),
        expect.objectContaining({
          processingState: 'PROCESSED',
          processingError: null,
          messageId: 'message-1',
        }),
      ]);
    });

    test('should apply every callback in the order they arrived', async () => {
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'delivered' }),
        new Date('2026-04-02T12:00:03.000Z'),
      );
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'sent' }),
        new Date('2026-04-02T12:00:02.000Z'),
      );

      const result = await send('sms-orphan-sent-then-delivered');

      expect(result).toMatchObject({
        message: {
          status: 'DELIVERED',
          sentAt: '2026-04-02T12:00:02.000Z',
          deliveredAt: '2026-04-02T12:00:03.000Z',
        },
      });
    });

    test('should leave alone a callback for another message', async () => {
      harness.addOrphanedStatus(
        callback({
          MessageSid: `SM${'c'.repeat(32)}`,
          MessageStatus: 'delivered',
        }),
        new Date('2026-04-02T12:00:01.000Z'),
      );

      const result = await send('sms-orphan-other');

      expect(result).toMatchObject({ message: { status: 'ACCEPTED' } });
      expect(harness.providerEvents()).toEqual([
        expect.objectContaining({ processingState: 'ORPHANED' }),
      ]);
    });

    test('should keep the provider id and succeed when the replay fails', async () => {
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'delivered' }),
        new Date('2026-04-02T12:00:01.000Z'),
      );
      harness.messageProviderEventFindMany.mockRejectedValueOnce(
        new Error('Transaction already closed'),
      );

      const result = await send('sms-orphan-replay-fails');

      expect(result).toMatchObject({
        outcome: 'sent',
        message: { status: 'ACCEPTED' },
      });
      expect(harness.messageUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'ACCEPTED',
            providerMessageId: SMS_SID,
          }),
        }),
      );
      expect(harness.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'message-1',
          providerMessageId: SMS_SID,
        }),
        'Could not apply status callbacks that arrived before the send was stored',
      );
      expect(harness.providerEvents()).toEqual([
        expect.objectContaining({ processingState: 'ORPHANED' }),
      ]);
    });

    test('should answer a sent text when it cannot be read again after the replay', async () => {
      harness.addOrphanedStatus(
        callback({ MessageStatus: 'delivered' }),
        new Date('2026-04-02T12:00:01.000Z'),
      );
      harness.messageFindUniqueOrThrow.mockRejectedValueOnce(
        new Error('Connection lost'),
      );

      const result = await send('sms-orphan-read-fails');

      // The text is with Twilio: an error here would invite a second send.
      expect(result).toMatchObject({
        outcome: 'sent',
        message: { id: 'message-1', status: 'ACCEPTED' },
      });
      expect(harness.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'message-1' }),
        'Could not read a sent message again after applying its status callbacks',
      );
    });

    test('should not read a text again when no callback was waiting for it', async () => {
      await send('sms-no-orphan');

      expect(harness.messageFindUniqueOrThrow).not.toHaveBeenCalled();
    });
  });

  test('should never log phone numbers or message bodies', async () => {
    await harness.service.sendSms('user-1', {
      fromPhoneNumberId: 'phone-1',
      to: CONTACT_NUMBER,
      body: 'Hello there',
      idempotencyKey: 'sms-log',
    });

    const logged = JSON.stringify([
      ...harness.log.info.mock.calls,
      ...harness.log.warn.mock.calls,
      ...harness.log.error.mock.calls,
    ]);

    expect(harness.log.info).toHaveBeenCalled();
    expect(logged).not.toContain('5550123');
    expect(logged).not.toContain('5550100');
    expect(logged).not.toContain('Hello there');
  });
});

function createHarness() {
  let storedMessage: ReturnType<typeof buildStoredMessage> | null = null;
  let storedClientReference: string | null = null;
  let storedThreadOwner = 'user-1';

  const senderService = {
    getAllowedSmsSender: vi.fn<MessageSenderService['getAllowedSmsSender']>(
      async () => buildSender({ mmsEnabled: false }),
    ),
    getAllowedMmsSender: vi.fn<MessageSenderService['getAllowedMmsSender']>(
      async () => buildSender({ mmsEnabled: true }),
    ),
  };
  const conversationService = {
    getAccessibleRecordForUser: vi.fn<
      MessageConversationService['getAccessibleRecordForUser']
    >(async () => buildConversation()),
    findOrCreateFor: vi.fn<MessageConversationService['findOrCreateFor']>(
      async () => buildConversation(),
    ),
  };
  const mediaService = {
    getPreparedMediaForSend: vi.fn(async () => ({
      id: 'prepared-1',
      publicUrl: 'https://api.example.com/media/prepared-1',
      mimeType: 'image/png',
      fileName: 'image.png',
      sizeBytes: 128_000,
      expiresAt: new Date('2026-04-06T13:00:00.000Z'),
      uploadedAt: new Date('2026-04-06T12:00:00.000Z'),
      consumedAt: null,
    })),
    promotePreparedMediaToMessage: vi.fn(async () => {
      if (storedMessage) {
        storedMessage = buildStoredMessage({
          ...storedMessage,
          channel: 'MMS',
          attachments: [
            {
              id: 'media-1',
              storageUrl: 'https://api.example.com/media/messages/media-1',
              originalUrl: null,
              mimeType: 'image/png',
              fileName: 'image.png',
              sizeBytes: 128_000,
              createdAt: new Date('2026-04-06T12:00:01.000Z'),
            },
          ],
        });
      }

      return {};
    }),
  };
  const transport = {
    sendSms: vi.fn(async () => buildAccepted('SMS')),
    sendMms: vi.fn(async () => buildAccepted('MMS')),
    // Orphans are stored as Twilio posted them, so they are read back the
    // way the transport reads them.
    normalizeStatusEvent: vi.fn(normalizeTwilioStatusEvent),
  };
  /** Status callbacks stored before any message carried their provider id. */
  const providerEvents: Array<{
    id: string;
    providerMessageId: string;
    processingState: string;
    processingError: string | null;
    messageId: string | null;
    payload: Record<string, string>;
    createdAt: Date;
  }> = [];
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const messageFindUnique = vi.fn(async () => storedMessage);
  const messageFindUniqueOrThrow = vi.fn(async () => {
    if (!storedMessage) {
      throw new Error('Message not found');
    }
    return storedMessage;
  });
  const messageCreate = vi.fn(async ({ data }) => {
    storedClientReference = data.clientReference;
    storedMessage = buildStoredMessage({
      conversationId: data.conversationId,
      status: data.status,
      body: data.body,
      from: data.from,
      to: data.to,
      channel: data.channel,
      failureCode: data.failureCode ?? null,
      failureReason: data.failureReason ?? null,
      failedAt: data.failedAt ?? null,
    });

    return storedMessage;
  });
  const messageUpdate = vi.fn(async ({ data }) => {
    if (!storedMessage) {
      throw new Error('Message not found');
    }

    storedMessage = buildStoredMessage({
      ...storedMessage,
      status:
        ('status' in data ? data.status : storedMessage.status) ??
        storedMessage.status,
      failureCode:
        'failureCode' in data
          ? (data.failureCode ?? null)
          : storedMessage.failureCode,
      failureReason:
        'failureReason' in data
          ? (data.failureReason ?? null)
          : storedMessage.failureReason,
      sentAt: 'sentAt' in data ? (data.sentAt ?? null) : storedMessage.sentAt,
      failedAt:
        'failedAt' in data ? (data.failedAt ?? null) : storedMessage.failedAt,
    });

    return storedMessage;
  });
  // A guarded status write: it applies only while the message is in one of
  // the statuses named in its `where`.
  const messageUpdateMany = vi.fn(
    async ({
      where,
      data,
    }: {
      where: { id: string; status: { in: string[] }; sentAt?: null };
      data: {
        status: ReturnType<typeof buildStoredMessage>['status'];
        failureCode?: string | null;
        failureReason?: string | null;
        sentAt?: Date;
        deliveredAt?: Date;
        failedAt?: Date;
      };
    }) => {
      if (
        !storedMessage ||
        storedMessage.id !== where.id ||
        !where.status.in.includes(storedMessage.status) ||
        (where.sentAt === null && storedMessage.sentAt !== null)
      ) {
        return { count: 0 };
      }
      storedMessage = buildStoredMessage({
        ...storedMessage,
        status: data.status,
        sentAt: data.sentAt ?? storedMessage.sentAt,
        deliveredAt: data.deliveredAt ?? storedMessage.deliveredAt,
        failureCode:
          data.failureCode === undefined
            ? storedMessage.failureCode
            : data.failureCode,
        failureReason:
          data.failureReason === undefined
            ? storedMessage.failureReason
            : data.failureReason,
        failedAt: data.failedAt ?? storedMessage.failedAt,
      });
      return { count: 1 };
    },
  );
  // In arrival order, as the replay asks for them.
  const messageProviderEventFindMany = vi.fn(
    async ({
      where,
    }: {
      where: { providerMessageId: string; processingState: string };
    }) =>
      providerEvents
        .filter(
          (event) =>
            event.providerMessageId === where.providerMessageId &&
            event.processingState === where.processingState,
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
  );
  const fileProviderEvents = (
    ids: string[],
    data: {
      processingState: string;
      processingError: string | null;
      messageId: string;
    },
  ) => {
    for (const event of providerEvents) {
      if (ids.includes(event.id)) {
        Object.assign(event, {
          processingState: data.processingState,
          processingError: data.processingError,
          messageId: data.messageId,
        });
      }
    }
  };
  const messageConversationUpdate = vi.fn(async () => ({}));
  // The harness keeps one message, in a thread of `storedThreadOwner`'s with
  // the contact it went to on `phone-1`, under the key it was sent with. Only
  // a lookup that names each of those finds that thread; one without a scope
  // finds it whoever owns it, and one that leaves out statuses skips it when
  // the message has one of them.
  const messageConversationFindFirst = vi.fn(
    async ({ where }: { where: EarlierMessageLookup }) => {
      const message = storedMessage;
      const found =
        message !== null &&
        (where.OR === undefined ||
          where.OR.some((scope) => scope.userId === storedThreadOwner)) &&
        where.sourcePhoneNumberId === 'phone-1' &&
        where.contact.phoneNumber === message.to &&
        where.messages.some.clientReference === storedClientReference &&
        !where.messages.some.status?.notIn.includes(message.status);

      return found ? { id: message.conversationId } : null;
    },
  );
  const messageSuppressionFindFirst = vi.fn(async (): Promise<unknown> => null);
  // The lines as the send transaction reads them; by default each is held by
  // the owner its sender was loaded with.
  const lines = new Map<string, LineRow | null>([
    ['phone-1', { id: 'phone-1', userId: 'user-1', departmentId: null }],
    ['phone-2', { id: 'phone-2', userId: null, departmentId: 'department-1' }],
  ]);
  const phoneNumberFindFirst = vi.fn(
    async ({ where }: { where: { id: string } }) => lines.get(where.id) ?? null,
  );

  const transaction = {
    phoneNumber: {
      findFirst: phoneNumberFindFirst,
    },
    message: {
      findUnique: messageFindUnique,
      create: messageCreate,
      update: messageUpdate,
      updateMany: messageUpdateMany,
    },
    messageProviderEvent: {
      findMany: messageProviderEventFindMany,
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Parameters<typeof fileProviderEvents>[1];
        }) => fileProviderEvents([where.id], data),
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: { in: string[] } };
          data: Parameters<typeof fileProviderEvents>[1];
        }) => fileProviderEvents(where.id.in, data),
      ),
    },
    messageConversation: {
      findFirst: messageConversationFindFirst,
      update: messageConversationUpdate,
    },
    messageSuppression: {
      findFirst: messageSuppressionFindFirst,
    },
    userDepartment: {
      findMany: vi.fn(async () => []),
    },
  };
  const db = {
    $transaction: async (callback: (tx: typeof transaction) => unknown) =>
      callback(transaction),
    message: {
      findUnique: messageFindUnique,
      findUniqueOrThrow: messageFindUniqueOrThrow,
      update: messageUpdate,
    },
  } as unknown as PrismaClient;

  const service = new MessageSendService({
    db,
    transport: transport as never,
    senderService: senderService as never,
    conversationService: conversationService as never,
    mediaService: mediaService as never,
    log,
  });

  return {
    service,
    senderService,
    conversationService,
    mediaService,
    transport,
    log,
    messageFindUnique,
    messageFindUniqueOrThrow,
    messageCreate,
    messageUpdate,
    messageProviderEventFindMany,
    messageSuppressionFindFirst,
    messageConversationFindFirst,
    phoneNumberFindFirst,
    /** Changes how the send transaction will find `phone-1`. */
    setLine: (line: LineRow | null) => {
      lines.set('phone-1', line);
    },
    storedMessage: () => storedMessage,
    providerEvents: () => providerEvents,
    /**
     * A status callback that arrived before any message had its provider id,
     * stored as Twilio posted it.
     */
    addOrphanedStatus: (payload: Record<string, string>, receivedAt: Date) => {
      providerEvents.push({
        id: `event-${providerEvents.length + 1}`,
        providerMessageId: payload.MessageSid ?? '',
        processingState: 'ORPHANED',
        processingError: 'No message found for provider message id',
        messageId: null,
        payload,
        createdAt: receivedAt,
      });
    },
    /**
     * Stores a message as if an earlier request had sent it with
     * `clientReference`, in a thread that `threadOwner` holds.
     */
    setStoredMessage: (
      message: ReturnType<typeof buildStoredMessage>,
      clientReference: string | null = null,
      threadOwner = 'user-1',
    ) => {
      storedMessage = message;
      storedClientReference = clientReference;
      storedThreadOwner = threadOwner;
    },
  };
}

/** The shape of the send's search for a new message it may already have filed. */
type EarlierMessageLookup = {
  OR?: Array<{ userId?: string; departmentId?: { in: string[] } }>;
  sourcePhoneNumberId: string;
  contact: { phoneNumber: string };
  messages: {
    some: { clientReference: string; status?: { notIn: string[] } };
  };
};

type LineRow = {
  id: string;
  userId: string | null;
  departmentId: string | null;
};

function buildSender(overrides: { mmsEnabled: boolean }) {
  return {
    id: 'phone-1',
    phoneNumber: SENDER_NUMBER,
    label: 'Support',
    isPrimary: true,
    smsEnabled: true,
    mmsEnabled: overrides.mmsEnabled,
    userId: 'user-1',
    departmentId: null,
  };
}

function buildConversation(
  overrides: Partial<{
    id: string;
    contactId: string;
    sourcePhoneNumberId: string;
    userId: string | null;
    departmentId: string | null;
    contact: { id: string; name: string | null; phoneNumber: string };
    sourcePhoneNumber: {
      id: string;
      phoneNumber: string;
      label: string;
      userId: string | null;
      departmentId: string | null;
    };
  }> = {},
) {
  return {
    id: 'conversation-1',
    contactId: 'contact-1',
    sourcePhoneNumberId: 'phone-1',
    userId: 'user-1',
    departmentId: null,
    contact: {
      id: 'contact-1',
      name: null,
      phoneNumber: CONTACT_NUMBER,
    },
    // Who holds the line, as the send transaction reads it with the thread.
    sourcePhoneNumber: {
      id: 'phone-1',
      phoneNumber: SENDER_NUMBER,
      label: 'Support',
      userId: 'user-1' as string | null,
      departmentId: null as string | null,
    },
    ...overrides,
  };
}

function buildAccepted(channel: 'SMS' | 'MMS') {
  const sid =
    channel === 'SMS'
      ? 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      : 'MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  return {
    outcome: 'accepted' as const,
    provider: 'TWILIO' as const,
    channel,
    providerMessageId: sid,
    clientReference: channel === 'SMS' ? 'sms-1' : 'mms-1',
    requestId: 'request-1',
    request: {
      To: CONTACT_NUMBER,
      From: SENDER_NUMBER,
      StatusCallback: 'https://api.example.com/webhooks/twilio/messages/status',
    },
    response: {
      sid,
      status: 'queued',
    },
    responseHeaders: {
      'twilio-request-id': 'request-1',
    },
  };
}

function buildStoredMessage(
  overrides: Partial<{
    id: string;
    conversationId: string;
    status:
      | 'RECEIVED'
      | 'PENDING'
      | 'ACCEPTED'
      | 'DELIVERED'
      | 'FAILED'
      | 'REJECTED'
      | 'EXPIRED'
      | 'BUFFERED'
      | 'UNKNOWN';
    body: string | null;
    from: string;
    to: string;
    failureCode: string | null;
    failureReason: string | null;
    sentAt: Date | null;
    deliveredAt: Date | null;
    failedAt: Date | null;
    channel: 'SMS' | 'MMS';
    attachments: Array<{
      id: string;
      storageUrl: string;
      originalUrl: string | null;
      mimeType: string;
      fileName: string | null;
      sizeBytes: number | null;
      createdAt: Date;
    }>;
  }> = {},
) {
  return {
    id: overrides.id ?? 'message-1',
    conversationId: overrides.conversationId ?? 'conversation-1',
    direction: 'OUTBOUND' as const,
    channel: overrides.channel ?? ('SMS' as const),
    status: overrides.status ?? 'PENDING',
    body: overrides.body ?? 'Hello there',
    from: overrides.from ?? SENDER_NUMBER,
    to: overrides.to ?? CONTACT_NUMBER,
    failureCode: overrides.failureCode ?? null,
    failureReason: overrides.failureReason ?? null,
    sentAt: overrides.sentAt ?? null,
    deliveredAt: overrides.deliveredAt ?? null,
    failedAt: overrides.failedAt ?? null,
    createdAt: new Date('2026-04-02T12:00:00.000Z'),
    attachments: overrides.attachments ?? [],
  };
}
