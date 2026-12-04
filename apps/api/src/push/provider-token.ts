import { createPrivateKey, type KeyObject, sign } from 'node:crypto';

/**
 * The push key as the configuration reads it: the text of the `.p8` file,
 * with real newlines or the two characters `\n` an env file often holds in
 * their place. Answers the key in PEM form, or null when the text is not an
 * EC P-256 private key. Nothing about the text goes into an error.
 */
export function readPushKey(text: string): string | null {
  let key: KeyObject;

  try {
    key = createPrivateKey({
      key: text.replaceAll('\\n', '\n'),
      format: 'pem',
    });
  } catch {
    // Not a key at all. Null is the answer; the error would describe the text.
    return null;
  }

  if (
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    return null;
  }

  return key.export({ format: 'pem', type: 'pkcs8' }).toString();
}

const MINUTE_MS = 60 * 1000;

/** A token is replaced once it is this old: the push service refuses one past an hour. */
export const PROVIDER_TOKEN_RENEW_AFTER_MS = 50 * MINUTE_MS;

/** The push service counts a new token sooner than this as too many updates. */
export const PROVIDER_TOKEN_MIN_AGE_MS = 20 * MINUTE_MS;

/**
 * The token that proves the stack holds the company's key: an ES256 JWT
 * naming the key and the team, signed with the key. One is reused for every
 * push until it is old, because the push service refuses a new one more often
 * than every twenty minutes and an old one after an hour.
 */
export class ProviderTokens {
  private readonly key: KeyObject;
  private current: { token: string; issuedAt: number } | null = null;
  private renewWhenAllowed = false;

  constructor(
    key: string,
    private readonly keyId: string,
    private readonly teamId: string,
    private readonly now: () => Date,
  ) {
    this.key = createPrivateKey(key);
  }

  /** The token to send now. */
  token(): string {
    const now = this.now().getTime();
    const age = this.current ? now - this.current.issuedAt : null;

    if (
      this.current === null ||
      age === null ||
      age >= PROVIDER_TOKEN_RENEW_AFTER_MS ||
      (this.renewWhenAllowed && age >= PROVIDER_TOKEN_MIN_AGE_MS)
    ) {
      this.current = { token: this.sign(now), issuedAt: now };
      this.renewWhenAllowed = false;
    }

    return this.current.token;
  }

  /**
   * The push service said the token is too old, which a clock that drifted
   * can cause before our own fifty minutes are up. The next token is a new
   * one, as soon as twenty minutes have passed since this one was made.
   */
  refused(): void {
    this.renewWhenAllowed = true;
  }

  private sign(nowMs: number): string {
    const header = encode({ alg: 'ES256', kid: this.keyId });
    const claims = encode({
      iss: this.teamId,
      iat: Math.floor(nowMs / 1000),
    });
    const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
      key: this.key,
      // A JWT carries the raw r and s, not the DER form Node signs by default.
      dsaEncoding: 'ieee-p1363',
    });

    return `${header}.${claims}.${signature.toString('base64url')}`;
  }
}

function encode(part: object): string {
  return Buffer.from(JSON.stringify(part)).toString('base64url');
}
