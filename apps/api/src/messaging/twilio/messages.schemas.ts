import { normalizePhoneNumber, toMessageAddress } from '@repo/dto';
import { z } from 'zod';
import type {
  MessagingTransportInboundEvent,
  MessagingTransportInboundMedia,
  MessagingTransportStatusEvent,
} from '../transport.js';

const RawPayloadSchema = z.record(z.string(), z.unknown());

export const TWILIO_API_BASE_URL = 'https://api.twilio.com';

const TwilioMessagesCreateResponseSchema = z.looseObject({
  sid: z.string().regex(/^(SM|MM)[0-9a-fA-F]{32}$/),
  status: z.string().optional(),
  date_created: z.string().nullable().optional(),
  error_code: z.union([z.string(), z.number()]).nullable().optional(),
  error_message: z.string().nullable().optional(),
});

const TwilioMessagesErrorResponseSchema = z.looseObject({
  code: z.number().int().optional(),
  message: z.string().min(1),
  more_info: z.url().optional(),
  status: z.number().int().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/*
 * Twilio posts webhooks as form data. A repeated key arrives as an array from
 * the form-body parser; only the first value carries meaning.
 */
const FormValueSchema = z
  .union([z.string(), z.array(z.string()).min(1)])
  .transform((value) => (Array.isArray(value) ? (value[0] ?? '') : value));

const OptionalFormValueSchema = FormValueSchema.optional().transform(
  (value) => value?.trim() || undefined,
);

const E164FormValueSchema = FormValueSchema.transform((value, ctx) => {
  const normalized = normalizePhoneNumber(value);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: 'Invalid phone number' });
    return z.NEVER;
  }
  return normalized;
});

/**
 * The other party on an inbound message. Twilio puts a phone number, a short
 * code or a sender id in there; a number is normalised to E.164 and the rest is
 * kept exactly as sent. Refusing the ones that are not numbers would answer the
 * webhook 400, and Twilio does not retry a 4xx, so the message would be lost.
 */
const MessageAddressFormValueSchema = FormValueSchema.transform(
  (value, ctx) => {
    const address = toMessageAddress(value);
    if (address === null) {
      ctx.addIssue({ code: 'custom', message: 'Invalid message sender' });
      return z.NEVER;
    }
    return address.value;
  },
);

/** Phone fields on a status callback are informational; keep whatever was sent. */
const LenientPhoneFormValueSchema = OptionalFormValueSchema.transform(
  (value) => (value ? (normalizePhoneNumber(value) ?? value) : ''),
);

const TwilioInboundPayloadSchema = z.looseObject({
  MessageSid: OptionalFormValueSchema,
  SmsSid: OptionalFormValueSchema,
  From: MessageAddressFormValueSchema,
  /** Our own number, so this one really has to be a number we recognise. */
  To: E164FormValueSchema,
  Body: OptionalFormValueSchema,
  DateCreated: OptionalFormValueSchema,
  OptOutType: OptionalFormValueSchema,
  NumMedia: OptionalFormValueSchema,
});

const TwilioStatusPayloadSchema = z.looseObject({
  MessageSid: OptionalFormValueSchema,
  SmsSid: OptionalFormValueSchema,
  MessageStatus: OptionalFormValueSchema,
  SmsStatus: OptionalFormValueSchema,
  From: LenientPhoneFormValueSchema,
  To: LenientPhoneFormValueSchema,
  NumMedia: OptionalFormValueSchema,
  DateUpdated: OptionalFormValueSchema,
  DateSent: OptionalFormValueSchema,
  DateCreated: OptionalFormValueSchema,
  ClientReference: OptionalFormValueSchema,
  ErrorCode: OptionalFormValueSchema,
  ErrorMessage: OptionalFormValueSchema,
  ChannelStatusMessage: OptionalFormValueSchema,
});

/*
 * A message as the REST API lists it, read for the catch-up that stores the
 * incoming texts the webhook missed (docs/decisions/0019). The SDK hands back
 * class instances that also carry the client, and with it the credentials, so
 * only the fields named here leave this boundary: the object schema drops the
 * rest. Sender and destination go through the same rules as the webhook's
 * `From` and `To`, so a text stores identically whichever way it came.
 */
const ListedMessageSchema = z.object({
  sid: z.string().regex(/^(SM|MM)[0-9a-f]{32}$/i),
  accountSid: z.string().regex(/^AC[0-9a-f]{32}$/i),
  from: z.string().transform((value, ctx) => {
    const address = toMessageAddress(value);
    if (address === null) {
      ctx.addIssue({ code: 'custom', message: 'Invalid message sender' });
      return z.NEVER;
    }
    return address.value;
  }),
  to: z.string().transform((value, ctx) => {
    const normalized = normalizePhoneNumber(value);
    if (normalized === null) {
      ctx.addIssue({ code: 'custom', message: 'Invalid phone number' });
      return z.NEVER;
    }
    return normalized;
  }),
  /** Blank becomes null, as an empty `Body` does on the webhook. */
  body: z
    .string()
    .nullish()
    .transform((value) => value?.trim() || null),
  direction: z.string(),
  status: z.string(),
  numMedia: z
    .string()
    .regex(/^\d+$/)
    .transform((value) => Number.parseInt(value, 10)),
  dateCreated: z.date(),
  messagingServiceSid: z
    .string()
    .nullish()
    .transform((value) => value ?? null),
});

