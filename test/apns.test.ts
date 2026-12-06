import { describe, expect, it } from "vitest";
import {
  ApnsTokenCache,
  base64url,
  importApnsKey,
  JWT_REFRESH_SECONDS,
  signApnsJwt,
} from "../src/core/apns-jwt.ts";
import { FetchApnsSender } from "../src/core/apns.ts";
import { APNS_EXPIRATION_SECONDS } from "../src/core/limits.ts";
import { apnsPayload } from "../src/core/payload.ts";
import type { Device } from "../src/core/ports.ts";
import { testKey } from "./stubs.ts";

const KEY_ID = "ABC123DEFG";
const TEAM_ID = "8WB2PKB5YF";
const TOPIC = "ca.pickysysadmin.Pondping";
const NOW = 1_800_000_000;
const TOKEN = "ab".repeat(32);
const PAYLOAD = apnsPayload("a".repeat(64), "abcDEF123456");

function decodeBase64url(part: string): Uint8Array<ArrayBuffer> {
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );
}

function decodeJson(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(decodeBase64url(part)));
}

async function verifies(jwt: string, publicKey: CryptoKey): Promise<boolean> {
  const [header, claims, signature] = jwt.split(".");
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    decodeBase64url(signature!),
    new TextEncoder().encode(`${header}.${claims}`),
  );
}

