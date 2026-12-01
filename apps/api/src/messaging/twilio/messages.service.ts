import twilio from 'twilio';
import { ZodError } from 'zod';
import type { TwilioCredentials } from '../../config.js';
import type {
  MessagingTransport,
  MessagingTransportInboundEvent,
  MessagingTransportInboundListing,
  MessagingTransportListedInbound,
  MessagingTransportSendMmsInput,
  MessagingTransportSendSmsInput,
  MessagingTransportSendSuccess,
  MessagingTransportStatusEvent,
  MessagingTransportUnreadableMessage,
  MessagingTransportWindow,
} from '../transport.js';
import {
  isReceivedInbound,
  normalizeTwilioInboundEvent,
  normalizeTwilioStatusEvent,
  parseTwilioListedMessage,
  parseTwilioMessagesCreateResponse,
  parseTwilioMessagesErrorResponse,
  TWILIO_API_BASE_URL,
  type TwilioListedMessage,
  type TwilioMessagesCreateResponse,
  type TwilioMessagesErrorResponse,
  toFetchedStatusEvent,
  toListedInboundEvent,
} from './messages.schemas.js';

/**
 * The slice of the Twilio SDK the catch-up and the status sweep read messages
 * through; tests substitute a fake. What it returns is checked at this
 * boundary, so it is typed as unknown here.
 */
export type TwilioMessagesClientLike = {
  messages: {
    (
      sid: string,
    ): {
      fetch(): Promise<unknown>;
      media: { list(params: { pageSize: number }): Promise<unknown[]> };
    };
    list(params: {
      to: string;
      dateSentAfter: Date;
      pageSize: number;
    }): Promise<unknown[]>;
  };
};

/** Twilio's largest page, so a busy window costs as few requests as it can. */
const LIST_PAGE_SIZE = 1000;

export interface TwilioMessagesServiceOptions {
  /** Null when the deployment has no Twilio credentials; sends then fail fast. */
  credentials: TwilioCredentials | null;
  /** Public base URL of this API, where status callbacks are delivered. */
  publicUrl: string;
  fetch?: typeof fetch;
  /** Overrides the SDK client built from the credentials for listing messages. */
  client?: TwilioMessagesClientLike;
}

/** The provider could not be reached or answered with something unparseable. */
export class TwilioMessagesTransportError extends Error {
  readonly request: Record<string, unknown>;
  readonly responseStatus: number | null;
  readonly responseBody: string | null;
  readonly responseHeaders: Record<string, string>;
  readonly requestId: string | null;
  override readonly cause: unknown;

  constructor(
    message: string,
    options: {
      request: Record<string, unknown>;
      responseStatus?: number | null;
      responseBody?: string | null;
      responseHeaders?: Record<string, string>;
      requestId?: string | null;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'TwilioMessagesTransportError';
    this.request = options.request;
    this.responseStatus = options.responseStatus ?? null;
    this.responseBody = options.responseBody ?? null;
    this.responseHeaders = options.responseHeaders ?? {};
    this.requestId = options.requestId ?? null;
    this.cause = options.cause ?? null;
  }
}

/** The provider answered with a structured error; `retriable` tells the two apart. */
export class TwilioMessagesApiError extends Error {
  readonly request: Record<string, unknown>;
  readonly responseStatus: number;
  readonly responseBody: string | null;
  readonly responseHeaders: Record<string, string>;
  readonly requestId: string | null;
  readonly errorCode: string | null;
  readonly errorType: string | null;
  readonly errorDetail: string;
  readonly retriable: boolean;

