// PUT and DELETE /v1/registrations (docs/API.md), and the expiry job behind the cron
// trigger. Plain TypeScript; storage and rate limiting come in through the context.

import { registrationRateKey } from "./client-key.ts";
import type { RelayContext, RequestContext } from "./context.ts";
import { error, readJsonObject } from "./http.ts";
import {
  MAX_HASHES,
  MAX_REGISTRATION_BODY_BYTES,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
  REGISTRATION_REFRESH_SECONDS,
  REGISTRATION_TTL_SECONDS,
  WRITE_COST,
} from "./limits.ts";
import type { ApnsEnv, Device, Platform, TokenRow } from "./ports.ts";
import { isHash, isToken } from "./validation.ts";
import {
  chargeReads,
  deleteTokenWithinBudget,
  mayRead,
  overCapacity,
  readsFor,
  reserveWrites,
  utcDay,
} from "./write-budget.ts";

const PLATFORMS: readonly Platform[] = ["ios", "macos"];
const ENVS: readonly ApnsEnv[] = ["sandbox", "production"];

/** A parse failure, already turned into the response to send. */
class Rejected {
  constructor(readonly response: Response) {}
}

export async function putRegistrations(request: Request, ctx: RequestContext): Promise<Response> {
  const result = await guardedBody(request, ctx);
  if (result instanceof Rejected) return result.response;

  const token = parseToken(result.token);
  if (token instanceof Rejected) return token.response;

  const platform = result.platform;
  if (typeof platform !== "string" || !PLATFORMS.includes(platform as Platform)) {
    return error(400, "invalid_platform", "platform must be ios or macos.");
  }
  const env = result.env;
  if (typeof env !== "string" || !ENVS.includes(env as ApnsEnv)) {
    return error(400, "invalid_env", "env must be sandbox or production.");
  }

  const hashes = result.hashes;
  if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === "string" && isHash(h))) {
    return error(400, "invalid_hash", "hashes must be an array of 64 lowercase hex strings.");
  }
  const distinct = [...new Set(hashes as string[])];
  if (distinct.length > MAX_HASHES) {
    return error(400, "too_many_hashes", `At most ${MAX_HASHES} hashes.`);
  }

  const device: Device = { token, platform: platform as Platform, env: env as ApnsEnv };
  // For isFresh only. The rows get a stamp taken after the D1 round trips below (#25).
  const now = ctx.now();
  // Check the read budget before reading the token's rows, so a refused PUT reads none of
  // them (#16). Then charge what was read, even for an unchanged PUT that writes nothing:
  // otherwise re-sending the same set would read rows without limit.
  if (!(await mayRead(ctx))) return overCapacity(ctx);
  const existing = await ctx.storage.registrationsOf(token);
  const reads = readsFor(existing.length);

  if (isFresh(existing, device, distinct, now)) {
    // A token with no rows read nothing beyond the check, so there's nothing to charge.
    if (existing.length > 0) await chargeReads(ctx, reads);
    return new Response(null, { status: 204 });
  }

  if (!(await reserveWrites(ctx, writeCost(existing, distinct), reads))) {
    if (existing.length > 0) await chargeReads(ctx, reads);
    return overCapacity(ctx);
  }
  // Stamped just before the write, not at the start: a poll whose lookup read the old
  // rows took its `readAt` before then, and its dead-token delete spares rows stamped in
  // or after that second (#13, #25). Stamping at the start would let three round trips
  // pass between the stamp and the commit.
  await ctx.storage.replaceRegistrations(device, distinct, ctx.now());
  return new Response(null, { status: 204 });
}

/**
 * True if the token is already registered for exactly `hashes` with the same platform
 * and env, and every row was written within REGISTRATION_REFRESH_SECONDS. Such a PUT
 * writes nothing (#10). That includes an empty set for a token with no rows.
 */
function isFresh(existing: TokenRow[], device: Device, hashes: string[], now: number): boolean {
  if (existing.length !== hashes.length) return false;
  const wanted = new Set(hashes);
  return existing.every(
    (row) =>
      wanted.has(row.hash) &&
      row.platform === device.platform &&
      row.env === device.env &&
      now - row.updatedAt < REGISTRATION_REFRESH_SECONDS,
  );
}

/** The budget charge for replacing `existing` with `hashes` (WRITE_COST, src/core/limits.ts). */
function writeCost(existing: TokenRow[], hashes: string[]): number {
  const had = new Set(existing.map((row) => row.hash));
  const kept = hashes.filter((h) => had.has(h)).length;
  const added = hashes.length - kept;
  const removed = had.size - kept;
  return added * WRITE_COST.newRow + kept * WRITE_COST.keptRow + removed * WRITE_COST.deletedRow;
}

export async function deleteRegistrations(
  request: Request,
  ctx: RequestContext,
): Promise<Response> {
  const result = await guardedBody(request, ctx);
  if (result instanceof Rejected) return result.response;

  const token = parseToken(result.token);
  if (token instanceof Rejected) return token.response;

  if (!(await deleteTokenWithinBudget(ctx, token))) return overCapacity(ctx);
  return new Response(null, { status: 204 });
}

/**
 * The daily expiry job. Returns how many registrations it removed. It doesn't ask the
 * write budget: every row it deletes was charged for that when it was last written (#10).
 * It also drops the write counts of past days.
 */
export async function expireStaleRegistrations(ctx: RelayContext): Promise<number> {
  const now = ctx.now();
  const removed = await ctx.storage.deleteStale(now - REGISTRATION_TTL_SECONDS);
  await ctx.storage.deleteWriteBudgetBefore(utcDay(now));
  return removed;
}

/** Rate limit first (cheap, before reading the body), then read and parse the body. */
async function guardedBody(
  request: Request,
  ctx: RequestContext,
): Promise<Record<string, unknown> | Rejected> {
  if (!(await ctx.rateLimiter.allow("registration-ip", registrationRateKey(ctx.clientIp)))) {
    ctx.metrics.record({ kind: "rate-limited", scope: "registration-ip" });
    return new Rejected(
      error(429, "rate_limited", "Too many registration calls.", {
        "retry-after": String(RATE_LIMIT_RETRY_AFTER_SECONDS),
      }),
    );
  }
  const body = await readJsonObject(request, MAX_REGISTRATION_BODY_BYTES);
  return body instanceof Response ? new Rejected(body) : body;
}

function parseToken(value: unknown): string | Rejected {
  if (typeof value !== "string" || !isToken(value)) {
    return new Rejected(error(400, "invalid_token", "token must be 64-200 hex characters."));
  }
  return value.toLowerCase();
}
