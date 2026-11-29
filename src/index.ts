// Cloudflare Workers entry point. Keep this file thin: it adapts the Workers runtime to
// the core (src/core/), which must stay free of Cloudflare APIs (CLAUDE.md, "Portable").
// Cloudflare implementations of the ports in src/core/ports.ts go in src/cloudflare/.

import { route } from "./core/router.ts";

export default {
  async fetch(request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    return route(request);
  },
} satisfies ExportedHandler<Env>;
