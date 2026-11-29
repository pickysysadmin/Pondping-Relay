// PUT and DELETE /v1/registrations (docs/API.md), and the expiry job behind the cron
// trigger. Plain TypeScript; storage and rate limiting come in through the context.

import type { RelayContext, RequestContext } from "./context.ts";
import { error, readJsonObject } from "./http.ts";
import {
  MAX_HASHES,
  MAX_REGISTRATION_BODY_BYTES,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
  REGISTRATION_TTL_SECONDS,
} from "./limits.ts";
import type { ApnsEnv, Device, Platform } from "./ports.ts";
import { isHash, isToken } from "./validation.ts";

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
  await ctx.storage.replaceRegistrations(device, distinct, ctx.now());
  return new Response(null, { status: 204 });
}

export async function deleteRegistrations(
  request: Request,
  ctx: RequestContext,
): Promise<Response> {
  const result = await guardedBody(request, ctx);
  if (result instanceof Rejected) return result.response;

  const token = parseToken(result.token);
  if (token instanceof Rejected) return token.response;

  await ctx.storage.deleteToken(token);
  return new Response(null, { status: 204 });
}

/** The daily expiry job. Returns how many registrations it removed. */
export function expireStaleRegistrations(ctx: RelayContext): Promise<number> {
  return ctx.storage.deleteStale(ctx.now() - REGISTRATION_TTL_SECONDS);
}

/** Rate limit first (cheap, before reading the body), then read and parse the body. */
async function guardedBody(
  request: Request,
  ctx: RequestContext,
): Promise<Record<string, unknown> | Rejected> {
  if (!(await ctx.rateLimiter.allow("registration-ip", ctx.clientIp))) {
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
