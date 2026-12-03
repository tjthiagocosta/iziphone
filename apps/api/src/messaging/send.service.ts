import type { Prisma, PrismaClient } from '@repo/db';
import {
  canReceiveMessages,
  isSameMessageOwner,
  type Message,
  normalizePhoneNumber,
  type SendMms,
  type SendSms,
} from '@repo/dto';
import type {
  MessageConversationSendRecord,
  MessageConversationService,
} from './conversation.service.js';
import {
  buildConversationScope,
  isLineOwnersThread,
  lineOwnerOf,
  loadDepartmentIds,
} from './conversation-scope.js';
import type { MessagingLogger } from './logger.js';
import {
  MessagingMediaError,
  type MessagingMediaService,
} from './media.service.js';
import {
  type MessageRecord,
  messageRecordInclude,
  toMessageDto,
} from './message-record.js';
import type { AllowedSender, MessageSenderService } from './sender.service.js';
import type {
  MessagingTransport,
  MessagingTransportSendSuccess,
} from './transport.js';
import {
  TwilioMessagesApiError,
  TwilioMessagesTransportError,
} from './twilio/messages.service.js';
import { applyOrphanedStatusEvents } from './webhook.service.js';

/*
 * A replayed idempotency key may race an in-flight send whose message is
 * still PENDING. Polling briefly lets the first attempt settle so the replay
 * returns its final status instead of a transient one.
 */
const IDEMPOTENCY_SETTLE_ATTEMPTS = 5;
const IDEMPOTENCY_SETTLE_DELAY_MS = 25;

/** The refusal for a send on a line that nobody held by the time it was sent. */
const LINE_UNASSIGNED =
  'This number is no longer assigned to anyone; nothing was sent';

/**
 * The refusal for a retried draft whose first attempt went out in a
 * conversation the writer can no longer see. The composer shows it as it is.
 */
const DRAFT_ALREADY_SENT =
  'This message was already sent from this number, in a conversation you can no longer see; it was not sent again';

/**
 * The code of a send Twilio answered with a temporary error: too many
 * requests, or an error of its own. No carrier reported on it. It is stored
 * `FAILED`, as a text the carrier did not deliver is, and Twilio's own code
 * could be mistaken for a carrier's, so the API files it under one of its
 * own. What Twilio answered stays in the stored provider payload.
 */
const PROVIDER_TEMPORARY_ERROR = 'provider_temporary_error';

export interface MessageSendServiceOptions {
  db: PrismaClient;
  transport: Pick<
    MessagingTransport,
    'sendSms' | 'sendMms' | 'normalizeStatusEvent'
  >;
  senderService: Pick<
    MessageSenderService,
    'getAllowedSmsSender' | 'getAllowedMmsSender'
  >;
  conversationService: Pick<
    MessageConversationService,
    'getAccessibleRecordForUser' | 'findOrCreateFor'
  >;
  mediaService: Pick<
    MessagingMediaService,
    'getPreparedMediaForSend' | 'promotePreparedMediaToMessage'
  >;
  log: MessagingLogger;
}

/** Why a send never produced a message. */
export type SendRefusalReason =
  | 'sender_not_found'
  | 'conversation_not_found'
  | 'sender_mismatch'
  | 'line_reassigned'
  | 'draft_already_sent'
  | 'invalid_destination'
  | 'undeliverable_destination'
  | 'attachment_unavailable';

export type MessageSendResult =
  | { outcome: 'sent'; conversationId: string; message: Message }
  | { outcome: 'deduplicated'; conversationId: string; message: Message }
  | { outcome: 'suppressed'; conversationId: string; message: Message }
  | {
      outcome: 'provider_rejected';
      conversationId: string;
      message: Message;
      reason: string;
    }
  | {
      outcome: 'provider_failed';
      conversationId: string;
      message: Message;
      reason: string;
    }
  | { outcome: 'refused'; reason: SendRefusalReason; detail: string };

interface SendTarget {
  conversationId?: string | undefined;
  to?: string | undefined;
  idempotencyKey: string;
}

interface PendingOutbound {
  from: string;
  to: string;
  body: string | null;
  clientReference: string;
}

/** The parts of a send that differ between SMS and MMS. */
interface OutboundChannel {
  channel: 'SMS' | 'MMS';
  sender: AllowedSender;
  body: string | null;
  dispatch(message: PendingOutbound): Promise<MessagingTransportSendSuccess>;
  /** Runs after the provider accepted the message; owns its own writes. */
  attach?(messageId: string): Promise<void>;
}

