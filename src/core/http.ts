// JSON response helpers. Error bodies follow docs/API.md, "Errors".

export type ErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "invalid_json"
  | "invalid_token"
  | "invalid_platform"
  | "invalid_env"
  | "invalid_hash"
  | "too_many_hashes"
  | "invalid_poll_id"
  | "payload_too_large"
  | "rate_limited"
  | "over_capacity"
  | "unauthorized"
  | "apns_unavailable"
  | "unavailable";

export function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  const response = new Response(JSON.stringify(body), { status, headers });
  response.headers.set("content-type", "application/json; charset=utf-8");
  response.headers.set("cache-control", "no-store");
  return response;
}

export function error(
  status: number,
  code: ErrorCode,
  message: string,
  headers?: HeadersInit,
): Response {
  return json({ error: code, message }, status, headers);
}

/**
 * Reads a JSON-object body of at most `max` bytes. Returns the error response to send
 * (413 or 400 invalid_json) instead if it can't.
 */
export async function readJsonObject(
  request: Request,
  max: number,
): Promise<Record<string, unknown> | Response> {
  const text = await readCapped(request, max);
  if (text === TOO_LARGE) {
    return error(413, "payload_too_large", `Body over ${max} bytes.`);
  }
  let body: unknown;
  try {
    body = text === null ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return error(400, "invalid_json", "The body must be a JSON object.");
  }
  return body as Record<string, unknown>;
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
