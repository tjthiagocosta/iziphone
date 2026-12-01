import { describe, expect, test } from 'vitest';
import { e2eBuild } from './e2e-build';

describe('e2eBuild', () => {
  test('changes nothing in a build the browser tests did not ask for', () => {
    expect(e2eBuild({})).toBeNull();
    expect(e2eBuild({ NODE_ENV: 'development' })).toBeNull();
    expect(e2eBuild({ NODE_ENV: 'production' })).toBeNull();
    expect(e2eBuild({ E2E_FAKE_VOICE_SDK: '' })).toBeNull();
  });

  test('puts the fake voice SDK under a development build that asks for it', () => {
    const build = e2eBuild({
      E2E_FAKE_VOICE_SDK: 'on',
      NODE_ENV: 'development',
    });

    expect(build?.resolveAlias).toEqual({
      '@twilio/voice-sdk': './e2e/fakes/voice-sdk.ts',
    });
  });

  test('keeps a browser test build out of the directory a developer builds into', () => {
    const build = e2eBuild({ E2E_FAKE_VOICE_SDK: 'on' });

    expect(build?.distDir).toBe('.next-e2e');
  });

  test('refuses the fake voice SDK in a production build', () => {
    expect(() =>
      e2eBuild({ E2E_FAKE_VOICE_SDK: 'on', NODE_ENV: 'production' }),
    ).toThrow(/refused in a production build/);
  });

  test('refuses a value it does not know, so a typo is not read as off', () => {
    expect(() => e2eBuild({ E2E_FAKE_VOICE_SDK: 'true' })).toThrow(
      /must be "on" or unset/,
    );
  });
});
