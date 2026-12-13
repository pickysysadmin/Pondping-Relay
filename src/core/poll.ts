// POST /<hash>: ntfy's upstream poll request (docs/API.md). Plain TypeScript and
// web-standard APIs only (CLAUDE.md, "Portable").
//
// The response must not reveal whether a hash has devices, not even through its timing,
// so everything before the response is the same for every hash: the rate limits and
// the X-Poll-ID check. The device lookup and the pushes run after it, in `ctx.defer`.

import type { RelayContext, RequestContext } from "./context.ts";
import { error, json } from "./http.ts";
import {
  APNS_CONCURRENCY,
  APNS_REQUESTS_PER_POLL,
  MAX_DEVICES_PER_POLL,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
} from "./limits.ts";
import { apnsPayload } from "./payload.ts";
import type {
  ApnsResult,
  ApnsSender,
  FanOutCounts,
  RateLimitScope,
  RegisteredDevice,
} from "./ports.ts";
import { isTopicMismatch, pushToDevice } from "./push.ts";
import { isPollId } from "./validation.ts";
import { deleteTokenWithinBudget } from "./write-budget.ts";

export async function poll(request: Request, ctx: RequestContext): Promise<Response> {
  // The router only matches "/" + 64 lowercase hex characters.
  const hash = new URL(request.url).pathname.slice(1);

  // Per IP first, so a flooding caller is turned away before anything else.
  if (!(await ctx.rateLimiter.allow("poll-ip", ctx.clientIp))) return rateLimited(ctx, "poll-ip");

  // Validate before the hash limit, so a rejected request uses up no hash budget.
  const pollId = request.headers.get("x-poll-id");
  if (pollId === null || !isPollId(pollId)) {
    return error(400, "invalid_poll_id", "X-Poll-ID must be 12 [A-Za-z0-9] characters.");
  }

  // The hash limit is keyed on (caller IP, hash), not the hash alone: nothing
  // authenticates the ntfy server yet (#6), so a shared per-hash budget would let anyone
  // who knows a hash use it up and suppress the real server's pushes (#9). It's checked
  // for unknown hashes too, so a 429 says nothing about registration.
  if (!(await ctx.rateLimiter.allow("poll-hash", `${ctx.clientIp} ${hash}`))) {
    return rateLimited(ctx, "poll-hash");
  }

  // The body and any other headers are ignored (ntfy sends none today, and may add some).
  ctx.defer(fanOut(ctx, hash, pollId));
  return json({ status: "ok" });
}

function rateLimited(ctx: RelayContext, scope: RateLimitScope): Response {
  ctx.metrics.record({ kind: "rate-limited", scope });
  return error(429, "rate_limited", "Too many poll requests.", {
    "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS),
  });
}

export type { FanOutCounts };

/**
 * Pushes to the devices registered for `hash`, at most MAX_DEVICES_PER_POLL of them and
 * at most APNS_REQUESTS_PER_POLL APNs requests in all. Never throws. Logs and records
 * counts only (docs/PRIVACY.md, "Logging" and "Metrics"). A fan-out that found no
 * devices and had nothing go wrong isn't recorded: it would only use up the metrics
 * quota (#15).
 */
export async function fanOut(ctx: RelayContext, hash: string, pollId: string): Promise<FanOutCounts> {
  const counts: FanOutCounts = {
    devices: 0,
    capped: false,
    sent: 0,
    failed: 0,
    invalid: 0,
    notForTopic: 0,
    held: 0,
    refused: 0,
  };
  // Before the lookup: a dead token's rows written in or after this second may be a
  // re-registration that APNs hasn't judged, so they stay (#13, #25).
  const readAt = ctx.now();
  try {
    const devices = await devicesToPush(ctx, hash, counts);
    counts.devices = devices.length;

    const apns = ctx.apns;
    if (devices.length > 0 && !apns) {
      console.log(`poll: devices=${counts.devices} apns=unavailable`);
      ctx.metrics.record({ kind: "fan-out", outcome: "no-apns", counts: { ...counts } });
      return counts;
    }
    if (apns) await pushAll(ctx, apns, devices, apnsPayload(hash, pollId), counts, readAt);
  } catch (e) {
    // The error's name only: a message could quote a query or a token.
    console.log(`poll: error=${e instanceof Error ? e.name : "unknown"}`);
    ctx.metrics.record({ kind: "fan-out", outcome: "error", counts: { ...counts } });
    return counts;
  }
  console.log(
    `poll: devices=${counts.devices} capped=${counts.capped} sent=${counts.sent} ` +
      `failed=${counts.failed} invalid=${counts.invalid} notForTopic=${counts.notForTopic} ` +
      `held=${counts.held} refused=${counts.refused}`,
  );
  if (counts.devices > 0) {
    ctx.metrics.record({ kind: "fan-out", outcome: "pushed", counts: { ...counts } });
  }
  return counts;
}

