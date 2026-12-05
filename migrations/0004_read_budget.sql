-- D1 rows read (eric/Pondping-Relay#16). On the Workers Free plan, once the account's 5M
-- rows read per day run out, every D1 query fails until 00:00 UTC, writes included, and
-- no device gets a push.

-- POST /<hash> asks for a hash's devices in this order and stops at the per-poll cap
-- (#4, #8). With an index on `hash` alone, SQLite read and sorted every row for the hash
-- whatever the LIMIT, so a hash stuffed with made-up tokens cost thousands of rows per
-- poll. In this order it reads only the rows it returns.
DROP INDEX registrations_hash;
CREATE INDEX registrations_hash_rank ON registrations (hash, verified DESC, updated_at DESC);

-- The registration read budget: the day's estimated rows read by PUT and DELETE, next to
-- the write count in the same row. A count and nothing else: no token, hash or IP
-- (docs/PRIVACY.md).
ALTER TABLE write_budget ADD COLUMN reads INTEGER NOT NULL DEFAULT 0 CHECK (reads >= 0);
