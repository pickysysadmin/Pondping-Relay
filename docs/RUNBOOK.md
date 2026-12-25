# Relay runbook

How to run the production relay, `pondping-relay` on
`https://pondping-relay.pickysysadmin.ca`. For development setup see `README.md`; for
why things are the way they are, `docs/decisions.md`.

## How a deploy happens

Every push to `main` runs `.forgejo/workflows/deploy.yml` on the Forgejo runner:

1. **Test job:** check that both installs pin the same wrangler (#27), then
   `npm ci --ignore-scripts`, `npm rebuild ./node_modules/esbuild ./node_modules/workerd`,
   `npm run typecheck` and `npm test`. A failure stops the run here.
2. **Preview** (#17), in the deploy job, which installs only `.forgejo/deploy` (wrangler
   alone, #27): log the D1's pre-migration bookmark (#26, "Backup and restore"), migrate
   the preview D1, deploy preview, then the same health check as step 6 against
   `pondping-relay-preview.pickysysadmin.ca`. The wrangler steps run through
   `.forgejo/wrangler.sh`, the same commands as the `db:migrate:preview` and
   `deploy:preview` scripts.
3. **APNs smoke test:** `POST /v1/test-push` on preview with a made-up 64-hex sandbox
   token. It passes only on `{"result":{"kind":"invalid-token",…}}`: APNs accepted the
   provider JWT and rejected only the token. A failure in steps 2–3 stops the run before
   production is touched. What a failure means:
   - `401`: the Forgejo `TEST_PUSH_SECRET` and the preview Worker's differ.
   - `404`: the preview Worker has no `TEST_PUSH_SECRET`.
   - `503`: the preview Worker has no `APNS_KEY`.
   - `failed` with `403` (`InvalidProviderToken` and the like): wrong or revoked key, key
     ID or team, or a rotation half done (below).
   - `sent`: shouldn't happen with a made-up token; look into it.

   It checks preview's copy of `APNS_KEY`, not production's. Both should hold the same
   key (#14), but each is put separately.
4. Migrate production (`db:migrate`): logs the production D1's pre-migration bookmark
   (#26), then applies new files in `migrations/` to it.
5. Deploy production (`deploy`): `wrangler deploy`, which also syncs the custom domain
   and cron.
6. `GET /health` on the production hostname must answer `200` with `"status":"ok"`
   (it probes D1) and `"apns":"configured"` (the `APNS_KEY` secret is set).

Deploys run one at a time, in push order (`concurrency: deploy-production`): a push made
while a deploy runs waits for it rather than racing or cancelling it.

Only the bookmark, migrate and deploy steps get the Cloudflare secrets, and only the smoke test gets
`TEST_PUSH_SECRET`; the install steps get neither. That alone doesn't protect the
secrets: dependency code could rewrite `node_modules/wrangler`, or put a `node` or
`wrangler` bin in `node_modules/.bin`, for a later step to run with the token. So the
deploy job doesn't install the root tree: it installs `.forgejo/deploy`, wrangler and
its dependencies only, and runs wrangler through `.forgejo/wrangler.sh` with the pinned
Node by absolute path, never through `npm run` or `npx` (#27). Every install runs with
`--ignore-scripts`, and only esbuild's and workerd's install scripts run afterwards,
through `npm rebuild ./node_modules/esbuild ./node_modules/workerd` (by path, so a nested
package of the same name doesn't match). `allowScripts` in both `package.json` files
names the same two for npm 12 and local installs. A new package's install script is
skipped. If the package needs it, the tests or the deploy fail. Review the package, then
add it to the rebuild line (all three places in the two workflows) and to `allowScripts`
(#18).

**Updating wrangler is a two-place change** (#27). Update it in the root as usual, then
set the same exact version in `.forgejo/deploy/package.json` and run
`npm install --package-lock-only --ignore-scripts` in `.forgejo/deploy`. Commit both
lockfiles together. CI's first step fails if the versions differ. Run `npm audit` in
`.forgejo/deploy` too: its lockfile resolves wrangler's dependencies on its own.

The workflows use no actions (`uses:`); checkout and Node setup are `run:` steps (#22).
Don't add an action to a job that runs `npm ci`: its post step would run after the
dependency code with the job token. CI's Node is pinned in `.forgejo/setup-node.sh`. To
update it, take the new version and its `linux-x64.tar.gz` line from
`https://nodejs.org/dist/<version>/SHASUMS256.txt` and change both values there. Check
the file's signature first, in a scratch keyring:

```sh
mkdir -m 700 gnupg
curl -fsSLO https://github.com/nodejs/release-keys/raw/HEAD/gpg/pubring.kbx
curl -fsSLO https://nodejs.org/dist/<version>/SHASUMS256.txt
curl -fsSLO https://nodejs.org/dist/<version>/SHASUMS256.txt.sig
gpg --no-default-keyring --homedir gnupg --keyring "$PWD/pubring.kbx" \
  --verify SHASUMS256.txt.sig SHASUMS256.txt
```

It must say "Good signature", from a key listed under "Release keys" in
nodejs/node's README. The "not certified" warning is expected in a fresh keyring.

Pull requests and other branches run only step 1 (`.forgejo/workflows/ci.yml`).

Migrations run before the new code goes out, so a migration must keep working with the
Worker version that's still live (add columns or tables, don't rename or drop them in the
same deploy).

CI migrates both D1s, each just before its Worker deploys. To deploy preview by hand (a
branch you want to try before merging), migrate first:

```sh
npm run db:migrate:preview && npm run deploy:preview
```

The next push to `main` puts preview back on `main`'s code.

## Secrets: what lives where

| Secret | Where | Used by |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Forgejo repo → Settings → Actions → Secrets | `deploy.yml` |
| `CLOUDFLARE_ACCOUNT_ID` | Forgejo repo → Settings → Actions → Secrets | `deploy.yml` |
| `APNS_KEY` (the `.p8`) | Cloudflare Worker secret (`wrangler secret put`) | the Worker |
| `TEST_PUSH_SECRET` | Cloudflare, **preview Worker only**, and Forgejo Actions secrets | `POST /v1/test-push`; `deploy.yml`'s smoke test |

The APNs key (`.p8`) never goes into Forgejo. `TEST_PUSH_SECRET` does (#17), and it isn't
an APNs credential, but it lets whoever holds it make the preview Worker send pushes, so
guard it like one. Production never gets `TEST_PUSH_SECRET`.

**`TEST_PUSH_SECRET` must be 256-bit random**, made with `openssl rand -hex 32`, never a
password you pick. `POST /v1/test-push` has no rate limit or lockout, so the secret's
length is the only thing that stops guessing. A new one goes in **both places** at once,
or the next deploy fails its smoke test with `401`:

```sh
openssl rand -hex 32 > ~/tps && chmod 600 ~/tps
npx wrangler secret put TEST_PUSH_SECRET --env preview < ~/tps
# Forgejo repo → Settings → Actions → Secrets → TEST_PUSH_SECRET: paste the contents of ~/tps
rm ~/tps
```

If it may have leaked, replace it the same way.

**Preview and production share one APNs key** (decisions.md, #14). A leaked preview
`APNS_KEY` or `TEST_PUSH_SECRET` is treated like a leaked production key: revoke and
rotate (below).

### The Cloudflare API token

Dashboard → My Profile → API Tokens → Create Token → "Edit Cloudflare Workers" template,
then:

- **Account resources:** only the account that owns the relay.
- **Zone resources:** only `pickysysadmin.ca`.
- **Add:** Account → D1 → Edit (the template has no D1 permission; needed for
  `migrations apply --remote`).
- **Remove** what the relay doesn't use: Workers KV Storage, Workers R2 Storage and
  Workers Tail. Deploys don't tail, and tail streams request paths, which contain topic
  hashes (#11). `wrangler tail` under "Viewing logs" runs with your own `wrangler login`,
  not this token.

That leaves Workers Scripts (edit), Workers Routes (edit, zone), D1 (edit), Account
Settings (read), User Details (read) and Memberships (read).

Cloudflare's docs don't say whether a custom domain also needs Zone → DNS → Edit
(it creates a DNS record and a certificate). If the first deploy fails on the custom
domain with an authorization error, add that permission to the token.

## First production deploy (once)

1. Create the token above and add both Forgejo secrets.
2. Push to `main` (or re-run the latest Deploy run). CI creates the Worker, applies
   the migrations and attaches `pondping-relay.pickysysadmin.ca`. On this first run the
   health check **fails** with "APNS_KEY is not set": the Worker has to exist before it
   can get a secret.
3. Give it the APNs key. Until this is set, polls answer `200` but send nothing
   (`apns=unavailable`):

   ```sh
   npx wrangler secret put APNS_KEY < ~/path/to/AuthKey_<KEYID>.p8
   ```

4. Re-run the Deploy run; it goes green. By hand:
   `curl https://pondping-relay.pickysysadmin.ca/health` →
   `{"status":"ok","api":"v1","apns":"configured"}`.

**Split DNS.** `pickysysadmin.ca` uses split DNS, so a new hostname (this one, the
preview's, any future one) resolves on the internet straight away but not from the Mac,
the Forgejo runner or anything else in the homelab until it's added to the local DNS. A
homelab ntfy server pointed at the relay needs that entry too. Until then, test with
`curl --doh-url https://cloudflare-dns.com/dns-query …`. The deploy's health check
already resolves that way.

## The preview Worker's data

The preview Worker runs the same daily expiry cron as production, so its registrations
are deleted 60 days after their last refresh. CI deploys it on every push to `main`
(#17). To empty its database sooner, for example after a round of testing:

```sh
npx wrangler d1 execute pondping-relay-preview --env preview --remote \
  --command "DELETE FROM registrations"
```

## Rolling back a deploy

Preferred: `git revert <bad commit>` and push. CI tests and deploys the revert like any
other change, and `main` stays the truth.

Fast path, when it can't wait for CI:

```sh
npx wrangler deployments list      # recent deployments and their version IDs
npx wrangler rollback <version-id> # omit the ID to go back one version
```

Then still revert on `main`, or the next push redeploys the bad code. A rollback only
changes code and config: **D1 isn't rolled back**. A migration that went out stays
applied, which is one more reason migrations must stay backward compatible. To undo
one, write a new migration, or, if it damaged data, restore the database to its
pre-migration bookmark (next section).

## Backup and restore

There's no backup outside D1, on purpose (docs/decisions.md, #26). D1's **Time Travel**
is always on: it can restore the database to any minute of the last **7 days** on Free
(30 on Paid). It's continuous, so there's no snapshot to take first. A **bookmark** names
an exact point. Everything older than that window rebuilds itself from the apps (below).

### Pre-migration bookmarks

Every deploy logs each database's bookmark just before its `migrations apply`
(`.forgejo/d1-bookmark.sh`). Find it in the run's log, under "Record the production D1's
pre-migration bookmark" (or the preview one). The line after it is the ready-made restore
command. If the log is gone, use the run's start time instead:
`--timestamp=2026-12-13T21:59:00Z`.

### Restoring

A restore **overwrites the database in place**, and every write since the bookmark is
lost: registrations, deletions and today's budget counts. The lost registrations come
back at each app's next launch or background refresh.

```sh
# Where it is now, kept so the restore itself can be undone:
npx wrangler d1 time-travel info pondping-relay
# The point to go back to, by bookmark or by time:
npx wrangler d1 time-travel restore pondping-relay --bookmark=<bookmark>
npx wrangler d1 time-travel restore pondping-relay --timestamp=<RFC3339 or Unix time>
```

Add `--env preview` and use `pondping-relay-preview` for preview. Wrangler asks for
confirmation, except with `--json`, which restores without asking. The output names a
`previous_bookmark`: restoring to that undoes the restore.

**Rolling back a migration this way also rolls back `d1_migrations`,** which lives in the
same database. The next deploy would apply the migration again. So before restoring,
revert the migration (and the code that needs it) on `main`, and roll the Worker back
first (previous section), so the old code doesn't run against the new schema or the
other way round. The order:

1. `npx wrangler rollback` to the Worker version before the bad deploy.
2. Restore D1 to the pre-migration bookmark from that deploy's log.
3. `git revert` the bad commit and push. CI records a new bookmark, finds the
   migration gone, and deploys the old code.

Tested on preview on 2026-12-13 (#26): bookmark, insert a marker row, restore, and the
row was gone, with `d1_migrations` intact and `/health` ok.

### If the database is lost

If the database is gone for good (the account, or a move off Cloudflare), create an
empty one, apply the migrations and deploy. Nothing else is needed: each device
re-registers at its app's next launch or background refresh. Until then it gets no
pushes. A device whose app isn't opened stays silent until it is, and nothing can push
it awake, because the relay no longer has its token. Two side effects:

- **Every row is new,** so every re-registration writes all its rows rather than the
  usual near-free refresh (#10). A large wave of them can use up the day's write budget,
  and those apps get `503` and try again on a later launch. That's another reason to
  prefer a Time Travel restore when the damage is less than 7 days old.
- **Every device starts unverified** (#8) until its next accepted push, so the per-poll
  ranking is weaker for a while.

### Moving to SQLite

`wrangler d1 export` writes plain SQL that loads into stock SQLite unchanged:

```sh
npx wrangler d1 export pondping-relay --remote --output relay.sql
sqlite3 relay.db < relay.sql
```

Tested once on preview on 2026-12-13 (#26): every table, index and migration record
came through, and `PRAGMA integrity_check` returned ok. The export holds every device
token and topic hash, so it's for a move only. Load it and then delete the `.sql` file.
Don't keep it as a backup (docs/PRIVACY.md).

## Rotating the APNs key

Apple allows two APNs keys per team, so the old key keeps working while you switch.

The key ID is a var in `wrangler.jsonc` (deployed by CI) and the `.p8` a Worker secret
(put by hand), so the two can't change together. The order below keeps the deploy's APNs
smoke test (which runs on preview) passing, and never lets production take the new key ID
until preview has shown that the new ID and key work together.

1. Developer portal → Keys → new key with APNs, "Sandbox & Production". Note its key ID.
2. Put the new `.p8` on **preview** only:

   ```sh
   npx wrangler secret put APNS_KEY --env preview < AuthKey_<NEWKEYID>.p8
   ```

   `secret put` redeploys preview at once, so preview now has the new key under the old
   key ID and its test pushes fail. That costs nothing; production is untouched.
3. In `wrangler.jsonc`, set `APNS_KEY_ID` to the new ID **in both places** (top level and
   `env.preview`). Commit and push. The Deploy run deploys preview (new ID, new key: the
   smoke test passes), then production (new ID, **old** key).
4. As soon as the run's production deploy step finishes, put the new `.p8` on production:

   ```sh
   npx wrangler secret put APNS_KEY < AuthKey_<NEWKEYID>.p8
   ```

   Between the production deploy and this step the key ID and the key don't match, and
   APNs rejects production's pushes (`403 InvalidProviderToken`). Do it at a quiet time
   and keep the gap short. Missed pushes aren't retried, but the app still fetches those
   messages on its next refresh.
5. Send a test push from the preview Worker (README, "test pushes"), then revoke the old
   key in the portal. Delete the `.p8` from your downloads.

If step 3's run fails on preview, production keeps the old ID and old key and still works.
Fix preview's key and re-run the Deploy run.

If the key leaked, revoke it first and accept the outage until the new one is in. Every
deploy fails its smoke test from the revocation until step 3, so nothing else ships in
between.

## Viewing logs

Workers Logs (stored logs) is **off** and stays off: stored invocation logs would keep
the request path, which is the topic hash (`docs/PRIVACY.md`). For live debugging:

```sh
npx wrangler tail --format pretty
npx wrangler tail --format pretty --status error   # only failures
```

`tail` streams live and stores nothing. In `--format json` each event also carries the
request headers, including the caller's IP (`CF-Connecting-IP`), so don't use the JSON
format or save tail output to a file. The relay's own `console.log` lines contain only
counts and outcomes, never tokens, hashes or IPs.

A poll logs `poll: devices=… sent=… failed=… invalid=… notForTopic=… held=… refused=…`. Lines
with `sent=0` and `held` equal to `devices` mean every push got `400
DeviceTokenNotForTopic`: `APNS_TOPIC` in `wrangler.jsonc` doesn't match the app's bundle
ID (`ca.pickysysadmin.Pondping`). The relay keeps those registrations rather than
deleting them (#13), so fixing the var and redeploying is enough.

Request counts and errors over time are in the dashboard: Workers & Pages →
`pondping-relay` → Metrics. Those are aggregate and fine to look at.

## Monitoring and alerts

Workers Logs stays off, so the relay counts the events that matter itself (#15): it
writes one data point to Workers Analytics Engine per fan-out that found devices or
failed, per `429`, per `503 over_capacity` and per `503 unavailable`. Counts and names
only (`docs/PRIVACY.md`, "Metrics"). Production writes to the dataset `pondping_relay`,
preview to `pondping_relay_preview`. Columns (`src/cloudflare/analytics-metrics.ts`):

| Column | Content |
|---|---|
| `blob1` (and `index1`) | `fan-out`, `rate-limited`, `over-capacity` or `unavailable` |
| `blob2` | fan-out: `pushed`, `no-apns`, `error`; rate-limited: `poll-ip`, `poll-hash`, `registration-ip`; unavailable: `dependency`, `missing-client-ip` |
| `double1`–`double8` | fan-out only: devices, capped (0/1), sent, failed, invalid, notForTopic, held, refused |

Analytics Engine may sample, so count with `SUM(_sample_interval)`, and weight sums the
same way. To look at the data by hand, use the Analytics Engine SQL API with a token
that has Account Analytics Read:

```sh
curl -s "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $TOKEN" \
  --data "SELECT blob1, blob2, SUM(_sample_interval) AS value FROM pondping_relay
          WHERE timestamp > NOW() - INTERVAL '1' DAY GROUP BY blob1, blob2"
```

### The alerts

Each is a Cloudflare **Custom Alert** notification (account Notifications → Add →
Custom Alert; not under Workers Observability, which stays disabled). Each sends email to
Eric and re-alerts at most once a day (`alert_interval` 24h). Threshold trigger, run
every 15 minutes. Windows are a rolling 24 h: that can only fire early compared with
the UTC-day limits, never late. The thresholds are starting values; tune them here.
Cloudflare requires each query to return one numeric column named `value`, and the SQL
API queries to name the account (`accountTag`). Created through the API
(`POST /accounts/{account_id}/alerting/v3/policies`, `alert_type` `custom_analytics`,
the query in `filters.selectors`); they're listed under the account's Notifications.

Cloudflare allows **5 Custom Alerts per account**, so the checks are merged into four
alerts, leaving one slot free. Each check keeps its own threshold inside the query.

| Alert | Source | Fires when (rolling 24 h) |
|---|---|---|
| Pondping relay: Worker requests near the Free limit | SQL API | 70,000 requests or more, account-wide (preview counts too) |
| Pondping relay: Worker invocations failing | SQL API | any `pondping-relay` invocation whose `status` isn't `success` (exception, exceeded CPU or memory) |
| Pondping relay: D1 near a Free daily limit | SQL API | 70,000 rows written or 3.5 million rows read |
| Pondping relay: needs attention | Analytics Engine | any capped fan-out, refused APNs retry, `over-capacity`, `unavailable`, fan-out `error` or `no-apns`; or 20+ failed APNs sends; or 100+ 429s |

The queries, as created (`<account id>` is the account ID):

```sql
-- Worker requests near the Free limit (value >= 70000)
SELECT count() AS value FROM events.workersInvocations
WHERE accountTag = '<account id>' AND timestamp >= NOW() - INTERVAL '1' DAY

-- Worker invocations failing (value >= 1)
SELECT count() AS value FROM events.workersInvocations
WHERE accountTag = '<account id>' AND scriptName = 'pondping-relay'
  AND status != 'success' AND timestamp >= NOW() - INTERVAL '1' DAY

-- D1 near a Free daily limit (value >= 1)
SELECT IF(sum(rowsWritten) >= 70000, 1, 0) + IF(sum(rowsRead) >= 3500000, 1, 0) AS value
FROM events.d1Queries
WHERE accountTag = '<account id>' AND timestamp >= NOW() - INTERVAL '1' DAY

-- needs attention (value > 0), Analytics Engine dataset pondping_relay
SELECT
    SUM(IF(blob1 = 'fan-out' AND double2 > 0, _sample_interval * 1.0, 0.0))      -- capped
  + SUM(IF(blob1 = 'fan-out', _sample_interval * double8, 0.0))                  -- refused
  + SUM(IF(blob1 IN ('over-capacity', 'unavailable')
           OR (blob1 = 'fan-out' AND blob2 IN ('error', 'no-apns')),
           _sample_interval * 1.0, 0.0))                                         -- refusing or failing
  + IF(SUM(IF(blob1 = 'fan-out', _sample_interval * double4, 0.0)) >= 20, 1.0, 0.0)  -- APNs failed
  + IF(SUM(IF(blob1 = 'rate-limited', _sample_interval * 1.0, 0.0)) > 100, 1.0, 0.0) -- 429s
  AS value
FROM pondping_relay WHERE timestamp > NOW() - INTERVAL '1' DAY
```

The Analytics Engine SQL wants both branches of `IF()` the same type, hence the `1.0`
and `0.0`; the SQL API has no `greatest()`, hence the sum of two `IF()`s. When "needs
attention" fires, run the breakdown query above (`GROUP BY blob1, blob2`, plus
`SUM(_sample_interval * double4)` for failed sends) to see which check tripped.

### What an alert means, and what to do first

- **Worker requests near the limit:** a steady climb means real growth; see "When
  traffic outgrows Free" below. A sudden jump is usually one
  ntfy server misbehaving: check Metrics for when it started.
- **Worker invocations failing:** a bug or a platform limit. Reproduce with
  `npx wrangler tail --format pretty --status error` (see "Viewing logs").
- **D1 near a limit:** see "Free-plan limits" below. With the registration budgets in
  place this should mean something other than registrations is writing or reading.
- **Needs attention, capped:** some topic has more than 40 devices, so devices past the cap miss
  messages (and since #8, a new device on such a topic gets nothing). Raise
  `MAX_DEVICES_PER_POLL` with #7.
- **Needs attention, refused:** APNs was failing during a fan-out and the per-poll request
  budget ran out, so some sends weren't retried. Usually an APNs incident; if it
  persists, check the failed alert and the APNs key.
- **Needs attention, refusing or failing:** `over-capacity` is the registration budget spent for
  the day (see "Registration budget"); `unavailable`/`dependency` and fan-out `error`
  mean D1 or the rate limiter threw, typically a spent D1 quota; `no-apns` means the
  `APNS_KEY` secret is missing (see "Secrets"); `missing-client-ip` shouldn't happen
  behind Cloudflare at all. Query by `blob2` (above) to see which.
- **Needs attention, APNs failed:** usually the key (revoked, wrong ID) or an APNs outage. Check
  Apple's system status, then the key (see "Rotating the APNs key"). Every push
  answering `DeviceTokenNotForTopic` shows up as `held` instead (see "Viewing logs").
- **Needs attention, 429s:** break it down by `blob2`. `poll-ip` means one ntfy server is
  sending too much; `poll-hash` a busy or abused topic (#9); `registration-ip` many
  devices behind one address (CGNAT) or abuse.

## Free-plan limits

The relay stays on the **Workers Free** plan until real traffic regularly sets off the
70,000-requests alert, and a paid plan is not the first answer even then
(docs/decisions.md, "Free plan until real traffic outgrows it").

| Limit (Free) | Value | What happens |
|---|---|---|
| Requests | 100,000 per day, reset at 00:00 UTC | Further requests fail with **Error 1027** until the reset |
| CPU time | 10 ms per request | The request fails |
| Subrequests (APNs) | 50 per invocation | Covered by the push budget in `src/core/limits.ts` |
| D1 rows written | 100,000 per day | **Every** D1 query fails until the reset, reads too, so no pushes. Registrations are capped at 50,000 a day to prevent it (#10) |
| D1 rows read | 5 million per day | Every D1 query fails until the reset, writes too. Registrations are capped at 400,000 reads a day, and a poll reads at most about 41 rows (#16) |

**Registration budget (#10, #16).** `PUT`/`DELETE /v1/registrations` answer
`503 over_capacity` once registrations have used their 50,000 estimated rows written or
400,000 rows read for the UTC day. Existing devices keep getting pushes. To see today's
counts (`rows` is writes, `reads` is reads):
`npx wrangler d1 execute pondping-relay --remote --command "SELECT * FROM write_budget"`
(day = Unix time / 86400). D1's own usage isn't on the Worker's Metrics page: see
Storage & Databases → D1 → `pondping-relay` → Metrics, or
`npx wrangler d1 info pondping-relay` (`rows_written_24h`, `rows_read_24h`). If
legitimate traffic hits it, compare with the dashboard's
D1 rows written and read, and on Workers Paid raise `REGISTRATION_WRITE_BUDGET_PER_DAY`
and `REGISTRATION_READ_BUDGET_PER_DAY` in `src/core/limits.ts`.

ntfy sends one request per message on every topic of every server pointed at the relay,
whether or not a Pondping device subscribes, and rejected requests (429) still count.
So one busy or runaway server can use up the day for everyone. Watch Metrics for a
steady climb toward 100k a day.

### When traffic outgrows Free

One alert is not a reason to act; the alert firing regularly on real traffic is. In order:

1. **One server is the cause:** block its IP in Cloudflare. Cloudflare's security events
   can then show IP addresses and request paths, which contain topic hashes, so update
   `docs/PRIVACY.md` first.
2. **Growth is the cause:** apply for sponsorship with the usage numbers (Cloudflare's
   [Project Alexandria](https://www.cloudflare.com/lp/project-alexandria) is for open
   source projects). Whether it covers Workers Paid is unconfirmed.
3. **No sponsorship:** pay for Workers Paid if tips cover it, or move to a self-hosted
   runtime, which still has to be built (CLAUDE.md, "Portable").

### Upgrading to Workers Paid ($5/month)

1. Dashboard → Workers & Pages → Plans → Workers Paid.
2. Set a spending limit / billing notification so a runaway server can't run up a bill.
3. Raise the per-message push limits (eric/Pondping-Relay#7), and the registration
   write and read budgets (#10, #16).

Paid includes 10 million requests a month, then $0.30 per million, and 30 s of CPU per
request. The Error 1027 cutoff no longer applies.