describe("APNs JWT", () => {
  it("is an ES256 JWS with kid, iss and iat, signed by the .p8 key", async () => {
    const { pem, publicKey } = await testKey();
    const jwt = await signApnsJwt(await importApnsKey(pem), KEY_ID, TEAM_ID, NOW);

    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding
    expect(decodeJson(parts[0]!)).toEqual({ alg: "ES256", kid: KEY_ID });
    expect(decodeJson(parts[1]!)).toEqual({ iss: TEAM_ID, iat: NOW });
    // Raw r||s (64 bytes), not DER.
    expect(decodeBase64url(parts[2]!)).toHaveLength(64);
    expect(await verifies(jwt, publicKey)).toBe(true);
  });

  it("doesn't verify against a different key", async () => {
    const { pem } = await testKey();
    const other = await testKey();
    const jwt = await signApnsJwt(await importApnsKey(pem), KEY_ID, TEAM_ID, NOW);
    expect(await verifies(jwt, other.publicKey)).toBe(false);
  });

  it("base64url-encodes without padding", () => {
    expect(base64url(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
  });
});

describe("ApnsTokenCache", () => {
  it("reuses the token for 50 minutes, then re-signs", async () => {
    const { pem } = await testKey();
    let now = NOW;
    const cache = new ApnsTokenCache({ keyId: KEY_ID, teamId: TEAM_ID, privateKeyPem: pem }, () => now);

    const first = await cache.token();
    now += JWT_REFRESH_SECONDS - 1;
    expect(await cache.token()).toBe(first);
    now += 1;
    const second = await cache.token();
    expect(second).not.toBe(first);
    expect(decodeJson(second.split(".")[1]!)).toEqual({ iss: TEAM_ID, iat: now });
  });

  it("re-signs after invalidate()", async () => {
    const { pem } = await testKey();
    const cache = new ApnsTokenCache({ keyId: KEY_ID, teamId: TEAM_ID, privateKeyPem: pem }, () => NOW);
    const first = await cache.token();
    cache.invalidate(first);
    expect(await cache.token()).not.toBe(first); // ECDSA signatures are randomized
  });

  // #13: up to APNS_CONCURRENCY senders can ask at once.
  it("signs once for concurrent callers", async () => {
    const { pem } = await testKey();
    const cache = new ApnsTokenCache({ keyId: KEY_ID, teamId: TEAM_ID, privateKeyPem: pem }, () => NOW);
    const tokens = await Promise.all(Array.from({ length: 6 }, () => cache.token()));
    expect(new Set(tokens).size).toBe(1);

    cache.invalidate(tokens[0]!);
    const again = await Promise.all(Array.from({ length: 6 }, () => cache.token()));
    expect(new Set(again).size).toBe(1);
    expect(again[0]).not.toBe(tokens[0]);
  });

  it("ignores invalidate() for a token it has already replaced", async () => {
    const { pem } = await testKey();
    const cache = new ApnsTokenCache({ keyId: KEY_ID, teamId: TEAM_ID, privateKeyPem: pem }, () => NOW);
    const first = await cache.token();
    cache.invalidate(first);
    const second = await cache.token();
    cache.invalidate(first); // a slower sender reporting the same rejection
    expect(await cache.token()).toBe(second);
  });

  it("doesn't cache a failed sign", async () => {
    const { pem } = await testKey();
    let bad = true;
    const cache = new ApnsTokenCache(
      { keyId: KEY_ID, teamId: TEAM_ID, get privateKeyPem() { return bad ? "not a key" : pem; } },
      () => NOW,
    );
    await expect(cache.token()).rejects.toThrow();
    bad = false;
    expect(await cache.token()).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
  });
});

/** A fake APNs: answers from `responses` in order and records each request. */
async function sender(responses: (Response | Error)[]) {
  const { pem, publicKey } = await testKey();
  const requests: Request[] = [];
  const bodies: string[] = [];
  const s = new FetchApnsSender({
    credentials: { keyId: KEY_ID, teamId: TEAM_ID, privateKeyPem: pem },
    topic: TOPIC,
    now: () => NOW,
    sleep: async () => {},
    fetch: async (request) => {
      requests.push(request);
      bodies.push(await request.text());
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra request");
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { sender: s, requests, bodies, publicKey };
}

const reason = (status: number, r: string) =>
  new Response(JSON.stringify({ reason: r }), { status });
const ok = () => new Response(null, { status: 200 });

function device(env: Device["env"]): Device {
  return { token: TOKEN, platform: "ios", env };
}

describe("FetchApnsSender", () => {
  it("sends the docs/API.md request to the host for the device's env", async () => {
    const { sender: s, requests, bodies, publicKey } = await sender([ok(), ok()]);

    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({ kind: "sent" });
    expect(await s.send(device("production"), PAYLOAD)).toEqual({ kind: "sent" });

    expect(requests.map((r) => r.url)).toEqual([
      `https://api.sandbox.push.apple.com/3/device/${TOKEN}`,
      `https://api.push.apple.com/3/device/${TOKEN}`,
    ]);
    const r = requests[0]!;
    expect(r.method).toBe("POST");
    expect(r.headers.get("apns-push-type")).toBe("alert");
    expect(r.headers.get("apns-topic")).toBe(TOPIC);
    expect(r.headers.get("apns-priority")).toBe("10");
    expect(r.headers.get("apns-expiration")).toBe(String(NOW + APNS_EXPIRATION_SECONDS));
    expect(JSON.parse(bodies[0]!)).toEqual(PAYLOAD);

    const auth = r.headers.get("authorization")!;
    expect(auth).toMatch(/^bearer /);
    expect(await verifies(auth.slice("bearer ".length), publicKey)).toBe(true);
    // One JWT for both requests (the cache).
    expect(requests[1]!.headers.get("authorization")).toBe(auth);
  });

  it.each([
    [410, "Unregistered"],
    [400, "BadDeviceToken"],
    [400, "DeviceTokenNotForTopic"],
  ])("reports %i %s as an invalid token, without retrying", async (status, r) => {
    const { sender: s, requests } = await sender([reason(status, r)]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({ kind: "invalid-token", reason: r });
    expect(requests).toHaveLength(1);
  });

  it("fails other 4xx without retrying", async () => {
    const { sender: s, requests } = await sender([reason(400, "BadExpirationDate")]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({
      kind: "failed",
      status: 400,
      reason: "BadExpirationDate",
    });
    expect(requests).toHaveLength(1);
  });

  it("retries 429 once", async () => {
    const { sender: s, requests } = await sender([reason(429, "TooManyRequests"), ok()]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({ kind: "sent" });
    expect(requests).toHaveLength(2);
  });

  it("retries 5xx at most once", async () => {
    const { sender: s, requests } = await sender([
      reason(503, "ServiceUnavailable"),
      reason(500, "InternalServerError"),
    ]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({
      kind: "failed",
      status: 500,
      reason: "InternalServerError",
    });
    expect(requests).toHaveLength(2);
  });

  it("retries a network error once, reporting status 0", async () => {
    const { sender: s, requests } = await sender([new Error("reset"), new Error("reset")]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({
      kind: "failed",
      status: 0,
      reason: "NetworkError",
    });
    expect(requests).toHaveLength(2);
  });

  it("re-signs once on 403 ExpiredProviderToken", async () => {
    const { sender: s, requests } = await sender([reason(403, "ExpiredProviderToken"), ok()]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({ kind: "sent" });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.headers.get("authorization")).not.toBe(
      requests[0]!.headers.get("authorization"),
    );
  });

  // #13: a fan-out's senders all hit the expired token at once; one re-sign serves them all.
  it("re-signs once when concurrent sends all get ExpiredProviderToken", async () => {
    const { pem } = await testKey();
    const seen: string[] = [];
    let first: string | undefined;
    const s = new FetchApnsSender({
      credentials: { keyId: KEY_ID, teamId: TEAM_ID, privateKeyPem: pem },
      topic: TOPIC,
      now: () => NOW,
      sleep: async () => {},
      fetch: async (request) => {
        const auth = request.headers.get("authorization")!;
        seen.push(auth);
        first ??= auth;
        return auth === first ? reason(403, "ExpiredProviderToken") : ok();
      },
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, () => s.send(device("production"), PAYLOAD)),
    );
    expect(results.every((r) => r.kind === "sent")).toBe(true);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(2); // the expired token and one replacement
  });

  it("fails other 403s, such as a wrong key, without retrying", async () => {
    const { sender: s, requests } = await sender([reason(403, "InvalidProviderToken")]);
    expect(await s.send(device("sandbox"), PAYLOAD)).toEqual({
      kind: "failed",
      status: 403,
      reason: "InvalidProviderToken",
    });
    expect(requests).toHaveLength(1);
  });
});
