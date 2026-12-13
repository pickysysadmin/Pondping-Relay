// The daily D1 budget for registrations (#10, #16, docs/decisions.md). On the Workers Free
// plan, every D1 query fails once the account's daily rows written or rows read run out,
// so a flood of registrations would stop every push until 00:00 UTC.
//
// - Writes: a registration reserves its estimated cost before writing and is turned away
//   once the day's write budget is spent. This is exact: concurrent callers can't both
//   pass the cap.
// - Reads: a registration reads the token's rows before it knows what it will write, and
//   an unchanged PUT writes nothing at all. So it first checks that the day has room for
//   the most it could read (`mayRead`), reads, then charges what it actually read. This
//   is approximate: callers that pass the check at the same moment can go over the cap by
//   at most MAX_HASHES each, and a poll's dead-token deletes share one check. Every read
//   is still charged, so the next check sees it.

import type { RelayContext } from "./context.ts";
import { error } from "./http.ts";
import {
  BUDGET_CHECK_READS,
  MAX_HASHES,
  REGISTRATION_READ_BUDGET_PER_DAY,
  REGISTRATION_WRITE_BUDGET_PER_DAY,
  WRITE_COST,
} from "./limits.ts";

const DAY_SECONDS = 24 * 60 * 60;

/** The UTC day of a Unix time: the unit D1's free daily limits reset on. */
export function utcDay(now: number): number {
  return Math.floor(now / DAY_SECONDS);
}

/**
 * True if today's budget has room for a registration call to read a token's rows: up to
 * MAX_HASHES reads, and the counter write that records them. Costs one read. False means
 * answer 503 without reading.
 */
export async function mayRead(ctx: RelayContext): Promise<boolean> {
  const used = await ctx.storage.budgetUsed(utcDay(ctx.now()));
  return (
    used.reads + BUDGET_CHECK_READS + MAX_HASHES <= REGISTRATION_READ_BUDGET_PER_DAY &&
    used.writes + WRITE_COST.call <= REGISTRATION_WRITE_BUDGET_PER_DAY
  );
}

/** The reads to charge for a call that passed `mayRead` and then read `rows` token rows. */
export function readsFor(rows: number): number {
  return BUDGET_CHECK_READS + rows;
}

/**
 * Reserves `writes` (plus the counter's own write) from today's write budget, and charges
 * `reads` with them. True if granted; if not, nothing is charged.
 */
export function reserveWrites(ctx: RelayContext, writes: number, reads: number): Promise<boolean> {
  return ctx.storage.reserveWrites(
    utcDay(ctx.now()),
    { writes: writes + WRITE_COST.call, reads },
    REGISTRATION_WRITE_BUDGET_PER_DAY,
  );
}

/**
 * Charges `reads` already done, and the counter's own write, whatever the caps. Only
 * after `mayRead` said yes, so the write count can't run past its cap by more than the
 * calls in flight at that moment.
 */
export function chargeReads(ctx: RelayContext, reads: number): Promise<void> {
  return ctx.storage.chargeBudget(utcDay(ctx.now()), { writes: WRITE_COST.call, reads });
}

/**
 * `503 over_capacity`, retryable at the next 00:00 UTC, when the budget resets. Records
 * it (#15): users notice a refused registration before almost anything else.
 */
export function overCapacity(ctx: RelayContext): Response {
  const now = ctx.now();
  ctx.metrics.record({ kind: "over-capacity" });
  return error(503, "over_capacity", "The relay's daily registration budget is spent.", {
    "retry-after": String((utcDay(now) + 1) * DAY_SECONDS - now),
  });
}

/**
 * One poll request's budget state for its dead-token deletes (#16): the budget is checked
 * once per poll, not once per dead token, and once it turns a delete away the poll's
 * other dead tokens are skipped. So a poll pays at most one uncharged read for it.
 */
export interface DeleteGate {
  /** The poll's one `mayRead` check, shared by its deletes. */
  check?: Promise<boolean>;
  closed: boolean;
}

/**
 * Deletes every registration for `token` if today's budget allows it. False if it
 * doesn't, and nothing was deleted. A token with no rows costs only the budget check.
 * With `before`, only rows last written earlier than it are deleted and charged
 * (`Storage.deleteToken`, #13, #25). The two comparisons must match.
 */
export async function deleteTokenWithinBudget(
  ctx: RelayContext,
  token: string,
  gate: DeleteGate = { closed: false },
  before?: number,
): Promise<boolean> {
  if (gate.closed) return false;
  gate.check ??= mayRead(ctx);
  if (!(await gate.check)) {
    gate.closed = true;
    return false;
  }
  const found = await ctx.storage.registrationsOf(token);
  const rows =
    before === undefined ? found.length : found.filter((r) => r.updatedAt < before).length;
  // The read covered every row of the token, deleted or not.
  const reads = readsFor(found.length);
  if (rows === 0) {
    if (found.length > 0) await chargeReads(ctx, reads);
    return true;
  }
  if (!(await reserveWrites(ctx, rows * WRITE_COST.deletedRow, reads))) {
    await chargeReads(ctx, reads);
    gate.closed = true;
    return false;
  }
  await ctx.storage.deleteToken(token, before);
  return true;
}
