// APNs provider authentication token: an ES256 JWT signed with the .p8 auth key
// (Apple, "Establishing a token-based connection to APNs"). WebCrypto only, so it runs
// unchanged on Workers, Node and Bun (CLAUDE.md, "Portable").

/** Refresh after 50 minutes. Apple rejects tokens older than an hour and asks for no
 * more than one new token every 20 minutes. Caching also keeps the ~1 ms ECDSA sign off
 * most requests (10 ms CPU on the free plan). */
export const JWT_REFRESH_SECONDS = 50 * 60;

export interface ApnsCredentials {
  /** The 10-character key ID from the Developer portal. */
  keyId: string;
  /** The 10-character team ID. */
  teamId: string;
  /** Contents of the AuthKey_<keyId>.p8 file: a PKCS#8 PEM P-256 private key. */
  privateKeyPem: string;
}

/** Imports the .p8 key for signing. */
export function importApnsKey(pem: string): Promise<CryptoKey> {
  const base64 = pem
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
}

/**
 * Signs a provider token. WebCrypto's ECDSA output is already the raw 64-byte r||s that
 * JWS ES256 wants (IEEE P1363), not DER, so no conversion is needed.
 */
export async function signApnsJwt(
  key: CryptoKey,
  keyId: string,
  teamId: string,
  issuedAt: number,
): Promise<string> {
  const header = base64url(utf8(JSON.stringify({ alg: "ES256", kid: keyId })));
  const claims = base64url(utf8(JSON.stringify({ iss: teamId, iat: issuedAt })));
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    utf8(input),
  );
  return `${input}.${base64url(new Uint8Array(signature))}`;
}

/**
 * Holds one signed token and re-signs it after JWT_REFRESH_SECONDS, or on demand when
 * APNs answers 403 ExpiredProviderToken. Keep one instance per isolate (module scope).
 *
 * Signing is single-flight (#13): concurrent callers that find no usable token share one
 * sign, and `invalidate` drops a token only if it is still the current one. So when a
 * fan-out's senders all get ExpiredProviderToken for the same token, they cause one new
 * token between them, not one each; Apple answers `TooManyProviderTokenUpdates` to
 * providers that update their token too often.
 */
export class ApnsTokenCache {
  #key: Promise<CryptoKey> | undefined;
  #token: { jwt: string; issuedAt: number } | undefined;
  #signing: Promise<string> | undefined;

  constructor(
    private readonly credentials: ApnsCredentials,
    private readonly now: () => number,
  ) {}

  token(): Promise<string> {
    const now = this.now();
    if (this.#token && now - this.#token.issuedAt < JWT_REFRESH_SECONDS) {
      return Promise.resolve(this.#token.jwt);
    }
    this.#signing ??= this.#sign(now).finally(() => {
      this.#signing = undefined;
    });
    return this.#signing;
  }

  /**
   * Forget `jwt` because APNs rejected it, so the next call signs a new one. A no-op if
   * the cache has already moved on to another token: another sender got there first.
   */
  invalidate(jwt: string): void {
    if (this.#token?.jwt === jwt) this.#token = undefined;
  }

  async #sign(now: number): Promise<string> {
    this.#key ??= importApnsKey(this.credentials.privateKeyPem);
    let key: CryptoKey;
    try {
      key = await this.#key;
    } catch (e) {
      this.#key = undefined; // a bad key shouldn't stay cached as a rejected promise
      throw e;
    }
    const jwt = await signApnsJwt(key, this.credentials.keyId, this.credentials.teamId, now);
    this.#token = { jwt, issuedAt: now };
    return jwt;
  }
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
}

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
