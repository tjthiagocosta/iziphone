import { SESSION_COOKIE_NAMES } from './better-auth.js';

/**
 * The parts of a request that say how its session travels: a browser sends
 * the session cookie on its own, any other client sends the session in an
 * `Authorization` header and neither a cookie nor an `Origin`.
 */
export interface SessionCarrier {
  method: string;
  /** The `Cookie` header as received. */
  cookie: string | undefined;
  /** The `Origin` header as received. */
  origin: string | undefined;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function carriesSessionCookie(cookieHeader: string | undefined): boolean {
  if (!cookieHeader) return false;

  return cookieHeader.split(';').some((pair) => {
    const name = pair.split('=', 1)[0]?.trim() ?? '';
    return (SESSION_COOKIE_NAMES as readonly string[]).includes(name);
  });
}

/** The origin of each trusted URL; an entry that is not a URL trusts nothing. */
function originsOf(urls: readonly string[]): Set<string> {
  const origins = new Set<string>();

  for (const url of urls) {
    if (URL.canParse(url)) {
      origins.add(new URL(url).origin);
    }
  }

  return origins;
}

/**
 * Whether a request may go on to its route. A browser attaches the session
 * cookie to a request any page makes, so a page on another site could make a
 * signed-in browser change things. A write that carries the session cookie
 * therefore has to come from one of `trustedOrigins`, compared exactly; a
 * missing `Origin` and `Origin: null` are not trusted. A request without the
 * session cookie is not a browser acting on its user's session, and a safe
 * method changes nothing, so neither is held to it.
 */
export function cookieWriteAllowed(
  request: SessionCarrier,
  trustedOrigins: readonly string[],
): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return true;
  if (!carriesSessionCookie(request.cookie)) return true;
  if (!request.origin) return false;

  return originsOf(trustedOrigins).has(request.origin);
}

/**
 * Whether an answer from the auth library may hand over the session token in
 * `set-auth-token`. Only to a client that sent neither a cookie nor an
 * `Origin`. A browser sends one or the other on every request that can be
 * answered with a session (a sign-in is a write, a renewal carries the
 * cookie), and a page's script reading the token would undo what an
 * HttpOnly cookie keeps from it.
 */
export function receivesSessionToken(
  request: Pick<SessionCarrier, 'cookie' | 'origin'>,
): boolean {
  return !request.cookie && !request.origin;
}
