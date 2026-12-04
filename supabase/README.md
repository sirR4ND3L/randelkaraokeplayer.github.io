# Supabase setup (run once)

These steps are manual because they need dashboard/service access. Everything
else is handled by the code in this repo and in `karaoke-backend`.

## 1. Run the migration

1. Open the Supabase dashboard for project `blbwxnbbdsqkxbuvcrtn`.
2. **SQL Editor → New query**.
3. Paste the whole of [`migrations/2026-10-19_song_numbers_admin_cleanup.sql`](migrations/2026-10-19_song_numbers_admin_cleanup.sql) and **Run**.
4. Run the VERIFY queries at the bottom of the file. Expect
   `total_songs = numbered_songs` and codes between `0` and `999999`.
5. Optional one-time step: paste and run
   [`migrations/2026-10-19b_randomize_existing_songs.sql`](migrations/2026-10-19b_randomize_existing_songs.sql)
   if the book still holds sequential codes (`100000`, `100001`, …) and you
   want every existing song randomized too. It reshuffles every code, so run
   it once, while nobody is adding songs, then regenerate the printed songbook.
6. Paste and run
   [`migrations/2026-11-06_admin_origin.sql`](migrations/2026-11-06_admin_origin.sql).
   This adds `karaoke_search_cache.origin` so songs added by an admin from the
   Admin library are tagged `'admin'` and show a **From Admin** badge on
   `manage.html`. The admin page still works without this migration; it just
   cannot store the tag.
7. Paste and run
   [`migrations/2026-11-06_admin_catalog_storage.sql`](migrations/2026-11-06_admin_catalog_storage.sql).
   This creates a private Storage bucket `catalogs` with admin-only read/write
   policies. Then upload `data/admin-songs.json` to that bucket (Storage ->
   catalogs -> Upload) or run `node tools/build-admin-songlist.mjs --upload`
   with `SUPABASE_SERVICE_ROLE_KEY` set. Without this step the admin page
   cannot download the catalog.
8. Paste and run
   [`migrations/2026-12-04_admin_catalog_matches.sql`](migrations/2026-12-04_admin_catalog_matches.sql).
   This creates the private staging table `admin_catalog_matches` and its
   append-only event log, with admin-only RLS. The site does not need this
   table unless you run the bulk automation tools described at the end of
   this file.

What it does:

- adds `karaoke_search_cache.song_number` (unique, six slots `000000`–`999999`,
  assigned randomly by the `karaoke_random_song_number` trigger for every
  future insert — all insert paths covered, no retries in application code),
- adds `karaoke_search_cache.source`,
- creates `admin_users` + `is_admin()` and replaces the legacy anon write
  policies with admin-only write policies (reads stay public),
- resyncs the internal `id` primary-key sequence when it lags behind the
  table (explicit seed ids otherwise make new inserts fail with
  `duplicate key value violates unique constraint "karaoke_search_cache_pkey"`),
- adds cleanup indexes, `remote_commands.created_at`, and the
  `cleanup_presence_and_commands()` function used by manage.html.

The migration is re-runnable (guarded statements; existing codes are never
reshuffled by a re-run).

## 2. Create the admin account

1. **Authentication → Providers → Email**: enable Email, **disable public sign-up**.
2. **Authentication → Users → Add user**: create the admin email + password
   (auto-confirm). Copy the new user's **UID**.
3. In the SQL Editor, register that UID:

```sql
insert into public.admin_users (user_id)
values ('PASTE-USER-UID-HERE')
on conflict (user_id) do nothing;
```

Repeat for any additional admin. Only UIDs in `admin_users` pass `is_admin()`.

## 3. Legacy policies

The migration drops the policies named in `plan/SECURITY-UPDATE.md`. If you
ever created differently named policies by hand, open
**Authentication → Policies** and delete every anon write policy on
`karaoke_search_cache` that is not one of:

- `songbook_read_all` (select, anon + authenticated)
- `songbook_admin_insert` / `songbook_admin_update` / `songbook_admin_delete` (authenticated)

`online_players` and `remote_commands` keep their existing anon policies — the
player heartbeat and phone remote depend on them. Cleanup of those tables is
server-side only.

## 4. Verify RLS from the browser console (optional)

While signed out on `manage.html`:

```js
// must affect 0 rows (blocked)
await supabaseClient.from('karaoke_search_cache').update({ is_verified: false }).eq('id', 1).select('id');
```

While signed in as an admin it must affect 1 row.

## 5. Admin catalog bulk automation (staging -> import)

The tools in `tools/` keep bulk YouTube matching away from the official
songbook. `admin_catalog_matches` is the staging area; `karaoke_search_cache`
is written only by the explicit import step. The complete design is in
`plan/ADMIN-CATALOG-AUTOMATION-PLAN.md`; the day-to-day commands are in
`tools/README.md`.

Setup:

1. Run migration `2026-12-04_admin_catalog_matches.sql` (step 1 above).
2. Copy `tools/.env.example` to `.env` (repo root or `tools/`) and set
   `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`. The service-role key bypasses
   RLS, so keep it out of the browser, git, and any public file.
