import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import http2, {
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2';
import net, { type AddressInfo } from 'node:net';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ServiceLogger } from '../infra/index.js';
import { ApnsPushSender } from './apns-sender.js';
import type { Push, PushResult } from './push-sender.js';

/*
 * The real sender against a local HTTP/2 server standing in for the push
 * service. Nothing here reaches the network beyond the loopback address, and
 * the key is made for the test and thrown away.
 */

const DEVICE_TOKEN = 'a1'.repeat(32);
const KEY_ID = 'KEY0000001';
const TEAM_ID = 'TEAM000001';

function testKey(): { pem: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  return {
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey,
  };
}

interface ReceivedPush {
  headers: IncomingHttpHeaders;
  body: string;
  stream: ServerHttp2Stream;
}

type Answer = (push: ReceivedPush) => void;

function answer(
  status: number,
  body?: object,
  apnsId = 'b1b2c3d4-0000-4000-8000-000000000001',
): Answer {
  return ({ stream }) => {
    stream.respond({ ':status': status, 'apns-id': apnsId });
    stream.end(body ? JSON.stringify(body) : undefined);
  };
}

const servers: { close(): Promise<void> }[] = [];
const senders: ApnsPushSender[] = [];

afterEach(async () => {
  await Promise.all(senders.splice(0).map((sender) => sender.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A push service on the loopback address that answers as the test says. */
async function pushService(
  options: { answer?: Answer; settings?: http2.Settings } = {},
) {
  const server = http2.createServer({ settings: options.settings ?? {} });
  const received: ReceivedPush[] = [];
  const sessions: ServerHttp2Session[] = [];
  let pings = 0;
  let respond = options.answer ?? answer(200);

  server.on('session', (session) => {
    sessions.push(session);
    // The server answers every PING by itself; this only counts them.
    session.on('ping', () => {
      pings += 1;
    });
  });
  server.on('stream', (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      const push: ReceivedPush = {
        headers,
        body: Buffer.concat(chunks).toString('utf8'),
        // A server's streams are server streams; the event's type is the base.
        stream: stream as ServerHttp2Stream,
      };
      received.push(push);
      respond(push);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const service = {
    origin: `http://127.0.0.1:${port}`,
    port,
    received,
    sessions,
    pings: () => pings,
    answerWith(next: Answer) {
      respond = next;
    },
    async close() {
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(service);
  return service;
}

/**
 * Stands between the sender and a push service like a NAT or a load balancer
 * that can forget the connections it carries: once dropped, a connection
 * stays open at both ends and nothing more crosses it either way. A new
 * connection crosses as usual.
 */
async function forgetfulPath(target: { port: number }) {
  const flows: {
    client: net.Socket;
    upstream: net.Socket;
    dropped: boolean;
  }[] = [];
  const proxy = net.createServer((client) => {
    const upstream = net.connect(target.port, '127.0.0.1');
    const flow = { client, upstream, dropped: false };
    client.on('data', (chunk) => {
      if (!flow.dropped) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (!flow.dropped) client.write(chunk);
    });
    // A reset at either end only ends this flow, which the test watches by its effects.
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    flows.push(flow);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address() as AddressInfo;

  const path = {
    origin: `http://127.0.0.1:${port}`,
    connections: () => flows.length,
    forgetConnections() {
      for (const flow of flows) flow.dropped = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const flow of flows) {
          flow.client.destroy();
          flow.upstream.destroy();
        }
        proxy.close(() => resolve());
      }),
  };
  servers.unshift(path);
  return path;
}

/** A clock the test moves by hand. */
function handClock(start = '2026-12-03T12:00:00.000Z') {
  let at = Date.parse(start);
  return {
    now: () => new Date(at),
    advance(ms: number) {
      at += ms;
    },
  };
}

function logCapture() {
  const lines: string[] = [];
  const write = (details: object | string, message?: string) => {
    lines.push(`${JSON.stringify(details)} ${message ?? ''}`);
  };
  const log: ServiceLogger = { info: write, warn: write, error: write };
  return { lines, log };
}

function senderFor(
  origins: { PRODUCTION: string; SANDBOX: string },
  options: {
    key?: string;
    now?: () => Date;
    requestTimeoutMs?: number;
    pingTimeoutMs?: number;
    log?: ServiceLogger;
  } = {},
) {
  const sender = new ApnsPushSender({
    config: {
      key: options.key ?? testKey().pem,
      keyId: KEY_ID,
      teamId: TEAM_ID,
    },
    log: options.log ?? logCapture().log,
    origins,
    requestTimeoutMs: options.requestTimeoutMs ?? 2_000,
    ...(options.pingTimeoutMs ? { pingTimeoutMs: options.pingTimeoutMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  senders.push(sender);
  return sender;
}

const expiresAt = new Date('2026-12-03T12:00:10.000Z');

function push(overrides: Partial<Push> = {}): Push {
  return {
    deviceToken: DEVICE_TOKEN,
    environment: 'PRODUCTION',
    pushType: 'voip',
    topic: 'com.example.phone.voip',
    priority: 10,
    expiresAt,
    payload: JSON.stringify({ type: 'call_offer', version: 1 }),
    ...overrides,
  };
}

function bearer(received: ReceivedPush | undefined): string {
  const header = received?.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('bearer ')) {
    throw new Error('No provider token on the request');
  }
  return header.slice('bearer '.length);
}

async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe('ApnsPushSender', () => {
  test('posts one push to the device’s path with the headers the push service reads', async () => {
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });
    const sent = push();

    const result = await sender.send(sent);

    expect(result).toEqual({
      outcome: 'accepted',
      apnsId: 'b1b2c3d4-0000-4000-8000-000000000001',
    });
    const [received] = service.received;
    expect(received?.headers).toMatchObject({
      ':method': 'POST',
      ':path': `/3/device/${DEVICE_TOKEN}`,
      authorization: expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/),
      'apns-push-type': 'voip',
      'apns-topic': 'com.example.phone.voip',
      'apns-priority': '10',
      'apns-expiration': String(expiresAt.getTime() / 1000),
      'apns-id': expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    });
    expect(received?.body).toBe(sent.payload);
  });

  test('signs a provider token with the company’s key, naming the key and the team', async () => {
    const key = testKey();
    const now = new Date('2026-12-03T12:00:00.000Z');
    const service = await pushService();
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { key: key.pem, now: () => now },
    );

    await sender.send(push());

    const token = bearer(service.received[0]);
    expect(decodeProtectedHeader(token)).toEqual({
      alg: 'ES256',
      kid: KEY_ID,
    });
    const { payload } = await jwtVerify(token, key.publicKey, {
      algorithms: ['ES256'],
      currentDate: now,
    });
    expect(payload).toEqual({
      iss: TEAM_ID,
      iat: now.getTime() / 1000,
    });
  });

  test('reuses the provider token for fifty minutes and then makes a new one', async () => {
    let now = new Date('2026-12-03T12:00:00.000Z');
    const minutesLater = (minutes: number) =>
      new Date(Date.parse('2026-12-03T12:00:00.000Z') + minutes * 60_000);
    const service = await pushService();
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { now: () => now },
    );

    await sender.send(push());
    now = minutesLater(19);
    await sender.send(push());
    now = minutesLater(49);
    await sender.send(push());
    now = minutesLater(51);
    await sender.send(push());
    now = minutesLater(52);
    await sender.send(push());

    const tokens = service.received.map(bearer);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).toBe(tokens[0]);
    expect(tokens[3]).not.toBe(tokens[0]);
    expect(tokens[4]).toBe(tokens[3]);
  });

  test('after a refused stale token, makes a new one, but not sooner than twenty minutes after the last', async () => {
    let now = new Date('2026-12-03T12:00:00.000Z');
    const minutesLater = (minutes: number) =>
      new Date(Date.parse('2026-12-03T12:00:00.000Z') + minutes * 60_000);
    const service = await pushService({
      answer: answer(403, { reason: 'ExpiredProviderToken' }),
    });
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { now: () => now },
    );

    await sender.send(push());
    now = minutesLater(10);
    await sender.send(push());
    now = minutesLater(21);
    await sender.send(push());

    const tokens = service.received.map(bearer);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).not.toBe(tokens[0]);
  });

  test('keeps one connection for every push to the same servers', async () => {
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    await sender.send(push());
    await sender.send(push());
    await Promise.all([sender.send(push()), sender.send(push())]);

    expect(service.received).toHaveLength(4);
    expect(service.sessions).toHaveLength(1);
  });

  test('waits its turn on a connection that takes one request at a time', async () => {
    const service = await pushService({
      settings: { maxConcurrentStreams: 1 },
    });
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    const results = await Promise.all([
      sender.send(push()),
      sender.send(push()),
      sender.send(push()),
    ]);

    expect(results.map((result) => result.outcome)).toEqual([
      'accepted',
      'accepted',
      'accepted',
    ]);
    expect(service.sessions).toHaveLength(1);
  });

  test('opens a new connection after the server closes the last one', async () => {
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    await sender.send(push());
    const [first] = service.sessions;
    await new Promise<void>((resolve) => {
      first?.once('close', () => resolve());
      first?.destroy();
    });
    await settled();

    const result = await sender.send(push());

    expect(result.outcome).toBe('accepted');
    expect(service.sessions).toHaveLength(2);
  });

  test('opens a new connection after the server sends GOAWAY', async () => {
    const { lines, log } = logCapture();
    const service = await pushService({
      answer: (received) => {
        received.stream.session?.goaway(
          http2.constants.NGHTTP2_NO_ERROR,
          received.stream.id,
          Buffer.from(JSON.stringify({ reason: 'Shutdown' })),
        );
        answer(200)(received);
      },
    });
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { log },
    );

    const first = await sender.send(push());
    await settled();
    service.answerWith(answer(200));
    const second = await sender.send(push());

    expect(first.outcome).toBe('accepted');
    expect(second.outcome).toBe('accepted');
    expect(service.sessions).toHaveLength(2);
    expect(lines.join('\n')).toContain('Shutdown');
  });

  test('a connection that dies under a push is a failure that may pass, and the next push reconnects', async () => {
    const service = await pushService({
      answer: ({ stream }) => stream.session?.destroy(),
    });
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    const lost = await sender.send(push());
    await settled();
    service.answerWith(answer(200));
    const next = await sender.send(push());

    expect(lost).toMatchObject({ outcome: 'transient', status: null });
    expect(next.outcome).toBe('accepted');
    expect(service.sessions).toHaveLength(2);
  });

  test.each<[number, string, PushResult['outcome']]>([
    [400, 'BadDeviceToken', 'device-token-invalid'],
    [400, 'DeviceTokenNotForTopic', 'device-token-invalid'],
    [400, 'BadTopic', 'setup-invalid'],
    [400, 'TopicDisallowed', 'setup-invalid'],
    [400, 'MissingTopic', 'setup-invalid'],
    [400, 'InvalidPushType', 'setup-invalid'],
    [400, 'BadExpirationDate', 'setup-invalid'],
    [400, 'BadPriority', 'setup-invalid'],
    [400, 'PayloadEmpty', 'setup-invalid'],
    [403, 'ExpiredProviderToken', 'setup-invalid'],
    [403, 'InvalidProviderToken', 'setup-invalid'],
    [403, 'MissingProviderToken', 'setup-invalid'],
    [403, 'BadEnvironmentKeyIdInToken', 'setup-invalid'],
    [403, 'UnrelatedKeyIdInToken', 'setup-invalid'],
    [403, 'Forbidden', 'setup-invalid'],
    [410, 'Unregistered', 'device-gone'],
    [410, 'ExpiredToken', 'device-gone'],
    [413, 'PayloadTooLarge', 'setup-invalid'],
    [429, 'TooManyRequests', 'transient'],
    [429, 'TooManyProviderTokenUpdates', 'transient'],
    [500, 'InternalServerError', 'transient'],
    [503, 'ServiceUnavailable', 'transient'],
    [503, 'Shutdown', 'transient'],
  ])('reads %i %s as %s', async (status, reason, outcome) => {
    const service = await pushService({
      answer: answer(
        status,
        { reason },
        'c1c2c3c4-0000-4000-8000-000000000002',
      ),
    });
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    const result = await sender.send(push());

    expect(result).toMatchObject({
      outcome,
      reason,
      apnsId: 'c1c2c3c4-0000-4000-8000-000000000002',
    });
  });

  test('a gone device carries the time the push service confirmed it, when it says', async () => {
    const service = await pushService({
      answer: answer(410, { reason: 'Unregistered', timestamp: 1796300000000 }),
    });
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    const dated = await sender.send(push());
    service.answerWith(answer(410, { reason: 'Unregistered' }));
    const undated = await sender.send(push());

    expect(dated).toMatchObject({
      outcome: 'device-gone',
      goneSince: new Date(1796300000000),
    });
    expect(undated).toMatchObject({ outcome: 'device-gone', goneSince: null });
  });

  test('a push nobody answers fails after the timeout instead of hanging', async () => {
    const service = await pushService({ answer: () => {} });
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { requestTimeoutMs: 200 },
    );

    const started = Date.now();
    const result = await sender.send(push());

    expect(result).toMatchObject({ outcome: 'transient', reason: 'Timeout' });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  test('a push that times out leaves the other pushes on a connection that still answers', async () => {
    let first: ReceivedPush | null = null;
    const service = await pushService({
      answer: (received) => {
        if (first === null) {
          // The first push is never answered.
          first = received;
          return;
        }
        // The rest are answered once the first has been given up.
        const unanswered: ReceivedPush = first;
        if (unanswered.stream.closed) {
          answer(200)(received);
        } else {
          unanswered.stream.once('close', () => answer(200)(received));
        }
      },
    });
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { requestTimeoutMs: 300 },
    );

    const lost = sender.send(push());
    await vi.waitFor(() => expect(service.received).toHaveLength(1));
    // Sent a little later, so its own timeout is still running when the first one's ends.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const inFlight = sender.send(push());

    await expect(lost).resolves.toMatchObject({
      outcome: 'transient',
      reason: 'Timeout',
    });
    await expect(inFlight).resolves.toMatchObject({ outcome: 'accepted' });
    const next = await sender.send(push());

    expect(next.outcome).toBe('accepted');
    expect(service.sessions).toHaveLength(1);
    expect(service.pings()).toBe(1);
  });

  test('replaces a connection that left a push unanswered and does not answer a ping either', async () => {
    const service = await pushService({ answer: () => {} });
    const path = await forgetfulPath(service);
    const sender = senderFor(
      { PRODUCTION: path.origin, SANDBOX: path.origin },
      { requestTimeoutMs: 300, pingTimeoutMs: 100 },
    );

    const lost = sender.send(push());
    await vi.waitFor(() => expect(service.received).toHaveLength(1));
    path.forgetConnections();
    await expect(lost).resolves.toMatchObject({ reason: 'Timeout' });
    service.answerWith(answer(200));
    // Sent while the ping is still out: it waits for the check, then goes on a new connection.
    const next = await sender.send(push());

    expect(next.outcome).toBe('accepted');
    expect(path.connections()).toBe(2);
    expect(service.received).toHaveLength(2);
  });

  test('checks a connection quiet for over a minute with a ping, and keeps it when answered', async () => {
    const clock = handClock();
    const service = await pushService();
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { now: clock.now },
    );

    await sender.send(push());
    clock.advance(61_000);
    const result = await sender.send(push());

    expect(result.outcome).toBe('accepted');
    expect(service.pings()).toBe(1);
    expect(service.sessions).toHaveLength(1);
    expect(service.received).toHaveLength(2);
  });

  test('a quiet connection that no longer answers is replaced before the push, which arrives in its time', async () => {
    const clock = handClock();
    const service = await pushService();
    const path = await forgetfulPath(service);
    const sender = senderFor(
      { PRODUCTION: path.origin, SANDBOX: path.origin },
      { now: clock.now, requestTimeoutMs: 2_000, pingTimeoutMs: 100 },
    );

    await sender.send(push());
    clock.advance(61_000);
    path.forgetConnections();
    const started = Date.now();
    const results = await Promise.all([
      sender.send(push()),
      sender.send(push()),
    ]);

    expect(results.map((result) => result.outcome)).toEqual([
      'accepted',
      'accepted',
    ]);
    expect(Date.now() - started).toBeLessThan(2_000);
    // Both waited on one check and share one new connection; each push arrived once.
    expect(path.connections()).toBe(2);
    expect(service.received).toHaveLength(3);
  });

  test('pushes that arrive while a check runs share its one ping', async () => {
    const clock = handClock();
    const service = await pushService();
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { now: clock.now },
    );

    await sender.send(push());
    clock.advance(61_000);
    const results = await Promise.all([
      sender.send(push()),
      sender.send(push()),
      sender.send(push()),
    ]);

    expect(results.every((result) => result.outcome === 'accepted')).toBe(true);
    expect(service.pings()).toBe(1);
  });

  test('does not ping a new connection, nor one heard from within the minute', async () => {
    const clock = handClock();
    const service = await pushService();
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { now: clock.now },
    );

    await sender.send(push());
    clock.advance(59_000);
    await sender.send(push());
    clock.advance(59_000);
    await sender.send(push());

    expect(service.pings()).toBe(0);
    expect(service.received).toHaveLength(3);
  });

  test('turns TCP keepalive on for its connection, first probe after a minute of silence', async () => {
    const keepAlive = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    await sender.send(push());

    expect(keepAlive).toHaveBeenCalledWith(true, 60_000);
  });

  test('gives up on a connection that never comes up, and tries a new one next time', async () => {
    const sockets: net.Socket[] = [];
    // Takes the connection and never speaks HTTP/2.
    const silent = net.createServer((socket) => {
      sockets.push(socket);
    });
    await new Promise<void>((resolve) =>
      silent.listen(0, '127.0.0.1', resolve),
    );
    servers.push({
      close: () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          silent.close(() => resolve());
        }),
    });
    const { port } = silent.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const sender = senderFor(
      { PRODUCTION: origin, SANDBOX: origin },
      { requestTimeoutMs: 200 },
    );

    const first = await sender.send(push());
    await settled();
    const second = await sender.send(push());

    expect(first).toMatchObject({ outcome: 'transient', status: null });
    expect(second).toMatchObject({ outcome: 'transient', status: null });
    expect(sockets).toHaveLength(2);
  });

  test('servers it cannot reach are a failure that may pass', async () => {
    const service = await pushService();
    const unreachable = service.origin;
    await service.close();
    servers.splice(0);
    const sender = senderFor(
      { PRODUCTION: unreachable, SANDBOX: unreachable },
      { requestTimeoutMs: 1_000 },
    );

    const result = await sender.send(push());

    expect(result).toMatchObject({ outcome: 'transient', status: null });
  });

  test('sends a sandbox token to the sandbox servers and a production one to production', async () => {
    const production = await pushService();
    const sandbox = await pushService();
    const sender = senderFor({
      PRODUCTION: production.origin,
      SANDBOX: sandbox.origin,
    });

    await sender.send(push({ environment: 'SANDBOX' }));
    await sender.send(push({ environment: 'PRODUCTION' }));
    await sender.send(push({ environment: 'SANDBOX' }));

    expect(sandbox.received).toHaveLength(2);
    expect(production.received).toHaveLength(1);
  });

  test('closes its connections when told', async () => {
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });
    await sender.send(push());
    const [session] = service.sessions;
    const closed = new Promise<void>((resolve) =>
      session?.once('close', () => resolve()),
    );

    await sender.close();

    await expect(closed).resolves.toBeUndefined();
  });

  test('lets a push in flight finish when told to close', async () => {
    let release: () => void = () => {};
    const service = await pushService({
      answer: (received) => {
        release = () => answer(200)(received);
      },
    });
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    const inFlight = sender.send(push());
    await vi.waitFor(() => expect(service.received).toHaveLength(1));
    const closing = sender.close();
    release();

    await expect(inFlight).resolves.toMatchObject({ outcome: 'accepted' });
    await expect(closing).resolves.toBeUndefined();
  });

  test('once closed, refuses a push without opening a connection', async () => {
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });
    await sender.send(push());
    await sender.close();

    const production = await sender.send(push());
    const sandbox = await sender.send(push({ environment: 'SANDBOX' }));

    for (const result of [production, sandbox]) {
      expect(result).toEqual({
        outcome: 'transient',
        status: null,
        reason: 'SenderClosed',
        apnsId: null,
      });
    }
    expect(service.sessions).toHaveLength(1);
    expect(service.received).toHaveLength(1);
  });

  test('refuses a token that is not hex without sending anything', async () => {
    const service = await pushService();
    const sender = senderFor({
      PRODUCTION: service.origin,
      SANDBOX: service.origin,
    });

    const result = await sender.send(push({ deviceToken: '../../admin' }));

    expect(result).toMatchObject({ outcome: 'device-token-invalid' });
    expect(service.received).toHaveLength(0);
  });

  test('puts the device token in no result and no log line, whatever happens', async () => {
    const { lines, log } = logCapture();
    const service = await pushService({
      answer: (received) => {
        received.stream.session?.goaway(
          http2.constants.NGHTTP2_NO_ERROR,
          received.stream.id,
        );
        answer(410, { reason: 'Unregistered' })(received);
      },
    });
    const sender = senderFor(
      { PRODUCTION: service.origin, SANDBOX: service.origin },
      { log, requestTimeoutMs: 200 },
    );

    const results: PushResult[] = [await sender.send(push())];
    service.answerWith(answer(400, { reason: 'BadDeviceToken' }));
    results.push(await sender.send(push()));
    service.answerWith(answer(403, { reason: 'InvalidProviderToken' }));
    results.push(await sender.send(push()));
    service.answerWith(() => {});
    results.push(await sender.send(push()));
    service.answerWith(({ stream }) => stream.session?.destroy());
    results.push(await sender.send(push()));

    expect(results.map((result) => result.outcome)).toEqual([
      'device-gone',
      'device-token-invalid',
      'setup-invalid',
      'transient',
      'transient',
    ]);
    expect(JSON.stringify(results)).not.toContain(DEVICE_TOKEN);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(DEVICE_TOKEN);
  });
});