  constructor(
    message: string,
    options: {
      request: Record<string, unknown>;
      responseStatus: number;
      responseBody: string | null;
      responseHeaders: Record<string, string>;
      requestId: string | null;
      error: TwilioMessagesErrorResponse;
    },
  ) {
    super(message);
    this.name = 'TwilioMessagesApiError';
    this.request = options.request;
    this.responseStatus = options.responseStatus;
    this.responseBody = options.responseBody;
    this.responseHeaders = options.responseHeaders;
    this.requestId = options.requestId;
    this.errorCode =
      typeof options.error.code === 'number'
        ? String(options.error.code)
        : null;
    this.errorType = options.error.more_info ?? null;
    this.errorDetail = options.error.message;
    this.retriable =
      options.responseStatus === 429 || options.responseStatus >= 500;
  }
}

export class TwilioMessagesService implements MessagingTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly credentials: TwilioCredentials | null;
  private readonly statusCallbackUrl: string;
  /**
   * Built on the first listing, not here: the webhook and the send routes
   * build this service too and never list, so a client they do not use must
   * not stop them from starting.
   */
  private client: TwilioMessagesClientLike | null;

  constructor(options: TwilioMessagesServiceOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.credentials = options.credentials;
    this.statusCallbackUrl = `${options.publicUrl}/webhooks/twilio/messages/status`;
    this.client = options.client ?? null;
  }

  async sendSms(
    input: MessagingTransportSendSmsInput,
  ): Promise<MessagingTransportSendSuccess> {
    return this.sendRequest(
      {
        To: input.to,
        From: input.from,
        Body: input.text,
        StatusCallback: this.statusCallbackUrl,
      },
      input.clientReference,
      'SMS',
    );
  }

  async sendMms(
    input: MessagingTransportSendMmsInput,
  ): Promise<MessagingTransportSendSuccess> {
    return this.sendRequest(
      {
        To: input.to,
        From: input.from,
        Body: input.text ?? undefined,
        MediaUrl: [input.mediaUrl],
        StatusCallback: this.statusCallbackUrl,
      },
      input.clientReference,
      'MMS',
    );
  }

  normalizeInboundEvent(payload: unknown): MessagingTransportInboundEvent {
    return normalizeTwilioInboundEvent(payload);
  }

  normalizeStatusEvent(
    payload: unknown,
    receivedAt?: Date,
  ): MessagingTransportStatusEvent {
    return normalizeTwilioStatusEvent(payload, receivedAt);
  }

  /**
   * Lists the line's messages by destination, so texts to numbers this
   * deployment does not manage, which a shared account may hold, are never
   * read. Twilio filters on the date a message was sent and may honour only
   * the day of it; every incoming text is sent no earlier than it was created,
   * so the filter keeps all of the window and the creation date then cuts it
   * exactly. A text that cannot be read is reported and the others still go
   * through; a listing Twilio refuses throws. A text's media is asked for
   * only when the text is read.
   */
  async listInboundMessages(
    line: string,
    window: MessagingTransportWindow,
  ): Promise<MessagingTransportInboundListing> {
    const client = this.getClient();
    let resources: unknown[];

    try {
      resources = await client.messages.list({
        to: line,
        dateSentAfter: window.from,
        pageSize: LIST_PAGE_SIZE,
      });
    } catch (error) {
      // Rethrown without the SDK's error, which carries the request it made:
      // the line's number and the account's credentials.
      throw new TwilioMessagesTransportError(
        `Twilio could not list the line's messages: ${describeProviderFailure(error)}`,
        { request: {} },
      );
    }

    const listed: TwilioListedMessage[] = [];
    const unreadable: MessagingTransportUnreadableMessage[] = [];

    for (const resource of resources) {
      if (!isReceivedInbound(resource)) {
        continue;
      }

      // The day-wide filter returns texts from before the window too; one of
      // those is not this window's, whether it parses or not.
      const created = createdAtOf(resource);
      if (created && !isWithin(window, created)) {
        continue;
      }

      try {
        listed.push(parseTwilioListedMessage(resource));
      } catch (error) {
        unreadable.push({
          providerMessageId: sidOf(resource),
          reason: describeUnreadable(
            'The message resource does not parse',
            error,
          ),
        });
      }
    }

    return {
      texts: listed.sort(oldestFirst).map(
        (message): MessagingTransportListedInbound => ({
          providerMessageId: message.sid,
          read: () => this.readListedInbound(client, message),
        }),
      ),
      unreadable,
    };
  }

