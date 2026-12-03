/*
 * When the socket to the call controller renews its realtime token. The
 * controller drops a socket whose token runs out, so a connected softphone
 * sends a fresh one before then. It renews halfway through the token's life,
 * which leaves the other half to try again when a renewal fails.
 */

/** How long to wait after a renewal failed before asking again. */
export const TOKEN_REFRESH_RETRY_MS = 30_000;

export type TokenRefreshOutcome =
  /** The controller took a token good for this many seconds from when it was issued. */
  | { renewed: true; expiresInSeconds: number }
  /** No token could be had, or the controller refused it. */
  | { renewed: false };

/** Milliseconds from now until the socket should renew its token again. */
export function nextTokenRefreshInMs(outcome: TokenRefreshOutcome): number {
  if (!outcome.renewed) {
    return TOKEN_REFRESH_RETRY_MS;
  }
  return (outcome.expiresInSeconds * 1000) / 2;
}