/**
 * The devices a poll pushes, at most MAX_DEVICES_PER_POLL, and sets `counts.capped`:
 * verified ones first (#8), then unverified ones in the slots left. Within each group,
 * the window moves from poll to poll (#20): newest first from a random pivot between the
 * group's oldest and newest `updated_at`, wrapping round to the newest. So no fixed set of
 * rows, made-up or real, takes every slot on every poll. The pivot is a time, not a row:
 * a row's chance grows with the time between it and the rows registered after it, and
 * nobody outside the relay can see those times. A group that fits is read whole, so where
 * the pivot falls doesn't matter to it.
 *
 * Rows read: at most 4 for the ranges, MAX_DEVICES_PER_POLL + 1 for the devices (the
 * extra one only to tell that the cap was reached), and one past the end of each slice
 * that runs out before its limit: 49 in all (docs/decisions.md, #16 and #20).
 */
async function devicesToPush(
  ctx: RelayContext,
  hash: string,
  counts: FanOutCounts,
): Promise<RegisteredDevice[]> {
  const ranges = await ctx.storage.updatedAtRanges(hash);
  const random = ctx.random ?? cryptoRandom;
  const devices: RegisteredDevice[] = [];
  for (const verified of [true, false]) {
    const range = verified ? ranges.verified : ranges.unverified;
    if (!range) continue;
    const room = MAX_DEVICES_PER_POLL - devices.length + 1; // one more than fits
    if (room === 1) {
      counts.capped = true;
      break;
    }
    // random() = 0 puts the pivot at the newest row: the window before #20.
    const pivot = range.newest - Math.floor(random() * (range.newest - range.oldest + 1));
    const group = await ctx.storage.devicesForHashSlice(hash, verified, "older", pivot, room);
    if (group.length < room) {
      group.push(
        ...(await ctx.storage.devicesForHashSlice(hash, verified, "newer", pivot, room - group.length)),
      );
    }
    if (group.length === room) {
      counts.capped = true;
      devices.push(...group.slice(0, -1));
      break;
    }
    devices.push(...group);
  }
  return devices;
}

/** A uniform number in [0, 1), from the web-standard CSPRNG. */
function cryptoRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;
}

async function pushAll(
  ctx: RelayContext,
  apns: ApnsSender,
  devices: RegisteredDevice[],
  payload: ReturnType<typeof apnsPayload>,
  counts: FanOutCounts,
  readAt: number,
): Promise<void> {
  // Every device's first attempt is reserved up front; retries and re-signs take what's
  // left, first come first served.
  let spare = APNS_REQUESTS_PER_POLL - devices.length;
  const mayRetry = () => {
    if (spare <= 0) {
      counts.refused++;
      return false;
    }
    spare--;
    return true;
  };

  // DeviceTokenNotForTopic tokens, deleted after the fan-out only if something was sent.
  const mismatched: string[] = [];
  const tally = (token: string, result: ApnsResult) => {
    if (result.kind === "sent") counts.sent++;
    else if (result.kind === "invalid-token") counts.invalid++;
    else counts.failed++;
    if (isTopicMismatch(result)) {
      counts.notForTopic++;
      mismatched.push(token);
    }
  };

  // Shared by this poll's dead-token deletes: once the budget refuses one, the rest skip
  // the check instead of each reading the budget again (#16).
  const deletes = { closed: false };

  let next = 0;
  const worker = async () => {
    while (next < devices.length) {
      const { verified, ...device } = devices[next++]!;
      try {
        const options = { mayRetry, verified, gate: deletes, before: readAt };
        tally(device.token, await pushToDevice({ ...ctx, apns }, device, payload, options));
      } catch {
        // Deleting a dead token failed, or the sender threw. Count it and carry on.
        counts.failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(APNS_CONCURRENCY, devices.length) }, worker));

  // A wrong APNS_TOPIC (say, after a bundle-ID change) makes every send answer
  // DeviceTokenNotForTopic, and deleting on that would wipe every registration a poll
  // touches. So those tokens go only if another send in this fan-out got through,
  // which proves the topic is right (#13). Otherwise they wait for a poll that does, or
  // for the expiry job.
  if (counts.sent === 0) {
    counts.held = mismatched.length;
    return;
  }
  for (const token of mismatched) {
    try {
      await deleteTokenWithinBudget(ctx, token, deletes, readAt);
    } catch {
      // Already counted as invalid; the next poll tries again.
    }
  }
}
