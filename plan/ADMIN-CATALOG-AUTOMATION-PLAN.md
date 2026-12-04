# Admin Catalog Bulk Search / Cache / Dedup Automation — Plan

**Status:** ✅ MVP implemented (§17) — phases 1–4 via CLI tools; no browser UI changes yet  
**Date:** 2026-12-04  
**Scope:** Automate scanning songs from the Admin catalog, caching YouTube match results in a separate staging table, checking duplicates against the official songbook, and safely importing approved matches into `karaoke_search_cache`.  
**Related files:** `admin-songs.html`, `tools/build-admin-songlist.mjs`, `supabase/migrations/2026-10-19_song_numbers_admin_cleanup.sql`, `supabase/migrations/2026-11-06_admin_catalog_storage.sql`, `supabase/migrations/2026-11-06_admin_origin.sql`, `plan/ADMIN-CATALOG-SONGBOOK-PLAN.md`

---

## 1. Goal

Automate the Admin catalog workflow so admins do not have to manually search YouTube for every catalog song, while keeping the official karaoke songbook clean.

The automation should:

- Read all songs from the Admin catalog (`catalogs/admin-songs.json`).
- Cache scan/match state in a **separate database table** (staging/cache), not directly in `karaoke_search_cache`.
- Check for duplicates before spending YouTube quota and before importing.
- Search YouTube through the existing backend endpoint in a rate-limit-safe, resumable way.
- Allow review/approval before importing matches into the official songbook.
- Import only approved, non-duplicate matches into `karaoke_search_cache`.

---

## 2. Non-goals

| Not doing | Why |
|---|---|
| Bulk-inserting unreviewed YouTube matches directly into `karaoke_search_cache` | Risks polluting the official songbook with wrong videos |
| Running 48k YouTube searches in one browser request | Too slow, not resumable, likely to hit rate/quota limits |
| Exposing service-role keys or YouTube API keys to the browser | Security risk |
| Replacing the existing manual `admin-songs.html` flow | Manual flow remains useful for review, edge cases, and single-song adds |
| Changing the public songbook/remote/player behavior | This is admin/catalog automation |
| Scraping YouTube outside the approved backend/API path | Fragile and policy-risky |

---

## 3. Current state (codebase)

### Catalog
- `admin-songs.html` loads the catalog from private Supabase Storage bucket `catalogs`, object `admin-songs.json` (`admin-songs.html:771-775,1424-1428`).
- Access is gated by admin session and Storage RLS (`supabase/migrations/2026-11-06_admin_catalog_storage.sql`).
- Catalog format is built by `tools/build-admin-songlist.mjs`: `{ version, count, songs: [[title, artist], ...] }`.
- Build script already performs cleaning and dedup by case-insensitive `title + artist`.

### Manual add flow
- Admin selects a catalog song, UI calls `YOUTUBE_ENDPOINT = https://karaoke-backend-topaz.vercel.app/api/youtube-search?q=...` (`admin-songs.html:775,1201-1234`).
- Admin picks a YouTube result.
- UI normalizes/cleans title and artist (`admin-songs.html:939-952,1301-1307`).
- UI checks duplicates in `karaoke_search_cache` by `video_id` or `search_query` (`admin-songs.html:1308-1335`).
- UI inserts into `karaoke_search_cache` with `source='admin'`, `origin='admin'`, `is_verified=true` (`admin-songs.html:1337-1345`).

### Official songbook table
- `public.karaoke_search_cache` is the official table.
- `song_number` is auto-assigned by trigger (`2026-10-19_song_numbers_admin_cleanup.sql`).
- RLS: public/authenticated read, admin-only insert/update/delete (`2026-10-19_song_numbers_admin_cleanup.sql`).
- `origin` column supports catalog tagging (`2026-11-06_admin_origin.sql`).

### Gaps
- No staging/cache table for bulk catalog automation.
- No resumable batch worker.
- No quota-aware scheduler/circuit breaker.
- No review/import pipeline for automated matches.

---

## 4. Recommended architecture

## Principle: separate staging from official songbook

Create a **new staging table** for automation results. `karaoke_search_cache` remains the official songbook and is only written during an explicit import/promote step.

```text
Admin catalog (Storage JSON)
        |
        v
Seed/upsert staging table  ---------------------> no write to karaoke_search_cache
        |
        v
Batch worker (rate-limited, resumable)
  |- dedup check against karaoke_search_cache --> read only
  |- YouTube search via backend
  `- cache result/status in staging table ------> no write to karaoke_search_cache
        |
        v
