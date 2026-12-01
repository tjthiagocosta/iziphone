import type { Prisma, PrismaClient } from '@repo/db';
import { type MessageStatus, MessageStatusSchema } from '@repo/dto';
import type { PublishConnection } from '@repo/events';
import type { ApiConfig } from '../config.js';
import type { MediaStore } from '../media-store/index.js';
import { MessageActivityNotifier } from './activity-notifier.js';
import { MessageConversationService } from './conversation.service.js';
import { lineOwnerOf } from './conversation-scope.js';
import type { MessagingLogger } from './logger.js';
import { MessagingMediaService } from './media.service.js';
import type {
  MessagingTransport,
  MessagingTransportInboundEvent,
  MessagingTransportStatusEvent,
} from './transport.js';
import { TwilioMessagesService } from './twilio/messages.service.js';
import { classifyWebhookWriteFailure } from './webhook-failure.js';

/*
 * Carrier-mandated opt-out and opt-in words. A message consisting of exactly
 * one of these changes the suppression state for the contact and sender pair.
 */
const STOP_KEYWORDS = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
]);
const START_KEYWORDS = new Set(['START', 'YES', 'UNSTOP']);

export interface MessageWebhookServiceOptions {
  db: PrismaClient;
  transport: Pick<
    MessagingTransport,
    'normalizeInboundEvent' | 'normalizeStatusEvent'
  >;
  conversationService: Pick<MessageConversationService, 'findOrCreateFor'>;
  mediaService: Pick<MessagingMediaService, 'ingestInboundMedia'>;
  activity: Pick<MessageActivityNotifier, 'notify'>;
  log: Pick<MessagingLogger, 'info' | 'warn'>;
}

export interface WebhookProcessResult {
  outcome: 'processed' | 'deduplicated' | 'quarantined' | 'orphaned';
}

/** What became of one inbound text handed to the store path. */
export interface InboundStoreResult {
  outcome: 'processed' | 'deduplicated' | 'quarantined';
}

/**
 * When a text the webhook missed really arrived, for a text the catch-up
 * stores after the fact. The webhook passes none: its text arrives now.
 */
export interface InboundArrival {
  receivedAt: Date;
}

/**
 * The suppression changed between this transaction's read of it and its
 * write. The transaction rolls back and the text is tried again on the next
 * run, against what the suppression is then.
 */
export class SuppressionChangedError extends Error {
  constructor() {
    super('The suppression changed while a caught-up keyword was applied');
    this.name = 'SuppressionChangedError';
  }
}

type OptOutAction =
  | { action: 'suppress'; keyword: string }
  | { action: 'release'; keyword: string }
  | null;

/** One run of the inbound transaction. */
type InboundAttempt =
  | { kind: 'stored'; result: InboundStoreResult }
  | { kind: 'duplicate' }
  | { kind: 'lost-race'; constraint: string | null; error: unknown };

type SuppressionPair = { contactId: string; sourcePhoneNumberId: string };

export class MessageWebhookService {
  private readonly db: PrismaClient;
  private readonly transport: MessageWebhookServiceOptions['transport'];
  private readonly conversationService: MessageWebhookServiceOptions['conversationService'];
  private readonly mediaService: MessageWebhookServiceOptions['mediaService'];
  private readonly activity: MessageWebhookServiceOptions['activity'];
  private readonly log: MessageWebhookServiceOptions['log'];

  constructor(options: MessageWebhookServiceOptions) {
    this.db = options.db;
    this.transport = options.transport;
    this.conversationService = options.conversationService;
    this.mediaService = options.mediaService;
    this.activity = options.activity;
    this.log = options.log;
  }

  /**
   * Stores one inbound message. The provider hears "received" only for a
   * message that is stored: a delivery it already sent is recognised by the
   * dedupe key, and a transaction that lost a unique key to a delivery arriving
   * at the same time is run again, because it rolled back and kept nothing.
   */
  async processInboundEvent(payload: unknown): Promise<WebhookProcessResult> {
    return this.storeInboundEvent(
      this.transport.normalizeInboundEvent(payload),
    );
  }

