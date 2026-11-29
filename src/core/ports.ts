// The relay's ports to the host platform (CLAUDE.md, "Portable").
//
// Core code depends only on these interfaces and web-standard APIs. Each port has a
// Cloudflare implementation (src/cloudflare/) and a test stub (test/); a self-hosted
// Node or Bun build adds one more implementation. The ports are declared here in #1
// and implemented by the issues that need them: Storage in #2, ApnsSender in #3,
// RateLimiter in #2/#4.

import type { ApnsPayload } from "./payload.ts";

export type Platform = "ios" | "macos";
export type ApnsEnv = "sandbox" | "production";

/** One device as the relay knows it. Nothing else about a device is stored. */
export interface Device {
  /** APNs device token, lowercase hex. */
  token: string;
  platform: Platform;
  env: ApnsEnv;
}

/** Registration storage (D1 on Cloudflare, SQLite self-hosted). */
export interface Storage {
  /** Atomically replace the set of hashes registered for `device.token`. */
  replaceRegistrations(device: Device, hashes: readonly string[], now: number): Promise<void>;
  /** Remove every registration for a token. Unknown tokens are not an error. */
  deleteToken(token: string): Promise<void>;
  /** Devices registered for a hash, at most `limit`. */
  devicesForHash(hash: string, limit: number): Promise<Device[]>;
  /** Delete registrations whose `updated_at` is older than `before`. Returns rows removed. */
  deleteStale(before: number): Promise<number>;
}

export type RateLimitScope = "poll-hash" | "poll-ip" | "registration-ip";

/** Rate limiting (Workers Rate Limiting on Cloudflare). */
export interface RateLimiter {
  /** True if the request identified by `key` is within the limit for `scope`. */
  allow(scope: RateLimitScope, key: string): Promise<boolean>;
}

export type ApnsResult =
  | { kind: "sent" }
  /** 410 Unregistered, 400 BadDeviceToken or DeviceTokenNotForTopic: drop the token. */
  | { kind: "invalid-token" }
  /** Still failed after the retry policy in #3 (429 or 5xx). */
  | { kind: "failed"; status: number };

/** Sends one alert to APNs (fetch over HTTP/2 on Cloudflare). */
export interface ApnsSender {
  send(device: Device, payload: ApnsPayload): Promise<ApnsResult>;
}
