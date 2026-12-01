/*
 * How the media routes present a stored file to whoever opens its URL.
 *
 * These routes answer on the API's own origin, the one the session cookie
 * belongs to, and the type they are given comes from outside: for a received
 * text it is whatever the sender's phone declared. A document of the wrong
 * type opened from that origin would run with the agent's session, so the
 * stored type is never trusted to say how the file is shown. Only pictures a
 * browser cannot run script from are shown in place; anything else is handed
 * over as a download, and every answer forbids sniffing and scripting.
 */

/** Pictures a browser draws and never runs script from. */
const PICTURE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

/*
 * A PDF keeps its type, as a download. It is one of the types an agent may
 * attach to an outgoing text, and the provider reads the type off this same
 * answer when it fetches the file. It is not shown in place: a PDF viewer is
 * a program of its own, and the sandbox below stops it in some browsers.
 */
const DOWNLOAD_KEEPING_TYPE = new Set(['application/pdf']);

const UNRENDERABLE_TYPE = 'application/octet-stream';

/** Headers every answer from the media routes carries, a refusal included. */
export const MEDIA_SAFETY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; sandbox",
} as const;

// A type, not an interface, so Fastify takes it as a map of headers.
export type MediaContentHeaders = {
  'content-type': string;
  'content-disposition': 'inline' | 'attachment';
};

/** The type and disposition a stored file is served with. */
export function mediaContentHeaders(storedType: string): MediaContentHeaders {
  const type = essenceOf(storedType);

  if (PICTURE_TYPES.has(type)) {
    return { 'content-type': type, 'content-disposition': 'inline' };
  }

  if (DOWNLOAD_KEEPING_TYPE.has(type)) {
    return { 'content-type': type, 'content-disposition': 'attachment' };
  }

  return {
    'content-type': UNRENDERABLE_TYPE,
    'content-disposition': 'attachment',
  };
}

/** `Image/JPEG; name=x` and `image/jpeg` are the same type. */
function essenceOf(mediaType: string): string {
  const [essence = ''] = mediaType.split(';');
  return essence.trim().toLowerCase();
}