  /**
   * The one path every inbound text is stored through, whether the webhook
   * delivered it or the catch-up found it at the provider afterwards.
   *
   * A text given an `arrival` sorts at that time, never moves its thread's
   * last activity backwards, and changes the suppression only when its
   * keyword is newer than everything already known about the pair
   * (`keywordIsNewest`). A text without one arrives now, which is newer than
   * anything stored, so it takes the plain writes.
   */
  async storeInboundEvent(
    event: MessagingTransportInboundEvent,
    arrival?: InboundArrival,
  ): Promise<InboundStoreResult> {
    const dedupeKey = inboundDedupeKey(event.providerMessageId);

    const attempt = await this.attemptInbound(event, dedupeKey, arrival);

    if (attempt.kind !== 'lost-race') {
      return this.inboundOutcome(event, attempt, arrival);
    }

    this.log.warn(
      {
        providerMessageId: event.providerMessageId,
        constraint: attempt.constraint,
      },
      arrival
        ? 'Retrying a caught-up inbound message after another delivery won a unique key'
        : 'Retrying inbound message webhook after another delivery won a unique key',
    );

    /*
     * The winner has committed by now, so this run finds the contact and the
     * conversation it created. A second loss is reported as a failure rather
     * than swallowed: the provider gets a 5xx and the error is logged.
     */
    const retry = await this.attemptInbound(event, dedupeKey, arrival);

    if (retry.kind === 'lost-race') {
      throw retry.error;
    }

    return this.inboundOutcome(event, retry, arrival);
  }

  private inboundOutcome(
    event: MessagingTransportInboundEvent,
    attempt: Exclude<InboundAttempt, { kind: 'lost-race' }>,
    arrival: InboundArrival | undefined,
  ): InboundStoreResult {
    if (attempt.kind === 'stored') {
      return attempt.result;
    }

    this.log.info(
      { providerMessageId: event.providerMessageId, channel: event.channel },
      arrival
        ? 'Ignored a caught-up inbound message that was already stored'
        : 'Ignored an inbound message webhook the provider already delivered',
    );

    return { outcome: 'deduplicated' };
  }

