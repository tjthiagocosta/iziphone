/*
 * What the browser tests change in the build, and when they may. The tests
 * (`e2e/`) run this app against fakes; the API and the call controller are
 * faked from outside the page, but the Twilio Voice SDK is compiled into it,
 * so the only way to put a fake device under the app is to build it with one.
 *
 * Here rather than in `next.config.ts` so the rule has a test: a build that
 * carries the fake cannot make or take a call, and must never be the one that
 * ships.
 */

/** The switch the browser tests set on the server they start. */
export const E2E_FAKE_VOICE_SDK = 'E2E_FAKE_VOICE_SDK';

export interface E2eBuild {
  /**
   * Its own build directory, so a browser test run does not fight a
   * developer's `next dev` over `.next`.
   */
  distDir: string;
  /** Module requests the build resolves somewhere else. */
  resolveAlias: Record<string, string>;
}

export interface E2eBuildRequest {
  /** What `E2E_FAKE_VOICE_SDK` is set to, if it is. */
  flag: string | undefined;
  /**
   * Whether `next dev` is what loads the configuration. Not `NODE_ENV`:
   * `next build` only defaults that to production, so a build run with it
   * set to anything else would have passed for a development one.
   */
  isDevelopmentServer: boolean;
}

/**
 * The build changes a browser test run asked for, or `null` for every other
 * build. Throws anywhere but under `next dev`, so neither `next build` nor
 * `next start` can produce or serve an app with the fake in it. It stops the
 * build as the services refuse to start with signature validation off in
 * production: a wrong setting should not ship quietly.
 */
export function e2eBuild({
  flag,
  isDevelopmentServer,
}: E2eBuildRequest): E2eBuild | null {
  if (flag === undefined || flag === '') {
    return null;
  }
  if (flag !== 'on') {
    throw new Error(
      `${E2E_FAKE_VOICE_SDK} must be "on" or unset, not "${flag}".`,
    );
  }
  if (!isDevelopmentServer) {
    throw new Error(
      `${E2E_FAKE_VOICE_SDK}=on replaces the Twilio Voice SDK with a fake and is allowed only under "next dev". Unset it.`,
    );
  }
  return {
    distDir: '.next-e2e',
    resolveAlias: { '@twilio/voice-sdk': './e2e/fakes/voice-sdk.ts' },
  };
}