type Preparation =
  | { kind: 'refused'; reason: SendRefusalReason; detail: string }
  | {
      kind: 'deduplicated' | 'suppressed' | 'pending';
      conversationId: string;
      message: MessageRecord;
    };

/** The thread a send writes into, or why it writes nothing. */
type Resolution =
  | { kind: 'refused'; reason: SendRefusalReason; detail: string }
  | { kind: 'deduplicated'; conversationId: string; message: MessageRecord }
  | { kind: 'resolved'; conversation: MessageConversationSendRecord };

export class MessageSendService {
  private readonly db: PrismaClient;
  private readonly transport: MessageSendServiceOptions['transport'];
  private readonly senderService: MessageSendServiceOptions['senderService'];
  private readonly conversationService: MessageSendServiceOptions['conversationService'];
  private readonly mediaService: MessageSendServiceOptions['mediaService'];
  private readonly log: MessagingLogger;

  constructor(options: MessageSendServiceOptions) {
    this.db = options.db;
    this.transport = options.transport;
    this.senderService = options.senderService;
    this.conversationService = options.conversationService;
    this.mediaService = options.mediaService;
    this.log = options.log;
  }

  async sendSms(userId: string, input: SendSms): Promise<MessageSendResult> {
    const sender = await this.senderService.getAllowedSmsSender(
      userId,
      input.fromPhoneNumberId,
    );

    if (!sender) {
      return refused('sender_not_found', 'Sender number not found');
    }

    return this.send(userId, input, {
      channel: 'SMS',
      sender,
      body: input.body,
      dispatch: (message) =>
        this.transport.sendSms({
          from: message.from,
          to: message.to,
          text: message.body ?? '',
          clientReference: message.clientReference,
        }),
    });
  }

  async sendMms(userId: string, input: SendMms): Promise<MessageSendResult> {
    const sender = await this.senderService.getAllowedMmsSender(
      userId,
      input.fromPhoneNumberId,
    );

    if (!sender) {
      return refused('sender_not_found', 'Sender number not found');
    }

    const [attachmentId] = input.attachmentIds;
    if (!attachmentId) {
      return refused('attachment_unavailable', 'Prepared media not found');
    }

    let preparedMedia: Awaited<
      ReturnType<MessagingMediaService['getPreparedMediaForSend']>
    >;

    try {
      preparedMedia = await this.mediaService.getPreparedMediaForSend(
        userId,
        attachmentId,
      );
    } catch (error) {
      if (error instanceof MessagingMediaError) {
        return refused('attachment_unavailable', error.message);
      }

      throw error;
    }

    return this.send(userId, input, {
      channel: 'MMS',
      sender,
      body: input.body ?? null,
      dispatch: (message) =>
        this.transport.sendMms({
          from: message.from,
          to: message.to,
          text: message.body,
          clientReference: message.clientReference,
          mediaUrl: preparedMedia.publicUrl,
          mediaType: preparedMedia.mimeType,
        }),
      attach: async (messageId) => {
        await this.mediaService.promotePreparedMediaToMessage({
          messageId,
          preparedMediaId: preparedMedia.id,
        });
      },
    });
  }

