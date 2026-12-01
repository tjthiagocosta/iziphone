import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';
import { API_URL, CALL_CONTROLLER_URL } from './src/lib/api/client';
import { E2E_FAKE_VOICE_SDK, e2eBuild } from './src/lib/e2e-build';
import { securityHeaders } from './src/lib/security-headers';

/*
 * The backend URLs come from the API client rather than from a second read of
 * the environment: the policy has to allow exactly what the browser calls.
 */
export default function nextConfig(phase: string): NextConfig {
  // Only a browser test run gets anything from this; see
  // `src/lib/e2e-build.ts`.
  const browserTests = e2eBuild({
    flag: process.env[E2E_FAKE_VOICE_SDK],
    isDevelopmentServer: phase === PHASE_DEVELOPMENT_SERVER,
  });

  return {
    reactStrictMode: true,
    output: 'standalone',
    poweredByHeader: false,
    // Exclude better-auth from server-side bundling to avoid next/document import issues
    serverExternalPackages: ['better-auth', 'better-auth/react'],
    ...(browserTests && {
      distDir: browserTests.distDir,
      turbopack: { resolveAlias: browserTests.resolveAlias },
    }),
    headers() {
      return Promise.resolve([
        {
          source: '/(.*)',
          headers: securityHeaders({
            apiUrl: API_URL,
            callControllerUrl: CALL_CONTROLLER_URL,
            isDevelopment: process.env.NODE_ENV !== 'production',
          }),
        },
      ]);
    },
  };
}
