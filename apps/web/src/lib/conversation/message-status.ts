import type { Message, MessageDirection, MessageStatus } from '@repo/dto';
import {
  type FailureReason,
  failureReasonFor,
} from '../messaging/failure-reason';

/**
 * How long an outgoing text may stay sending before the thread says its
 * status is unknown. The API's status sweep asks Twilio about a text from the
 * same moment, under a constant of the same name; the two are separate
 * deployables, so each keeps its own (docs/decisions/0023).
 */
export const STATUS_UNKNOWN_AFTER_MS = 10 * 60 * 1000;

/**
 * Which way a text failed, or null when it did not. A text that was never
 * sent failed: Twilio refused it, for good or for the moment, took it and
 * could not send it, or it never reached Twilio. A text that was sent and
 * that the carrier did not deliver is undelivered. Only an outgoing text
 * fails.
 */
export type MessageFailure = 'failed' | 'undelivered';

/**
 * The codes the API stores on a text it failed at the moment of sending,
 * before Twilio took it: the contact had opted out, Twilio did not answer, or
 * Twilio answered that it could not take the text for the moment. Any other
 * `FAILED` text is one the carrier did not deliver.
 */
const FAILED_BEFORE_TWILIO_TOOK_IT: ReadonlySet<string> = new Set([
  'recipient_suppressed',
  'provider_transport_error',
  'provider_temporary_error',
]);

export function messageFailure(message: {
  direction: MessageDirection;
  status: MessageStatus;
  failureCode: string | null;
}): MessageFailure | null {
  if (message.direction !== 'OUTBOUND') {
    return null;
  }

  switch (message.status) {
    case 'REJECTED':
      return 'failed';
    case 'FAILED':
      return message.failureCode !== null &&
        FAILED_BEFORE_TWILIO_TOOK_IT.has(message.failureCode)
        ? 'failed'
        : 'undelivered';
    case 'EXPIRED':
      return 'undelivered';
    default:
      return null;
  }
}

/** Where an outgoing text is, as its card says it. */
export type MessageStatusReading =
  | {
      kind: 'sending' | 'sent' | 'delivered' | 'unknown';
      label: string;
      /** More than the label says, for whoever hovers over it. */
      hint: string | null;
    }
  | { kind: MessageFailure; label: string; reason: FailureReason | null };

const LABELS = {
  sending: 'Sending…',
  sent: 'Sent',
  // The carrier reported it delivered to the phone; nobody reports it read.
  delivered: 'Delivered',
  unknown: 'Status unknown',
  failed: 'Message failed',
  undelivered: 'Undelivered',
} as const;

const HINTS = {
  sentLong: 'The carrier has not confirmed delivery. Some carriers never do.',
  unknown: 'Nothing has confirmed this text was sent.',
} as const;

/**
 * What the card of a text shows about where it is, at `now`. Null for an
 * incoming text, which has nothing to report.
 *
 * A text is sending until a report says the carrier took it (`sentAt`), and
 * sent from then on, however long its carrier takes to report delivery, or
 * never does. One still sending once `STATUS_UNKNOWN_AFTER_MS` has passed
 * since it was written reads as unknown: nobody has confirmed it left.
 */
export function messageStatusReading(
  message: Pick<
    Message,
    | 'direction'
    | 'status'
    | 'failureCode'
    | 'failureReason'
    | 'sentAt'
    | 'createdAt'
  >,
  now: number,
): MessageStatusReading | null {
  if (message.direction !== 'OUTBOUND') {
    return null;
  }

  const failure = messageFailure(message);
  if (failure) {
    return {
      kind: failure,
      label: LABELS[failure],
      reason: failureReasonFor(message),
    };
  }

  const old = isOld(message.createdAt, now);
  const kind = progressOf(message, old);
  return { kind, label: LABELS[kind], hint: hintFor(kind, old) };
}

/**
 * The next moment at which any of these texts would read differently than it
 * does at `now`, or null when none will without a new status. A view showing
 * them re-reads them then.
 */
export function nextStatusChangeAt(
  messages: readonly Pick<
    Message,
    'direction' | 'status' | 'sentAt' | 'createdAt'
  >[],
  now: number,
): number | null {
  const changes = messages
    .filter(
      (message) =>
        message.direction === 'OUTBOUND' && isOnItsWay(message.status),
    )
    .map((message) => Date.parse(message.createdAt) + STATUS_UNKNOWN_AFTER_MS)
    .filter((at) => Number.isFinite(at) && at > now);

  return changes.length > 0 ? Math.min(...changes) : null;
}

/** Sending or sent: a status that changes its reading once the text is old. */
function isOnItsWay(status: MessageStatus): boolean {
  return status === 'PENDING' || status === 'ACCEPTED' || status === 'BUFFERED';
}

/**
 * Not yet reported handed to the carrier: Twilio has not taken it, or has it
 * queued or on its way.
 */
function isSending(message: Pick<Message, 'status' | 'sentAt'>): boolean {
  return (
    message.status === 'PENDING' ||
    (isOnItsWay(message.status) && message.sentAt === null)
  );
}

function isOld(createdAt: string, now: number): boolean {
  const created = Date.parse(createdAt);
  // A time that does not parse cannot be shown as recent either.
  return Number.isNaN(created) || now - created >= STATUS_UNKNOWN_AFTER_MS;
}

function progressOf(
  message: Pick<Message, 'status' | 'sentAt'>,
  old: boolean,
): 'sending' | 'sent' | 'delivered' | 'unknown' {
  if (isSending(message)) {
    return old ? 'unknown' : 'sending';
  }

  switch (message.status) {
    case 'PENDING':
    case 'ACCEPTED':
    case 'BUFFERED':
      return 'sent';
    case 'DELIVERED':
      return 'delivered';
    // Failures are read before this; an outgoing text is never received, and
    // one whose status the API itself does not know is unknown.
    case 'FAILED':
    case 'REJECTED':
    case 'EXPIRED':
    case 'RECEIVED':
    case 'UNKNOWN':
      return 'unknown';
  }
}

function hintFor(
  kind: 'sending' | 'sent' | 'delivered' | 'unknown',
  old: boolean,
): string | null {
  switch (kind) {
    case 'sent':
      return old ? HINTS.sentLong : null;
    case 'unknown':
      return HINTS.unknown;
    default:
      return null;
  }
}