Admin review / approve / reject / manual pick --> no write to karaoke_search_cache
        |
        v
Import approved rows ---------------------------> INSERT into karaoke_search_cache
```

### Why this is safe
- Bulk scan errors, bad matches, and rate-limit failures stay in staging.
- Official songbook is unaffected until deliberate import.
- Every row has auditable status, timestamps, and error details.
- Jobs can resume after crash, deploy, or quota reset.

---

## 5. Proposed data model

## 5.1 New table: `public.admin_catalog_matches` (proposed name)

One row per unique catalog song (by normalized catalog key).

| Column | Type | Purpose |
|---|---|---|
| `id` | `bigint identity primary key` | Internal row id |
| `catalog_title` | `text not null` | Original/cleaned catalog title |
| `catalog_artist` | `text not null` | Original/cleaned catalog artist |
| `catalog_key` | `text not null unique` | Stable dedup key, e.g. `lower(title)` + U+001F + `lower(artist)` after cleaning (NUL cannot be stored in Postgres `text`) |
| `search_query` | `text not null` | Same normalization as `admin-songs.html buildSearchQuery()` |
| `status` | `text not null default 'pending'` | Workflow state |
| `match_confidence` | `numeric(5,4)` | Optional 0..1 confidence score |
| `youtube_video_id` | `text` | Selected/matched YouTube video id |
| `youtube_video_title` | `text` | Selected/matched YouTube video title |
| `youtube_channel_title` | `text` | Optional channel metadata |
| `youtube_thumbnail_url` | `text` | Optional thumbnail metadata |
| `candidate_json` | `jsonb` | Optional top N raw candidates for review/audit |
| `existing_songbook_id` | `bigint` | `karaoke_search_cache.id` if duplicate found |
| `existing_video_id` | `text` | Existing official video id if duplicate found |
| `songbook_row_id` | `bigint` | Imported/linked `karaoke_search_cache.id` |
| `attempt_count` | `integer not null default 0` | Search attempts |
| `last_attempt_at` | `timestamptz` | Last search attempt time |
| `next_retry_at` | `timestamptz` | Backoff/cooldown schedule |
| `last_http_status` | `integer` | Last backend/API status for observability |
| `error_text` | `text` | Last error summary (sanitized) |
| `searched_at` | `timestamptz` | When YouTube search succeeded/returned result |
| `reviewed_at` | `timestamptz` | When admin reviewed |
| `reviewed_by` | `uuid` | `auth.users.id` of reviewer, if available |
| `approved_at` | `timestamptz` | Approval timestamp |
| `imported_at` | `timestamptz` | Import timestamp |
| `created_at` | `timestamptz not null default now()` | Created |
| `updated_at` | `timestamptz not null default now()` | Updated |

### Suggested status values

| Status | Meaning |
|---|---|
| `pending` | Not searched yet |
| `duplicate_songbook` | Already exists in `karaoke_search_cache`; no import needed |
| `matched` | Candidate/match found and cached |
| `needs_review` | Match found but confidence/rules require admin review |
| `approved` | Admin approved for import |
| `no_match` | Search ran but no acceptable candidate found |
| `error` | Search/import failed; retry may be possible |
| `skipped` | Manually excluded |
| `imported` | Successfully imported/linked to official songbook |

Use a CHECK constraint for allowed statuses. Do not overload `karaoke_search_cache.source/origin` for staging state.

## 5.2 Indexes / constraints

```sql
create unique index admin_catalog_matches_catalog_key_key
  on public.admin_catalog_matches (catalog_key);

create index admin_catalog_matches_status_idx
  on public.admin_catalog_matches (status);

create index admin_catalog_matches_search_query_idx
  on public.admin_catalog_matches (search_query);

create index admin_catalog_matches_next_retry_idx
  on public.admin_catalog_matches (next_retry_at)
  where status in ('pending', 'error');

create index admin_catalog_matches_video_id_idx
  on public.admin_catalog_matches (youtube_video_id)
  where youtube_video_id is not null;
