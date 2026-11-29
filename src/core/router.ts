// The relay's router: plain TypeScript and web-standard APIs only (CLAUDE.md, "Portable").
// Routes are listed in docs/API.md. The poll handler lands in #4; until then it answers 501.

import type { RequestContext } from "./context.ts";
import { error, json } from "./http.ts";
import { deleteRegistrations, putRegistrations } from "./registrations.ts";
import { isHash } from "./validation.ts";

type Handler = (request: Request, ctx: RequestContext) => Response | Promise<Response>;

interface Route {
  matches(path: string): boolean;
  methods: Partial<Record<string, Handler>>;
}

const notImplemented: Handler = () =>
  error(501, "not_implemented", "This endpoint is not implemented yet.");

const health: Handler = () => json({ status: "ok", api: "v1" });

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
    // ntfy's upstream poll request: POST /<64 lowercase hex>.
    matches: (path) => path.length === 65 && isHash(path.slice(1)),
    methods: { POST: notImplemented }, // #4
  },
];

export async function route(request: Request, ctx: RequestContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const match = routes.find((r) => r.matches(pathname));
  if (!match) {
    return error(404, "not_found", "Not found.");
  }
  const handler = match.methods[request.method];
  if (!handler) {
    return error(405, "method_not_allowed", "Method not allowed.", {
      allow: Object.keys(match.methods).join(", "),
    });
  }
  const response = await handler(request, ctx);
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
