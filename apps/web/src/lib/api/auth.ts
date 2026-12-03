import {
  type AuthenticatedUser,
  AuthMeResponseSchema,
  type AuthTokenResponse,
  AuthTokenResponseSchema,
  ForgotPasswordResultSchema,
  SessionListResponseSchema,
  type SetPasswordLink,
  SetPasswordLinkSchema,
  SetPasswordResultSchema,
  type UserSession,
} from '@repo/dto';
import { ApiError, requestApi } from './client';

/** The signed-in user, or null when the session cookie no longer opens one. */
export async function fetchCurrentUser(): Promise<AuthenticatedUser | null> {
  try {
    const { user } = await requestApi('/api/auth/me', {
      schema: AuthMeResponseSchema,
    });
    return user;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

/**
 * A fresh short-lived token for the call controller, with how many seconds
 * it is good for. It authenticates the realtime socket and the voice routes;
 * fetch it when needed rather than caching it, since it lasts minutes.
 */
export function fetchRealtimeTokenWithLifetime(): Promise<AuthTokenResponse> {
  return requestApi('/api/auth/jwt-token', { schema: AuthTokenResponseSchema });
}

/** A fresh realtime token, for a use that ends long before the token does. */
export async function fetchRealtimeToken(): Promise<string> {
  const { token } = await fetchRealtimeTokenWithLifetime();
  return token;
}

/*
 * The signed-out half of the access model. None of these needs a session: the
 * link in the URL is the credential, and the last of them is what sets the
 * session cookie.
 */

/** Asks for a reset link. Answers the same way whoever the address belongs to. */
export async function requestPasswordReset(email: string): Promise<void> {
  await requestApi('/api/auth/forgot-password', {
    method: 'POST',
    body: { email },
    schema: ForgotPasswordResultSchema,
  });
}

/** Whether a link can still be used, and what it was issued for. */
export function describeAccessLink(token: string): Promise<SetPasswordLink> {
  return requestApi(`/api/auth/set-password/${encodeURIComponent(token)}`, {
    schema: SetPasswordLinkSchema,
  });
}

/** Spends the link. On success the response carries the session cookie. */
export async function setPassword(
  token: string,
  password: string,
): Promise<void> {
  await requestApi('/api/auth/set-password', {
    method: 'POST',
    body: { token, password },
    schema: SetPasswordResultSchema,
  });
}

export async function listSessions(): Promise<UserSession[]> {
  const { sessions } = await requestApi('/api/sessions', {
    schema: SessionListResponseSchema,
  });
  return sessions;
}

export function revokeSession(sessionId: string): Promise<void> {
  return requestApi(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export function revokeOtherSessions(): Promise<void> {
  return requestApi('/api/sessions/revoke-all', { method: 'POST' });
}