  private async send(
    userId: string,
    target: SendTarget,
    outbound: OutboundChannel,
  ): Promise<MessageSendResult> {
    const preparation = await this.prepare(userId, target, outbound);

    if (preparation.kind === 'refused') {
      return refused(preparation.reason, preparation.detail);
    }

    const { conversationId, message } = preparation;
    const logContext = {
      messageId: message.id,
      conversationId,
      senderId: outbound.sender.id,
      channel: outbound.channel,
    };

    if (preparation.kind === 'deduplicated') {
      this.log.info(
        { ...logContext, finalStatus: message.status },
        'Message send deduplicated',
      );
      return {
        outcome: 'deduplicated',
        conversationId,
        message: toMessageDto(message),
      };
    }

    if (preparation.kind === 'suppressed') {
      this.log.warn(
        { ...logContext, failureCode: message.failureCode },
        'Message send blocked by suppression',
      );
      return {
        outcome: 'suppressed',
        conversationId,
        message: toMessageDto(message),
      };
    }

    const attemptedAt = new Date().toISOString();
    this.log.info(logContext, 'Sending outbound message');

    let accepted: MessagingTransportSendSuccess;

    try {
      accepted = await outbound.dispatch({
        from: message.from,
        to: message.to,
        body: message.body,
        clientReference: target.idempotencyKey,
      });
    } catch (error) {
      if (error instanceof TwilioMessagesApiError) {
        const failed = await this.recordProviderFailure(message.id, {
          status: error.retriable ? 'FAILED' : 'REJECTED',
          failureCode: error.retriable
            ? PROVIDER_TEMPORARY_ERROR
            : error.errorCode,
          failureReason: error.errorDetail,
          attemptedAt,
          error,
        });
        this.log.warn(
          {
            ...logContext,
            finalStatus: failed.status,
            failureCode: failed.failureCode,
            providerErrorCode: error.errorCode,
            responseStatus: error.responseStatus,
            requestId: error.requestId,
          },
          'Message rejected or failed by provider response',
        );
        return {
          outcome: error.retriable ? 'provider_failed' : 'provider_rejected',
          conversationId,
          message: toMessageDto(failed),
          reason: error.errorDetail,
        };
      }

      if (error instanceof TwilioMessagesTransportError) {
        const failed = await this.recordProviderFailure(message.id, {
          status: 'FAILED',
          failureCode: 'provider_transport_error',
          failureReason: error.message,
          attemptedAt,
          error,
        });
        this.log.error(
          {
            ...logContext,
            finalStatus: failed.status,
            failureCode: failed.failureCode,
            requestId: error.requestId,
          },
          'Message send failed before provider acceptance',
        );
        return {
          outcome: 'provider_failed',
          conversationId,
          message: toMessageDto(failed),
          reason: error.message,
        };
      }

      throw error;
    }

    /*
     * From here on the provider owns the message. Anything that fails below
     * is a local problem and must not be recorded as a delivery failure.
     */
    let acceptedMessage: MessageRecord = await this.db.message.update({
      where: { id: message.id },
      data: {
        status: 'ACCEPTED',
        providerMessageId: accepted.providerMessageId,
        providerPayload: toInputJsonObject({
          attemptedAt,
          request: accepted.request,
          response: accepted.response,
          responseHeaders: accepted.responseHeaders,
          requestId: accepted.requestId,
          provider: accepted.provider,
          clientReference: accepted.clientReference,
        }),
        failedAt: null,
        failureCode: null,
        failureReason: null,
      },
      include: messageRecordInclude,
    });

    const replayed = await this.replayOrphanedStatuses(
      {
        id: message.id,
        conversationId,
        providerMessageId: accepted.providerMessageId,
      },
      logContext,
    );

    if (outbound.attach) {
      await outbound.attach(message.id);
      acceptedMessage = await this.db.message.findUniqueOrThrow({
        where: { id: message.id },
        include: messageRecordInclude,
      });
    } else if (replayed) {
      acceptedMessage = await this.readAgainAfterReplay(
        acceptedMessage,
        logContext,
      );
    }

    this.log.info(
      {
        ...logContext,
        finalStatus: acceptedMessage.status,
        providerMessageId: accepted.providerMessageId,
        requestId: accepted.requestId,
      },
      'Message accepted by provider',
    );

    return {
      outcome: 'sent',
      conversationId,
      message: toMessageDto(acceptedMessage),
    };
  }

