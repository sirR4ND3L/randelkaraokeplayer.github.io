# Admin Catalog Automation — Command Runbook

Quick reference for the bulk catalog tools. Full design:
`plan/ADMIN-CATALOG-AUTOMATION-PLAN.md`. Database setup:
`supabase/README.md`.

## Where to run

Use a terminal on your PC (PowerShell, CMD, or VS Code terminal) — **not** the
browser console and **not** Supabase's SQL editor.

```powershell
cd "D:\FOR CODING\REAL\WEBSITE PROJECTS\randelkaraokeplayer.github.io"
```

The `.env` file in this folder is loaded automatically. You do not need to
export any variables yourself. Node 18+ is required (v24 recommended).

## One-time setup (already done)

- [x] Ran `supabase/migrations/2026-12-04_admin_catalog_matches.sql`
- [x] Created `.env` with `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`
- [x] Added the same two values as GitHub repository secrets
- [x] Pushed `.github/workflows/daily-scan.yml` and `tools/` to `main`
- [x] Enabled GitHub **Workflow permissions → Read and write** (for heartbeat)
- [x] Verified `.github/workflows/heartbeat.yml` runs and commits successfully
- [x] Removed the Windows Task Scheduler task (only one scheduler!)

> The heartbeat bot commits `.github/heartbeat.txt` once a month, so your local
> clone will periodically be behind. Run `git pull` before making local commits.

## Daily — nothing to run

GitHub Actions seeds and scans **up to 60 songs** every day at **01:07 UTC
(09:07 PHT)**, with 2 seconds between searches and a 60-search/day cap
(20 searches of headroom under the usual quota). You only act when you want to
add songs to the songbook.

## Your routine: review → import

```powershell
# 1. See how many matches are waiting
node tools/review-admin-catalog-matches.mjs --report

# 2. Inspect the candidates (up to 50 at a time)
node tools/review-admin-catalog-matches.mjs --list --status needs_review --limit 50

# 3. Decide - approve, reject, or override the video
node tools/review-admin-catalog-matches.mjs --approve-ids 30,31,32
node tools/review-admin-catalog-matches.mjs --reject-ids 33
node tools/review-admin-catalog-matches.mjs --pick 34 --video-id dQw4w9WgXcQ --video-title "TITLE - ARTIST"

# 4. Preview the import, then commit it
node tools/import-admin-catalog-matches.mjs --all-approved
node tools/import-admin-catalog-matches.mjs --all-approved --commit --yes
```

You can do this daily, weekly, monthly, or never. Nothing forces an import.
Skipping it leaves the songbook untouched.

Only rows you explicitly approve are imported. Already-imported rows are never
imported twice, and duplicates are rechecked at import time.

### One-command triage (recommended)

Your score history says 0.9+ is the trustworthy zone (155 of 165 imported
rows), 0.7-0.8 occasionally contains real matches worth a look, and 0.5-0.6 is
mostly title-only noise. So the practical policy is:

```powershell
# score >= 0.9000 -> approved (preview first, then commit)
node tools/approve-by-score-admin-catalog-matches.mjs
node tools/approve-by-score-admin-catalog-matches.mjs --commit --yes

# score < 0.7000 -> skipped (preview first, then commit)
node tools/reject-by-score-admin-catalog-matches.mjs
node tools/reject-by-score-admin-catalog-matches.mjs --commit --yes

# 0.7000-0.8999 stays in needs_review: review/approve/pick those by hand
node tools/review-admin-catalog-matches.mjs --list --status needs_review --limit 50
```

Rejecting does not delete anything: rows become `skipped`, and
`review --reset-ids <ids>` brings any of them back. Imports are still a
separate explicit step.

## Optional commands

```powershell
# Extra scan batch now (respects the 60/day cap, 2s delay)
node tools/scan-admin-catalog-matches.mjs

# Preview without searching or writing
node tools/scan-admin-catalog-matches.mjs --dry-run

# Re-seed staging from the private catalog (idempotent)
node tools/seed-admin-catalog-matches.mjs

# Same seed + scan cycle as the scheduled job, manually
node tools/run-daily-scan.mjs

# Reset a failed/no-match/rejected row so it can be scanned again
node tools/review-admin-catalog-matches.mjs --reset-ids 30

# Bulk-approve every needs_review row with score >= 0.9000 (preview first).
# --exact approves only rows scoring exactly 0.9000. Approval is not import:
# still run the import preview/commit above to enter the songbook.
node tools/approve-by-score-admin-catalog-matches.mjs
node tools/approve-by-score-admin-catalog-matches.mjs --exact --commit --yes

# Bulk-reject every needs_review row with score < 0.7000 (preview first).
# --score 0.9 tightens the floor; --inclusive also rejects score == floor.
node tools/reject-by-score-admin-catalog-matches.mjs
node tools/reject-by-score-admin-catalog-matches.mjs --commit --yes
```

To make rejection automatic after every daily scan, set
`CATALOG_AUTO_REJECT=true` and optionally `CATALOG_AUTO_REJECT_BELOW=0.7` in
`.env`. In GitHub Actions, add the same variables to the env block of the
"Seed + scan one quota-safe batch" step in `.github/workflows/daily-scan.yml`.
The workflow still never imports anything.

## Status meanings

| Status | Meaning |
|---|---|
| `pending` | Waiting to be scanned |
| `needs_review` | Candidate found — needs your decision |
| `no_match` | Search ran, nothing acceptable (30-day cooldown) |
| `duplicate_songbook` | Already in the official songbook — no search/import |
| `skipped` | You rejected it (or auto-rejected below the score floor) |
| `approved` | Your approval; waiting for import |
| `imported` | Now an official songbook row |
| `error` | Failed; will retry with backoff |

## Scheduler management

```powershell
# Sync local repo after the monthly bot commit:
git pull

# GitHub: edit .github/workflows/daily-scan.yml, then commit + push.
# Test manually: GitHub -> Actions -> Daily admin catalog scan -> Run workflow.
# Heartbeat: .github/workflows/heartbeat.yml runs on the 1st of each month and
# commits .github/heartbeat.txt so GitHub does not disable the daily schedule
# after 60 days of inactivity. Already verified working. If it ever fails,
# check Settings -> Actions -> General -> Workflow permissions = Read and write.

# Windows alternative - NOT CURRENTLY IN USE (task was unregistered).
# Use only one scheduler at a time. Re-register only if GitHub is unavailable:
powershell -ExecutionPolicy Bypass -File "tools\schedule-daily-scan.ps1"
powershell -ExecutionPolicy Bypass -File "tools\schedule-daily-scan.ps1" -At "16:00"
powershell -ExecutionPolicy Bypass -File "tools\schedule-daily-scan.ps1" -Unregister
```

## Safety reminders

- `AUTOMATION_ENABLED=false` in `.env` kills the scan without touching data.
- `CATALOG_DAILY_LIMIT=60` and `CATALOG_BATCH_SIZE=60` leave 20 searches of
  headroom under the YouTube quota (resets at midnight Pacific Time). The
  GitHub workflow sets the same values.
- The scheduled job **never imports**. Only the `--commit` import command
  writes to `karaoke_search_cache`.
- Never put a service-role key in a browser file or commit `.env`.
