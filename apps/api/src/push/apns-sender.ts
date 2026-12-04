import { randomUUID } from 'node:crypto';
import http2, {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  type IncomingHttpHeaders,
} from 'node:http2';
import type { PushEnvironment } from '@repo/dto';
import type { ServiceLogger } from '../infra/index.js';
import { ProviderTokens } from './provider-token.js';
import type {
  Push,
  PushConfig,
  PushResult,
  PushSender,
} from './push-sender.js';

/** Where each environment's push servers are. */
export const APNS_ORIGINS: Readonly<Record<PushEnvironment, string>> = {
  PRODUCTION: 'https://api.push.apple.com:443',
  SANDBOX: 'https://api.sandbox.push.apple.com:443',
};

/** How long one push may take, connecting included, before it counts as failed. */
export const APNS_REQUEST_TIMEOUT_MS = 5_000;

/*
 * A small stack rings rarely, so its connection sits idle for long spells,
 * and a NAT or a load balancer on the way forgets an idle flow without
 * telling either end. The push service asks for one connection kept as long
 * as possible and no heartbeat beyond a PING after an hour of quiet, so the
 * connection is kept known by TCP keepalive and checked only when a push
 * needs it after a quiet spell, rather than pinged on a timer.
 */

/**
 * The kernel's first keepalive probe after this much silence on the socket:
 * well inside the few minutes after which an idle flow is commonly dropped.
 */
export const APNS_KEEPALIVE_AFTER_MS = 60_000;

/**
 * A connection the server has shown no sign of life on for longer than this
 * is checked with a PING before it carries a push. Keepalive alone finds a
 * dead peer only after its probes have gone unanswered for minutes.
 */
export const APNS_IDLE_CHECK_AFTER_MS = 60_000;

/**
 * How long a check's PING may wait. A live connection answers in one round
 * trip; one slower than this leaves the push its time to go on a new one.
 */
export const APNS_PING_TIMEOUT_MS = 1_000;

export interface ApnsPushSenderOptions {
  config: PushConfig;
  log: ServiceLogger;
  /** Replaces the push servers' addresses; tests point it at a local server. */
  origins?: Readonly<Record<PushEnvironment, string>>;
  requestTimeoutMs?: number;
  idleCheckAfterMs?: number;
  pingTimeoutMs?: number;
  now?: () => Date;
}

interface Connection {
  session: ClientHttp2Session;
  /** Settles once the server's first settings have arrived, or the connection failed. */
  ready: Promise<ClientHttp2Session>;
  /** When the server last showed it was there: its settings, an answer, a ping answered. */
  lastHeardAt: number;
  /** The PING in progress, shared by every push that arrives while it runs. */
  check: Promise<boolean> | null;
}

/** The token is known to be wrong for the app or the environment. */
const DEVICE_TOKEN_REASONS = new Set([
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
]);

/**
 * Sends pushes to the push service over HTTP/2, one request per push. It
 * keeps one connection per environment, opened on first use and reused,
 * because the service asks for that and counts a connection per push as
 * abuse. The connection's socket has TCP keepalive on. Before a push goes on
 * a connection that has been quiet for over a minute, and after a push on it
 * goes unanswered past its timeout, the connection is checked with one PING:
 * it is kept if the server answers, and replaced if not. A connection that
 * closes, fails or is told to go away is forgotten, and the next push opens
 * a new one. A push that was on a connection when it died is a failure that
 * may pass; it is not tried again here. Every push is sent once at most.
 */
export class ApnsPushSender implements PushSender {
  readonly configured = true;

  private readonly log: ServiceLogger;
  private readonly origins: Readonly<Record<PushEnvironment, string>>;
  private readonly timeoutMs: number;
  private readonly idleCheckAfterMs: number;
  private readonly pingTimeoutMs: number;
  private readonly now: () => Date;
  private readonly tokens: ProviderTokens;
  private readonly connections = new Map<PushEnvironment, Connection>();
  private closed = false;

  constructor(options: ApnsPushSenderOptions) {
    this.log = options.log;
    this.origins = options.origins ?? APNS_ORIGINS;
    this.timeoutMs = options.requestTimeoutMs ?? APNS_REQUEST_TIMEOUT_MS;
    this.idleCheckAfterMs =
      options.idleCheckAfterMs ?? APNS_IDLE_CHECK_AFTER_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? APNS_PING_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    this.tokens = new ProviderTokens(
      options.config.key,
      options.config.keyId,
      options.config.teamId,
      this.now,
    );
  }

