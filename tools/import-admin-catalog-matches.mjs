#!/usr/bin/env node
/**
 * Promote APPROVED staging rows into the official karaoke_search_cache.
 *
 *   node tools/import-admin-catalog-matches.mjs --all-approved           # preview
 *   node tools/import-admin-catalog-matches.mjs --ids 12,13 --commit --yes
 *   node tools/import-admin-catalog-matches.mjs --all-approved --commit --yes
 *
 * Safety rules:
 *   - dry run by default; --commit is required for any write
 *   - only rows with status='approved' are considered
 *   - duplicate checks run again immediately before each insert
 *   - every import is recorded in admin_catalog_match_events
 *   - a unique violation from a concurrent insert is treated as a duplicate
 */

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { enabled, getConfig, getSupabaseConfig, iso, parseArgs, sanitizeText } from './lib/admin-catalog-config.mjs';
import { SupabaseRest, logEvent, parseIdList } from './lib/admin-catalog-db.mjs';
import { buildVideoTitle, isValidVideoId } from './lib/admin-catalog-normalize.mjs';

const { options } = parseArgs();

if (options.help) {
  console.log(`Usage: node tools/import-admin-catalog-matches.mjs <selection> [--commit] [--yes] [--limit n]

Selection (required):
  --ids <ids>          comma-separated staging row ids
  --all-approved       import every approved row
Options:
  --limit <n>          max rows for --all-approved (default 100)
  --commit             actually write (default: preview only)
  --yes                skip the interactive confirmation prompt
  --help               show this help`);
  process.exit(0);
}

const commit = enabled(options.commit);
const yes = enabled(options.yes);
const limit = options.limit ? Math.max(1, Math.floor(Number(options.limit) || 100)) : 100;
const ids = parseIdList(options.ids);
const allApproved = enabled(options.allApproved) || enabled(options.all);

/** Same retry ladder as admin-songs.html for databases missing origin/source. */
async function insertSongbookRow(db, payload) {
  const omit = (row, keys) => {
    const copy = { ...row };
    for (const key of keys) delete copy[key];
    return copy;
  };
  const attempts = [
    payload,
    omit(payload, ['origin']),
    omit(payload, ['source']),
    omit(payload, ['source', 'origin'])
  ];
  let lastError;
  for (const candidate of attempts) {
    try {
      return (await db.insert('karaoke_search_cache', candidate))[0];
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      if (!/42703|PGRST204|does not exist|schema cache/i.test(message)) throw error;
    }
  }
  throw lastError;
}

async function findDuplicate(db, searchQuery, videoId) {
  const { rows } = await db.select('karaoke_search_cache', {
    columns: 'id,video_id,search_query',
    or: `(video_id.eq.${videoId},search_query.eq.${searchQuery})`,
    limit: 1
  });
  return rows[0] ?? null;
}

