-- Whether APNs has ever accepted a push to the token (eric/Pondping-Relay#8). The poll
-- fan-out ranks verified devices first, so made-up tokens registered under a hash can't
-- push real devices out of the per-poll cap. One bit, not a history: no time, no count
-- (docs/PRIVACY.md). Existing rows start unverified and are verified by their next push.
ALTER TABLE registrations
  ADD COLUMN verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1));
