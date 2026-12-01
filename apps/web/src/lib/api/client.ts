/*
 * The one place the browser talks HTTP from. Both backends answer JSON and
 * report failures as `{ error, message }`; the API is authenticated by the
 * Better Auth session cookie, the call controller by the realtime JWT the
 * API issued. Every response body is validated with its `@repo/dto` schema
 * before it reaches a hook or a view.
 */

import { parseRetryAfter } from './retry';

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export const CALL_CONTROLLER_URL =
  process.env.NEXT_PUBLIC_CALL_CONTROLLER_URL || 'http://localhost:3002';

/** A Zod schema, without making this app depend on Zod directly. */
export interface ResponseSchema<T> {
  parse(data: unknown): T;
}

type QueryValue = string | number | boolean | null | undefined;

export type QueryParams = Record<string, QueryValue | readonly QueryValue[]>;

export class ApiError extends Error {
  readonly status: number;
  /** Machine-readable code when the backend sent one (Better Auth does). */
  readonly code: string | undefined;
  /** How long the server asked to be left alone, from its `Retry-After`. */
  readonly retryAfterMs: number | undefined;

  constructor(
    status: number,
    message: string,
    code?: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RequestOptions<T> {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /**
   * Sent as JSON; a `Blob` (a file the user picked) goes as it is, under its
   * own type, or as `application/octet-stream` when the browser gave it none.
   */
  body?: unknown;
  /** Validates the response body. Omit for endpoints that answer with none. */
  schema?: ResponseSchema<T>;
}

/**
 * Builds `path?key=value`, leaving out empty, false and undefined values.
 * An array repeats its key, which is how the API reads a multi-valued filter.
 */
export function withQuery(path: string, params: QueryParams): string {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (
        item === undefined ||
        item === null ||
        item === '' ||
        item === false
      ) {
        continue;
      }
      query.append(key, String(item));
    }
  }

  const encoded = query.toString();
  return encoded ? `${path}?${encoded}` : path;
}

/*
 * A session can end while a tab stays open: it expires, or someone revokes it
 * from another device. The API then refuses every request with a 401, which
 * without this would look like data that quietly stopped arriving under a
 * shell that still appears signed in. The session belongs to the tab rather
 * than to any component that asks for data, so the listeners live here, next
 * to the one place that sees every answer the API gives.
 */
const SESSION_EXPIRED = 'session-expired';
const sessionExpiry = new EventTarget();

/**
 * Runs when the API refuses a request because the session is gone. Returns the
 * unsubscribe function. Callers that are not signed in should not listen: a
 * rejected sign-in is a 401 too.
 */
export function onSessionExpired(listener: () => void): () => void {
  sessionExpiry.addEventListener(SESSION_EXPIRED, listener);
  return () => sessionExpiry.removeEventListener(SESSION_EXPIRED, listener);
}

/** Calls the business API as the signed-in user. */
export function requestApi<T = void>(
  path: string,
  options: RequestOptions<T> = {},
): Promise<T> {
  return announcingExpiry(() =>
    request(`${API_URL}${path}`, options, { credentials: 'include' }),
  );
}

/**
 * Downloads a binary body from the business API as the signed-in user: audio
 * the API will only hand to a session, which an element pointed at the URL
 * could not report a refusal for. The blob keeps the response's content type.
 * `signal` drops a download whose caller has gone away.
 */
export function requestApiBlob(
  path: string,
  signal?: AbortSignal,
): Promise<Blob> {
  return announcingExpiry(async () => {
    const response = await fetch(`${API_URL}${path}`, {
      credentials: 'include',
      signal,
    });

    if (!response.ok) {
      throw await errorFrom(response);
    }

    return response.blob();
  });
}

async function announcingExpiry<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      sessionExpiry.dispatchEvent(new Event(SESSION_EXPIRED));
    }
    throw error;
  }
}

/** Calls the call controller with the realtime JWT. */
export function requestCallController<T = void>(
  path: string,
  realtimeToken: string,
  options: RequestOptions<T> = {},
): Promise<T> {
  return request(`${CALL_CONTROLLER_URL}${path}`, options, {
    headers: { Authorization: `Bearer ${realtimeToken}` },
  });
}

async function request<T>(
  url: string,
  { method = 'GET', body, schema }: RequestOptions<T>,
  init: Pick<RequestInit, 'credentials' | 'headers'>,
): Promise<T> {
  const headers = new Headers(init.headers);
  if (body instanceof Blob) {
    headers.set('Content-Type', body.type || 'application/octet-stream');
  } else if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    method,
    headers,
    credentials: init.credentials,
    body:
      body === undefined || body instanceof Blob ? body : JSON.stringify(body),
  });

  if (!response.ok) {
    throw await errorFrom(response);
  }

  if (!schema) {
    return undefined as T;
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(response.status, 'The server answered without JSON');
  }

  try {
    return schema.parse(payload);
  } catch (error) {
    throw new ApiError(
      response.status,
      `The server answered with an unexpected shape: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function errorFrom(response: Response): Promise<ApiError> {
  const fallback = `Request failed with status ${response.status}`;
  // Readable across origins only when the server exposes the header.
  const retryAfterMs = parseRetryAfter(
    response.headers.get('Retry-After'),
    Date.now(),
  );

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return new ApiError(response.status, fallback, undefined, retryAfterMs);
  }

  if (typeof body !== 'object' || body === null) {
    return new ApiError(response.status, fallback, undefined, retryAfterMs);
  }

  const { message, error, code } = body as Record<string, unknown>;
  const text =
    typeof message === 'string'
      ? message
      : typeof error === 'string'
        ? error
        : fallback;

  return new ApiError(
    response.status,
    text,
    typeof code === 'string' ? code : undefined,
    retryAfterMs,
  );
}