async function confirm(rows) {
  if (yes) return true;
  if (!input.isTTY) {
    throw new Error('Non-interactive shell: pass --yes together with --commit to confirm the import.');
  }
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question(`Import ${rows.length} approved row(s) into karaoke_search_cache? Type yes: `);
    return /^yes$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const config = getConfig();
  const db = new SupabaseRest(getSupabaseConfig());

  if (!ids.length && !allApproved) {
    console.log('Choose --ids or --all-approved. Run with --help for usage.');
    return;
  }

  const columns = 'id,catalog_title,catalog_artist,search_query,youtube_video_id,status,reviewed_by';
  let rows;
  if (ids.length) {
    rows = [];
    for (const id of ids) {
      const found = await db.select('admin_catalog_matches', { columns, filters: { id: `eq.${id}` }, limit: 1 });
      if (!found.rows.length) console.warn(`  ! #${id} not found`);
      else rows.push(found.rows[0]);
    }
  } else {
    const found = await db.select('admin_catalog_matches', {
      columns,
      filters: { status: 'eq.approved' },
      order: 'id.asc',
      limit
    });
    rows = found.rows;
  }

  const approved = rows.filter((row) => row.status === 'approved');
  for (const row of rows) {
    if (row.status !== 'approved') console.warn(`  ! #${row.id} is '${row.status}', not approved; skipped.`);
  }

  if (!approved.length) {
    console.log('No approved rows to import.');
    return;
  }

  const plan = [];
  const stats = { imported: 0, duplicates: 0, invalid: 0, failed: 0 };
  for (const row of approved) {
    if (!isValidVideoId(row.youtube_video_id)) {
      console.warn(`  ! #${row.id} has an invalid youtube_video_id; skipped.`);
      stats.invalid += 1;
      continue;
    }
    const duplicate = await findDuplicate(db, row.search_query, row.youtube_video_id);
    if (duplicate) {
      plan.push({ row, duplicate });
      stats.duplicates += 1;
      continue;
    }
    plan.push({
      row,
      payload: {
        search_query: row.search_query,
        video_id: row.youtube_video_id,
        video_title: buildVideoTitle(row.catalog_title, row.catalog_artist),
        is_verified: true,
        source: 'admin',
        origin: 'admin',
        created_at: iso(Date.now())
      }
    });
  }

  console.log('--- import plan ---');
  for (const item of plan) {
    if (item.duplicate) console.log(`#${item.row.id} DUPLICATE of songbook #${item.duplicate.id} (no insert)`);
    else console.log(`#${item.row.id} -> ${item.payload.video_title} [${item.payload.video_id}]`);
  }
  console.log(`Insert: ${plan.length - stats.duplicates - stats.invalid}, duplicates: ${stats.duplicates}, invalid: ${stats.invalid}`);

  if (!commit) {
    console.log('DRY RUN - no writes were made. Re-run with --commit to import.');
    return;
  }
  if (!await confirm(approved)) {
    console.log('Import cancelled.');
    return;
  }

  const now = iso(Date.now());
  for (const item of plan) {
    const { row } = item;
    if (item.duplicate) {
      await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
        status: 'duplicate_songbook',
        existing_songbook_id: item.duplicate.id,
        existing_video_id: item.duplicate.video_id ?? row.youtube_video_id
      });
      await logEvent(db, {
        eventType: 'duplicate_found',
        matchId: row.id,
        actorUserId: config.actorUserId,
        details: { phase: 'import', songbook_id: item.duplicate.id }
      });
      continue;
    }

    try {
      const songbookRow = await insertSongbookRow(db, item.payload);
      if (!songbookRow?.id) throw new Error('Insert returned no row id.');
      await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
        status: 'imported',
        songbook_row_id: songbookRow.id,
        imported_at: now,
        reviewed_at: row.reviewed_by ? undefined : now,
        reviewed_by: row.reviewed_by ?? config.actorUserId
      });
      await logEvent(db, {
        eventType: 'imported',
        matchId: row.id,
        actorUserId: config.actorUserId,
        details: { songbook_id: songbookRow.id, song_number: songbookRow.song_number ?? null }
      });
      stats.imported += 1;
    } catch (error) {
      const message = sanitizeText(error?.message ?? error);
      if (/23505|duplicate key|unique constraint/i.test(message)) {
        // A concurrent insert won the race: link to the existing row.
        const duplicate = await findDuplicate(db, row.search_query, row.youtube_video_id);
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          status: 'duplicate_songbook',
          existing_songbook_id: duplicate?.id ?? null,
          existing_video_id: duplicate?.video_id ?? row.youtube_video_id,
          error_text: null
        });
        stats.duplicates += 1;
        console.warn(`  ! #${row.id} lost an insert race; marked duplicate.`);
      } else {
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          status: 'error',
          error_text: message,
          next_retry_at: now
        });
        await logEvent(db, {
          eventType: 'error',
          matchId: row.id,
          actorUserId: config.actorUserId,
          details: { phase: 'import', message }
        });
        stats.failed += 1;
        console.warn(`  ! #${row.id} import failed: ${message}`);
      }
    }
  }

  await logEvent(db, {
    eventType: 'import_run',
    actorUserId: config.actorUserId,
    details: {
      selected: rows.length,
      ...stats,
      commit: true
    }
  });

  console.log('--- import summary ---');
  console.log(`Imported:   ${stats.imported}`);
  console.log(`Duplicates: ${stats.duplicates}`);
  console.log(`Invalid:    ${stats.invalid}`);
  console.log(`Failed:     ${stats.failed}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