const ListedMediaSchema = z.object({
  sid: z.string().regex(/^ME[0-9a-f]{32}$/i),
  contentType: z.string().min(1),
  parentSid: z.string(),
});

/*
 * One of our outgoing texts as the REST API reads it back, for the sweep that
 * asks about a text whose status callback never arrived. As with a listed
 * message, only the fields named here leave this boundary.
 */
const FetchedMessageStatusSchema = z.object({
  sid: z.string().regex(/^(SM|MM)[0-9a-f]{32}$/i),
  status: z.string().min(1),
  errorCode: z
    .number()
    .int()
    .nullish()
    .transform((value) => (value == null ? null : String(value))),
  errorMessage: z
    .string()
    .nullish()
    .transform((value) => value?.trim() || null),
  numMedia: z.string().nullish(),
  from: z.string().nullish(),
  to: z.string().nullish(),
  dateUpdated: z.date().nullish(),
});

/** Only a finished incoming text is the webhook's to have stored. */
const ReceivedInboundSchema = z.object({
  direction: z.literal('inbound'),
  status: z.literal('received'),
});

export type TwilioListedMessage = z.infer<typeof ListedMessageSchema>;

export type TwilioMessagesCreateResponse = z.infer<
  typeof TwilioMessagesCreateResponseSchema
>;

export type TwilioMessagesErrorResponse = z.infer<
  typeof TwilioMessagesErrorResponseSchema
>;

export function parseTwilioMessagesCreateResponse(payload: unknown) {
  return TwilioMessagesCreateResponseSchema.parse(payload);
}

export function parseTwilioMessagesErrorResponse(payload: unknown) {
  return TwilioMessagesErrorResponseSchema.parse(payload);
}

export function normalizeTwilioInboundEvent(
  payload: unknown,
): MessagingTransportInboundEvent {
  const rawPayload = RawPayloadSchema.parse(payload);
  const parsed = TwilioInboundPayloadSchema.parse(rawPayload);
  const media = extractInboundMedia(rawPayload, parsed.NumMedia);

  return {
    provider: 'TWILIO',
    channel: media.length > 0 ? 'MMS' : 'SMS',
    providerMessageId: requireMessageSid(parsed),
    providerTimestamp: toIsoString(parsed.DateCreated),
    from: parsed.From,
    to: parsed.To,
    body: parsed.Body ?? null,
    keyword: parsed.OptOutType?.toUpperCase() ?? null,
    media,
    rawPayload,
  };
}

/**
 * Whether a listed message is an incoming text Twilio has finished receiving.
 * Anything else, an outgoing message or one still arriving, is not a text the
 * webhook missed, and is passed over rather than counted as unreadable.
 */
export function isReceivedInbound(resource: unknown): boolean {
  return ReceivedInboundSchema.safeParse(resource).success;
}

/** Throws a `ZodError` when the resource is not a message this side can read. */
export function parseTwilioListedMessage(
  resource: unknown,
): TwilioListedMessage {
  return ListedMessageSchema.parse(resource);
}

/**
 * A listed incoming text as the inbound webhook would have delivered it. The
 * media URLs are the ones the webhook's `MediaUrlN` carry, so the media
 * ingestion fetches them unchanged and with the same credentials rule.
 * Throws a `ZodError` when a media resource does not parse or belongs to
 * another message.
 */
export function toListedInboundEvent(
  message: TwilioListedMessage,
  mediaResources: readonly unknown[],
): MessagingTransportInboundEvent {
  const media = mediaResources.map((resource) =>
    ListedMediaSchema.refine((item) => item.parentSid === message.sid, {
      message: 'Media belongs to another message',
      path: ['parentSid'],
    }).parse(resource),
  );
  const providerTimestamp = message.dateCreated.toISOString();

  return {
    provider: 'TWILIO',
    channel: media.length > 0 ? 'MMS' : 'SMS',
    providerMessageId: message.sid,
    providerTimestamp,
    from: message.from,
    to: message.to,
    body: message.body,
    // The REST resource does not say which opt-out keyword Twilio recognised;
    // the store path reads the body instead.
    keyword: null,
    media: media.map((item) => ({
      url: `${TWILIO_API_BASE_URL}/2010-04-01/Accounts/${message.accountSid}/Messages/${message.sid}/Media/${item.sid}`,
      mimeType: item.contentType,
      fileName: item.sid,
    })),
    rawPayload: {
      sid: message.sid,
      accountSid: message.accountSid,
      from: message.from,
      to: message.to,
      body: message.body,
      direction: message.direction,
      status: message.status,
      numMedia: message.numMedia,
      dateCreated: providerTimestamp,
      messagingServiceSid: message.messagingServiceSid,
      media: media.map((item) => ({
        sid: item.sid,
        contentType: item.contentType,
      })),
    },
  };
}

