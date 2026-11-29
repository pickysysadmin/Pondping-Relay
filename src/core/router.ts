// The relay's router: plain TypeScript and web-standard APIs only (CLAUDE.md, "Portable").
// Routes are listed in docs/API.md. The poll and registration handlers land in #2 and #4;
// until then those routes answer 501.

import { error, json } from "./http.ts";
import { isHash } from "./validation.ts";

type Handler = (request: Request) => Response | Promise<Response>;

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
    methods: { PUT: notImplemented, DELETE: notImplemented }, // #2
  },
  {
    // ntfy's upstream poll request: POST /<64 lowercase hex>.
    matches: (path) => path.length === 65 && isHash(path.slice(1)),
    methods: { POST: notImplemented }, // #4
  },
];

export async function route(request: Request): Promise<Response> {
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
  const response = await handler(request);
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
