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

export interface E2eBuildEnv {
  E2E_FAKE_VOICE_SDK?: string | undefined;
  NODE_ENV?: string | undefined;
}

/**
 * The build changes a browser test run asked for, or `null` for every other
 * build. Throws for a production build, as the services refuse to start with
 * signature validation off in production: a wrong setting should stop the
 * build, not ship quietly.
 */
export function e2eBuild(env: E2eBuildEnv): E2eBuild | null {
  const flag = env.E2E_FAKE_VOICE_SDK;
  if (flag === undefined || flag === '') {
    return null;
  }
  if (flag !== 'on') {
    throw new Error(
      `${E2E_FAKE_VOICE_SDK} must be "on" or unset, not "${flag}".`,
    );
  }
  if (env.NODE_ENV === 'production') {
    throw new Error(
      `${E2E_FAKE_VOICE_SDK}=on replaces the Twilio Voice SDK with a fake and is refused in a production build. Unset it.`,
    );
  }
  return {
    distDir: '.next-e2e',
    resolveAlias: { '@twilio/voice-sdk': './e2e/fakes/voice-sdk.ts' },
  };
}
