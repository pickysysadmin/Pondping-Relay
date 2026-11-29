// Cloudflare Workers entry point. Keep this file thin: it adapts the Workers runtime to
// the core (src/core/), which must stay free of Cloudflare APIs (CLAUDE.md, "Portable").
// Cloudflare implementations of the ports in src/core/ports.ts are in src/cloudflare/.

import { D1Storage } from "./cloudflare/d1-storage.ts";
import { WorkersRateLimiter } from "./cloudflare/rate-limiter.ts";
import type { RelayContext } from "./core/context.ts";
import { expireStaleRegistrations } from "./core/registrations.ts";
import { route } from "./core/router.ts";

function relayContext(env: Env, now: () => number): RelayContext {
  return { storage: new D1Storage(env.DB), rateLimiter: new WorkersRateLimiter(env), now };
}

const unixNow = () => Math.floor(Date.now() / 1000);

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    // Cloudflare always sets CF-Connecting-IP on requests from the internet.
    const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
    return route(request, { ...relayContext(env, unixNow), clientIp });
  },

  // The daily cron in wrangler.jsonc: expire registrations not refreshed for 60 days.
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const now = () => Math.floor(controller.scheduledTime / 1000);
    const removed = await expireStaleRegistrations(relayContext(env, now));
    // Counts only (docs/PRIVACY.md, "Logging").
    console.log(`expired ${removed} registrations`);
  },
} satisfies ExportedHandler<Env>;