  /**
   * Reads one outgoing text back from Twilio. Neither the SDK's error nor an
   * unparseable resource is passed on: both are rethrown with only what is
   * safe to log.
   */
  async readMessageStatus(
    providerMessageId: string,
  ): Promise<MessagingTransportStatusEvent> {
    const client = this.getClient();
    let resource: unknown;

    try {
      resource = await client.messages(providerMessageId).fetch();
    } catch (error) {
      throw new TwilioMessagesTransportError(
        `Twilio could not read the message: ${describeProviderFailure(error)}`,
        { request: {} },
      );
    }

    try {
      return toFetchedStatusEvent(resource);
    } catch (error) {
      throw new TwilioMessagesTransportError(
        describeUnreadable('The message resource does not parse', error),
        { request: {} },
      );
    }
  }

  private async readListedInbound(
    client: TwilioMessagesClientLike,
    message: TwilioListedMessage,
  ): Promise<MessagingTransportInboundEvent> {
    try {
      const media =
        message.numMedia > 0
          ? await client
              .messages(message.sid)
              .media.list({ pageSize: LIST_PAGE_SIZE })
          : [];
      return toListedInboundEvent(message, media);
    } catch (error) {
      // Rethrown without the SDK's error, as a listing failure is.
      throw new TwilioMessagesTransportError(
        error instanceof ZodError
          ? describeUnreadable('The message media does not parse', error)
          : `The message media could not be listed: ${describeProviderFailure(error)}`,
        { request: {} },
      );
    }
  }

  private getClient(): TwilioMessagesClientLike {
    if (this.client) {
      return this.client;
    }

    if (!this.credentials) {
      throw new TwilioMessagesTransportError(
        'Twilio credentials are not configured (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)',
        { request: {} },
      );
    }

    this.client = twilio(
      this.credentials.accountSid,
      this.credentials.authToken,
    ) as unknown as TwilioMessagesClientLike;
    return this.client;
  }