3. Node 18+ is required (the tools use global `fetch`); no `npm install`.

Run order (all from the repo root):

```bash
# 1. Load the private catalog JSON into staging (idempotent; no songbook writes)
node tools/seed-admin-catalog-matches.mjs --dry-run
node tools/seed-admin-catalog-matches.mjs

# 2. Search YouTube in small, resumable batches (staging only)
node tools/scan-admin-catalog-matches.mjs --dry-run
node tools/scan-admin-catalog-matches.mjs            # configured: 60 rows, 2s delay

# 3. Human review - every match needs review by default
node tools/review-admin-catalog-matches.mjs --report
node tools/review-admin-catalog-matches.mjs --list --status needs_review
node tools/review-admin-catalog-matches.mjs --approve-ids 12,13
# or pick a video manually:
node tools/review-admin-catalog-matches.mjs --pick 14 --video-id dQw4w9WgXcQ --video-title "TITLE - ARTIST"

# 4. Promote only approved rows (dry run first, then commit explicitly)
node tools/import-admin-catalog-matches.mjs --all-approved
node tools/import-admin-catalog-matches.mjs --all-approved --commit --yes
```

Safety defaults (override in `.env`):

- `AUTOMATION_ENABLED=false` kills the scan without touching any data.
- `CATALOG_DAILY_LIMIT=60`, `CATALOG_BATCH_SIZE=60`, `CATALOG_DELAY_MS=2000`
  leave 20 searches of headroom under the usual 10,000-unit YouTube quota
  (~100 searches/day, resetting at midnight Pacific Time). The same values are
  set in `.github/workflows/daily-scan.yml` for the scheduled run.
- `CATALOG_AUTO_APPROVE=false`: matches land in `needs_review`; nothing is
  imported until a human approves it.
- Duplicates are checked before searching and again immediately before import,
  by both `search_query` and `video_id`, using the same normalization as the
  manual `admin-songs.html` flow.
- `admin_catalog_match_events` records seed/scan/import run summaries and each
  approval, pick, duplicate, error and import. Set `CATALOG_ACTOR_USER_ID` to
  an admin UUID to attribute CLI actions.

The scan worker checkpoints after every row, so it is safe to stop and rerun.
`error` rows retry with backoff (1m, 5m, 15m, 1h); `no_match` rows cool down for
30 days; quota/rate-limit responses stop the run immediately.

### Scheduling the scan (optional)

**Recommended: GitHub Actions (no Windows machine needed).**
`.github/workflows/daily-scan.yml` runs the idempotent seed + one scan batch
every day at 01:00 UTC (09:00 in the Philippines). Setup:

1. GitHub → repo → **Settings → Secrets and variables → Actions → New repository
   secret**: add `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (the secret key
   from step 1b). Values are encrypted and masked in logs.
2. Commit and push the workflow and the `tools/` files to `main`.
3. Test it with **Actions → Daily admin catalog scan → Run workflow**. Logs are
   attached to each run as an artifact.

⚠️ If you already registered the Windows task below, **remove it** before
enabling the GitHub workflow, or both will scan and consume double the quota:

```powershell
powershell -ExecutionPolicy Bypass -File tools\schedule-daily-scan.ps1 -Unregister
```

GitHub can delay scheduled runs and disables cron after ~60 days of no
activity. `.github/workflows/heartbeat.yml` makes one harmless commit on the
1st of each month to prevent that. **One-time requirement:** GitHub → Settings
→ Actions → General → Workflow permissions → **Read and write**, so the
heartbeat can push. (If you prefer, just push any small commit every couple of
months instead.) Review and import remain manual in either case.

**Alternative: Windows Task Scheduler.** You can let Windows run the boring,
quota-safe part daily while keeping review and import manual:

```powershell
cd "D:\FOR CODING\REAL\WEBSITE PROJECTS\randelkaraokeplayer.github.io"
powershell -ExecutionPolicy Bypass -File tools\schedule-daily-scan.ps1
powershell -ExecutionPolicy Bypass -File tools\schedule-daily-scan.ps1 -At "16:00"
```

This registers a task named **Randel Karaoke - Daily Catalog Scan** that runs
`tools/run-daily-scan.mjs` (idempotent seed + one scan batch). To remove it,
re-run with `-Unregister`. Check it with:

```powershell
Get-ScheduledTaskInfo -TaskName "Randel Karaoke - Daily Catalog Scan" |
  Select-Object LastRunTime, LastTaskResult, NextRunTime
```

Each run appends to `tools/logs/scan-<timestamp>.log` (gitignored). The runner
honours `AUTOMATION_ENABLED=false` and `CATALOG_DAILY_LIMIT`, and it **never**
imports into `karaoke_search_cache` — that still requires your explicit review
and import commands. The task runs only while you are signed in to Windows.

Without Task Scheduler you can simply run `node tools/run-daily-scan.mjs`
yourself whenever you want the same seed + scan cycle.
