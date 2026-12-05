// The daily D1 write budget for registrations (#10, docs/decisions.md). On the Workers
// Free plan, every D1 query fails once the account's daily rows-written quota is gone,
// so a flood of registrations would stop every push until 00:00 UTC. Registration writes
// reserve their estimated cost first and are turned away once the day's budget is spent.

import type { RelayContext } from "./context.ts";
import { error } from "./http.ts";
import { REGISTRATION_WRITE_BUDGET_PER_DAY, WRITE_COST } from "./limits.ts";

const DAY_SECONDS = 24 * 60 * 60;

/** The UTC day of a Unix time: the unit D1's free daily limits reset on. */
export function utcDay(now: number): number {
  return Math.floor(now / DAY_SECONDS);
}

/** Reserves `rows` (plus the counter's own write) from today's budget. True if granted. */
export function reserveWrites(ctx: RelayContext, rows: number): Promise<boolean> {
  return ctx.storage.reserveWrites(
    utcDay(ctx.now()),
    rows + WRITE_COST.call,
    REGISTRATION_WRITE_BUDGET_PER_DAY,
  );
}

/** `503 over_capacity`, retryable at the next 00:00 UTC, when the budget resets. */
export function overCapacity(now: number): Response {
  const untilReset = (utcDay(now) + 1) * DAY_SECONDS - now;
  return error(503, "over_capacity", "The relay's daily registration budget is spent.", {
    "retry-after": String(untilReset),
  });
}

/**
 * Deletes every registration for `token` if today's budget allows it. False if it
 * doesn't, and nothing was deleted. A token with no rows costs nothing.
 */
export async function deleteTokenWithinBudget(ctx: RelayContext, token: string): Promise<boolean> {
  const rows = (await ctx.storage.registrationsOf(token)).length;
  if (rows === 0) return true;
  if (!(await reserveWrites(ctx, rows * WRITE_COST.deletedRow))) return false;
  await ctx.storage.deleteToken(token);
  return true;
}
