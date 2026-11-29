// JSON response helpers. Error bodies follow docs/API.md, "Errors".

export type ErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "not_implemented"
  | "invalid_json"
  | "invalid_token"
  | "invalid_platform"
  | "invalid_env"
  | "invalid_hash"
  | "too_many_hashes"
  | "invalid_poll_id"
  | "payload_too_large"
  | "rate_limited";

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
