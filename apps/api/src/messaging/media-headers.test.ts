import { describe, expect, test } from 'vitest';
import { MEDIA_SAFETY_HEADERS, mediaContentHeaders } from './media-headers.js';

describe('mediaContentHeaders', () => {
  test.each(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])(
    'should show %s in place with its own type',
    (storedType) => {
      expect(mediaContentHeaders(storedType)).toEqual({
        'content-type': storedType,
        'content-disposition': 'inline',
      });
    },
  );

  test('should read a picture type whatever its case and parameters', () => {
    expect(mediaContentHeaders(' Image/JPEG ; name=photo')).toEqual({
      'content-type': 'image/jpeg',
      'content-disposition': 'inline',
    });
  });

  test('should hand a PDF over as a download that keeps its type', () => {
    expect(mediaContentHeaders('application/pdf')).toEqual({
      'content-type': 'application/pdf',
      'content-disposition': 'attachment',
    });
  });

  test.each([
    'image/svg+xml',
    'text/html',
    'TEXT/HTML; charset=utf-8',
    'application/xhtml+xml',
    'text/xml',
    'text/javascript',
    'text/plain',
    'text/vcard',
    'video/mp4',
    'image/heic',
    'application/octet-stream',
    '',
    'not a type',
  ])(
    'should hand %j over as a download of no renderable type',
    (storedType) => {
      expect(mediaContentHeaders(storedType)).toEqual({
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment',
      });
    },
  );
});

describe('MEDIA_SAFETY_HEADERS', () => {
  test('should forbid sniffing and leave a document nothing it may do', () => {
    expect(MEDIA_SAFETY_HEADERS['x-content-type-options']).toBe('nosniff');
    const policy = MEDIA_SAFETY_HEADERS['content-security-policy']
      .split(';')
      .map((directive) => directive.trim());
    expect(policy).toContain('sandbox');
    expect(policy).toContain("default-src 'none'");
  });
});
