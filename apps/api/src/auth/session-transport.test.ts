import { describe, expect, test } from 'vitest';
import {
  cookieWriteAllowed,
  receivesSessionToken,
} from './session-transport.js';

const TRUSTED = ['https://api.example.com', 'https://app.example.com'];
const SESSION_COOKIE = 'iziphone.session_token=a-session-token.signature';
const SECURE_SESSION_COOKIE =
  '__Secure-iziphone.session_token=a-session-token.signature';

describe('cookieWriteAllowed', () => {
  test.each(['GET', 'HEAD', 'OPTIONS', 'get'])(
    'never refuses a safe method (%s), whatever the origin',
    (method) => {
      expect(
        cookieWriteAllowed(
          {
            method,
            cookie: SESSION_COOKIE,
            origin: 'https://elsewhere.example.com',
          },
          TRUSTED,
        ),
      ).toBe(true);
    },
  );

  test.each([
    ['no cookie at all', undefined],
    ['an empty cookie header', ''],
    ['other cookies only', 'theme=dark; iziphone.other=1'],
    [
      'a name that only contains the session cookie’s',
      'xiziphone.session_token=a',
    ],
  ])('lets a write with %s through, with no origin', (_label, cookie) => {
    expect(
      cookieWriteAllowed(
        { method: 'POST', cookie, origin: undefined },
        TRUSTED,
      ),
    ).toBe(true);
  });

  describe.each([
    ['the session cookie', SESSION_COOKIE],
    ['the secure session cookie', SECURE_SESSION_COOKIE],
    ['the session cookie among others', `theme=dark; ${SESSION_COOKIE}; a=b`],
  ])('a write with %s', (_label, cookie) => {
    test.each(['https://app.example.com', 'https://api.example.com'])(
      'goes through from a trusted origin (%s)',
      (origin) => {
        expect(
          cookieWriteAllowed({ method: 'POST', cookie, origin }, TRUSTED),
        ).toBe(true);
      },
    );

    test.each([
      ['another site', 'https://elsewhere.example.com'],
      ['a sibling subdomain', 'https://evil.app.example.com'],
      ['the same host over plain http', 'http://app.example.com'],
      ['the same host on another port', 'https://app.example.com:8443'],
      ['a trusted origin with a path added', 'https://app.example.com/x'],
      ['a null origin', 'null'],
      ['an empty origin', ''],
      ['no origin at all', undefined],
    ])('is refused from %s', (_label, origin) => {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(cookieWriteAllowed({ method, cookie, origin }, TRUSTED)).toBe(
          false,
        );
      }
    });
  });

  test('takes the origin of a trusted URL that has a path or a trailing slash', () => {
    const trusted = [
      'https://api.example.com/base/',
      'https://app.example.com/',
    ];

    expect(
      cookieWriteAllowed(
        {
          method: 'POST',
          cookie: SESSION_COOKIE,
          origin: 'https://api.example.com',
        },
        trusted,
      ),
    ).toBe(true);
    expect(
      cookieWriteAllowed(
        {
          method: 'POST',
          cookie: SESSION_COOKIE,
          origin: 'https://app.example.com',
        },
        trusted,
      ),
    ).toBe(true);
  });

  test('a trusted entry that is not a URL trusts nothing, a wildcard included', () => {
    for (const origin of ['*', 'https://app.example.com']) {
      expect(
        cookieWriteAllowed({ method: 'POST', cookie: SESSION_COOKIE, origin }, [
          '*',
          '*.example.com',
        ]),
      ).toBe(false);
    }
  });
});

describe('receivesSessionToken', () => {
  test('a client that sends neither a cookie nor an origin gets the token', () => {
    expect(receivesSessionToken({ cookie: undefined, origin: undefined })).toBe(
      true,
    );
  });

  test.each([
    ['a cookie', { cookie: SESSION_COOKIE, origin: undefined }],
    ['an origin', { cookie: undefined, origin: 'https://app.example.com' }],
    ['both', { cookie: SESSION_COOKIE, origin: 'https://app.example.com' }],
  ])('a request with %s does not', (_label, request) => {
    expect(receivesSessionToken(request)).toBe(false);
  });
});
