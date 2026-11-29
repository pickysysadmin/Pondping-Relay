// POST /v1/test-push: sends one real APNs alert from a deployed Worker, because local dev
// can't reach APNs (workerd 4841). Only the preview Worker has TEST_PUSH_SECRET set;
// everywhere else the route answers 404. Not part of the app's contract (docs/API.md).

import type { RequestContext } from "./context.ts";
import { error, json, readJsonObject } from "./http.ts";
import { apnsPayload } from "./payload.ts";
import type { ApnsEnv, Device } from "./ports.ts";
import { pushToDevice } from "./push.ts";
import { isHash, isPollId, isToken } from "./validation.ts";

const MAX_BODY_BYTES = 4 * 1024;

/** Placeholders the app won't match to a subscription, so it shows "New message". */
const DEFAULT_HASH = "0".repeat(64);
const DEFAULT_POLL_ID = "testpush0000";

export async function testPush(request: Request, ctx: RequestContext): Promise<Response> {
  const secret = ctx.testPushSecret;
  if (!secret) return error(404, "not_found", "Not found.");

  const auth = request.headers.get("authorization") ?? "";
  if (!(await sameSecret(auth, `Bearer ${secret}`))) {
    return error(401, "unauthorized", "Missing or wrong bearer secret.");
  }
  const apns = ctx.apns;
  if (!apns) return error(503, "apns_unavailable", "The APNs key isn't configured.");

  const body = await readJsonObject(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;

  const { token, env, hash = DEFAULT_HASH, poll_id: pollId = DEFAULT_POLL_ID } = body;
  if (typeof token !== "string" || !isToken(token)) {
    return error(400, "invalid_token", "token must be 64-200 hex characters.");
  }
  if (env !== "sandbox" && env !== "production") {
    return error(400, "invalid_env", "env must be sandbox or production.");
  }
  if (typeof hash !== "string" || !isHash(hash)) {
    return error(400, "invalid_hash", "hash must be 64 lowercase hex characters.");
  }
  if (typeof pollId !== "string" || !isPollId(pollId)) {
    return error(400, "invalid_poll_id", "poll_id must be 12 [A-Za-z0-9] characters.");
  }

  // The platform doesn't change how APNs is addressed, so any value works here.
  const device: Device = { token: token.toLowerCase(), platform: "ios", env: env as ApnsEnv };
  const result = await pushToDevice({ ...ctx, apns }, device, apnsPayload(hash, pollId));
  return json({ result });
}

/** Compares SHA-256 digests in constant time, so timing doesn't leak the secret. */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const encode = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([encode(given), encode(expected)]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