  private async attemptInbound(
    event: MessagingTransportInboundEvent,
    dedupeKey: string,
    arrival: InboundArrival | undefined,
  ): Promise<InboundAttempt> {
    try {
      const result = await this.db.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const providerEvent = await tx.messageProviderEvent.create({
            data: {
              provider: 'TWILIO',
              eventType: 'INBOUND',
              providerMessageId: event.providerMessageId,
              dedupeKey,
              payload: toInputJsonValue(event.rawPayload),
            },
          });

          const sourcePhoneNumber = await tx.phoneNumber.findFirst({
            where: {
              phoneNumber: event.to,
              deletedAt: null,
              status: 'ACTIVE',
              ...(event.channel === 'MMS'
                ? { mmsEnabled: true }
                : { smsEnabled: true }),
            },
            select: {
              id: true,
              userId: true,
              departmentId: true,
            },
          });

          if (!sourcePhoneNumber) {
            await this.quarantineInbound(tx, providerEvent.id, event, {
              processingError: 'Unknown or inactive destination number',
              logMessage:
                'Quarantined inbound message for unknown destination number',
            });

            return { outcome: 'quarantined' } as const;
          }

          // A thread belongs to the line's owner; a line nobody holds has
          // nobody to file the message under. The number itself is known and
          // active, which is what an operator looking into it will see.
          if (!lineOwnerOf(sourcePhoneNumber)) {
            await this.quarantineInbound(tx, providerEvent.id, event, {
              processingError: 'Destination number has no owner',
              logMessage:
                'Quarantined inbound message for a destination number nobody holds',
            });

            return { outcome: 'quarantined' } as const;
          }

          // Filed with the owner read above. A handover that commits after
          // that read is not seen, and the message stays with the owner it
          // arrived under rather than being turned away and lost.
          const conversation = await this.conversationService.findOrCreateFor(
            event.from,
            sourcePhoneNumber,
            tx,
          );

          const message = await tx.message.create({
            data: {
              conversationId: conversation.id,
              direction: 'INBOUND',
              channel: event.channel,
              status: 'RECEIVED',
              body: event.body,
              from: event.from,
              to: event.to,
              providerMessageId: event.providerMessageId,
              providerTimestamp: new Date(event.providerTimestamp),
              providerPayload: toInputJsonValue({
                event: 'inbound',
                payload: event.rawPayload,
              }),
              // Where the text sorts in its thread. Left to the column
              // default for the webhook, whose text arrives now.
              ...(arrival ? { createdAt: arrival.receivedAt } : {}),
            },
          });

          const optOut = resolveOptOut(event);
          const suppressionPair = {
            contactId: conversation.contactId,
            sourcePhoneNumberId: conversation.sourcePhoneNumberId,
          };

          if (arrival) {
            await this.fileCaughtUp(tx, {
              conversationId: conversation.id,
              receivedAt: arrival.receivedAt,
              optOut,
              pair: suppressionPair,
            });
          } else {
            await tx.messageConversation.update({
              where: { id: conversation.id },
              data: {
                unreadCount: {
                  increment: 1,
                },
                lastMessageAt: message.createdAt,
              },
            });

            if (optOut?.action === 'suppress') {
              await tx.messageSuppression.upsert({
                where: { contactId_sourcePhoneNumberId: suppressionPair },
                update: {
                  keyword: optOut.keyword,
                  reason: 'Inbound STOP keyword',
                  suppressedAt: message.createdAt,
                  releasedAt: null,
                },
                create: {
                  ...suppressionPair,
                  keyword: optOut.keyword,
                  reason: 'Inbound STOP keyword',
                  suppressedAt: message.createdAt,
                },
              });
            } else if (optOut?.action === 'release') {
              await tx.messageSuppression.updateMany({
                where: { ...suppressionPair, releasedAt: null },
                data: { releasedAt: message.createdAt },
              });
            }
          }

          await tx.messageProviderEvent.update({
            where: { id: providerEvent.id },
            data: {
              messageId: message.id,
              conversationId: conversation.id,
              processingState: 'PROCESSED',
              processedAt: new Date(),
            },
          });

          this.log.info(
            {
              providerMessageId: event.providerMessageId,
              messageId: message.id,
              conversationId: conversation.id,
              channel: event.channel,
              optOut: optOut?.action ?? null,
            },
            arrival
              ? 'Processed a caught-up inbound message'
              : 'Processed inbound message webhook',
          );

          return {
            outcome: 'processed',
            messageId: message.id,
            conversationId: conversation.id,
          } as const;
        },
      );

      if (result.outcome === 'processed') {
        if (event.media.length > 0) {
          await this.ingestMedia(result.messageId, event);
        }

        // After the media, not before: the browser fetches the thread on this
        // and would otherwise show the message without its attachments until
        // the next poll.
        await this.activity.notify(result.conversationId, 'received');
      }

