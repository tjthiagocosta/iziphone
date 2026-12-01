/*
 * When a request to our servers that failed is worth making again, and how
 * long to wait first. Everyone behind one office address shares the API's
 * rate limit, so a spent limit or a restarting server must hold a user up
 * for a while, not until they reload.
 */

const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 30_000;

/**
 * The longest a server's `Retry-After` is waited for. The API's own limit
 * resets within a minute; a proxy in front of it may ask for far longer, and
 * a page that waits an hour is as good as one that never asks again.
 */
export const LONGEST_RETRY_AFTER_MS = 120_000;

/**
 * Whether a request that failed this way may succeed if it is made again. No
 * answer at all, a timeout, too many requests and a server error can all
 * pass. Any other refusal, a 401 for a user who is signed out among them,
 * would only be given again, and so would an answer this app cannot read.
 */
export function canPassByRetrying(error: unknown): boolean {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('status' in error) ||
    typeof error.status !== 'number'
  ) {
    return true;
  }
  const { status } = error;
  return status === 408 || status === 429 || status >= 500;
}

/**
 * How long to wait before trying again after `failures` failed tries in a
 * row: a second after the first, twice as long after each one more, never
 * longer than thirty seconds. When the last failure, `error`, came with the
 * server's `Retry-After`, at least that long, up to `LONGEST_RETRY_AFTER_MS`:
 * asking sooner would only be refused again, and spend the limit of everyone
 * behind the same address.
 */
export function retryDelay(failures: number, error?: unknown): number {
  const backoff = Math.min(
    FIRST_WAIT_MS * 2 ** Math.max(failures - 1, 0),
    LONGEST_WAIT_MS,
  );
  const asked = retryAfterOf(error);
  return asked === null
    ? backoff
    : Math.max(backoff, Math.min(asked, LONGEST_RETRY_AFTER_MS));
}

/**
 * Reads a `Retry-After` header into how many milliseconds from `now` it asks
 * for: either a number of seconds or an HTTP date. Absent, unreadable or in
 * the past, it asks for nothing.
 */
export function parseRetryAfter(
  header: string | null,
  now: number,
): number | undefined {
  const value = header?.trim();
  if (!value) {
    return undefined;
  }
  if (/^\d+$/.test(value)) {
    return Number(value) * 1000;
  }
  const at = Date.parse(value);
  if (Number.isNaN(at) || at <= now) {
    return undefined;
  }
  return at - now;
}

/** The wait a failure carries from the server's `Retry-After`, if it does. */
function retryAfterOf(error: unknown): number | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('retryAfterMs' in error) ||
    typeof error.retryAfterMs !== 'number'
  ) {
    return null;
  }
  return error.retryAfterMs;
}

/**
 * Makes `request` until it answers or fails in a way that will not pass,
 * waiting `retryDelay` after each failure that can. Once `stillWanted` says
 * nobody waits for the answer any more, it stops and fails with the last
 * failure instead of asking again. `onRetry` hears each failure that is
 * about to be tried again, for a view that says it could not load meanwhile.
 */
export async function keepAsking<T>(
  request: () => Promise<T>,
  stillWanted: () => boolean,
  onRetry?: (error: unknown) => void,
): Promise<T> {
  for (let failures = 1; ; failures += 1) {
    try {
      return await request();
    } catch (error) {
      if (!canPassByRetrying(error) || !stillWanted()) {
        throw error;
      }
      onRetry?.(error);
      await new Promise((resolve) =>
        setTimeout(resolve, retryDelay(failures, error)),
      );
      if (!stillWanted()) {
        throw error;
      }
    }
  }
}