export function normalizeTwilioStatusEvent(
  payload: unknown,
  receivedAt: Date = new Date(),
): MessagingTransportStatusEvent {
  const rawPayload = RawPayloadSchema.parse(payload);
  const parsed = TwilioStatusPayloadSchema.parse(rawPayload);
  const rawStatus = parsed.MessageStatus ?? parsed.SmsStatus;

  if (!rawStatus) {
    throw new z.ZodError([
      {
        code: 'custom',
        path: ['MessageStatus'],
        message: 'Missing required Twilio webhook parameter: MessageStatus',
        input: payload,
      },
    ]);
  }

  return {
    provider: 'TWILIO',
    channel: parseCount(parsed.NumMedia) > 0 ? 'MMS' : 'SMS',
    providerMessageId: requireMessageSid(parsed),
    providerTimestamp: toIsoString(
      parsed.DateUpdated ?? parsed.DateSent ?? parsed.DateCreated,
      receivedAt,
    ),
    from: parsed.From,
    to: parsed.To,
    providerStatus: mapTwilioStatus(rawStatus.toLowerCase()),
    clientReference: parsed.ClientReference ?? null,
    errorCode: parsed.ErrorCode ?? null,
    errorText: parsed.ErrorMessage ?? null,
    errorType: parsed.ChannelStatusMessage ?? null,
    rawPayload,
  };
}

/**
 * A message resource read back from Twilio, as the status callback would
 * have reported it, so that it goes through the same transition rule. The
 * stored payload keeps the status and the error, and no number or body.
 * Throws a `ZodError` when the resource does not parse.
 */
export function toFetchedStatusEvent(
  resource: unknown,
): MessagingTransportStatusEvent {
  const message = FetchedMessageStatusSchema.parse(resource);
  const providerTimestamp = (message.dateUpdated ?? new Date()).toISOString();

  return {
    provider: 'TWILIO',
    channel: parseCount(message.numMedia ?? undefined) > 0 ? 'MMS' : 'SMS',
    providerMessageId: message.sid,
    providerTimestamp,
    from: message.from
      ? (normalizePhoneNumber(message.from) ?? message.from)
      : '',
    to: message.to ? (normalizePhoneNumber(message.to) ?? message.to) : '',
    providerStatus: mapTwilioStatus(message.status.toLowerCase()),
    clientReference: null,
    errorCode: message.errorCode,
    errorText: message.errorMessage,
    errorType: null,
    rawPayload: {
      source: 'status-sweep',
      sid: message.sid,
      status: message.status,
      errorCode: message.errorCode,
      errorMessage: message.errorMessage,
      dateUpdated: providerTimestamp,
    },
  };
}

function requireMessageSid(parsed: {
  MessageSid?: string | undefined;
  SmsSid?: string | undefined;
}): string {
  const sid = parsed.MessageSid ?? parsed.SmsSid;

  if (!sid) {
    throw new z.ZodError([
      {
        code: 'custom',
        path: ['MessageSid'],
        message: 'Missing required Twilio webhook parameter: MessageSid',
        input: parsed,
      },
    ]);
  }

  return sid;
}

function extractInboundMedia(
  payload: Record<string, unknown>,
  numMedia: string | undefined,
): MessagingTransportInboundMedia[] {
  const total = parseCount(numMedia);
  const attachments: MessagingTransportInboundMedia[] = [];

  for (let index = 0; index < total; index += 1) {
    const url = readFormValue(payload[`MediaUrl${index}`]);
    if (!url) {
      continue;
    }

    attachments.push({
      url,
      mimeType: readFormValue(payload[`MediaContentType${index}`]) ?? null,
      fileName: fileNameFromUrl(url),
    });
  }

  return attachments;
}

function readFormValue(value: unknown): string | undefined {
  const parsed = OptionalFormValueSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function mapTwilioStatus(rawStatus: string) {
  switch (rawStatus) {
    case 'sent':
      return 'sent' as const;
    case 'delivered':
    case 'read':
      return 'delivered' as const;
    // The carrier took it and did not deliver it.
    case 'undelivered':
      return 'undeliverable' as const;
    // Twilio did not send it: it could not, or the send was canceled.
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'rejected' as const;
    default:
      return 'submitted' as const;
  }
}

function parseCount(value: string | undefined) {
  const parsed = Number.parseInt(value ?? '0', 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * `value` as an ISO time, or `fallback` when it is missing or unreadable:
 * Twilio omits or malforms timestamps on some callbacks.
 */
function toIsoString(value: string | undefined, fallback: Date = new Date()) {
  if (!value) {
    return fallback.toISOString();
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return fallback.toISOString();
  }

  return parsed.toISOString();
}

function fileNameFromUrl(url: string) {
  try {
    const pathName = new URL(url).pathname;
    return pathName.split('/').filter(Boolean).pop() ?? null;
  } catch {
    return null;
  }
}
