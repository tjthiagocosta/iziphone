import { describe, expect, test } from 'vitest';
import { e2eBuild } from './e2e-build';

describe('e2eBuild', () => {
  test.each([
    ['the development server', true],
    ['a build or the server of one', false],
  ])(
    'changes nothing for %s when the browser tests did not ask',
    (_what, isDevelopmentServer) => {
      expect(e2eBuild({ flag: undefined, isDevelopmentServer })).toBeNull();
      expect(e2eBuild({ flag: '', isDevelopmentServer })).toBeNull();
    },
  );

  test('puts the fake voice SDK under a development server that asks for it', () => {
    const build = e2eBuild({ flag: 'on', isDevelopmentServer: true });

    expect(build?.resolveAlias).toEqual({
      '@twilio/voice-sdk': './e2e/fakes/voice-sdk.ts',
    });
  });

  test('keeps a browser test build out of the directory a developer builds into', () => {
    const build = e2eBuild({ flag: 'on', isDevelopmentServer: true });

    expect(build?.distDir).toBe('.next-e2e');
  });

  test('refuses the fake voice SDK anywhere but under the development server', () => {
    expect(() => e2eBuild({ flag: 'on', isDevelopmentServer: false })).toThrow(
      /allowed only under "next dev"/,
    );
  });

  test('refuses a value it does not know, so a typo is not read as off', () => {
    expect(() => e2eBuild({ flag: 'true', isDevelopmentServer: true })).toThrow(
      /must be "on" or unset/,
    );
  });
});
