import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type TwilioMessagesApiError,
  type TwilioMessagesClientLike,
  TwilioMessagesService,
  TwilioMessagesTransportError,
} from './messages.service.js';

const ACCOUNT_SID = 'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AUTH_TOKEN = 'not-a-real-twilio-token';
const SENDER_NUMBER = '+15555550100';
const CONTACT_NUMBER = '+15555550123';

describe('TwilioMessagesService', () => {
  const fetchMock = vi.fn<typeof fetch>();

  let service: TwilioMessagesService;

  beforeEach(() => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            sid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            status: 'queued',
          }),
          {
            status: 201,
            headers: {
              'content-type': 'application/json',
              'twilio-request-id': 'request-1',
            },
          },
        ),
    );

    service = new TwilioMessagesService({
      fetch: fetchMock,
      credentials: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN },
      publicUrl: 'https://api.example.com',
    });
  });

  test('should send an SMS through the Messages API', async () => {
    const result = await service.sendSms({
      from: SENDER_NUMBER,
      to: CONTACT_NUMBER,
      text: 'Hello there',
      clientReference: 'sms-1',
    });

    expect(result).toEqual({
      outcome: 'accepted',
      provider: 'TWILIO',
      channel: 'SMS',
      providerMessageId: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      clientReference: 'sms-1',
      requestId: 'request-1',
      request: {
        To: CONTACT_NUMBER,
        From: SENDER_NUMBER,
        Body: 'Hello there',
        StatusCallback:
          'https://api.example.com/webhooks/twilio/messages/status',
      },
      response: {
        sid: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        status: 'queued',
      },
      responseHeaders: {
        'content-type': 'application/json',
        'twilio-request-id': 'request-1',
      },
    });

    const [url, request] = fetchMock.mock.calls[0] ?? [];

    expect(url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`,
    );
    expect(request?.headers).toEqual(
      expect.objectContaining({
        accept: 'application/json',
        authorization: `Basic ${Buffer.from(`${ACCOUNT_SID}:${AUTH_TOKEN}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      }),
    );

    const payload = Object.fromEntries(
      new URLSearchParams((request?.body as string) ?? '').entries(),
    );

    expect(payload).toEqual({
      To: CONTACT_NUMBER,
      From: SENDER_NUMBER,
      Body: 'Hello there',
      StatusCallback: 'https://api.example.com/webhooks/twilio/messages/status',
    });
  });

  test('should send an MMS with its media URL and an optional caption', async () => {
    await service.sendMms({
      from: SENDER_NUMBER,
      to: CONTACT_NUMBER,
      text: null,
      clientReference: 'mms-1',
      mediaUrl: 'https://api.example.com/media/messaging/prepared/prepared-1',
      mediaType: 'image/png',
    });

    const [, request] = fetchMock.mock.calls[0] ?? [];
    const payload = Object.fromEntries(
      new URLSearchParams((request?.body as string) ?? '').entries(),
    );

    expect(payload).toEqual({
      To: CONTACT_NUMBER,
      From: SENDER_NUMBER,
      MediaUrl: 'https://api.example.com/media/messaging/prepared/prepared-1',
      StatusCallback: 'https://api.example.com/webhooks/twilio/messages/status',
    });
  });

  test('should classify retryable API errors', async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            code: 20429,
            message: 'Too Many Requests',
            more_info: 'https://www.twilio.com/docs/api/errors/20429',
            status: 429,
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'twilio-request-id': 'request-2',
            },
          },
        ),
    );

    await expect(
      service.sendSms({
        from: SENDER_NUMBER,
        to: CONTACT_NUMBER,
        text: 'Hello there',
        clientReference: 'sms-2',
      }),
    ).rejects.toMatchObject({
      name: 'TwilioMessagesApiError',
      errorCode: '20429',
      retriable: true,
      requestId: 'request-2',
    } satisfies Partial<TwilioMessagesApiError>);
  });

  test('should raise a transport error for invalid JSON responses', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('not-json'));

    await expect(
      service.sendSms({
        from: SENDER_NUMBER,
        to: CONTACT_NUMBER,
        text: 'Hello there',
        clientReference: 'sms-3',
      }),
    ).rejects.toBeInstanceOf(TwilioMessagesTransportError);
  });

  test('should fail fast without calling Twilio when credentials are missing', async () => {
    const unconfigured = new TwilioMessagesService({
      fetch: fetchMock,
      credentials: null,
      publicUrl: 'https://api.example.com',
    });

    await expect(
      unconfigured.sendSms({
        from: SENDER_NUMBER,
        to: CONTACT_NUMBER,
        text: 'Hello there',
        clientReference: 'sms-4',
      }),
    ).rejects.toThrow(/Twilio credentials are not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('TwilioMessagesService.listInboundMessages', () => {
  const LINE = '+15555550100';
  const window = {
    from: new Date('2026-04-06T11:50:00.000Z'),
    to: new Date('2026-04-06T12:59:00.000Z'),
  };

  function sid(prefix: 'SM' | 'MM' | 'ME', n: number) {
    return `${prefix}${n.toString(16).padStart(32, '0')}`;
  }

  function resource(overrides: Record<string, unknown> = {}) {
    return {
      sid: sid('SM', 1),
      accountSid: ACCOUNT_SID,
      from: CONTACT_NUMBER,
      to: LINE,
      body: 'Hello there',
      direction: 'inbound',
      status: 'received',
      numMedia: '0',
      dateCreated: new Date('2026-04-06T12:00:00.000Z'),
      messagingServiceSid: null,
      ...overrides,
    };
  }

  function createClient(
    listed: unknown[],
    media: Record<string, unknown[] | Error> = {},
  ) {
    const messageContext = vi.fn((messageSid: string) => ({
      media: {
        list: vi.fn(async () => {
          const answer = media[messageSid] ?? [];
          if (answer instanceof Error) {
            throw answer;
          }
          return answer;
        }),
      },
    }));
    const list = vi.fn(async () => listed);
    const client = Object.assign(messageContext, { list });

    return {
      client: { messages: client } as unknown as TwilioMessagesClientLike,
      list,
      messageContext,
    };
  }

  function readAll(listing: { texts: { read(): Promise<unknown> }[] }) {
    return Promise.all(listing.texts.map((text) => text.read()));
  }

  function serviceWith(client: TwilioMessagesClientLike) {
    return new TwilioMessagesService({
      credentials: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN },
      publicUrl: 'https://api.example.com',
      client,
    });
  }

  test('asks Twilio for the line’s messages only, from the window’s start', async () => {
    const { client, list } = createClient([]);

    await serviceWith(client).listInboundMessages(LINE, window);

    expect(list).toHaveBeenCalledWith({
      to: LINE,
      dateSentAfter: window.from,
      pageSize: 1000,
    });
  });

  test('returns an incoming SMS as the webhook would have delivered it', async () => {
    const { client } = createClient([resource()]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.unreadable).toEqual([]);
    expect(await readAll(listing)).toEqual([
      expect.objectContaining({
        channel: 'SMS',
        providerMessageId: sid('SM', 1),
        providerTimestamp: '2026-04-06T12:00:00.000Z',
        from: CONTACT_NUMBER,
        to: LINE,
        body: 'Hello there',
        keyword: null,
        media: [],
      }),
    ]);
  });

  test('passes over outgoing texts and texts still arriving', async () => {
    const { client } = createClient([
      resource({
        sid: sid('SM', 1),
        direction: 'outbound-api',
        status: 'sent',
      }),
      resource({ sid: sid('SM', 2), direction: 'outbound-reply' }),
      resource({ sid: sid('SM', 3), status: 'receiving' }),
      resource({ sid: sid('SM', 4) }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts.map((text) => text.providerMessageId)).toEqual([
      sid('SM', 4),
    ]);
    expect(listing.unreadable).toEqual([]);
  });

  test('keeps the window’s start and leaves out its end', async () => {
    const { client } = createClient([
      resource({
        sid: sid('SM', 1),
        dateCreated: new Date(window.from.getTime() - 1),
      }),
      resource({ sid: sid('SM', 2), dateCreated: window.from }),
      resource({
        sid: sid('SM', 3),
        dateCreated: new Date(window.to.getTime() - 1),
      }),
      resource({ sid: sid('SM', 4), dateCreated: window.to }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts.map((text) => text.providerMessageId)).toEqual([
      sid('SM', 2),
      sid('SM', 3),
    ]);
  });

  test('returns the texts oldest first, whatever order Twilio lists them in', async () => {
    const { client } = createClient([
      resource({
        sid: sid('SM', 3),
        dateCreated: new Date('2026-04-06T12:30:00.000Z'),
      }),
      resource({
        sid: sid('SM', 2),
        dateCreated: new Date('2026-04-06T12:10:00.000Z'),
      }),
      resource({
        sid: sid('SM', 1),
        dateCreated: new Date('2026-04-06T12:10:00.000Z'),
      }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts.map((text) => text.providerMessageId)).toEqual([
      sid('SM', 1),
      sid('SM', 2),
      sid('SM', 3),
    ]);
  });

  test('lists the media of an MMS and points at it as the webhook does', async () => {
    const mms = sid('MM', 1);
    const { client, messageContext } = createClient(
      [resource({ sid: mms, numMedia: '1' }), resource({ sid: sid('SM', 2) })],
      {
        [mms]: [
          { sid: sid('ME', 1), parentSid: mms, contentType: 'image/png' },
        ],
      },
    );

    const listing = await serviceWith(client).listInboundMessages(LINE, window);
    const [picture] = listing.texts;

    expect(messageContext).not.toHaveBeenCalled();
    expect(await picture?.read()).toMatchObject({
      channel: 'MMS',
      media: [
        {
          url: `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/${mms}/Media/${sid('ME', 1)}`,
          mimeType: 'image/png',
          fileName: sid('ME', 1),
        },
      ],
    });
    expect(messageContext).toHaveBeenCalledTimes(1);
    expect(messageContext).toHaveBeenCalledWith(mms);
  });

  test('asks for no media until a text is read, so a text already stored costs nothing more', async () => {
    const { client, messageContext } = createClient([
      resource({ sid: sid('MM', 1), numMedia: '3' }),
      resource({ sid: sid('MM', 2), numMedia: '1' }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts).toHaveLength(2);
    expect(messageContext).not.toHaveBeenCalled();
  });

  test('drops a text from before the window that Twilio’s day-wide filter returns, readable or not', async () => {
    const { client } = createClient([
      resource({
        sid: sid('SM', 1),
        to: 'EXAMPLECO',
        dateCreated: new Date(window.from.getTime() - 60 * 1000),
      }),
      resource({ sid: sid('SM', 2) }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts.map((text) => text.providerMessageId)).toEqual([
      sid('SM', 2),
    ]);
    expect(listing.unreadable).toEqual([]);
  });

  test('reports a text with no usable creation date as unreadable', async () => {
    const { client } = createClient([
      resource({ sid: sid('SM', 1), dateCreated: null }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts).toEqual([]);
    expect(listing.unreadable).toEqual([
      {
        providerMessageId: sid('SM', 1),
        reason: 'The message resource does not parse: dateCreated',
      },
    ]);
  });

  test('reports a resource it cannot read and still returns the others', async () => {
    const { client } = createClient([
      resource({ sid: sid('SM', 1), to: 'EXAMPLECO', body: 'Secret words' }),
      resource({ sid: sid('SM', 2) }),
    ]);

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    expect(listing.texts.map((text) => text.providerMessageId)).toEqual([
      sid('SM', 2),
    ]);
    expect(listing.unreadable).toEqual([
      {
        providerMessageId: sid('SM', 1),
        reason: 'The message resource does not parse: to',
      },
    ]);
    expect(JSON.stringify(listing.unreadable)).not.toContain('Secret words');
  });

  test('fails to read a text whose media Twilio would not list, without passing the SDK’s error on', async () => {
    const mms = sid('MM', 1);
    const refusal = Object.assign(new Error('Service unavailable'), {
      status: 503,
      code: 20503,
      config: { headers: { Authorization: 'Basic bm90LWEtcmVhbA==' } },
    });
    const { client } = createClient(
      [resource({ sid: mms, numMedia: '2' }), resource({ sid: sid('SM', 2) })],
      { [mms]: refusal },
    );

    const listing = await serviceWith(client).listInboundMessages(LINE, window);
    const [picture, text] = listing.texts;

    const failure = await picture?.read().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TwilioMessagesTransportError);
    expect(failure).toMatchObject({
      message:
        'The message media could not be listed: 503 20503 Service unavailable',
      cause: null,
      request: {},
    });
    expect(JSON.stringify(failure)).not.toContain('Basic');
    expect(await text?.read()).toMatchObject({
      providerMessageId: sid('SM', 2),
    });
  });

  test('fails to read a text whose media belongs to another message', async () => {
    const mms = sid('MM', 1);
    const { client } = createClient([resource({ sid: mms, numMedia: '1' })], {
      [mms]: [
        {
          sid: sid('ME', 1),
          parentSid: sid('MM', 9),
          contentType: 'image/png',
        },
      ],
    });

    const listing = await serviceWith(client).listInboundMessages(LINE, window);

    await expect(listing.texts[0]?.read()).rejects.toThrow(
      'The message media does not parse: parentSid',
    );
  });

  test('fails the whole listing when Twilio refuses it, without passing the SDK’s request on', async () => {
    const refusal = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      config: {
        params: { To: LINE },
        headers: { Authorization: 'Basic bm90LWEtcmVhbA==' },
      },
    });
    const { client, list } = createClient([]);
    list.mockRejectedValueOnce(refusal);

    const failure = await serviceWith(client)
      .listInboundMessages(LINE, window)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TwilioMessagesTransportError);
    expect(failure).toMatchObject({
      message:
        "Twilio could not list the line's messages: ECONNREFUSED connect ECONNREFUSED",
      cause: null,
      request: {},
    });
    expect(JSON.stringify(failure)).not.toContain('Basic');
    expect(JSON.stringify(failure)).not.toContain(LINE);
  });

  test('fails without calling Twilio when credentials are missing', async () => {
    const unconfigured = new TwilioMessagesService({
      credentials: null,
      publicUrl: 'https://api.example.com',
    });

    await expect(
      unconfigured.listInboundMessages(LINE, window),
    ).rejects.toThrow(/Twilio credentials are not configured/);
  });
});

describe('TwilioMessagesService.readMessageStatus', () => {
  const SID = `SM${'d'.repeat(32)}`;

  function serviceReading(answer: unknown) {
    const fetchMessage = vi.fn(async () => {
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    });
    const messages = vi.fn(() => ({
      fetch: fetchMessage,
      media: { list: vi.fn(async () => []) },
    }));

    return {
      messages,
      service: new TwilioMessagesService({
        credentials: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN },
        publicUrl: 'https://api.example.com',
        client: {
          messages: Object.assign(messages, { list: vi.fn() }),
        } as unknown as TwilioMessagesClientLike,
      }),
    };
  }

  function resource(overrides: Record<string, unknown> = {}) {
    return {
      sid: SID,
      status: 'delivered',
      errorCode: null,
      errorMessage: null,
      numMedia: '0',
      from: SENDER_NUMBER,
      to: CONTACT_NUMBER,
      body: 'Hello there',
      direction: 'outbound-api',
      dateUpdated: new Date('2026-04-06T12:05:00.000Z'),
      ...overrides,
    };
  }

  test('reads a delivered text as a status callback would report it', async () => {
    const { service, messages } = serviceReading(resource());

    const event = await service.readMessageStatus(SID);

    expect(messages).toHaveBeenCalledWith(SID);
    expect(event).toMatchObject({
      providerMessageId: SID,
      providerStatus: 'delivered',
      providerTimestamp: '2026-04-06T12:05:00.000Z',
      errorCode: null,
    });
  });

  test('reads a failed text with its error code as text', async () => {
    const { service } = serviceReading(
      resource({ status: 'undelivered', errorCode: 30006 }),
    );

    await expect(service.readMessageStatus(SID)).resolves.toMatchObject({
      providerStatus: 'undeliverable',
      errorCode: '30006',
    });
  });

  test('tells a text the carrier took apart from one Twilio still has', async () => {
    const sent = serviceReading(resource({ status: 'sent' }));
    const queued = serviceReading(resource({ status: 'queued' }));

    await expect(sent.service.readMessageStatus(SID)).resolves.toMatchObject({
      providerStatus: 'sent',
    });
    await expect(queued.service.readMessageStatus(SID)).resolves.toMatchObject({
      providerStatus: 'submitted',
    });
  });

  test('keeps neither the body nor a number in what it stores', async () => {
    const { service } = serviceReading(resource());

    const event = await service.readMessageStatus(SID);

    expect(JSON.stringify(event.rawPayload)).not.toContain('Hello there');
    expect(JSON.stringify(event.rawPayload)).not.toContain('5555550123');
  });

  test('throws a transport error, without the SDK error, when Twilio cannot be asked', async () => {
    const { service } = serviceReading(
      Object.assign(new Error('The requested resource was not found'), {
        status: 404,
        code: 20404,
      }),
    );

    const failure = await service
      .readMessageStatus(SID)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TwilioMessagesTransportError);
    expect(failure).toMatchObject({
      message:
        'Twilio could not read the message: 404 20404 The requested resource was not found',
      cause: null,
    });
  });

  test('throws a transport error naming the fields when the answer does not parse', async () => {
    const { service } = serviceReading(resource({ status: 42 }));

    await expect(service.readMessageStatus(SID)).rejects.toThrow(
      'The message resource does not parse: status',
    );
  });
});