  /**
   * Resolves the conversation, applies idempotency and suppression, and
   * creates the PENDING message, all in one transaction. A unique-key race on
   * the idempotency key resolves to the winning attempt's message.
   */
  private async prepare(
    userId: string,
    target: SendTarget,
    outbound: OutboundChannel,
  ): Promise<Preparation> {
    let resolvedConversationId: string | null = null;

    try {
      return await this.db.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const resolution = await this.resolveConversation(
            tx,
            userId,
            target,
            outbound.sender,
          );

          if (resolution.kind !== 'resolved') {
            return resolution;
          }

          const { conversation } = resolution;
          resolvedConversationId = conversation.id;

          const suppression = await tx.messageSuppression.findFirst({
            where: {
              contactId: conversation.contactId,
              sourcePhoneNumberId: conversation.sourcePhoneNumberId,
              releasedAt: null,
            },
            select: {
              keyword: true,
              reason: true,
            },
          });

          const outboundBase = {
            conversationId: conversation.id,
            clientReference: target.idempotencyKey,
            body: outbound.body,
            from: outbound.sender.phoneNumber,
            to: conversation.contact.phoneNumber,
            channel: outbound.channel,
          };

          if (suppression) {
            const message = await this.createOutboundMessage(tx, {
              ...outboundBase,
              status: 'FAILED',
              failureCode: 'recipient_suppressed',
              failureReason: suppression.reason,
              providerPayload: {
                attemptedAt: new Date().toISOString(),
                error: {
                  code: 'recipient_suppressed',
                  message: suppression.reason,
                  keyword: suppression.keyword,
                },
              },
            });

            return {
              kind: 'suppressed',
              conversationId: conversation.id,
              message,
            } satisfies Preparation;
          }

          const message = await this.createOutboundMessage(tx, {
            ...outboundBase,
            status: 'PENDING',
          });

          return {
            kind: 'pending',
            conversationId: conversation.id,
            message,
          } satisfies Preparation;
        },
      );
    } catch (error) {
      if (isUniqueConstraintError(error) && resolvedConversationId) {
        const existingMessage = await this.waitForSettledIdempotentMessage(
          this.db,
          resolvedConversationId,
          target.idempotencyKey,
        );

        if (existingMessage) {
          return {
            kind: 'deduplicated',
            conversationId: resolvedConversationId,
            message: existingMessage,
          };
        }
      }

      throw error;
    }
  }

  /**
   * A retry carries its draft's idempotency key, and an earlier attempt that
   * stored a message under it is answered before this transaction judges the
   * line: it may have changed hands since that message was sent, and a
   * refusal would report a failure for a message the contact has, inviting
   * the writer to send it again. A writer who may no longer send from the
   * line at all was refused before this, and sends nothing either way. A new
   * message's earlier attempt can also sit in a thread the writer can no
   * longer read, after they were taken out of the department it belongs to;
   * that retry is refused without showing anything from the thread.
   */
  private async resolveConversation(
    tx: Prisma.TransactionClient,
    userId: string,
    target: SendTarget,
    sender: AllowedSender,
  ): Promise<Resolution> {
    if (target.conversationId) {
      const conversation =
        await this.conversationService.getAccessibleRecordForUser(
          userId,
          target.conversationId,
          tx,
        );

      if (!conversation) {
        return refusal(
          'conversation_not_found',
          'Message conversation not found',
        );
      }

      if (conversation.sourcePhoneNumberId !== sender.id) {
        return refusal(
          'sender_mismatch',
          'Conversation sender does not match fromPhoneNumberId',
        );
      }

      const earlierAttempt = await this.waitForSettledIdempotentMessage(
        tx,
        conversation.id,
        target.idempotencyKey,
      );

      if (earlierAttempt) {
        return deduplicated(earlierAttempt);
      }

      // Given up between the sender check and this read: nobody holds the
      // line, so no conversation, new or old, can be written from it.
      if (!lineOwnerOf(conversation.sourcePhoneNumber)) {
        return refusal('line_reassigned', LINE_UNASSIGNED);
      }

      /*
       * The line has changed hands since this thread began. Its history stays
       * with the owner it was started under, and a message sent now belongs
       * to the new owner's thread, which a new conversation reaches. Somebody
       * who can read both, a member of the old and the new department, would
       * otherwise write into a thread its new owner cannot see.
       *
       * The owner is the one read with the thread, inside this transaction,
       * rather than taken from `sender`, which was loaded before it and before
       * any media lookup: a reassignment in between would otherwise be missed.
       */
      if (!isLineOwnersThread(conversation, conversation.sourcePhoneNumber)) {
        return refusal(
          'line_reassigned',
          'This number has changed hands since this conversation; start a new conversation to message this contact from it',
        );
      }

      /*
       * A thread can exist with somebody who cannot be written to: a brand
       * texting from a name has no address a reply could be routed to. Refuse
       * it here instead of paying the provider to reject it.
       */
      if (!canReceiveMessages(conversation.contact.phoneNumber)) {
        return refusal(
          'undeliverable_destination',
          'This sender cannot receive replies',
        );
      }

      return { kind: 'resolved', conversation };
    }

    const destination = normalizePhoneNumber(target.to ?? '');

    if (!destination) {
      return refusal(
        'invalid_destination',
        'Phone number must be a valid E.164 or 10-digit North American number',
      );
    }

    const earlierAttempt = await this.answerEarlierNewMessage(
      tx,
      userId,
      { contactPhoneNumber: destination, lineId: sender.id },
      target.idempotencyKey,
    );

    if (earlierAttempt) {
      return earlierAttempt;
    }

    /*
     * Filed under the owner the sender was allowed to write as, and only if
     * the line is still an active line of theirs as this transaction reads it;
     * `sender` was loaded before it. Otherwise the message would land in the
     * thread of whoever took the line over, sent from a line its writer no
     * longer holds.
     */
    const line = await tx.phoneNumber.findFirst({
      where: { id: sender.id, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, userId: true, departmentId: true },
    });
    const holder = line && lineOwnerOf(line);

    if (!line || !holder) {
      return refusal('line_reassigned', LINE_UNASSIGNED);
    }

    if (!isSameMessageOwner(holder, lineOwnerOf(sender))) {
      return refusal(
        'line_reassigned',
        'This number changed hands while the message was being sent; nothing was sent',
      );
    }

    return {
      kind: 'resolved',
      conversation: await this.conversationService.findOrCreateFor(
        destination,
        line,
        tx,
      ),
    };
  }

  /**
   * The answer to a new message whose key an earlier attempt already stored
   * in a thread with this contact on this line, or null when none did. New
   * messages go to the thread of the line's current owner, so after a
   * handover the retry of a message whose response was lost would be filed in
   * a thread its first attempt never reached, and sent a second time.
   *
   * Every thread on the pair is searched. One the writer can read answers
   * with the stored message. One they cannot read refuses the retry and
   * shows nothing from it: a message carries no author, but keys are made
   * per draft, so the attempt is the writer's own unless somebody reused a
   * key on purpose, and then all they learn is that the key was used and
   * whether that attempt failed. An attempt there that failed is not
   * refused, since the writer cannot see the failure and the draft would
   * otherwise stay stuck on its key; the retry is sent as a new message, as
   * any failed message sent again is. That leaves the key in two threads, so
   * the refusal stands while any attempt under it did not fail, and one still
   * being sent counts as sent.
   */
  private async answerEarlierNewMessage(
    tx: Prisma.TransactionClient,
    userId: string,
    pair: { contactPhoneNumber: string; lineId: string },
    idempotencyKey: string,
  ): Promise<Resolution | null> {
    const onThePair = {
      sourcePhoneNumberId: pair.lineId,
      contact: { phoneNumber: pair.contactPhoneNumber },
    } satisfies Prisma.MessageConversationWhereInput;
    const holdingTheKey = {
      ...onThePair,
      messages: { some: { clientReference: idempotencyKey } },
    } satisfies Prisma.MessageConversationWhereInput;

    const anyThread = await tx.messageConversation.findFirst({
      where: holdingTheKey,
      select: { id: true },
    });

    if (!anyThread) {
      return null;
    }

    const departmentIds = await loadDepartmentIds(tx, userId);
    const readableThread = await tx.messageConversation.findFirst({
      where: {
        ...buildConversationScope(userId, departmentIds),
        ...holdingTheKey,
      },
      select: { id: true },
    });

    if (!readableThread) {
      const notFailed = await tx.messageConversation.findFirst({
        where: {
          ...onThePair,
          messages: {
            some: {
              clientReference: idempotencyKey,
              status: { notIn: ['FAILED', 'REJECTED'] },
            },
          },
        },
        select: { id: true },
      });

      return notFailed
        ? refusal('draft_already_sent', DRAFT_ALREADY_SENT)
        : null;
    }

    const message = await this.waitForSettledIdempotentMessage(
      tx,
      readableThread.id,
      idempotencyKey,
    );

    return message ? deduplicated(message) : null;
  }

  private async createOutboundMessage(
    tx: Prisma.TransactionClient,
    input: {
      conversationId: string;
      clientReference: string;
      body: string | null;
      from: string;
      to: string;
      channel: 'SMS' | 'MMS';
      status: 'PENDING' | 'FAILED';
      failureCode?: string;
      failureReason?: string;
      providerPayload?: Prisma.InputJsonValue;
    },
  ): Promise<MessageRecord> {
    const message = await tx.message.create({
      data: {
        conversationId: input.conversationId,
        direction: 'OUTBOUND',
        channel: input.channel,
        status: input.status,
        body: input.body,
        from: input.from,
        to: input.to,
        clientReference: input.clientReference,
        failedAt: input.status === 'FAILED' ? new Date() : null,
        failureCode: input.failureCode ?? null,
        failureReason: input.failureReason ?? null,
        providerPayload: input.providerPayload,
      },
      include: messageRecordInclude,
    });

    await tx.messageConversation.update({
      where: { id: input.conversationId },
      data: {
        lastMessageAt: message.createdAt,
      },
    });

    return message;
  }

  /**
   * A status callback can beat the write that stores the provider id: Twilio
   * may report the message before its answer to the send is processed here,
   * and the callback, finding no message with the id, is stored as an orphan.
   * Once the id is stored, this applies those orphans.
   *
   * It runs after the id is committed, not with it: a replay that fails must
   * not take the id with it, or a text Twilio has would be left pending with
   * nothing to ask Twilio about. A failure is only logged; the send has
   * succeeded, and the status sweep reads the text's status from Twilio once
   * it is old enough.
   *
   * Answers whether a callback changed the message.
   */
  private async replayOrphanedStatuses(
    message: { id: string; conversationId: string; providerMessageId: string },
    logContext: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const replayed = await this.db.$transaction(
        (tx: Prisma.TransactionClient) =>
          applyOrphanedStatusEvents(
            tx,
            message,
            (payload, receivedAt) =>
              this.transport.normalizeStatusEvent(payload, receivedAt),
            this.log,
          ),
      );

      if (replayed.orphans > 0) {
        this.log.info(
          {
            ...logContext,
            providerMessageId: message.providerMessageId,
            orphans: replayed.orphans,
            applied: replayed.applied,
          },
          'Applied status callbacks that arrived before the send was stored',
        );
      }

      return replayed.applied > 0;
    } catch (error) {
      this.log.warn(
        {
          ...logContext,
          providerMessageId: message.providerMessageId,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not apply status callbacks that arrived before the send was stored',
      );
      return false;
    }
  }

  /**
   * The message as the replay left it. The text is already with Twilio, so a
   * read that fails here must not fail the send: answering an error would
   * invite the agent to send it a second time. The answer then carries the
   * message as it was stored, and the thread catches up on its next read.
   */
  private async readAgainAfterReplay(
    stored: MessageRecord,
    logContext: Record<string, unknown>,
  ): Promise<MessageRecord> {
    try {
      return await this.db.message.findUniqueOrThrow({
        where: { id: stored.id },
        include: messageRecordInclude,
      });
    } catch (error) {
      this.log.warn(
        {
          ...logContext,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not read a sent message again after applying its status callbacks',
      );
      return stored;
    }
  }

  private async recordProviderFailure(
    messageId: string,
    failure: {
      status: 'FAILED' | 'REJECTED';
      failureCode: string | null;
      failureReason: string;
      attemptedAt: string;
      error: TwilioMessagesApiError | TwilioMessagesTransportError;
    },
  ): Promise<MessageRecord> {
    return this.db.message.update({
      where: { id: messageId },
      data: {
        status: failure.status,
        providerPayload: toInputJsonObject({
          attemptedAt: failure.attemptedAt,
          request: failure.error.request,
          error: {
            name: failure.error.name,
            message: failure.error.message,
            // Twilio's own code, when it answered with one: the stored
            // failure code is not always it.
            ...(failure.error instanceof TwilioMessagesApiError
              ? { code: failure.error.errorCode }
              : {}),
            responseBody: failure.error.responseBody,
          },
          responseStatus: failure.error.responseStatus,
          responseHeaders: failure.error.responseHeaders,
          requestId: failure.error.requestId,
        }),
        failedAt: new Date(),
        failureCode: failure.failureCode,
        failureReason: failure.failureReason,
        sentAt: null,
      },
      include: messageRecordInclude,
    });
  }

  private async waitForSettledIdempotentMessage(
    dbClient: Pick<PrismaClient, 'message'> | Prisma.TransactionClient,
    conversationId: string,
    clientReference: string,
  ): Promise<MessageRecord | null> {
    for (let attempt = 0; attempt < IDEMPOTENCY_SETTLE_ATTEMPTS; attempt += 1) {
      const message = await dbClient.message.findUnique({
        where: {
          conversationId_clientReference: {
            conversationId,
            clientReference,
          },
        },
        include: messageRecordInclude,
      });

      if (!message) {
        return null;
      }

      if (
        message.status !== 'PENDING' ||
        attempt === IDEMPOTENCY_SETTLE_ATTEMPTS - 1
      ) {
        return message;
      }

      await delay(IDEMPOTENCY_SETTLE_DELAY_MS);
    }

    return null;
  }
}

function refused(reason: SendRefusalReason, detail: string): MessageSendResult {
  return { outcome: 'refused', reason, detail };
}

function refusal(reason: SendRefusalReason, detail: string): Resolution {
  return { kind: 'refused', reason, detail };
}

function deduplicated(message: MessageRecord): Resolution {
  return {
    kind: 'deduplicated',
    conversationId: message.conversationId,
    message,
  };
}

function isUniqueConstraintError(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function delay(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toInputJsonObject(value: Record<string, unknown>) {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
}
