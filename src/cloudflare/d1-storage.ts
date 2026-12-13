// Storage on Cloudflare D1. The SQL is plain SQLite (json_each is in SQLite's built-in
// JSON functions), so a self-hosted SQLite implementation can reuse it as is.

import type {
  BudgetCount,
  Device,
  RegisteredDevice,
  Storage,
  TokenRow,
  UpdatedAtRange,
} from "../core/ports.ts";

export class D1Storage implements Storage {
  constructor(private readonly db: D1Database) {}

  async registrationsOf(token: string): Promise<TokenRow[]> {
    const { results } = await this.db
      .prepare("SELECT hash, platform, env, updated_at AS updatedAt FROM registrations WHERE token = ?1")
      .bind(token)
      .run<TokenRow>();
    return results;
  }

  async replaceRegistrations(device: Device, hashes: readonly string[], now: number): Promise<void> {
    const set = JSON.stringify(hashes);
    const statements: D1PreparedStatement[] = [];
    if (hashes.length > 0) {
      // One statement for the whole set: a row per hash would hit D1's limit of 100 bound
      // parameters per statement long before the 200-hash cap. An upsert rather than
      // delete-and-insert, so the token's `verified` bit survives the PUT (#8): new rows
      // take it from the token's other rows, and a change of env clears it, because an
      // APNs token is only valid in one environment. The upsert runs before the DELETE, so
      // the token's old rows are still there to read the bit from when the new set shares
      // no hash with the old one (#23).
      statements.push(
        this.db
          .prepare(
            `INSERT INTO registrations (token, env, platform, hash, updated_at, verified)
             SELECT ?1, ?2, ?3, value, ?4,
                    COALESCE((SELECT MAX(verified) FROM registrations WHERE token = ?1 AND env = ?2), 0)
             FROM json_each(?5) WHERE true
             ON CONFLICT (token, hash) DO UPDATE SET
               verified   = CASE WHEN registrations.env = excluded.env
                                 THEN registrations.verified ELSE 0 END,
               env        = excluded.env,
               platform   = excluded.platform,
               updated_at = excluded.updated_at`,
          )
          .bind(device.token, device.env, device.platform, now, set),
      );
    }
    statements.push(
      this.db
        .prepare("DELETE FROM registrations WHERE token = ?1 AND hash NOT IN (SELECT value FROM json_each(?2))")
        .bind(device.token, set),
    );
    // A D1 batch runs as one transaction, so readers never see a half-replaced set.
    await this.db.batch(statements);
  }

  async deleteToken(token: string, notAfter?: number): Promise<void> {
    const statement =
      notAfter === undefined
        ? this.db.prepare("DELETE FROM registrations WHERE token = ?1").bind(token)
        : this.db
            .prepare("DELETE FROM registrations WHERE token = ?1 AND updated_at <= ?2")
            .bind(token, notAfter);
    await statement.run();
  }

  async updatedAtRanges(
    hash: string,
  ): Promise<{ verified?: UpdatedAtRange; unverified?: UpdatedAtRange }> {
    // One index entry from each end of each group's range in `registrations_hash_rank`,
    // so at most 4 rows read, whatever the hash holds (#16, #20).
    const end = (verified: 0 | 1, order: "ASC" | "DESC") =>
      `(SELECT updated_at FROM registrations WHERE hash = ?1 AND verified = ${verified}
        ORDER BY updated_at ${order} LIMIT 1)`;
    const row = await this.db
      .prepare(
        `SELECT ${end(1, "ASC")} AS v_oldest, ${end(1, "DESC")} AS v_newest,
                ${end(0, "ASC")} AS u_oldest, ${end(0, "DESC")} AS u_newest`,
      )
      .bind(hash)
      .first<Record<"v_oldest" | "v_newest" | "u_oldest" | "u_newest", number | null>>();
    const ranges: { verified?: UpdatedAtRange; unverified?: UpdatedAtRange } = {};
    if (row?.v_oldest != null && row.v_newest != null) {
      ranges.verified = { oldest: row.v_oldest, newest: row.v_newest };
    }
    if (row?.u_oldest != null && row.u_newest != null) {
      ranges.unverified = { oldest: row.u_oldest, newest: row.u_newest };
    }
    return ranges;
  }

  async devicesForHashSlice(
    hash: string,
    verified: boolean,
    side: "older" | "newer",
    pivot: number,
    limit: number,
  ): Promise<RegisteredDevice[]> {
    // A range of `registrations_hash_rank`, read from its newest end, so SQLite reads
    // only the rows it returns (#16).
    const bound = side === "older" ? "updated_at <= ?3" : "updated_at > ?3";
    const { results } = await this.db
      .prepare(
        `SELECT token, platform, env FROM registrations
         WHERE hash = ?1 AND verified = ?2 AND ${bound} ORDER BY updated_at DESC LIMIT ?4`,
      )
      .bind(hash, verified ? 1 : 0, pivot, limit)
      .run<Device>();
    return results.map((r) => ({ ...r, verified }));
  }

  async markVerified(device: Device): Promise<void> {
    await this.db
      .prepare("UPDATE registrations SET verified = 1 WHERE token = ?1 AND env = ?2 AND verified = 0")
      .bind(device.token, device.env)
      .run();
  }

  async deleteStale(before: number): Promise<number> {
    const result = await this.db
      .prepare("DELETE FROM registrations WHERE updated_at < ?1")
      .bind(before)
      .run();
    return result.meta.changes;
  }

  async budgetUsed(day: number): Promise<BudgetCount> {
    const row = await this.db
      .prepare("SELECT rows AS writes, reads FROM write_budget WHERE day = ?1")
      .bind(day)
      .first<BudgetCount>();
    return row ?? { writes: 0, reads: 0 };
  }

  async reserveWrites(day: number, cost: BudgetCount, writeCap: number): Promise<boolean> {
    // One statement, so concurrent reservations can't both pass the cap. When the WHERE
    // clauses refuse, nothing is written. (The SELECT's WHERE also keeps SQLite from
    // reading ON CONFLICT as a join constraint.)
    const result = await this.db
      .prepare(
        `INSERT INTO write_budget (day, rows, reads) SELECT ?1, ?2, ?3 WHERE ?2 <= ?4
         ON CONFLICT (day) DO UPDATE SET rows  = write_budget.rows + excluded.rows,
                                         reads = write_budget.reads + excluded.reads
           WHERE write_budget.rows + excluded.rows <= ?4`,
      )
      .bind(day, cost.writes, cost.reads, writeCap)
      .run();
    return result.meta.changes === 1;
  }

  async chargeBudget(day: number, cost: BudgetCount): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO write_budget (day, rows, reads) VALUES (?1, ?2, ?3)
         ON CONFLICT (day) DO UPDATE SET rows  = write_budget.rows + excluded.rows,
                                         reads = write_budget.reads + excluded.reads`,
      )
      .bind(day, cost.writes, cost.reads)
      .run();
  }

  async deleteWriteBudgetBefore(day: number): Promise<void> {
    await this.db.prepare("DELETE FROM write_budget WHERE day < ?1").bind(day).run();
  }

  async ping(): Promise<void> {
    // LIMIT 0 compiles against both tables (a missing one is an error) but steps no rows,
    // so D1 bills 0 rows read (asserted in test/index.test.ts).
    await this.db.prepare(PING_SQL).run();
  }
}

export const PING_SQL =
  "SELECT (SELECT 1 FROM registrations LIMIT 0), (SELECT 1 FROM write_budget LIMIT 0)";
