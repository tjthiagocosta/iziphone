export type MessagingTransportProvider = 'TWILIO';
export type MessagingTransportChannel = 'SMS' | 'MMS';
export type MessagingTransportStatus =
  /** The provider has it: queued, accepted, sending, or a status not known here. */
  | 'submitted'
  /** The provider handed it to the carrier. */
  | 'sent'
  | 'delivered'
  | 'rejected'
  | 'undeliverable';

export interface MessagingTransportSendSmsInput {
  from: string;
  to: string;
  text: string;
  clientReference: string;
}

export interface MessagingTransportSendMmsInput {
  from: string;
  to: string;
  text: string | null;
  clientReference: string;
  mediaUrl: string;
  mediaType: string;
}

export interface MessagingTransportSendSuccess {
  outcome: 'accepted';
  provider: MessagingTransportProvider;
  channel: MessagingTransportChannel;
  providerMessageId: string;
  clientReference: string | null;
  requestId: string | null;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  responseHeaders: Record<string, string>;
}

export interface MessagingTransportInboundMedia {
  url: string;
  mimeType: string | null;
  fileName: string | null;
}

export interface MessagingTransportInboundEvent {
  provider: MessagingTransportProvider;
  channel: MessagingTransportChannel;
  providerMessageId: string;
  providerTimestamp: string;
  /** The sender: E.164 for a number, a short code or a sender id as sent. */
  from: string;
  to: string;
  body: string | null;
  /** Opt-out keyword the provider recognised (upper-cased), if any. */
  keyword: string | null;
  media: MessagingTransportInboundMedia[];
  rawPayload: Record<string, unknown>;
}

export interface MessagingTransportStatusEvent {
  provider: MessagingTransportProvider;
  channel: MessagingTransportChannel;
  providerMessageId: string;
  providerTimestamp: string;
  from: string;
  to: string;
  providerStatus: MessagingTransportStatus;
  clientReference: string | null;
  errorCode: string | null;
  errorText: string | null;
  errorType: string | null;
  rawPayload: Record<string, unknown>;
}

/** A span of time, `from` included and `to` left out. */
export interface MessagingTransportWindow {
  from: Date;
  to: Date;
}

/** A listed text this side could not read; it is reported, not dropped. */
export interface MessagingTransportUnreadableMessage {
  providerMessageId: string | null;
  reason: string;
}

/** An incoming text the provider listed, before anything more is asked about it. */
export interface MessagingTransportListedInbound {
  providerMessageId: string;
  /**
   * The text as the inbound webhook would have delivered it. A text with
   * media asks the provider for its media list, so a caller reads only the
   * texts it does not have yet. Rejects, with a message safe to log, when
   * the media cannot be read.
   */
  read(): Promise<MessagingTransportInboundEvent>;
}

export interface MessagingTransportInboundListing {
  /** Incoming texts the provider received in the window, oldest first. */
  texts: MessagingTransportListedInbound[];
  /**
   * Texts in the window whose listing does not parse. Each is a text the
   * caller cannot say it has.
   */
  unreadable: MessagingTransportUnreadableMessage[];
}

export interface MessagingTransport {
  sendSms(
    input: MessagingTransportSendSmsInput,
  ): Promise<MessagingTransportSendSuccess>;
  sendMms(
    input: MessagingTransportSendMmsInput,
  ): Promise<MessagingTransportSendSuccess>;
  normalizeInboundEvent(payload: unknown): MessagingTransportInboundEvent;
  /**
   * A status callback as the provider posted it. `receivedAt` is when it
   * reached us, and dates a report that carries no time of its own; it
   * defaults to now, which is right for a callback handled as it arrives.
   */
  normalizeStatusEvent(
    payload: unknown,
    receivedAt?: Date,
  ): MessagingTransportStatusEvent;
  /**
   * The texts the provider received for one of our lines in the window, each
   * readable as the inbound webhook would have delivered it. Throws when the
   * provider cannot be asked at all.
   */
  listInboundMessages(
    line: string,
    window: MessagingTransportWindow,
  ): Promise<MessagingTransportInboundListing>;
  /**
   * Where the provider says one of our outgoing texts is now, in the shape a
   * status callback reports it. Throws when the provider cannot be asked or
   * its answer does not parse.
   */
  readMessageStatus(
    providerMessageId: string,
  ): Promise<MessagingTransportStatusEvent>;
}