      return { kind: 'stored', result: { outcome: result.outcome } };
    } catch (error) {
      const failure = classifyWebhookWriteFailure(error);

      if (failure.kind === 'duplicate-delivery') {
        return { kind: 'duplicate' };
      }

      if (failure.kind === 'lost-race') {
        return { kind: 'lost-race', constraint: failure.constraint, error };
      }

      throw error;
    }
  }

  /**
   * The writes of a text the catch-up found, which may be older than what
   * the thread and the suppression already hold. Each write is guarded so
   * that what is newer stays, even next to a webhook writing at the same time.
   */
  private async fileCaughtUp(
    tx: Prisma.TransactionClient,
    caughtUp: {
      conversationId: string;
      receivedAt: Date;
      optOut: OptOutAction;
      pair: SuppressionPair;
    },
  ): Promise<void> {
    const { conversationId, receivedAt, optOut, pair } = caughtUp;

    await tx.messageConversation.update({
      where: { id: conversationId },
      data: { unreadCount: { increment: 1 } },
    });
    // One conditional statement, so a later time another transaction wrote
    // in between is never overwritten with this older one.
    await tx.messageConversation.updateMany({
      where: {
        id: conversationId,
        OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: receivedAt } }],
      },
      data: { lastMessageAt: receivedAt },
    });

    if (!optOut) {
      return;
    }

    const suppression = await tx.messageSuppression.findUnique({
      where: { contactId_sourcePhoneNumberId: pair },
      select: { id: true, suppressedAt: true, releasedAt: true },
    });

    if (
      !keywordIsNewest(receivedAt, {
        suppression,
        newestKeywordTextAt: await newestKeywordTextAfter(tx, pair, receivedAt),
      })
    ) {
      this.log.info(
        { optOut: optOut.action },
        'Left the suppression alone: a newer keyword is already known',
      );
      return;
    }

    if (optOut.action === 'suppress') {
      if (!suppression) {
        // A row another transaction inserts first fails this one on the
        // pair's unique key, and the store path runs it again.
        await tx.messageSuppression.create({
          data: {
            ...pair,
            keyword: optOut.keyword,
            reason: 'Inbound STOP keyword',
            suppressedAt: receivedAt,
          },
        });
        return;
      }

      await changeSuppressionAsRead(tx, suppression, {
        keyword: optOut.keyword,
        reason: 'Inbound STOP keyword',
        suppressedAt: receivedAt,
        releasedAt: null,
      });
      return;
    }

    // Nothing suppressed, nothing to release. The stored text is what the
    // keyword rule finds for the pair from now on.
    if (!suppression || suppression.releasedAt !== null) {
      return;
    }

    await changeSuppressionAsRead(tx, suppression, { releasedAt: receivedAt });
  }

  /**
   * Sets an inbound message aside unfiled. Nothing replays it, so the stored
   * reason is the only trail it leaves and has to say what an operator will
   * find when they look at the number.
   */
  private async quarantineInbound(
    tx: Prisma.TransactionClient,
    providerEventId: string,
    event: MessagingTransportInboundEvent,
    reason: { processingError: string; logMessage: string },
  ): Promise<void> {
    await tx.messageProviderEvent.update({
      where: { id: providerEventId },
      data: {
        processingState: 'QUARANTINED',
        processingError: reason.processingError,
        processedAt: new Date(),
      },
    });

    this.log.warn(
      {
        providerMessageId: event.providerMessageId,
        toLastFour: event.to.slice(-4),
        channel: event.channel,
      },
      reason.logMessage,
    );
  }

  async processStatusEvent(payload: unknown): Promise<WebhookProcessResult> {
    const event = this.transport.normalizeStatusEvent(payload);
    const dedupeKey = statusDedupeKey(event);

    try {
      const applied = await this.db.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const providerEvent = await tx.messageProviderEvent.create({
            data: {
              provider: 'TWILIO',
              eventType: 'STATUS',
              providerMessageId: event.providerMessageId,
              dedupeKey,
              payload: toInputJsonValue(event.rawPayload),
            },
          });

          const message = await tx.message.findUnique({
            where: {
              providerMessageId: event.providerMessageId,
            },
            select: {
              id: true,
              conversationId: true,
              status: true,
            },
          });

          if (!message) {
            await tx.messageProviderEvent.update({
              where: { id: providerEvent.id },
              data: {
                processingState: 'ORPHANED',
                processingError: 'No message found for provider message id',
                processedAt: new Date(),
              },
            });

            this.log.warn(
              {
                providerMessageId: event.providerMessageId,
                providerStatus: event.providerStatus,
              },
              'Received orphaned message status webhook',
            );

            return { outcome: 'orphaned' } as const;
          }

          const transition = await applyStatusEvent(tx, message.id, event);

          await tx.messageProviderEvent.update({
            where: { id: providerEvent.id },
            data: {
              messageId: message.id,
              conversationId: message.conversationId,
              processingState: 'PROCESSED',
              processedAt: new Date(),
            },
          });

          this.log.info(
            {
              providerMessageId: event.providerMessageId,
              messageId: message.id,
              conversationId: message.conversationId,
              providerStatus: event.providerStatus,
              // The status read before the write when nothing was applied:
              // another callback may have changed it in between.
              finalStatus: transition.applied
                ? transition.status
                : message.status,
            },
            'Processed message status webhook',
          );

          return {
            outcome: 'processed',
            /*
             * Only a transition that was applied is worth a notification: a
             * callback the provider repeated, one reporting a status the
             * message has already moved past, or one that another callback
             * superseded while it was handled, changed nothing to fetch.
             */
            changedConversationId: transition.applied
              ? message.conversationId
              : null,
          } as const;
        },
      );

      if (applied.outcome === 'processed' && applied.changedConversationId) {
        await this.activity.notify(applied.changedConversationId, 'status');
      }

      return { outcome: applied.outcome };
    } catch (error) {
      /*
       * The dedupe key is the only unique key this transaction writes, so any
       * other collision is a real failure and must not be answered as a
       * callback the provider had already sent.
       */
      if (classifyWebhookWriteFailure(error).kind === 'duplicate-delivery') {
        this.log.info(
          {
            providerMessageId: event.providerMessageId,
            providerStatus: event.providerStatus,
          },
          'Ignored a status webhook the provider already delivered',
        );

        return { outcome: 'deduplicated' };
      }

      throw error;
    }
  }

  /** The message is already stored; a media failure must not fail the webhook. */
  private async ingestMedia(
    messageId: string,
    event: MessagingTransportInboundEvent,
  ) {
    try {
      await this.mediaService.ingestInboundMedia(messageId, event.media);
    } catch (error) {
      this.log.warn(
        {
          providerMessageId: event.providerMessageId,
          messageId,
          error: error instanceof Error ? error.message : String(error),
        },
        'Inbound MMS media ingestion failed after message persistence',
      );
    }
  }
}