  send(push: Push): Promise<PushResult> {
    if (this.closed) {
      return Promise.resolve({
        outcome: 'transient',
        status: null,
        reason: SENDER_CLOSED,
        apnsId: null,
      });
    }

    // The token becomes part of the path; anything but hex is not a token.
    if (!/^[0-9a-f]+$/i.test(push.deviceToken)) {
      return Promise.resolve({
        outcome: 'device-token-invalid',
        reason: 'BadDeviceToken',
        apnsId: null,
      });
    }

    const apnsId = randomUUID();

    return new Promise<PushResult>((resolve) => {
      let settled = false;
      let carrier: Connection | null = null;
      let stream: ClientHttp2Stream | null = null;

      const finish = (result: PushResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const failed = (reason: string, status: number | null = null) =>
        finish({ outcome: 'transient', status, reason, apnsId });

      const timer = setTimeout(() => {
        failed('Timeout');
        stream?.close(http2.constants.NGHTTP2_CANCEL);
        /*
         * A connection that leaves a push unanswered may be dead without
         * having said so, or the push service may only be slow with this
         * one. A PING tells them apart: the pushes still on a live connection
         * keep their chance, and a dead one is replaced.
         */
        if (carrier) void this.check(push.environment, carrier);
      }, this.timeoutMs);

      this.usableConnection(push.environment).then(
        (connection) => {
          if (settled) return;
          carrier = connection;
          const { session } = connection;

          try {
            stream = session.request({
              ':method': 'POST',
              ':path': `/3/device/${push.deviceToken}`,
              authorization: `bearer ${this.tokens.token()}`,
              'apns-push-type': push.pushType,
              'apns-topic': push.topic,
              'apns-priority': String(push.priority),
              'apns-expiration': String(
                Math.floor(push.expiresAt.getTime() / 1000),
              ),
              'apns-id': apnsId,
            });
          } catch (error) {
            // The connection closed between being handed out and this request.
            failed(errorCode(error));
            return;
          }

          let headers: IncomingHttpHeaders | null = null;
          const body: Buffer[] = [];

          stream.on('response', (received) => {
            headers = received;
            connection.lastHeardAt = this.now().getTime();
          });
          stream.on('data', (chunk: Buffer) => {
            body.push(chunk);
          });
          stream.on('end', () => {
            if (headers === null) {
              failed('NoAnswer');
              return;
            }
            const result = answerResult(
              headers,
              Buffer.concat(body).toString('utf8'),
              apnsId,
            );
            if (
              result.outcome === 'setup-invalid' &&
              result.reason === 'ExpiredProviderToken'
            ) {
              this.tokens.refused();
            }
            finish(result);
          });
          stream.on('error', (error) => failed(errorCode(error)));
          // A stream that closes without an answer: the connection died under it.
          stream.on('close', () => failed('ConnectionClosed'));
          stream.end(push.payload);
        },
        (error: unknown) => failed(errorCode(error)),
      );
    });
  }

  /**
   * Closes the connections, letting the pushes on them finish. A push sent
   * afterwards fails at once and opens nothing.
   */
  async close(): Promise<void> {
    this.closed = true;
    const open = [...this.connections.values()];
    this.connections.clear();

    await Promise.all(
      open.map(
        ({ session }) =>
          new Promise<void>((resolve) => {
            if (session.closed || session.destroyed) {
              resolve();
              return;
            }
            /*
             * Lets the pushes still in flight finish, for as long as one push
             * may take. A connection still coming up never reports its close,
             * so the wait is bounded.
             */
            const giveUp = setTimeout(() => {
              session.destroy();
              resolve();
            }, this.timeoutMs);
            session.close(() => {
              clearTimeout(giveUp);
              resolve();
            });
          }),
      ),
    );
  }

  /** Drops a connection; the pushes still on it fail. */
  private discard(
    environment: PushEnvironment,
    session: ClientHttp2Session,
  ): void {
    if (this.connections.get(environment)?.session === session) {
      this.connections.delete(environment);
    }
    session.destroy();
  }

  /**
   * A connection to carry a push now: the open one, checked first when it
   * has been quiet too long or a check of it is running, or a new one when
   * there is none or the check failed.
   */
  private async usableConnection(
    environment: PushEnvironment,
  ): Promise<Connection> {
    const connection = this.connection(environment);
    await connection.ready;

    const quietFor = this.now().getTime() - connection.lastHeardAt;
    if (connection.check === null && quietFor <= this.idleCheckAfterMs) {
      return connection;
    }
    if (await this.check(environment, connection)) {
      return connection;
    }

    // The check dropped it; every push that waited on it shares the new one.
    const replacement = this.connection(environment);
    await replacement.ready;
    return replacement;
  }

  /**
   * Whether the connection answers a PING. One that does not is dropped,
   * and the pushes still on it fail.
   */
  private check(
    environment: PushEnvironment,
    connection: Connection,
  ): Promise<boolean> {
    if (connection.check) {
      return connection.check;
    }

    const check = this.ping(connection.session).then((answered) => {
      connection.check = null;
      if (answered) {
        connection.lastHeardAt = this.now().getTime();
      } else {
        this.log.info(
          { environment },
          'Push service connection did not answer a ping; the next push opens a new one',
        );
        this.discard(environment, connection.session);
      }
      return answered;
    });
    connection.check = check;
    return check;
  }

  private ping(session: ClientHttp2Session): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const giveUp = setTimeout(() => resolve(false), this.pingTimeoutMs);
      const answer = (answered: boolean) => {
        clearTimeout(giveUp);
        resolve(answered);
      };

      try {
        // False when too many pings are already waiting: no answer to wait for.
        if (!session.ping((error) => answer(!error))) {
          answer(false);
        }
      } catch {
        // The session is already closed or destroyed: it cannot answer.
        answer(false);
      }
    });
  }

  /** The environment's open connection, or a new one. */
  private connection(environment: PushEnvironment): Connection {
    const existing = this.connections.get(environment);
    if (existing) {
      return existing;
    }
    if (this.closed) {
      throw new SenderClosedError();
    }

    const session = http2.connect(this.origins[environment]);
    const forget = () => {
      if (this.connections.get(environment)?.session === session) {
        this.connections.delete(environment);
      }
    };

    /*
     * Until the server's settings arrive the client may not know how many
     * requests it may have open at once, and the push service allows one
     * until it has answered the first. Waiting for them lets the HTTP/2
     * layer hold the rest back rather than have them refused.
     */
    const ready = new Promise<ClientHttp2Session>((resolve, reject) => {
      // A connection that does not come up in time is dropped, not waited on.
      const connecting = setTimeout(() => {
        forget();
        session.destroy();
        reject(new ConnectTimeoutError());
      }, this.timeoutMs);
      session.once('remoteSettings', () => {
        clearTimeout(connecting);
        resolve(session);
      });
      session.once('error', (error) => {
        clearTimeout(connecting);
        reject(error);
      });
      session.once('close', () => {
        clearTimeout(connecting);
        reject(new ConnectionClosedError());
      });
    });
    // Every waiter handles the failure; this only keeps it from being reported unhandled.
    ready.catch(() => {});

    session.on('error', (error) => {
      this.log.warn(
        { environment, code: errorCode(error) },
        'Push service connection failed',
      );
      forget();
    });
    session.on('close', forget);
    session.once('connect', (_session, socket) => {
      // The session's own socket refuses this; the one it was built on takes it.
      socket.setKeepAlive(true, APNS_KEEPALIVE_AFTER_MS);
    });
    session.on('goaway', (code, _lastStreamId, opaqueData) => {
      this.log.info(
        { environment, errorCode: code, reason: goawayReason(opaqueData) },
        'Push service closed its connection; the next push opens a new one',
      );
      forget();
      // The pushes already on it still get their answers.
      session.close();
    });

    const connection: Connection = {
      session,
      ready,
      lastHeardAt: this.now().getTime(),
      check: null,
    };
    session.on('remoteSettings', () => {
      connection.lastHeardAt = this.now().getTime();
    });

    this.connections.set(environment, connection);
    return connection;
  }
}