```

Optional but useful:
- unique partial index on `youtube_video_id` for non-null, non-skipped rows if you want to prevent staging duplicates by video id.
- `updated_at` trigger.

## 5.3 Optional audit table: `public.admin_catalog_match_events`

For strong auditability, add an append-only event table:

| Column | Purpose |
|---|---|
| `id` | event id |
| `match_id` | FK to staging row |
| `event_type` | `seeded`, `search_started`, `search_succeeded`, `duplicate_found`, `approved`, `imported`, `error`, etc. |
| `actor_user_id` | admin user id, nullable for system jobs |
| `details_jsonb` | sanitized metadata |
| `created_at` | timestamp |

This is optional for MVP but recommended if multiple admins/operators will run imports.

---

## 6. Security and access control

Security is a primary requirement because this feature touches admin data, official songbook data, and an external YouTube-search backend.

## 6.1 Database/RLS

- **Staging table RLS ON**. No public access.
- Policies should allow only admins (`public.is_admin()`) to select/insert/update/delete staging rows.
- If a server-side worker uses service role, document that service role bypasses RLS and must only run in trusted server/CLI environments.
- `karaoke_search_cache` remains protected by existing admin-only write RLS. Do not add permissive anon write policies.
- Storage bucket `catalogs` remains private and admin-gated as already designed.

## 6.2 Secrets and credentials

- **Never expose** `SUPABASE_SERVICE_ROLE_KEY`, YouTube API keys, or backend private tokens in browser code.
- Browser/admin UI may use anon key + authenticated admin session, same as current Supabase pattern.
- Bulk worker should run as:
  - trusted Node CLI/server script using env vars, or
  - backend endpoint/cron with server-side secrets.
- Store secrets in environment/secret manager, not committed files.

## 6.3 External YouTube backend

- Current endpoint: `https://karaoke-backend-topaz.vercel.app/api/youtube-search`.
- Before automation, confirm:
  - authentication/rate limits on that endpoint;
  - error shape for 429/quota/5xx;
  - whether it is safe for batch use;
  - which Google Cloud project/API key quota it consumes.
- If endpoint is unauthenticated/public, add server-side protection before enabling bulk automation (auth token, IP allowlist, admin-only proxy, or move batch calls behind trusted backend).

## 6.4 Data integrity

- Use the same normalization as manual flow for `search_query` to avoid duplicate mismatches.
- Recheck duplicates immediately before import to prevent race conditions.
- Use idempotent upserts/checkpoints so reruns do not create duplicate staging or songbook rows.
- Keep `candidate_json` sanitized; do not store unnecessary sensitive payloads.

## 6.5 Auditability

- Record who imported/approved (user id + timestamp).
- Record search attempts and last error.
- Prefer append-only event log for imports/approvals.
- Log batch runs with run id, counts, quota used, and stop reason.

## 6.6 Abuse / operational safety

- Add hard daily cap and kill switch (`AUTOMATION_ENABLED=false`, max rows/run, max searches/day).
- Do not auto-run from page load in `admin-songs.html`.
- Require explicit admin action for bulk scan/import.
- Protect import action with confirmation UI showing counts.

---

## 7. Duplicate detection strategy

Duplicate detection must happen at two levels.

## 7.1 Catalog-internal dedup (staging)

- Key: `catalog_key` = normalized lowercased `title + artist` pair.
- `tools/build-admin-songlist.mjs` already removes exact duplicates during build; staging table unique index enforces it again.
- If same catalog key appears again during reseed, upsert/update metadata without resetting a completed row unless explicitly requested.

## 7.2 Official songbook dedup (`karaoke_search_cache`)

Before searching YouTube:

1. Normalize catalog title/artist using the same rules as `admin-songs.html`:
   - `cleanSongTitle`, `cleanSongArtist`, `buildSearchQuery` (`admin-songs.html:939-952`).
2. Query `karaoke_search_cache` for existing `search_query`.
3. If found, mark staging row `duplicate_songbook`, save existing id/video metadata, skip YouTube search.

After selecting a YouTube candidate:

1. Query `karaoke_search_cache` for existing `video_id`.
2. If found, mark as `duplicate_songbook` (or `needs_review` if policy prefers manual confirmation), do not import.

Before importing:

1. Recheck both `search_query` and `video_id` in `karaoke_search_cache`.
2. Insert only if still not present.
3. If a concurrent insert happened, handle unique/conflict gracefully and mark staging row as duplicate/imported accordingly.

## 7.3 Why `search_query` matters

Current manual flow already uses `search_query` as a duplicate signal. Reusing the same normalization prevents the automation from creating duplicates that differ only by case, punctuation, or karaoke qualifiers.

---

## 8. YouTube quota / rate-limit management

