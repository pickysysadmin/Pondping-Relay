// PUT and DELETE /v1/registrations (docs/API.md), and the expiry job behind the cron
// trigger. Plain TypeScript; storage and rate limiting come in through the context.

import type { RelayContext, RequestContext } from "./context.ts";
import { error } from "./http.ts";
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
  const text = await readCapped(request, MAX_REGISTRATION_BODY_BYTES);
  if (text === TOO_LARGE) {
    return new Rejected(
      error(413, "payload_too_large", `Body over ${MAX_REGISTRATION_BODY_BYTES} bytes.`),
    );
  }
  let body: unknown;
  try {
    body = text === null ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return new Rejected(error(400, "invalid_json", "The body must be a JSON object."));
  }
  return body as Record<string, unknown>;
}

function parseToken(value: unknown): string | Rejected {
  if (typeof value !== "string" || !isToken(value)) {
    return new Rejected(error(400, "invalid_token", "token must be 64-200 hex characters."));
  }
  return value.toLowerCase();
}

const TOO_LARGE = Symbol("too large");

/**
 * Reads the body as UTF-8, giving up once it passes `max` bytes so an oversized body is
 * never buffered whole. Returns null if the body isn't valid UTF-8.
 */
async function readCapped(request: Request, max: number): Promise<string | null | typeof TOO_LARGE> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return TOO_LARGE;
  if (request.body === null) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return TOO_LARGE;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}