const SENDER_CLOSED = 'SenderClosed';

class SenderClosedError extends Error {
  readonly code = SENDER_CLOSED;
}

class ConnectionClosedError extends Error {
  readonly code = 'ConnectionClosed';
}

class ConnectTimeoutError extends Error {
  readonly code = 'ConnectTimeout';
}

/** What the push service's answer means. */
export function answerResult(
  headers: IncomingHttpHeaders,
  body: string,
  sentApnsId: string,
): PushResult {
  const status = Number(headers[':status']);
  const answeredId = headers['apns-id'];
  const apnsId = typeof answeredId === 'string' ? answeredId : sentApnsId;

  if (status === 200) {
    return { outcome: 'accepted', apnsId };
  }

  const { reason, timestamp } = parseFailure(body);

  if (status === 410) {
    return {
      outcome: 'device-gone',
      reason,
      apnsId,
      goneSince: timestamp === null ? null : new Date(timestamp),
    };
  }

  if (status === 400 && DEVICE_TOKEN_REASONS.has(reason)) {
    return { outcome: 'device-token-invalid', reason, apnsId };
  }

  if (status === 429 || status >= 500 || !Number.isInteger(status)) {
    return { outcome: 'transient', status: status || null, reason, apnsId };
  }

  // 400 about our request, 403 about the key or the team, 413 and the rest of 4xx.
  return { outcome: 'setup-invalid', status, reason, apnsId };
}

function parseFailure(body: string): {
  reason: string;
  timestamp: number | null;
} {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object') {
      const { reason, timestamp } = parsed as Record<string, unknown>;
      return {
        reason: typeof reason === 'string' ? reason : 'Unknown',
        timestamp:
          typeof timestamp === 'number' && Number.isFinite(timestamp)
            ? timestamp
            : null,
      };
    }
  } catch {
    // An answer that is not JSON still has its status, which is what counts.
  }
  return { reason: 'Unknown', timestamp: null };
}

function goawayReason(opaqueData: Buffer | undefined): string | null {
  if (!opaqueData || opaqueData.length === 0) return null;
  const { reason } = parseFailure(opaqueData.toString('utf8'));
  return reason === 'Unknown' ? null : reason;
}

/**
 * A word for a failure that is safe to log: the error's code, never its
 * message, which for a stream could carry the request it belonged to.
 */
function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const { code } = error as { code: unknown };
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'ConnectionError';
}