## 8.1 Default quota reality

For YouTube Data API v3, the default quota is commonly **10,000 units/day per Google Cloud project**, resetting at **midnight Pacific Time (PT)**. `search.list` commonly costs **100 units/request**:

```text
10,000 units/day ÷ 100 units/search ≈ 100 searches/day
```

At ~48,000 catalog songs, full automatic search coverage is a long-running process unless quota is increased or scope is reduced. Confirm actual quota/cost in Google Cloud Console for the project used by `karaoke-backend`.

## 8.2 Controls (required)

| Control | Recommended default | Purpose |
|---|---:|---|
| Concurrency | 1 | Avoid bursts |
| Delay between searches | 1–3s+ | Smooth request rate |
| Batch size per run | 25–50 | Keep jobs small/resumable |
| Daily search cap | 80–90 | Stay below default 100/day, leave headroom |
| Max retries per row | 3–5 | Prevent infinite retry loops |
| No-match cooldown | 30 days or manual | Avoid wasting quota on repeated misses |
| Error backoff | 1m, 5m, 15m, 1h, stop day | Handle 429/quota/transient errors |
| Quota-exceeded behavior | Stop run immediately | Do not probe after hard quota failure |

These defaults should be configurable by env/config.

## 8.3 Cache-first rules

Never call YouTube when:

- staging row is `imported`, `duplicate_songbook`, `skipped`, or already `approved` with selected video.
- staging row has `matched/needs_review` and a valid selected candidate.
- staging row is `no_match` and cooldown has not elapsed.
- staging row is `error` and `next_retry_at` is in the future.
- `karaoke_search_cache` already contains same `search_query`.

## 8.4 Operational strategy for 48k catalog

- **Prioritize**: process songs likely to be requested first, or only on-demand.
- **Incremental**: run daily small batches after PT reset.
- **Quota increase**: request YouTube quota increase if full-catalog automation is required.
- **Hybrid mode**: auto-search only when admin opens/selects a catalog song not yet cached; background bulk scan fills the rest slowly.

---

## 9. Automation workflow details

## 9.1 Seed job

**Input**: `catalogs/admin-songs.json` from private Storage (preferred) or local generated file.  
**Output**: upserted `admin_catalog_matches` rows.

Steps:
1. Authenticate as trusted admin/server process.
2. Download/read catalog JSON.
3. Validate shape (`version`, `count`, `songs` array of `[title, artist]`).
4. Normalize and compute `catalog_key` + `search_query`.
5. Upsert rows by `catalog_key`.
6. Do not overwrite completed rows unless `--force-reseed` or targeted reset is used.
7. Emit summary: inserted, updated, unchanged, invalid rows.

## 9.2 Scan job

**Input**: pending/retryable staging rows.  
**Output**: cached match/no-match/error/duplicate status.

Steps:
1. Read config: batch size, daily cap, delay, timeout, dry-run, max retries.
2. Select rows `pending` or `error` where `next_retry_at <= now()`.
3. For each row:
   - mark attempt started / increment attempt metadata;
   - dedup check against `karaoke_search_cache` by `search_query`;
   - if duplicate, set `duplicate_songbook`;
   - else call `/api/youtube-search?q=...`;
   - store candidates and choose best candidate by rule;
   - if no acceptable candidate, set `no_match`;
   - if acceptable but uncertain, set `needs_review`;
   - if high confidence and policy allows, set `matched` or `approved` (prefer `needs_review` by default);
   - on quota/rate-limit error, set retry and stop run.
4. Commit progress after each row.
5. Emit run summary.

## 9.3 Review flow

Admin UI (future enhancement, can be `manage.html` section or new admin page) should support:

- filter by status (`pending`, `matched`, `needs_review`, `no_match`, `error`, `duplicate_songbook`, `imported`);
- view catalog title/artist, cached candidates, confidence, errors;
- approve/reject/skip;
- manually pick YouTube video (reuse existing search/select pattern from `admin-songs.html`);
- bulk approve only high-confidence rows.

## 9.4 Import job

**Input**: `approved` rows (or selected row ids).  
**Output**: rows inserted/linked in `karaoke_search_cache`, staging marked `imported`.

Steps:
1. Recheck duplicate by `search_query` and `youtube_video_id`.
2. Build insert payload using same conventions as manual flow:
   - `search_query`
   - `video_id`
   - `video_title` (`CLEAN_TITLE - CLEAN_ARTIST` or title only)
   - `is_verified` (policy decision; default true only for reviewed/approved)
   - `source='admin'`
   - `origin='admin'`
   - `created_at`
