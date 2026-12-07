// The relay's router: plain TypeScript and web-standard APIs only (CLAUDE.md, "Portable").
// Routes are listed in docs/API.md.

import type { RequestContext } from "./context.ts";
import { error, json } from "./http.ts";
import { poll } from "./poll.ts";
import { deleteRegistrations, putRegistrations } from "./registrations.ts";
import { testPush } from "./test-push.ts";
import { isHash } from "./validation.ts";

type Handler = (request: Request, ctx: RequestContext) => Response | Promise<Response>;

interface Route {
  matches(path: string, ctx: RequestContext): boolean;
  methods: Partial<Record<string, Handler>>;
}

/**
 * Readiness, checked by every deploy (#11). Storage failing throws, which dispatch turns
 * into `503 unavailable`. A missing APNs key still answers 200, since the relay works
 * without sending, but says so; the deploy fails on it.
 */
const health: Handler = async (_request, ctx) => {
  await ctx.storage.ping();
  return json({ status: "ok", api: "v1", apns: ctx.apns ? "configured" : "missing" });
};

const routes: Route[] = [
  {
    matches: (path) => path === "/health",
    methods: { GET: health, HEAD: health },
  },
  {
    matches: (path) => path === "/v1/registrations",
    methods: { PUT: putRegistrations, DELETE: deleteRegistrations },
  },
  {
    // Preview Worker only: 404 unless TEST_PUSH_SECRET is set (src/core/test-push.ts).
    matches: (path, ctx) => path === "/v1/test-push" && Boolean(ctx.testPushSecret),
    methods: { POST: testPush },
  },
  {
    // ntfy's upstream poll request: POST /<64 lowercase hex>.
    matches: (path) => path.length === 65 && isHash(path.slice(1)),
    methods: { POST: poll },
  },
];

/**
 * What the host passes to `route`. `clientIp` may be missing (a proxy that doesn't set
 * the header); `route` then refuses the request rather than share one rate-limit bucket
 * among every such caller (#12).
 */
export type RouteContext = Omit<RequestContext, "clientIp"> & { clientIp: string | null | undefined };

/** `Retry-After` on `503 unavailable`, in seconds. */
export const UNAVAILABLE_RETRY_AFTER = 60;

function unavailable(ctx: RouteContext, cause: "dependency" | "missing-client-ip"): Response {
  ctx.metrics.record({ kind: "unavailable", cause });
  return error(503, "unavailable", "Temporarily unavailable.", {
    "retry-after": String(UNAVAILABLE_RETRY_AFTER),
  });
}

export async function route(request: Request, ctx: RouteContext): Promise<Response> {
  const response = await dispatch(request, ctx);
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

async function dispatch(request: Request, routeCtx: RouteContext): Promise<Response> {
  const clientIp = routeCtx.clientIp?.trim();
  if (!clientIp) {
    // Fail closed. Nothing to leak here: there is no IP, and the path isn't logged.
    console.log("route: error=missing-client-ip");
    return unavailable(routeCtx, "missing-client-ip");
  }
  const ctx: RequestContext = { ...routeCtx, clientIp };

  const { pathname } = new URL(request.url);
  const match = routes.find((r) => r.matches(pathname, ctx));
  if (!match) {
    return error(404, "not_found", "Not found.");
  }
  const handler = match.methods[request.method];
  if (!handler) {
    return error(405, "method_not_allowed", "Method not allowed.", {
      allow: Object.keys(match.methods).join(", "),
    });
  }
  try {
    return await handler(request, ctx);
  } catch (e) {
    // A dependency failed (rate limiter, storage). Log the error type only: a message
    // could quote a query or a token (docs/PRIVACY.md, "Logging").
    console.log(`route: error=${e instanceof Error ? e.name : "unknown"}`);
    return unavailable(ctx, "dependency");
  }
}
