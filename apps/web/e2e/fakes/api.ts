/*
 * A stand-in for the API and for the call controller's HTTP routes. The page's
 * requests never leave the browser: each is answered here with what a test
 * queued for it. A request nothing was queued for is answered 501 and
 * remembered, and the test that caused it fails, so a view that starts asking
 * for something new is noticed instead of silently getting nothing.
 *
 * The answers carry the cross-origin headers the real servers send and no
 * more: a test must not pass on something a real browser cannot read. The API
 * exposes `Retry-After` (`apps/api/src/infra/cors.ts`); the call controller
 * exposes nothing, so an answer for one of its routes does not either.
 */

import type { Page, Route } from '@playwright/test';
import type { CallControlRefusal } from '@repo/dto';
import { API_URL, CALL_CONTROLLER_URL, WEB_URL } from '../addresses';

export interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A Zod schema from `@repo/dto`. */
interface Schema<T> {
  parse(data: unknown): T;
}

/**
 * A 200 with `body`, checked against the schema the web app validates the
 * real answer with, so a fixture cannot drift from the API's shape.
 */
export function ok<T>(schema: Schema<T>, body: T): Answer {
  return { status: 200, body: schema.parse(body) };
}

/** A refusal in the `{ error, message }` shape both backends use. */
export function failure(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Answer {
  return { status, body: { error: `http_${status}`, message }, headers };
}

/**
 * A call control the controller turned down, with the `code` it sends next
 * to the message so the softphone can word the refusal itself.
 */
export function refusal(
  status: number,
  code: CallControlRefusal,
  message: string,
): Answer {
  return { status, body: { error: `http_${status}`, message, code } };
}

/**
 * A picture as the API's media route serves one: the bytes, with the headers
 * that route sends for a picture type (`apps/api/src/messaging/media-headers.ts`).
 * If those change, change these with them.
 */
export function picture(
  contentType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
  bytes: Buffer,
): Answer {
  return {
    status: 200,
    body: bytes,
    headers: {
      'content-type': contentType,
      'content-disposition': 'inline',
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; frame-ancestors 'none'; sandbox",
    },
  };
}

/**
 * The cross-origin headers of the server at `origin`. The API takes the
 * session cookie and lets the page read `Retry-After`; the call controller
 * takes a bearer token, so it allows no credentials and exposes nothing.
 */
function crossOriginHeaders(origin: string): Record<string, string> {
  const anyServer = { 'access-control-allow-origin': WEB_URL, vary: 'Origin' };
  return origin === API_URL
    ? {
        ...anyServer,
        'access-control-allow-credentials': 'true',
        'access-control-expose-headers': 'Retry-After',
      }
    : anyServer;
}

export class FakeApi {
  /** Requests nothing was queued for, as "GET /api/user/teammates". */
  readonly unanswered: string[] = [];

  private readonly answers = new Map<string, Answer[]>();
  private readonly asked = new Map<string, number>();
  private readonly bodies = new Map<string, unknown[]>();

  /**
   * Queues what `route` ("GET /api/user/departments", query left out) is
   * answered with. The answers are given in order and the last one from then
   * on, so `answer(route, failure(429, ...), ok(...))` is a load that fails
   * once and then works. Calling it again replaces the queue.
   */
  answer(route: string, ...answers: [Answer, ...Answer[]]): void {
    this.answers.set(route, [...answers]);
  }

  /** How many times the page has asked for `route`. */
  timesAsked(route: string): number {
    return this.asked.get(route) ?? 0;
  }

  /** The JSON bodies the page sent to `route`, oldest first. */
  bodiesSent(route: string): unknown[] {
    return [...(this.bodies.get(route) ?? [])];
  }

  async serve(page: Page): Promise<void> {
    await page.route(`${API_URL}/**`, (route) => this.respond(route));
    await page.route(`${CALL_CONTROLLER_URL}/api/**`, (route) =>
      this.respond(route),
    );
  }

  private async respond(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());

    if (request.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...crossOriginHeaders(url.origin),
          'access-control-allow-methods': 'GET, HEAD, PUT, PATCH, POST, DELETE',
          'access-control-allow-headers': 'authorization, content-type',
        },
      });
      return;
    }

    const key = `${request.method()} ${url.pathname}`;
    this.asked.set(key, this.timesAsked(key) + 1);
    // Only JSON: an upload's multipart body is not something a test reads.
    if (
      request.postData() !== null &&
      request.headers()['content-type']?.startsWith('application/json')
    ) {
      this.bodies.set(key, [
        ...(this.bodies.get(key) ?? []),
        request.postDataJSON(),
      ]);
    }

    const queue = this.answers.get(key);
    const answer = queue && queue.length > 1 ? queue.shift() : queue?.[0];
    if (!answer) {
      this.unanswered.push(key);
    }
    const { status, body, headers } =
      answer ?? failure(501, `The fake API has no answer for ${key}.`);

    await route.fulfill({
      status,
      headers: {
        ...crossOriginHeaders(url.origin),
        'content-type': 'application/json',
        ...headers,
      },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {}),
    });
  }
}
