import type { NextConfig } from 'next';
import { API_URL, CALL_CONTROLLER_URL } from './src/lib/api/client';
import { e2eBuild } from './src/lib/e2e-build';
import { securityHeaders } from './src/lib/security-headers';

// Only a browser test run gets anything from this; see `src/lib/e2e-build.ts`.
const browserTests = e2eBuild(process.env);

/*
 * The backend URLs come from the API client rather than from a second read of
 * the environment: the policy has to allow exactly what the browser calls.
 */
const nextConfig: NextConfig = {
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

export default nextConfig;