3. Insert into `karaoke_search_cache`.
4. Capture returned `id/song_number`.
5. Update staging row: `imported`, `songbook_row_id`, `imported_at`.
6. On duplicate race/conflict, mark staging as `duplicate_songbook` or `imported` with linked existing row.

---

## 10. Match quality / confidence policy

Automated YouTube search can return wrong videos. The plan should default to safety.

## Recommended rule

- **Do not auto-import low-confidence matches** into `karaoke_search_cache`.
- Cache candidates in staging first.
- Auto-mark `needs_review` unless confidence is very high.

## Possible confidence signals

- normalized title tokens present in YouTube title;
- artist tokens present in title/channel/description if available;
- contains “karaoke” / “lyrics” when appropriate;
- penalize “cover”, “live”, “reaction”, “tutorial”, “instrumental” if not desired;
- exact/near-exact title+artist match.

Confidence scoring should be deterministic and logged. Keep raw candidate data for review.

---

## 11. Implementation plan (phased)

## Phase 1 — Schema + security foundation
- Add migration for `admin_catalog_matches` (and optional events table).
- Add RLS policies: admin-only read/write.
- Add indexes, status CHECK, updated_at trigger.
- Add verification SQL/comments in migration.

**Deliverable**: safe staging table, no behavior change.

## Phase 2 — Seed + dedup script
- Add `tools/seed-admin-catalog-matches.mjs` (or similar).
- Read catalog JSON from Storage/local file.
- Normalize keys/search_query with shared logic.
- Upsert staging rows.
- Add duplicate precheck against `karaoke_search_cache`.

**Deliverable**: DB cache of all catalog songs with dedup status.

## Phase 3 — Rate-limited YouTube scan worker
- Add `tools/scan-admin-catalog-matches.mjs` (or backend job).
- Implement batch size, delay, daily cap, retries, backoff, checkpointing.
- Call existing `/api/youtube-search`.
- Store candidates/status/errors in staging.

**Deliverable**: resumable automated matching without touching official songbook.

## Phase 4 — Review/import flow
- Add admin UI for reviewing staging rows.
- Reuse existing YouTube result selection UX where possible.
- Add import action that writes only approved rows to `karaoke_search_cache`.
- Add audit logging.

**Deliverable**: safe human-in-the-loop promotion to official songbook.

## Phase 5 — Observability and hardening
- Metrics/reporting: pending, matched, needs_review, duplicate, no_match, error, imported, quota used.
- Alerts/logging for repeated quota errors or import failures.
- Kill switch and config docs.

---

## 12. Proposed file changes

| File | Action | Notes |
|---|---|---|
| `supabase/migrations/YYYY-MM-DD_admin_catalog_matches.sql` | New | Staging table, indexes, RLS, constraints |
| `supabase/migrations/YYYY-MM-DD_admin_catalog_match_events.sql` | Optional new | Audit/event log |
| `tools/seed-admin-catalog-matches.mjs` | New | Seed/upsert catalog into staging |
| `tools/scan-admin-catalog-matches.mjs` | New | Rate-limited YouTube scan worker |
| `tools/import-admin-catalog-matches.mjs` | New or later | Import approved rows into `karaoke_search_cache` |
| `tools/lib/admin-catalog-normalize.mjs` | Optional new | Shared cleaning/search_query logic; avoid divergence from `admin-songs.html` |
| `admin-songs.html` | Later change | Optional “cache status / queued / already scanned” badges |
| `manage.html` | Later change | Optional review/import controls |
| `supabase/README.md` | Update | Document migrations, env vars, run order |
| `plan/ADMIN-CATALOG-AUTOMATION-PLAN.md` | New | This plan |

No change to `karaoke_search_cache` schema is required for the core staging design. Import uses existing columns.

---

## 13. Testing and acceptance criteria

## Functional
- [ ] Seeding creates/updates staging rows for all valid catalog songs.
- [ ] Seeding is idempotent; rerun does not duplicate `catalog_key`.
- [ ] Duplicate check marks rows already in `karaoke_search_cache` by `search_query`.
- [ ] Duplicate check also catches existing `video_id` before import.
- [ ] Scan worker caches YouTube results in staging table only.
- [ ] Scan worker resumes after interruption without reprocessing completed rows.
- [ ] `no_match` and `error` rows are distinguishable and retryable by policy.
- [ ] Import writes only approved/non-duplicate rows to `karaoke_search_cache`.
- [ ] Imported staging row stores linked `songbook_row_id` and `imported_at`.

