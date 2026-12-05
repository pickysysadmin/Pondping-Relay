-- The daily D1 write budget for registrations (eric/Pondping-Relay#10). On the Workers
-- Free plan, once the account's 100k rows written per day run out, every D1 query fails
-- until 00:00 UTC, reads included, and no device gets a push. Registration writes reserve
-- an estimate of the rows they write here first and are refused once the day's budget is
-- spent. One row per UTC day, holding a count and nothing else: no token, hash or IP
-- (docs/PRIVACY.md). The daily job deletes past days.
CREATE TABLE write_budget (
  day  INTEGER PRIMARY KEY,           -- Unix time / 86400, i.e. the UTC day
  rows INTEGER NOT NULL CHECK (rows >= 0)  -- estimated rows written that day by registrations
);
