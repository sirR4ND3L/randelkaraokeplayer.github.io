#!/usr/bin/env node
/**
 * Seed the admin catalog into the staging table.
 *
 *   node tools/seed-admin-catalog-matches.mjs [options]
 *
 * Options:
 *   --from storage|local   catalog source (default: private Supabase Storage)
 *   --file <path>          local catalog JSON when --from local
 *   --dry-run              preview only, no database writes
 *   --force-reseed         overwrite completed staging rows with fresh state
 *   --limit <n>            process only the first n unique songs
 *   --help                 show this help
 *
 * Reads the catalog, normalizes with the same rules as admin-songs.html,
 * upserts by catalog_key (idempotent) and marks rows already present in the
 * official songbook as duplicate_songbook. Never inserts into the songbook.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  REPO_ROOT,
  enabled,
  getConfig,
  getSupabaseConfig,
  parseArgs
} from './lib/admin-catalog-config.mjs';
import { SupabaseRest, chunks, logEvent } from './lib/admin-catalog-db.mjs';
import {
  cleanSongArtist,
  cleanSongTitle,
  buildSearchQuery,
  catalogKey
} from './lib/admin-catalog-normalize.mjs';

const { options } = parseArgs();

if (options.help) {
  console.log('Usage: node tools/seed-admin-catalog-matches.mjs [--from storage|local] [--file path] [--dry-run] [--force-reseed] [--limit n]');
  process.exit(0);
}

const dryRun = enabled(options.dryRun) || enabled(options.dry);
const forceReseed = enabled(options.forceReseed);
const limit = options.limit ? Math.max(0, Number(options.limit) || 0) : 0;
const from = String(options.from || 'storage').toLowerCase();

async function readCatalog(db, config) {
  if (from === 'local') {
    const file = resolve(REPO_ROOT, String(options.file || config.catalogFile));
    return { text: readFileSync(file, 'utf8'), source: file };
  }
  if (from !== 'storage') throw new Error(`Unknown --from value: ${from}`);
  return {
    text: await db.download(config.bucket, config.object),
    source: `${config.bucket}/${config.object}`
  };
}

function normalizeCatalog(text) {
  const payload = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!payload || !Array.isArray(payload.songs)) {
    throw new Error('Catalog JSON must be an object with a "songs" array.');
  }

  const seen = new Set();
  const rows = [];
  let invalid = 0;
  let duplicatesInCatalog = 0;

  for (const entry of payload.songs) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string' || !entry[0].trim()) {
      invalid += 1;
      continue;
    }
    const title = cleanSongTitle(entry[0]) || entry[0].trim();
    const artist = cleanSongArtist(entry[1]) || 'Unknown';
    const key = catalogKey(title, artist);
    if (seen.has(key)) {
      duplicatesInCatalog += 1;
      continue;
    }
    seen.add(key);
    rows.push({
      catalog_title: title,
      catalog_artist: artist,
      catalog_key: key,
      search_query: buildSearchQuery(title),
      status: 'pending',
      existing_songbook_id: null,
      existing_video_id: null
    });
    if (limit && rows.length >= limit) break;
  }

  return {
    rows,
    version: payload.version ?? null,
    declaredCount: payload.count ?? null,
    invalid,
    duplicatesInCatalog
  };
}

async function main() {
  const config = getConfig();
  const db = new SupabaseRest(getSupabaseConfig());
  const { text, source } = await readCatalog(db, config);
  const catalog = normalizeCatalog(text);

  const existingRows = await db.selectAll('admin_catalog_matches', {
    columns: 'catalog_key,status,catalog_title,catalog_artist,search_query',
    pageSize: config.pageSize
  });
  const existing = new Map(existingRows.map((row) => [row.catalog_key, row]));

  // One bulk read of the official songbook: no YouTube quota, and no
  // per-song request to Supabase for 48k catalog entries.
  const songbook = await db.selectAll('karaoke_search_cache', {
    columns: 'id,search_query,video_id',
    pageSize: config.pageSize
  });
  const songbookByQuery = new Map();
  for (const row of songbook) {
    if (row.search_query && !songbookByQuery.has(row.search_query)) {
      songbookByQuery.set(row.search_query, row);
    }
  }

  const toWrite = [];
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let duplicateInSongbook = 0;

  for (const row of catalog.rows) {
    const present = existing.get(row.catalog_key);
    const duplicate = songbookByQuery.get(row.search_query) ?? null;
    if (duplicate) duplicateInSongbook += 1;

    // A completed or human-decided row must never be rewritten by a routine
    // re-seed - otherwise an imported row would be flipped back to
    // duplicate_songbook simply because its own song now exists in the book.
    // Only pending/error rows (and new rows) get duplicate status applied.
    if (
      present &&
      !forceReseed &&
      present.status !== 'pending' &&
      present.status !== 'error'
    ) {
      unchanged += 1;
      continue;
    }

    if (duplicate) {
      row.status = 'duplicate_songbook';
      row.existing_songbook_id = duplicate.id;
      row.existing_video_id = duplicate.video_id ?? null;
      row.error_text = null;
      row.next_retry_at = null;
    }

    if (!present) {
      toWrite.push(row);
      inserted += 1;
      continue;
    }

    const metadataChanged =
      present.catalog_title !== row.catalog_title ||
      present.catalog_artist !== row.catalog_artist ||
      present.search_query !== row.search_query;

    if (!forceReseed && !metadataChanged && !duplicate) {
      unchanged += 1;
      continue;
    }

    if (forceReseed) {
      // Full reset requested: clear every search/review/import artifact.
      Object.assign(row, {
        match_confidence: null,
        youtube_video_id: null,
        youtube_video_title: null,
        youtube_channel_title: null,
        youtube_thumbnail_url: null,
        candidate_json: null,
        songbook_row_id: null,
        attempt_count: 0,
        last_attempt_at: null,
        next_retry_at: null,
        last_http_status: null,
        error_text: null,
        searched_at: null,
        reviewed_at: null,
        reviewed_by: null,
        approved_at: null,
        imported_at: null
      });
    }

    // Do not send the identity PK: the upsert conflicts on catalog_key.
    toWrite.push(row);
    updated += 1;
  }

  if (!dryRun) {
    for (const group of chunks(toWrite, config.upsertChunk)) {
      await db.upsert('admin_catalog_matches', group, { onConflict: 'catalog_key' });
    }
    await logEvent(db, {
      eventType: 'seed_run',
      actorUserId: config.actorUserId,
      details: {
        source,
        version: catalog.version,
        declaredCount: catalog.declaredCount,
        read: catalog.rows.length,
        invalid: catalog.invalid,
        duplicatesInCatalog: catalog.duplicatesInCatalog,
        inserted,
        updated,
        unchanged,
        duplicateInSongbook,
        forceReseed
      }
    });
  }

  console.log(`Catalog source:        ${source}`);
  console.log(`Version / count:       ${catalog.version ?? '-'} / ${catalog.declaredCount ?? '-'}`);
  console.log(`Valid unique songs:    ${catalog.rows.length}`);
  console.log(`Invalid entries:       ${catalog.invalid}`);
  console.log(`Duplicate in catalog:  ${catalog.duplicatesInCatalog}`);
  console.log(`Already in songbook:   ${duplicateInSongbook}`);
  console.log(`Staging inserted:      ${inserted}`);
  console.log(`Staging updated:       ${updated}`);
  console.log(`Staging unchanged:     ${unchanged}`);
  if (dryRun) console.log('DRY RUN - no database writes were made.');
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