## Security
- [ ] Staging table has RLS enabled; anon/authenticated non-admin cannot read/write.
- [ ] Admin can read/write as intended.
- [ ] No service-role key or YouTube key appears in browser code.
- [ ] Bulk endpoints/scripts require trusted auth/secrets.
- [ ] Audit fields/events record actor and timestamps for approvals/imports.

## Quota/rate limit
- [ ] Worker enforces daily cap below quota.
- [ ] Worker uses delay and low concurrency.
- [ ] Quota/rate-limit response stops the run and schedules retry.
- [ ] No tight retry loop on 429/quota errors.
- [ ] Duplicate/already-cached rows consume no YouTube quota.

## Data quality
- [ ] Normalization matches existing manual flow closely enough to avoid obvious duplicates.
- [ ] Low-confidence matches are not auto-imported by default.
- [ ] Manual review can override/choose correct video.

## Regression
- [ ] Existing `admin-songs.html` manual add flow still works.
- [ ] Existing songbook/player/remote flows unaffected.

---

## 14. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| YouTube default quota too small for 48k songs | Bulk completion takes months | Daily cap, prioritization, hybrid on-demand mode, quota increase request |
| Wrong auto-matched video | Bad official songbook entries | Staging table, confidence scoring, manual review, no auto-import by default |
| `search_query` normalization drift | Duplicate misses or false duplicates | Share normalization logic or test parity against `admin-songs.html` |
| Public/weakly protected search backend | Abuse/cost/quota drain | Protect batch access, server-side secrets, throttling, kill switch |
| Concurrent imports | Duplicate songbook rows/races | Recheck before insert, handle conflicts, idempotent status updates |
| Large candidate_json payloads | DB bloat/cost | Store top N candidates only, sanitize, optional retention cleanup |
| Operator confusion | Wrong rows imported | Clear status labels, counts, confirmation dialogs, audit log |

---

## 15. Open decisions

1. **Auto-import policy**: should high-confidence matches ever auto-import, or always require admin review? Recommendation: **review required by default**.
2. **Worker location**: Node CLI tool in `tools/`, Vercel backend cron/job, or Supabase Edge Function? Recommendation: **Node CLI/server job first** for control and observability.
3. **Catalog source for automation**: read from Supabase Storage `catalogs/admin-songs.json` or local generated JSON? Recommendation: **Storage as canonical**, local file as dev fallback.
4. **Review UI**: extend `manage.html`, extend `admin-songs.html`, or create a dedicated admin review page? Recommendation: **dedicated admin review page** if scope grows; small MVP can start in `manage.html`.
5. **Quota ownership**: which Google Cloud project/API key powers `karaoke-backend` `/api/youtube-search`, and what is its real quota? This must be confirmed before bulk runs.
6. **Confidence threshold**: what score/rules qualify as `matched` vs `needs_review`? Start conservative.

---

## 16. Recommended MVP

The safest MVP that delivers value without polluting `karaoke_search_cache`:

1. Create `admin_catalog_matches` staging table with RLS.
2. Build a seed script to load all catalog songs into staging.
3. Build a resumable scan worker with strict quota cap (e.g. 80/day), delay, and dedup checks.
4. Mark results as `duplicate_songbook`, `matched/needs_review`, `no_match`, or `error`.
5. Add manual review/import step before writing anything to `karaoke_search_cache`.

This gives automation and caching immediately, while keeping the official songbook safe.

---

## 17. Implementation status (2026-12-04)

The recommended MVP from §16 is implemented. The review/import loop is a CLI
instead of a browser page (open decision #4: small MVP can start outside
`manage.html`); no existing site page was modified.

### Files added / changed

