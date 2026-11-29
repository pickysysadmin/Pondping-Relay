// Cloudflare side of the APNs sender: credentials from vars and secrets, the Workers
// fetch (HTTP/2 to APNs in production), and a module-scope cache so the signed JWT
// survives across requests in the same isolate.

import { FetchApnsSender } from "../core/apns.ts";
import type { ApnsSender } from "../core/ports.ts";

/** Secrets set with `wrangler secret put`; never in wrangler.jsonc or the repo. */
export interface Secrets {
  /** Contents of AuthKey_<APNS_KEY_ID>.p8. */
  APNS_KEY?: string;
  /** Preview Worker only: enables POST /v1/test-push. */
  TEST_PUSH_SECRET?: string;
}

let cached: { key: string; sender: ApnsSender } | undefined;

/** The isolate's sender, or undefined when the APNs key isn't set. */
export function apnsSender(env: Env & Secrets): ApnsSender | undefined {
  const pem = env.APNS_KEY;
  if (!pem) return undefined;
  const key = `${env.APNS_KEY_ID}\n${env.APNS_TEAM_ID}\n${env.APNS_TOPIC}\n${pem}`;
  if (cached?.key !== key) {
    cached = {
      key,
      sender: new FetchApnsSender({
        credentials: { keyId: env.APNS_KEY_ID, teamId: env.APNS_TEAM_ID, privateKeyPem: pem },
        topic: env.APNS_TOPIC,
        fetch: (request) => fetch(request),
        // The wall clock, not a handler's clock: the sender outlives the request.
        now: () => Math.floor(Date.now() / 1000),
      }),
    };
  }
  return cached.sender;
}