/** The dedupe key of an inbound text, shared with the catch-up's own lookup. */
export function inboundDedupeKey(providerMessageId: string): string {
  return `inbound:${providerMessageId}`;
}

/**
 * Whether a keyword dated `at` is the newest word on the pair's suppression:
 * later than the suppression's last change, and later than the newest
 * STOP or START text already stored from that contact on that line. The
 * second matters because a START with nothing to release changes no row, so
 * the text is the only trace it leaves.
 */
export function keywordIsNewest(
  at: Date,
  known: {
    suppression: { suppressedAt: Date; releasedAt: Date | null } | null;
    newestKeywordTextAt: Date | null;
  },
): boolean {
  return [
    known.suppression?.suppressedAt,
    known.suppression?.releasedAt,
    known.newestKeywordTextAt,
  ].every((time) => !time || at.getTime() > time.getTime());
}

/**
 * When the newest stored STOP or START text from the contact on the line
 * after `after` was received, or null. Read only for a caught-up keyword, and
 * `after` is at most the catch-up's lookback ago, so it reads one contact's
 * recent texts on one line.
 */
async function newestKeywordTextAfter(
  tx: Prisma.TransactionClient,
  pair: SuppressionPair,
  after: Date,
): Promise<Date | null> {
  const newer = await tx.message.findMany({
    where: {
      direction: 'INBOUND',
      createdAt: { gt: after },
      conversation: pair,
    },
    orderBy: { createdAt: 'desc' },
    select: { body: true, createdAt: true },
  });

  return (
    newer.find((text) => resolveOptOut({ keyword: null, body: text.body }))
      ?.createdAt ?? null
  );
}

/**
 * Writes the suppression only while it is still what was read; a row that
 * changed in between throws `SuppressionChangedError`.
 */
async function changeSuppressionAsRead(
  tx: Prisma.TransactionClient,
  read: { id: string; suppressedAt: Date; releasedAt: Date | null },
  data: Prisma.MessageSuppressionUpdateManyMutationInput,
): Promise<void> {
  const changed = await tx.messageSuppression.updateMany({
    where: {
      id: read.id,
      suppressedAt: read.suppressedAt,
      releasedAt: read.releasedAt,
    },
    data,
  });

  if (changed.count === 0) {
    throw new SuppressionChangedError();
  }
}

/**
 * Twilio flags recognised keywords in OptOutType; without it, a body that is
 * exactly one keyword counts. Any other body leaves the suppression alone.
 */
function resolveOptOut(
  event: Pick<MessagingTransportInboundEvent, 'keyword' | 'body'>,
): OptOutAction {
  const keyword = event.keyword ?? event.body?.trim().toUpperCase() ?? null;

  if (!keyword) {
    return null;
  }

  if (STOP_KEYWORDS.has(keyword)) {
    return { action: 'suppress', keyword };
  }

  if (START_KEYWORDS.has(keyword)) {
    return { action: 'release', keyword };
  }

  return null;
}

