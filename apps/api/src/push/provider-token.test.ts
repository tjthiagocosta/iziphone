import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { readPushKey } from './provider-token.js';

function pkcs8(
  type: 'ec' | 'rsa',
  options: { namedCurve?: string; modulusLength?: number },
): string {
  const { privateKey } =
    type === 'ec'
      ? generateKeyPairSync('ec', { namedCurve: options.namedCurve ?? 'P-256' })
      : generateKeyPairSync('rsa', {
          modulusLength: options.modulusLength ?? 2048,
        });
  return privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
}

describe('readPushKey', () => {
  test('reads a P-256 private key as the key file holds it', () => {
    const pem = pkcs8('ec', {});

    const key = readPushKey(pem);

    expect(key).not.toBeNull();
    expect(createPrivateKey(key ?? '').asymmetricKeyDetails).toEqual({
      namedCurve: 'prime256v1',
    });
  });

  test('reads one whose newlines an env file wrote as \\n', () => {
    const pem = pkcs8('ec', {});
    const onOneLine = pem.trim().replaceAll('\n', '\\n');

    expect(onOneLine).not.toContain('\n');
    expect(readPushKey(onOneLine)).toBe(readPushKey(pem));
  });

  test.each([
    ['text that is not a key', 'not a key at all'],
    ['a key on another curve', pkcs8('ec', { namedCurve: 'P-384' })],
    ['a key of another kind', pkcs8('rsa', {})],
    [
      'a public key',
      generateKeyPairSync('ec', { namedCurve: 'P-256' })
        .publicKey.export({ format: 'pem', type: 'spki' })
        .toString(),
    ],
  ])('refuses %s', (_case, text) => {
    expect(readPushKey(text)).toBeNull();
  });
});
