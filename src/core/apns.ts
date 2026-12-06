// Sends one alert to APNs over its HTTP/2 provider API (Apple, "Sending notification
// requests to APNs"). Plain TypeScript: the host passes in a fetch that speaks HTTP/2.
// Workers' global fetch does in production, though not under `wrangler dev` (workerd
// 4841). A Node build would pass undici with `allowH2`.

import { ApnsTokenCache, type ApnsCredentials } from "./apns-jwt.ts";
import { APNS_EXPIRATION_SECONDS, APNS_RETRY_DELAY_MS } from "./limits.ts";
import type { ApnsPayload } from "./payload.ts";
import type { ApnsEnv, ApnsResult, ApnsSender, Device, SendOptions } from "./ports.ts";

export const APNS_HOSTS: Record<ApnsEnv, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

export interface FetchApnsSenderOptions {
  credentials: ApnsCredentials;
  /** The app's bundle ID, sent as apns-topic. */
  topic: string;
  fetch: (request: Request) => Promise<Response>;
  /** Unix seconds. */
  now: () => number;
  /** Waits before the one retry on 429 or 5xx. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 400 reasons that mean the token will never work again. DeviceTokenNotForTopic is also
 * what every send gets when APNS_TOPIC is wrong, so callers hold those deletes back
 * unless something else got through (#13, src/core/poll.ts).
 */
const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic"]);

type Outcome =
  | ApnsResult
  | { kind: "expired-jwt"; status: number; reason?: string }
  | { kind: "retryable"; status: number; reason?: string };

export class FetchApnsSender implements ApnsSender {
  readonly #options: FetchApnsSenderOptions;
  readonly #tokens: ApnsTokenCache;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: FetchApnsSenderOptions) {
    this.#options = options;
    this.#tokens = new ApnsTokenCache(options.credentials, options.now);
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * At most one retry on 429, 5xx or a network error, and separately at most one re-sign
   * on 403 ExpiredProviderToken. Every attempt is a subrequest, so the worst case is
   * three per device. `options.mayRetry` is asked before each of those extra attempts,
   * so the poll handler can keep a whole fan-out within its subrequest budget (#4).
   */
  async send(device: Device, payload: ApnsPayload, options?: SendOptions): Promise<ApnsResult> {
    const body = JSON.stringify(payload);
    const mayRetry = options?.mayRetry ?? (() => true);
    let retried = false;
    let resigned = false;
    for (;;) {
      const { outcome, jwt } = await this.#attempt(device, body);
      if (outcome.kind === "expired-jwt" && !resigned && mayRetry()) {
        resigned = true;
        // Only the token APNs rejected: if another send already replaced it, use that.
        this.#tokens.invalidate(jwt);
        continue;
      }
      if (outcome.kind === "retryable" && !retried && mayRetry()) {
        retried = true;
        await this.#sleep(APNS_RETRY_DELAY_MS);
        continue;
      }
      if (outcome.kind === "expired-jwt" || outcome.kind === "retryable") {
        return { kind: "failed", status: outcome.status, reason: outcome.reason };
      }
      return outcome;
    }
  }

  /** One request. Also returns the JWT it used, so a rejection invalidates only that. */
  async #attempt(device: Device, body: string): Promise<{ outcome: Outcome; jwt: string }> {
    const jwt = await this.#tokens.token();
    const request = new Request(`${APNS_HOSTS[device.env]}/3/device/${device.token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-push-type": "alert",
        "apns-topic": this.#options.topic,
        "apns-priority": "10",
        "apns-expiration": String(this.#options.now() + APNS_EXPIRATION_SECONDS),
        "content-type": "application/json",
      },
      body,
    });

    let response: Response;
    try {
      response = await this.#options.fetch(request);
    } catch {
      return { outcome: { kind: "retryable", status: 0, reason: "NetworkError" }, jwt };
    }
    if (response.status === 200) {
      await response.body?.cancel();
      return { outcome: { kind: "sent" }, jwt };
    }
    const reason = await errorReason(response);
    return { outcome: classify(response.status, reason), jwt };
  }
}

export function classify(status: number, reason: string | undefined): Outcome {
  if (status === 410 || (status === 400 && reason && DEAD_TOKEN_REASONS.has(reason))) {
    return reason === undefined ? { kind: "invalid-token" } : { kind: "invalid-token", reason };
  }
  if (status === 403 && reason === "ExpiredProviderToken") {
    return { kind: "expired-jwt", status, reason };
  }
  if (status === 429 || status >= 500) {
    return { kind: "retryable", status, reason };
  }
  return { kind: "failed", status, reason };
}

/** APNs error bodies are `{"reason": "..."}`. */
async function errorReason(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "reason" in body) {
      const reason = (body as { reason: unknown }).reason;
      if (typeof reason === "string") return reason;
    }
  } catch {
    // Not JSON: fall through.
  }
  return undefined;
}
