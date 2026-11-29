-- Which devices want wake-ups for which topic hashes (eric/Pondping-Relay#2).
-- These five columns are everything the relay stores (docs/PRIVACY.md). Plain SQLite, so
-- `wrangler d1 export` loads straight into a self-hosted database.
CREATE TABLE registrations (
  token      TEXT    NOT NULL,                                      -- APNs device token, lowercase hex
  env        TEXT    NOT NULL CHECK (env IN ('sandbox', 'production')),
  platform   TEXT    NOT NULL CHECK (platform IN ('ios', 'macos')),
  hash       TEXT    NOT NULL,                                      -- topic hash, 64 lowercase hex
  updated_at INTEGER NOT NULL,                                      -- Unix seconds of the last PUT
  PRIMARY KEY (token, hash)
);

-- POST /<hash> looks devices up by hash (#4).
CREATE INDEX registrations_hash ON registrations (hash);
