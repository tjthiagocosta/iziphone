import type { FastifyCorsOptions } from '@fastify/cors';

/**
 * What a page on one of `origins` may do with the API and read from its
 * answers. Any other origin gets no cross-origin headers at all.
 */
export function corsOptions(origins: string[]): FastifyCorsOptions {
  return {
    origin: origins,
    credentials: true,
    // @fastify/cors v11 defaults to CORS-safelisted methods only; keep the v10 set.
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'],
    // A browser hides every response header but a short safelist from a page
    // on another origin. The web app waits as long as a 429 or a 503 asks
    // before it tries again, and it cannot unless it is allowed to read this.
    exposedHeaders: ['Retry-After'],
  };
}