| File | Status | Notes |
|---|---|---|
| `supabase/migrations/2026-12-04_admin_catalog_matches.sql` | New | Staging table + event log, status CHECK, indexes, updated_at trigger, admin-only RLS |
| `tools/lib/admin-catalog-config.mjs` | New | `.env` loader, config defaults, CLI parsing, PT quota window, sanitization |
| `tools/lib/admin-catalog-normalize.mjs` | New | Exact parity with `admin-songs.html` normalizers + deterministic candidate scoring |
| `tools/lib/admin-catalog-db.mjs` | New | Dependency-free Supabase REST client (fetch), chunking, audit helper |
| `tools/seed-admin-catalog-matches.mjs` | New | Phase 2: Storage/local seed, idempotent upsert, bulk songbook dedup |
| `tools/scan-admin-catalog-matches.mjs` | New | Phase 3: resumable, delayed, daily-capped YouTube scan; staging-only writes |
| `tools/review-admin-catalog-matches.mjs` | New | Phase 4 review gate: report/list/approve/reject/skip/reset/manual pick |
| `tools/import-admin-catalog-matches.mjs` | New | Phase 4 import: dry-run default, recheck duplicates, audit, conflict handling |
| `tools/run-daily-scan.mjs` | New | One-command seed + scan batch with timestamped logging |
| `tools/schedule-daily-scan.ps1` | New | Registers/removes a Windows Scheduled Task for the daily runner |
| `.github/workflows/daily-scan.yml` | New | Cloud cron: seed + scan daily with secrets from GitHub, no Windows needed |
| `.github/workflows/heartbeat.yml` | New | Monthly harmless commit keeps GitHub's cron from being disabled after 60 days of inactivity |
| `tools/.env.example` | New | Secrets/config template; never commit a filled-in `.env` |
| `.gitignore` | Changed | Stop ignoring all of `tools/`; ignore `.env` files explicitly |
| `supabase/README.md` | Changed | Migration run order + tool runbook |

### Run order

```bash
node tools/seed-admin-catalog-matches.mjs --dry-run
node tools/seed-admin-catalog-matches.mjs
node tools/scan-admin-catalog-matches.mjs --dry-run
node tools/scan-admin-catalog-matches.mjs
node tools/review-admin-catalog-matches.mjs --report
node tools/review-admin-catalog-matches.mjs --approve-ids 12,13
node tools/import-admin-catalog-matches.mjs --all-approved            # preview
node tools/import-admin-catalog-matches.mjs --all-approved --commit --yes
```

### Decisions taken for the MVP

- **Auto-import is off**: `CATALOG_AUTO_APPROVE=false`; every match lands in
  `needs_review`. The optional `--auto-approve` flag requires the explicit
  `--auto-approve` CLI switch *and* a score of at least
  `CATALOG_AUTO_APPROVE_MIN_CONFIDENCE` (0.95).
- **Worker location**: dependency-free Node CLI tools in `tools/` (open
  decision #2 recommendation). No service-role key or YouTube key is exposed
  to the browser.
- **Catalog source**: private Storage `catalogs/admin-songs.json` is canonical;
  `--from local` is the dev fallback.
- **Audit**: append-only `admin_catalog_match_events` logs run summaries and
  per-row transitions; `CATALOG_ACTOR_USER_ID` attributes CLI actions.
- **catalog_key separator**: U+001F (unit separator), not the `\u0000` sketched
  in §5.1 — PostgreSQL `text` cannot store NUL bytes.
- **Configured throughput**: `CATALOG_BATCH_SIZE=60` and
  `CATALOG_DAILY_LIMIT=60` (in both the local `.env` and the GitHub workflow),
  leaving 20 searches/day of headroom under the ~100/day quota.
- **Re-seed safety**: a routine seed only updates `pending`/`error` rows (and
  inserts new ones). Completed or human-decided rows (`imported`, `approved`,
  `needs_review`, `skipped`, `duplicate_songbook`) are left untouched, so a
  daily re-seed can never flip an imported row back to `duplicate_songbook`.
  `--force-reseed` is the only way to reset them.
- **Triggering**: the seed/scan cycle can be scheduled with Windows Task
  Scheduler (`tools/schedule-daily-scan.ps1`) or, preferably, with GitHub
  Actions (`.github/workflows/daily-scan.yml`) so no Windows machine is
  needed. A monthly heartbeat commit keeps GitHub's cron enabled past its
  60-day inactivity cutoff (requires read/write workflow permissions). Use
  only one scheduler at a time. Approval and import stay explicit
  manual steps. No service-role key ever reaches the browser or the repo, and
  `AUTOMATION_ENABLED=false` remains a kill switch.
- **Not done yet**: browser review page in `manage.html`, status badges in
  `admin-songs.html`, metrics/alerts dashboard (phase 5), and any change to
  `karaoke_search_cache` schema. The backend `/api/youtube-search` still needs
  the quota/auth confirmation from §6.3 before large runs.