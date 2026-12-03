import { ApiLocationSchema } from '@repo/dto';
import { API_URL } from '@/lib/api/client';

/*
 * A person knows the address they open in the browser, which is this web
 * app's, not the API's. A client given only that address reads here where
 * the API is, before anybody has signed in, so the session guard lets this
 * path through. The answer is the address this app itself calls.
 */
export function GET(): Response {
  return Response.json(ApiLocationSchema.parse({ apiUrl: API_URL }));
}
