// The relay's ports to the host platform (CLAUDE.md, "Portable").
//
// Core code depends only on these interfaces and web-standard APIs. Each port has a
// Cloudflare implementation (src/cloudflare/) and a test stub (test/); a self-hosted
// Node or Bun build adds one more implementation. The ports are declared here in #1
// and implemented by the issues that need them: Storage in #2, ApnsSender in #3
// (src/core/apns.ts, with the host's fetch), RateLimiter in #2/#4, Metrics in #15.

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

/** A device found by `devicesForHashSlice`, with whether APNs has ever accepted a push to it. */
export interface RegisteredDevice extends Device {
  verified: boolean;
}

/** The oldest and newest `updated_at` of a group of rows, in Unix seconds. */
export interface UpdatedAtRange {
  oldest: number;
  newest: number;
}

/** One stored registration row of a token, as `registrationsOf` returns it. */
export interface TokenRow {
  hash: string;
  platform: Platform;
  env: ApnsEnv;
  /** Unix seconds of the last write to the row. */
  updatedAt: number;
}

/** Registration storage (D1 on Cloudflare, SQLite self-hosted). */
export interface Storage {
  /** Every registration row for a token, in no particular order. Empty if unknown. */
  registrationsOf(token: string): Promise<TokenRow[]>;
  /**
   * Atomically replace the set of hashes registered for `device.token`. A token that is
   * verified keeps that on every row, old or new, as long as its `env` doesn't change.
   */
  replaceRegistrations(device: Device, hashes: readonly string[], now: number): Promise<void>;
  /**
   * Remove every registration for a token. Unknown tokens are not an error. With
   * `before` (Unix seconds), only rows whose `updated_at` is earlier than it: a
   * compare-and-delete, so a re-registration written in or after that second survives
   * (#13, #25).
   */
  deleteToken(token: string, before?: number): Promise<void>;
  /**
   * For each group of a hash's rows, verified and unverified, the oldest and newest
   * `updated_at` (Unix seconds); a group with no rows is absent. With
   * `devicesForHashSlice`, it gives the poll's moving window (#20).
   */
  updatedAtRanges(hash: string): Promise<{ verified?: UpdatedAtRange; unverified?: UpdatedAtRange }>;
  /**
   * At most `limit` devices for `hash` whose verified bit is `verified`, most recently
   * registered first, from one side of `pivot` (Unix seconds): rows last written at or
   * before it (`"older"`) or after it (`"newer"`). Reads only the rows it returns (#16).
   */
  devicesForHashSlice(
    hash: string,
    verified: boolean,
    side: "older" | "newer",
    pivot: number,
    limit: number,
  ): Promise<RegisteredDevice[]>;
  /**
   * Record that APNs accepted a push to `device.token` in `device.env`. Rows for the
   * token in the other env, and unknown tokens, are left alone.
   */
  markVerified(device: Device): Promise<void>;
  /** Delete registrations whose `updated_at` is older than `before`. Returns rows removed. */
  deleteStale(before: number): Promise<number>;
  /** What UTC day `day` has used of the registration budget so far; zeros if nothing. */
  budgetUsed(day: number): Promise<BudgetCount>;
  /**
   * Atomically add `cost` to the counts of UTC day `day`, but only if the write count stays
   * at or below `writeCap` (#10). True if it was added; if not, nothing is. Concurrent
   * callers must not both get past the cap.
   */
  reserveWrites(day: number, cost: BudgetCount, writeCap: number): Promise<boolean>;
  /** Add `cost` to the counts of UTC day `day` without a cap: for reads already done (#16). */
  chargeBudget(day: number, cost: BudgetCount): Promise<void>;
  /** Delete the counts of days before `day`. */
  deleteWriteBudgetBefore(day: number): Promise<void>;
  /**
   * Readiness probe for `GET /health` (#11): throws unless the database answers and has
   * the relay's tables. Reads no rows, so a public caller can't spend the read budget.
   */
  ping(): Promise<void>;
}

/** Estimated D1 rows written and read by registrations (#10, #16). */
export interface BudgetCount {
  writes: number;
  reads: number;
}

export type RateLimitScope = "poll-hash" | "poll-ip" | "registration-ip";

/** Rate limiting (Workers Rate Limiting on Cloudflare). */
export interface RateLimiter {
  /** True if the request identified by `key` is within the limit for `scope`. */
  allow(scope: RateLimitScope, key: string): Promise<boolean>;
}

export type ApnsResult =
  | { kind: "sent" }
  /**
   * 410 (any reason), 400 BadDeviceToken or DeviceTokenNotForTopic: drop the token.
   * `reason` is APNs' error reason, if it sent one.
   */
  | { kind: "invalid-token"; reason?: string | undefined }
  /**
   * Anything else, after at most one retry on 429/5xx. `status` is 0 for a network
   * error; `reason` is APNs' error reason, if it sent one.
   */
  | { kind: "failed"; status: number; reason?: string | undefined };

export interface SendOptions {
  /**
   * Asked before every attempt after the first (a retry or a re-sign). Answering false
   * ends the send with `failed`. The poll handler uses it to share what's left of the
   * per-invocation subrequest budget (#4). Absent means always allowed.
   */
  mayRetry?: (() => boolean) | undefined;
}

/** Sends one alert to APNs (fetch over HTTP/2 on Cloudflare). */
export interface ApnsSender {
  send(device: Device, payload: ApnsPayload, options?: SendOptions): Promise<ApnsResult>;
}

/** What one poll's fan-out did. Counts only. */
export interface FanOutCounts {
  devices: number;
  /** True when more devices were registered than MAX_DEVICES_PER_POLL. */
  capped: boolean;
  sent: number;
  failed: number;
  /** Dead-token answers, including `notForTopic`. */
  invalid: number;
  /** Of `invalid`, 400 DeviceTokenNotForTopic answers (#13). */
  notForTopic: number;
  /**
   * Of `notForTopic`, those whose registrations were kept because no send in the
   * fan-out got through, which is what a wrong APNS_TOPIC looks like (#13).
   */
  held: number;
  /** Retries and re-signs turned away because the poll's APNS_REQUESTS_PER_POLL ran out (#15). */
  refused: number;
}

/**
 * How a fan-out ended: it pushed (to at least one device), there was no APNs sender for
 * its devices, or a dependency threw (a D1 failure, such as a spent daily quota).
 */
export type FanOutOutcome = "pushed" | "no-apns" | "error";

/**
 * One event worth counting (#15). Counts, outcomes and scope names only: never a hash,
 * token, poll ID or IP, and nothing that could single out a topic (docs/PRIVACY.md).
 */
export type MetricEvent =
  | { kind: "fan-out"; outcome: FanOutOutcome; counts: FanOutCounts }
  /** A request answered 429 by the limiter for `scope`. */
  | { kind: "rate-limited"; scope: RateLimitScope }
  /** A registration call answered `503 over_capacity`: the day's D1 budget is spent (#10, #16). */
  | { kind: "over-capacity" }
  /** A request answered `503 unavailable` (#12). */
  | { kind: "unavailable"; cause: "dependency" | "missing-client-ip" };

/** Event counters (Workers Analytics Engine on Cloudflare). */
export interface Metrics {
  /** Records one event. Never throws and never waits: a metric must not fail a request. */
  record(event: MetricEvent): void;
}