/**
 * Twilio retries a callback until it gets a 2xx, so the same status can
 * arrive more than once. The error code is part of the key because a failed
 * status can legitimately be reported with different codes.
 */
function statusDedupeKey(event: MessagingTransportStatusEvent): string {
  const base = `status:${event.providerMessageId}:${event.providerStatus}`;
  return event.errorCode ? `${base}:${event.errorCode}` : base;
}

function mapProviderStatusToMessageStatus(
  event: MessagingTransportStatusEvent,
) {
  switch (event.providerStatus) {
    case 'submitted':
    case 'sent':
      return 'ACCEPTED' as const;
    case 'delivered':
      return 'DELIVERED' as const;
    case 'rejected':
      return 'REJECTED' as const;
    case 'undeliverable':
      return 'FAILED' as const;
  }
}

type ReportedStatus = ReturnType<typeof mapProviderStatusToMessageStatus>;

/**
 * The statuses a report that the carrier took the text may land on: the
 * text is still on its way. It keeps or moves the text to ACCEPTED and dates
 * `sentAt`; a final status is never among them.
 */
const SENT_REPORT_APPLIES_TO: MessageStatus[] = [
  'PENDING',
  'ACCEPTED',
  'BUFFERED',
  'UNKNOWN',
];

/** What applying one reported status to a stored message came to. */
export interface StatusTransition {
  /** The status the report maps to. */
  status: ReportedStatus;
  /**
   * False when the message was in a status this one may not replace, either
   * as first read or because another report changed it in between.
   */
  applied: boolean;
}

/**
 * Applies one status report to a stored message, the one way every report
 * is applied: a status callback, an orphaned callback replayed once the send
 * has stored the provider id, and the sweep's reading of a text whose
 * callback never came. The write names the statuses the message may be in
 * for this one to replace it, so two reports handled at once cannot both
 * decide against the same stale status: the second finds nothing to change.
 *
 * `sentAt` is when the provider reported the text handed to the carrier. A
 * "sent" report sets it once, on a text still on its way; a delivery sets it
 * too when no "sent" report came first, since a delivered text was sent.
 */
export async function applyStatusEvent(
  tx: Pick<Prisma.TransactionClient, 'message'>,
  messageId: string,
  event: MessagingTransportStatusEvent,
): Promise<StatusTransition> {
  const nextStatus = mapProviderStatusToMessageStatus(event);
  const reportedAt = new Date(event.providerTimestamp);
  const statusPayload = toInputJsonValue({
    providerStatus: event.providerStatus,
    error: {
      code: event.errorCode,
      detail: event.errorText,
      type: event.errorType,
    },
    payload: event.rawPayload,
  });

  if (event.providerStatus === 'sent') {
    const { count } = await tx.message.updateMany({
      where: {
        id: messageId,
        sentAt: null,
        status: { in: SENT_REPORT_APPLIES_TO },
      },
      data: { status: nextStatus, sentAt: reportedAt, statusPayload },
    });

    return { status: nextStatus, applied: count > 0 };
  }

  const isFailure = nextStatus === 'FAILED' || nextStatus === 'REJECTED';
  const guard = {
    id: messageId,
    status: { in: statusesReplaceableBy(nextStatus) },
  };
  const data = {
    status: nextStatus,
    deliveredAt: nextStatus === 'DELIVERED' ? reportedAt : undefined,
    failedAt: isFailure ? reportedAt : undefined,
    failureCode: isFailure ? event.errorCode : null,
    failureReason: isFailure ? event.errorText : null,
    statusPayload,
  };

  if (nextStatus === 'DELIVERED') {
    const undated = await tx.message.updateMany({
      where: { ...guard, sentAt: null },
      data: { ...data, sentAt: reportedAt },
    });

    if (undated.count > 0) {
      return { status: nextStatus, applied: true };
    }
  }

  const { count } = await tx.message.updateMany({ where: guard, data });

  return { status: nextStatus, applied: count > 0 };
}

