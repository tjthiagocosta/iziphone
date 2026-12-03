import { AuthRefreshSchema } from '@repo/dto';
import { type JwtClaims, verifyJWT } from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import type { TypedSocket } from './socket-server.js';

/*
 * Softphones connect with the realtime token the API issued, sent in the
 * handshake's `auth.token`. Socket.IO checks a socket once, at the handshake,
 * so the socket is also dropped when its token runs out: that is how a
 * sign-out, a revoked session or a removed user in the API reaches a socket
 * that is already open. A connected softphone keeps its socket by sending a
 * fresh token for the same user over `auth:refresh` before then.
 */

export function createSocketAuthMiddleware(
  authSecret: string,
  log: FastifyBaseLogger,
) {
  return (socket: TypedSocket, next: (error?: Error) => void): void => {
    const token: unknown = socket.handshake.auth.token;
    if (typeof token !== 'string' || token.length === 0) {
      next(new Error('Authentication failed: token required'));
      return;
    }

    verifyJWT(token, authSecret).then(
      (claims) => {
        socket.data.userId = claims.sub;
        socket.data.email = claims.email;
        socket.data.role = claims.role;
        socket.data.connectedAt = new Date().toISOString();
        socket.data.tokenExpiresAt = claims.exp * 1000;
        next();
      },
      (error: unknown) => {
        log.warn({ err: error }, 'Socket authentication failed');
        next(new Error('Authentication failed: invalid token'));
      },
    );
  };
}

/**
 * Drops the socket when its token runs out, as any disconnect does, and lets
 * `auth:refresh` move that moment with a fresh token for the socket's own
 * user. A token for anybody else, or one that does not verify, is refused and
 * changes nothing. The timer goes with the socket.
 */
export function enforceTokenLifetime(
  socket: TypedSocket,
  authSecret: string,
  log: FastifyBaseLogger,
): void {
  let closed = false;
  let expiry: NodeJS.Timeout | undefined;

  const expireAt = (tokenExpiresAt: number): void => {
    clearTimeout(expiry);
    expiry = setTimeout(
      () => {
        log.info('Socket token expired; disconnecting');
        socket.disconnect(true);
      },
      Math.max(0, tokenExpiresAt - Date.now()),
    );
    // Shutting down must not wait on a socket that was never disconnected.
    expiry.unref();
  };

  const refuse = (): void => {
    socket.emit('auth:refreshed', { success: false, error: 'Invalid token' });
  };

  expireAt(socket.data.tokenExpiresAt);

  socket.on('disconnect', () => {
    closed = true;
    clearTimeout(expiry);
  });

  socket.on('auth:refresh', async (data) => {
    const parsed = AuthRefreshSchema.safeParse(data);
    if (!parsed.success) {
      refuse();
      return;
    }

    let claims: JwtClaims;
    try {
      claims = await verifyJWT(parsed.data.token, authSecret);
    } catch {
      refuse();
      return;
    }
    // Gone while the token was being checked: nothing left to extend.
    if (closed) {
      return;
    }
    if (claims.sub !== socket.data.userId) {
      log.warn(
        { tokenUserId: claims.sub },
        'Refused a token refresh for another user',
      );
      refuse();
      return;
    }

    socket.data.email = claims.email;
    socket.data.role = claims.role;
    socket.data.tokenExpiresAt = claims.exp * 1000;
    expireAt(socket.data.tokenExpiresAt);
    socket.emit('auth:refreshed', { success: true });
  });
}
