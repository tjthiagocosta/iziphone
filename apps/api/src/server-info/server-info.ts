import type { ServerInfo } from '@repo/dto';

/**
 * The version of the API this stack speaks. It goes up by one only with a
 * change a client already in people's hands could not survive: a route or a
 * field removed or given another meaning, or a new step a client must take.
 * Anything additive leaves it alone and, when a client may want to look for
 * it first, gets a name in `FEATURES` instead.
 */
export const API_VERSION = 1;

/**
 * Names of what was added since version 1 that a client may look for before
 * using it. A client ignores a name it does not know. A name is added with
 * the thing it names, never ahead of it; taking one away is a removal, which
 * only a new `API_VERSION` may make.
 */
export const FEATURES: readonly string[] = [];

/**
 * Listed only by a stack that holds a push key: it rings a signed-in phone
 * for a call. A stack without one has the same routes but rings no phone.
 */
export const CALL_PUSH_FEATURE = 'call-push';

/** What this stack can do that depends on how it was configured. */
export interface StackCapabilities {
  callPush: boolean;
}

/**
 * What the stack tells a client it has never met. Nothing about the software
 * build, the host or the account: only what a client needs to decide whether
 * it can talk to this stack, and where.
 */
export function describeStack(
  callControllerPublicUrl: string | null,
  capabilities: StackCapabilities,
): ServerInfo {
  return {
    product: 'iziphone',
    apiVersion: API_VERSION,
    features: [
      ...FEATURES,
      ...(capabilities.callPush ? [CALL_PUSH_FEATURE] : []),
    ],
    callControllerUrl:
      callControllerPublicUrl === null
        ? null
        : publishableAddress(callControllerPublicUrl),
  };
}

/**
 * The address as anybody may be given it: an operator's setting can carry
 * credentials, a query or a fragment meant for Twilio alone, so only the
 * scheme, host, port and path prefix are published, with no trailing slash.
 * The configuration has already checked that it is a URL.
 */
function publishableAddress(configured: string): string {
  const address = new URL(configured);
  address.username = '';
  address.password = '';
  address.search = '';
  address.hash = '';
  return address.toString().replace(/\/+$/, '');
}