/**
 * Applies the status callbacks that arrived for a provider id before any
 * message carried it, once a send has stored that id on its message.
 *
 * Every readable callback is applied, in the order they arrived, through
 * `applyStatusEvent`, whose guarded transition decides which may replace
 * which: a delivery that arrived before a "sent" stays delivered. Each is
 * then filed against the message as processed, as a callback handled on
 * arrival is, applied or not. A callback that carries no time of its own is
 * dated by when it arrived, not by this replay.
 */
export async function applyOrphanedStatusEvents(
  tx: Pick<Prisma.TransactionClient, 'message' | 'messageProviderEvent'>,
  message: { id: string; conversationId: string; providerMessageId: string },
  normalizeStatusEvent: MessagingTransport['normalizeStatusEvent'],
  log: Pick<MessagingLogger, 'warn'>,
): Promise<{ orphans: number; applied: number }> {
  const orphans = await tx.messageProviderEvent.findMany({
    where: {
      eventType: 'STATUS',
      processingState: 'ORPHANED',
      providerMessageId: message.providerMessageId,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, payload: true, createdAt: true },
  });
  let applied = 0;

  for (const orphan of orphans) {
    const event = readOrphan(orphan, normalizeStatusEvent, log, message.id);
    const transition = event
      ? await applyStatusEvent(tx, message.id, event)
      : null;

    if (transition?.applied) {
      applied += 1;
    }

    await tx.messageProviderEvent.update({
      where: { id: orphan.id },
      data: {
        messageId: message.id,
        conversationId: message.conversationId,
        processingState: 'PROCESSED',
        processingError: event
          ? null
          : 'The stored callback could not be read back',
        processedAt: new Date(),
      },
    });
  }

  return { orphans: orphans.length, applied };
}

function readOrphan(
  orphan: { id: string; payload: unknown; createdAt: Date },
  normalizeStatusEvent: MessagingTransport['normalizeStatusEvent'],
  log: Pick<MessagingLogger, 'warn'>,
  messageId: string,
): MessagingTransportStatusEvent | null {
  try {
    return normalizeStatusEvent(orphan.payload, orphan.createdAt);
  } catch (error) {
    // It parsed when the callback stored it, so this is not expected. The
    // replay goes on without it: the provider has the message, and the
    // status sweep reads its status from Twilio instead.
    log.warn(
      {
        providerEventId: orphan.id,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      },
      'Could not read an orphaned status callback back',
    );
    return null;
  }
}

/** Every status a message may be in for `next` to replace it. */
function statusesReplaceableBy(next: ReportedStatus): MessageStatus[] {
  return MessageStatusSchema.options.filter((current) =>
    shouldApplyStatusTransition(current, next),
  );
}

/** Delivery is terminal; failures are terminal unless delivery arrives late. */
function shouldApplyStatusTransition(
  currentStatus: string,
  nextStatus: ReportedStatus,
) {
  if (currentStatus === 'DELIVERED') {
    return false;
  }

  if (nextStatus === 'DELIVERED') {
    return true;
  }

  if (currentStatus === 'FAILED' || currentStatus === 'REJECTED') {
    return false;
  }

  return !(currentStatus === 'ACCEPTED' && nextStatus === 'ACCEPTED');
}

function toInputJsonValue(value: unknown) {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

export interface MessageWebhookServiceDeps {
  db: PrismaClient;
  redis: PublishConnection;
  mediaStore: MediaStore;
  config: Pick<ApiConfig, 'twilio' | 'publicUrl'>;
  log: MessagingLogger;
}

/**
 * The store path as the webhook routes and the catch-up both use it, built
 * in one place so the two cannot drift apart.
 */
export function createMessageWebhookService(
  deps: MessageWebhookServiceDeps,
): MessageWebhookService {
  const { db, redis, mediaStore, config, log } = deps;

  return new MessageWebhookService({
    db,
    transport: new TwilioMessagesService({
      credentials: config.twilio,
      publicUrl: config.publicUrl,
    }),
    conversationService: new MessageConversationService(db),
    mediaService: new MessagingMediaService({
      db,
      mediaStore,
      publicUrl: config.publicUrl,
      credentials: config.twilio,
      log,
    }),
    activity: new MessageActivityNotifier({ db, redis, log }),
    log,
  });
}
