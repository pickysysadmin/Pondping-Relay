// Storage on Cloudflare D1. The SQL is plain SQLite (json_each is in SQLite's built-in
// JSON functions), so a self-hosted SQLite implementation can reuse it as is.

import type { Device, Storage } from "../core/ports.ts";

export class D1Storage implements Storage {
  constructor(private readonly db: D1Database) {}

  async replaceRegistrations(device: Device, hashes: readonly string[], now: number): Promise<void> {
    const statements = [this.db.prepare("DELETE FROM registrations WHERE token = ?1").bind(device.token)];
    if (hashes.length > 0) {
      // One statement for the whole set: a row per hash would hit D1's limit of 100 bound
      // parameters per statement long before the 200-hash cap.
      statements.push(
        this.db
          .prepare(
            `INSERT INTO registrations (token, env, platform, hash, updated_at)
             SELECT ?1, ?2, ?3, value, ?4 FROM json_each(?5)`,
          )
          .bind(device.token, device.env, device.platform, now, JSON.stringify(hashes)),
      );
    }
    // A D1 batch runs as one transaction, so readers never see a half-replaced set.
    await this.db.batch(statements);
  }

  async deleteToken(token: string): Promise<void> {
    await this.db.prepare("DELETE FROM registrations WHERE token = ?1").bind(token).run();
  }

  async devicesForHash(hash: string, limit: number): Promise<Device[]> {
    // Most recently registered first, so if the cap bites, stale devices are the ones left out.
    const { results } = await this.db
      .prepare(
        `SELECT token, platform, env FROM registrations
         WHERE hash = ?1 ORDER BY updated_at DESC LIMIT ?2`,
      )
      .bind(hash, limit)
      .run<Device>();
    return results;
  }

  async deleteStale(before: number): Promise<number> {
    const result = await this.db
      .prepare("DELETE FROM registrations WHERE updated_at < ?1")
      .bind(before)
      .run();
    return result.meta.changes;
  }
}
