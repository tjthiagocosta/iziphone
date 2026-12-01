import { defineConfig } from '@playwright/test';
import {
  API_URL,
  CALL_CONTROLLER_URL,
  WEB_PORT,
  WEB_URL,
} from './e2e/addresses';

/*
 * The browser tests: the real web app in a real browser, against a fake API,
 * a fake call controller and a fake Twilio device. No service, database or
 * Twilio account is involved. `docs/develop/browser-tests.md` has the how and
 * the why.
 */
export default defineConfig({
  testDir: './e2e',
  // Not `*.test.ts`, which is Vitest's, and not `*.spec.ts`, which Vitest
  // would also pick up by default.
  testMatch: '**/*.e2e.ts',
  // One fake call controller serves the run, on one port, so the tests take
  // turns.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  outputDir: './e2e/.results',
  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    permissions: ['microphone'],
    launchOptions: {
      // The softphone asks for the microphone before it starts; these give it
      // a silent one without a prompt.
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
      ],
    },
  },
  webServer: {
    command: `pnpm exec next dev --port ${WEB_PORT}`,
    url: `${WEB_URL}/login`,
    // Never an already running server: only one this run started is known to
    // carry the fake voice SDK.
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      E2E_FAKE_VOICE_SDK: 'on',
      NEXT_PUBLIC_API_URL: API_URL,
      NEXT_PUBLIC_CALL_CONTROLLER_URL: CALL_CONTROLLER_URL,
    },
  },
});
