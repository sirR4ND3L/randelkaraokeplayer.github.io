-- ============================================================================
-- Randel Karaoke Player - Admin catalog automation staging (2026-12-04)
--
-- Adds a SEPARATE staging table for automated catalog matching. Nothing here
-- writes to public.karaoke_search_cache: that table stays the official
-- songbook and is only touched by the explicit import step
-- (tools/import-admin-catalog-matches.mjs).
--
-- Run this ONCE in the Supabase dashboard:
--   Project -> SQL Editor -> New query -> paste -> Run
--
-- Re-runnable: table/index/policy/trigger statements are all guarded.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. STAGING TABLE
-- ----------------------------------------------------------------------------

create table if not exists public.admin_catalog_matches (
  id                     bigint generated always as identity primary key,
  catalog_title          text not null,
  catalog_artist         text not null,
  catalog_key            text not null,
  search_query           text not null,
  status                 text not null default 'pending',
  match_confidence       numeric(5,4),
  youtube_video_id       text,
  youtube_video_title    text,
  youtube_channel_title  text,
  youtube_thumbnail_url  text,
  candidate_json         jsonb,
  existing_songbook_id   bigint,
  existing_video_id      text,
  songbook_row_id        bigint,
  attempt_count          integer not null default 0,
  last_attempt_at        timestamptz,
  next_retry_at          timestamptz,
  last_http_status       integer,
  error_text             text,
  searched_at            timestamptz,
  reviewed_at            timestamptz,
  reviewed_by            uuid,
  approved_at            timestamptz,
  imported_at            timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

-- One row per unique catalog song. The normalization is done by the seed
-- script; this constraint is the final guard (and makes upserts idempotent).
create unique index if not exists admin_catalog_matches_catalog_key_key
  on public.admin_catalog_matches (catalog_key);

create index if not exists admin_catalog_matches_status_idx
  on public.admin_catalog_matches (status);

create index if not exists admin_catalog_matches_search_query_idx
  on public.admin_catalog_matches (search_query);

create index if not exists admin_catalog_matches_next_retry_idx
  on public.admin_catalog_matches (next_retry_at)
  where status in ('pending', 'error');

create index if not exists admin_catalog_matches_video_id_idx
  on public.admin_catalog_matches (youtube_video_id)
  where youtube_video_id is not null;

alter table public.admin_catalog_matches
  drop constraint if exists admin_catalog_matches_status_check;
alter table public.admin_catalog_matches
  add constraint admin_catalog_matches_status_check
  check (status in (
    'pending', 'duplicate_songbook', 'matched', 'needs_review', 'approved',
    'no_match', 'error', 'skipped', 'imported'
  ));

alter table public.admin_catalog_matches
  drop constraint if exists admin_catalog_matches_confidence_check;
alter table public.admin_catalog_matches
  add constraint admin_catalog_matches_confidence_check
  check (match_confidence is null or (match_confidence >= 0 and match_confidence <= 1));

alter table public.admin_catalog_matches
  drop constraint if exists admin_catalog_matches_attempt_count_check;
alter table public.admin_catalog_matches
  add constraint admin_catalog_matches_attempt_count_check
  check (attempt_count >= 0);

-- updated_at is maintained by the database so every write path is covered.
create or replace function public.set_admin_catalog_matches_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists admin_catalog_matches_set_updated_at
  on public.admin_catalog_matches;
create trigger admin_catalog_matches_set_updated_at
  before update on public.admin_catalog_matches
  for each row execute function public.set_admin_catalog_matches_updated_at();


-- ----------------------------------------------------------------------------
-- 2. APPEND-ONLY EVENT LOG
-- ----------------------------------------------------------------------------
-- match_id is nullable so a whole seed/scan/import run can be logged as one
-- event with its counts, quota use and stop reason in details_jsonb.

create table if not exists public.admin_catalog_match_events (
  id             bigint generated always as identity primary key,
  match_id       bigint references public.admin_catalog_matches(id) on delete set null,
  event_type     text not null,
  actor_user_id  uuid,
  details_jsonb  jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);

create index if not exists admin_catalog_match_events_match_id_idx
  on public.admin_catalog_match_events (match_id);

create index if not exists admin_catalog_match_events_event_type_created_idx
  on public.admin_catalog_match_events (event_type, created_at desc);

alter table public.admin_catalog_match_events
  drop constraint if exists admin_catalog_match_events_event_type_check;
alter table public.admin_catalog_match_events
  add constraint admin_catalog_match_events_event_type_check
  check (event_type in (
    'seed_run', 'scan_run', 'import_run', 'search_started', 'search_succeeded',
    'duplicate_found', 'no_match', 'approved', 'rejected', 'skipped',
    'manual_pick', 'imported', 'error', 'reset'
  ));


-- ----------------------------------------------------------------------------
-- 3. RLS - admins only, no public access
-- ----------------------------------------------------------------------------
-- public.is_admin() is created by 2026-10-19_song_numbers_admin_cleanup.sql.
-- Service-role CLI scripts bypass RLS by design and must stay server-side.

alter table public.admin_catalog_matches enable row level security;
alter table public.admin_catalog_match_events enable row level security;

revoke all on public.admin_catalog_matches from anon;
revoke all on public.admin_catalog_match_events from anon;
grant select, insert, update, delete on public.admin_catalog_matches to authenticated;
grant select, insert on public.admin_catalog_match_events to authenticated;
revoke update, delete on public.admin_catalog_match_events from authenticated;

drop policy if exists "admin_catalog_matches_admin_select" on public.admin_catalog_matches;
create policy "admin_catalog_matches_admin_select"
  on public.admin_catalog_matches for select to authenticated
  using (public.is_admin());

drop policy if exists "admin_catalog_matches_admin_insert" on public.admin_catalog_matches;
create policy "admin_catalog_matches_admin_insert"
  on public.admin_catalog_matches for insert to authenticated
  with check (public.is_admin());

drop policy if exists "admin_catalog_matches_admin_update" on public.admin_catalog_matches;
create policy "admin_catalog_matches_admin_update"
  on public.admin_catalog_matches for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admin_catalog_matches_admin_delete" on public.admin_catalog_matches;
create policy "admin_catalog_matches_admin_delete"
  on public.admin_catalog_matches for delete to authenticated
  using (public.is_admin());

drop policy if exists "admin_catalog_match_events_admin_select" on public.admin_catalog_match_events;
create policy "admin_catalog_match_events_admin_select"
  on public.admin_catalog_match_events for select to authenticated
  using (public.is_admin());

drop policy if exists "admin_catalog_match_events_admin_insert" on public.admin_catalog_match_events;
create policy "admin_catalog_match_events_admin_insert"
  on public.admin_catalog_match_events for insert to authenticated
  with check (public.is_admin());


-- ----------------------------------------------------------------------------
-- VERIFY (run these after the migration and check the output)
-- ----------------------------------------------------------------------------
-- select count(*) from public.admin_catalog_matches;              -- 0 on a fresh DB
-- select status, count(*) from public.admin_catalog_matches group by status;
-- select count(*) from public.admin_catalog_match_events;         -- 0 on a fresh DB
-- select tablename, policyname, cmd from pg_policies
--  where schemaname = 'public' and tablename like 'admin_catalog_%'
--  order by tablename, policyname;   -- 6 policies, all for authenticated
--
-- RLS check (signed out / non-admin) must return 0 rows:
--   select * from public.admin_catalog_matches;
--   select * from public.admin_catalog_match_events;