  private async sendRequest(
    request: Record<string, string | string[] | undefined>,
    clientReference: string,
    channel: 'SMS' | 'MMS',
  ): Promise<MessagingTransportSendSuccess> {
    if (!this.credentials) {
      throw new TwilioMessagesTransportError(
        'Twilio credentials are not configured (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)',
        { request },
      );
    }

    const { accountSid, authToken } = this.credentials;
    let responseStatus: number | null = null;
    let responseBody: string | null = null;
    let responseHeaders: Record<string, string> = {};
    let requestId: string | null = null;

    try {
      const response = await this.fetchImpl(
        `${TWILIO_API_BASE_URL}/2010-04-01/Accounts/${accountSid}/Messages.json`,
        {
          method: 'POST',
          headers: {
            authorization: basicAuthHeader(accountSid, authToken),
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: buildFormBody(request).toString(),
        },
      );

      responseStatus = response.status;
      responseHeaders = Object.fromEntries(response.headers.entries());
      requestId =
        responseHeaders['twilio-request-id'] ??
        responseHeaders['x-request-id'] ??
        null;
      responseBody = await response.text();

      if (!response.ok) {
        const parsedError = this.parseErrorResponse(request, responseBody);
        throw new TwilioMessagesApiError(parsedError.message, {
          request,
          responseStatus: response.status,
          responseBody,
          responseHeaders,
          requestId,
          error: parsedError,
        });
      }

      let parsed: TwilioMessagesCreateResponse;

      try {
        parsed = parseTwilioMessagesCreateResponse(JSON.parse(responseBody));
      } catch (error) {
        throw new TwilioMessagesTransportError(
          'Twilio Messages API returned an unexpected response payload',
          {
            request,
            responseStatus,
            responseBody,
            responseHeaders,
            requestId,
            cause: error,
          },
        );
      }

      return {
        outcome: 'accepted',
        provider: 'TWILIO',
        channel,
        providerMessageId: parsed.sid,
        clientReference,
        requestId,
        request,
        response: parsed,
        responseHeaders,
      };
    } catch (error) {
      if (
        error instanceof TwilioMessagesApiError ||
        error instanceof TwilioMessagesTransportError
      ) {
        throw error;
      }

      throw new TwilioMessagesTransportError(
        error instanceof Error
          ? error.message
          : 'Twilio Messages request failed',
        {
          request,
          responseStatus,
          responseBody,
          responseHeaders,
          requestId,
          cause: error,
        },
      );
    }
  }

  private parseErrorResponse(
    request: Record<string, unknown>,
    responseBody: string | null,
  ) {
    if (!responseBody) {
      throw new TwilioMessagesTransportError(
        'Twilio Messages API returned an empty error response',
        { request, responseBody },
      );
    }

    try {
      return parseTwilioMessagesErrorResponse(JSON.parse(responseBody));
    } catch (error) {
      throw new TwilioMessagesTransportError(
        'Twilio Messages API returned invalid JSON',
        {
          request,
          responseBody,
          cause: error,
        },
      );
    }
  }
}

function buildFormBody(request: Record<string, string | string[] | undefined>) {
  const body = new URLSearchParams();

  for (const [key, value] of Object.entries(request)) {
    if (value === undefined) {
      continue;
    }

    for (const entry of Array.isArray(value) ? value : [value]) {
      body.append(key, entry);
    }
  }

  return body;
}

/** By the time Twilio received each text; the sid settles a tie the same way every run. */
function oldestFirst(a: TwilioListedMessage, b: TwilioListedMessage): number {
  const [left, right] =
    a.dateCreated.getTime() === b.dateCreated.getTime()
      ? [a.sid, b.sid]
      : [a.dateCreated.getTime(), b.dateCreated.getTime()];
  return left === right ? 0 : left < right ? -1 : 1;
}

function isWithin(window: MessagingTransportWindow, at: Date): boolean {
  return (
    at.getTime() >= window.from.getTime() && at.getTime() < window.to.getTime()
  );
}

/** A listed resource's creation date, when it has a valid one. */
function createdAtOf(resource: unknown): Date | null {
  if (typeof resource !== 'object' || resource === null) {
    return null;
  }
  const created = (resource as { dateCreated?: unknown }).dateCreated;
  return created instanceof Date && !Number.isNaN(created.getTime())
    ? created
    : null;
}

/** The sid of a resource that did not parse, when it at least has one. */
function sidOf(resource: unknown): string | null {
  if (typeof resource !== 'object' || resource === null) {
    return null;
  }
  const sid = (resource as { sid?: unknown }).sid;
  return typeof sid === 'string' && /^(SM|MM)[0-9a-f]{32}$/i.test(sid)
    ? sid
    : null;
}

/**
 * Names the fields that failed rather than quoting them, so a reason that is
 * logged never carries a body or a phone number.
 */
function describeUnreadable(what: string, error: unknown): string {
  if (!(error instanceof ZodError)) {
    return `${what}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const fields = [
    ...new Set(error.issues.map((issue) => issue.path.join('.') || '(root)')),
  ];
  return `${what}: ${fields.join(', ')}`;
}

/**
 * What Twilio or the network said, from the fields that are safe to log: the
 * HTTP status, Twilio's error code and the message. The SDK's error object
 * itself is never passed on.
 */
function describeProviderFailure(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return String(error);
  }
  const { status, code, message } = error as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const detail = typeof message === 'string' ? message : 'request failed';
  const labels = [status, code].filter(
    (value) => typeof value === 'number' || typeof value === 'string',
  );
  return labels.length > 0 ? `${labels.join(' ')} ${detail}` : detail;
}

function basicAuthHeader(username: string, password: string) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}
