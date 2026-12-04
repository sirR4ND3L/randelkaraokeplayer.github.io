#!/usr/bin/env node
/**
 * Human-in-the-loop review CLI for admin_catalog_matches.
 *
 *   node tools/review-admin-catalog-matches.mjs --report
 *   node tools/review-admin-catalog-matches.mjs --list [--status needs_review] [--limit 25]
 *   node tools/review-admin-catalog-matches.mjs --approve-ids 12,13
 *   node tools/review-admin-catalog-matches.mjs --reject-ids 12
 *   node tools/review-admin-catalog-matches.mjs --skip-ids 12
 *   node tools/review-admin-catalog-matches.mjs --reset-ids 12
 *   node tools/review-admin-catalog-matches.mjs --pick 12 --video-id dQw4w9WgXcQ --video-title "Title - Artist"
 *
 * The MVP has no browser review page, so this CLI is the approval gate.
 * Setting CATALOG_ACTOR_USER_ID (an auth.users UUID) records who acted.
 */

import { getConfig, getSupabaseConfig, iso, parseArgs, sanitizeText } from './lib/admin-catalog-config.mjs';
import { SupabaseRest, logEvent, parseIdList } from './lib/admin-catalog-db.mjs';
import { isValidVideoId } from './lib/admin-catalog-normalize.mjs';

const { options } = parseArgs();

if (options.help) {
  console.log(`Usage: node tools/review-admin-catalog-matches.mjs <action> [options]

Actions:
  --report                 counts by status + last scan summary
  --list                   list rows (--status, --limit)
  --approve-ids <ids>      approve matched rows for import
  --reject-ids <ids>       mark rows skipped (rejected)
  --skip-ids <ids>         mark rows skipped
  --reset-ids <ids>        return error/no_match rows to pending
  --pick <id>              manually select a YouTube video
Options:
  --video-id <id>          required with --pick (11-char YouTube id)
  --video-title <text>     optional title for --pick
  --status <status>        filter for --list
  --limit <n>              row limit for --list (default 25)`);
  process.exit(0);
}

const config = getConfig();
const actor = config.actorUserId;

function short(text, max = 60) {
  return sanitizeText(text ?? '', max);
}

async function getRows(db, ids, columns = 'id,status,search_query,youtube_video_id,candidate_json') {
  const rows = [];
  for (const id of ids) {
    const found = await db.select('admin_catalog_matches', {
      columns,
      filters: { id: `eq.${id}` },
      limit: 1
    });
    if (!found.rows.length) console.warn(`  ! #${id} not found`);
    else rows.push(found.rows[0]);
  }
  return rows;
}

async function findSongbookDuplicate(db, column, value) {
  const { rows } = await db.select('karaoke_search_cache', {
    columns: 'id,video_id',
    filters: { [column]: `eq.${value}` },
    limit: 1
  });
  return rows[0] ?? null;
}

async function main() {
  const db = new SupabaseRest(getSupabaseConfig());

  if (options.report !== undefined) {
    const rows = await db.selectAll('admin_catalog_matches', { columns: 'status' });
    const counts = {};
    for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
    console.log(`Total staging rows: ${rows.length}`);
    for (const status of Object.keys(counts).sort()) console.log(`  ${status.padEnd(20)} ${counts[status]}`);

    const lastScan = await db.select('admin_catalog_match_events', {
      columns: 'created_at,details_jsonb',
      filters: { event_type: 'eq.scan_run' },
      order: 'created_at.desc',
      limit: 1
    });
    if (lastScan.rows.length) {
      console.log(`Last scan (${lastScan.rows[0].created_at}):`);
      console.log(`  ${JSON.stringify(lastScan.rows[0].details_jsonb)}`);
    }
    return;
  }

  if (options.list !== undefined) {
    const limit = options.limit ? Math.max(1, Math.floor(Number(options.limit) || 25)) : 25;
    const filters = options.status ? { status: `eq.${options.status}` } : {};
    const { rows } = await db.select('admin_catalog_matches', {
      columns: 'id,status,catalog_title,catalog_artist,match_confidence,youtube_video_id,error_text',
      filters,
      order: 'id.asc',
      limit
    });
    for (const row of rows) {
      const score = row.match_confidence == null ? '-' : Number(row.match_confidence).toFixed(4);
      console.log(
        `#${row.id} [${row.status}] ${short(row.catalog_title, 40)} / ${short(row.catalog_artist, 30)} ` +
        `score=${score} video=${row.youtube_video_id ?? '-'}${row.error_text ? ` err=${short(row.error_text, 50)}` : ''}`
      );
    }
    console.log(`Showing ${rows.length} row(s).`);
    return;
  }

  const pickId = Number(options.pick);
  if (Number.isSafeInteger(pickId) && pickId > 0) {
    const videoId = String(options.videoId || '');
    if (!isValidVideoId(videoId)) throw new Error('--pick requires a valid 11-character --video-id.');
    const [row] = await getRows(db, [pickId], 'id,status,search_query');
    if (!row) return;
    if (row.status === 'imported') throw new Error(`#${pickId} is already imported.`);

    const duplicate = await findSongbookDuplicate(db, 'video_id', videoId);
    if (duplicate) {
      await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
        status: 'duplicate_songbook',
        existing_songbook_id: duplicate.id,
        existing_video_id: videoId
      });
      console.log(`#${row.id} already in the songbook (#${duplicate.id}); marked duplicate_songbook.`);
      return;
    }

    const now = iso(Date.now());
    await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
      status: 'approved',
      youtube_video_id: videoId,
      youtube_video_title: String(options.videoTitle || '(manually selected)').slice(0, 300),
      youtube_channel_title: null,
      youtube_thumbnail_url: null,
      candidate_json: [{ id: videoId, title: String(options.videoTitle || '(manually selected)').slice(0, 300), manual: true, score: 1 }],
      match_confidence: 1,
      searched_at: row.status === 'pending' ? null : now,
      reviewed_at: now,
      reviewed_by: actor,
      approved_at: now,
      error_text: null,
      next_retry_at: null
    });
    await logEvent(db, {
      eventType: 'manual_pick',
      matchId: row.id,
      actorUserId: actor,
      details: { videoId }
    });
    console.log(`#${row.id} manually picked ${videoId} and approved.`);
    return;
  }

  const actions = [
    { flag: 'approveIds', eventType: 'approved', status: 'approved' },
    { flag: 'rejectIds', eventType: 'rejected', status: 'skipped' },
    { flag: 'skipIds', eventType: 'skipped', status: 'skipped' },
    { flag: 'resetIds', eventType: 'reset', status: 'pending' }
  ];

  for (const action of actions) {
    if (options[action.flag] === undefined) continue;
    const ids = parseIdList(options[action.flag]);
    if (!ids.length) throw new Error(`No valid ids given to --${action.flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}.`);
    const rows = await getRows(db, ids);
    const now = iso(Date.now());
    let done = 0;

    for (const row of rows) {
      if (row.status === 'imported') {
        console.warn(`  ! #${row.id} already imported; left untouched.`);
        continue;
      }

      if (action.status === 'approved') {
        if (!['needs_review', 'matched'].includes(row.status)) {
          console.warn(`  ! #${row.id} status ${row.status} is not reviewable; skipped.`);
          continue;
        }
        if (!isValidVideoId(row.youtube_video_id)) {
          console.warn(`  ! #${row.id} has no valid selected video; skipped.`);
          continue;
        }
        const duplicateByQuery = await findSongbookDuplicate(db, 'search_query', row.search_query);
        const duplicateByVideo = await findSongbookDuplicate(db, 'video_id', row.youtube_video_id);
        const duplicate = duplicateByQuery ?? duplicateByVideo;
        if (duplicate) {
          await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
            status: 'duplicate_songbook',
            existing_songbook_id: duplicate.id,
            existing_video_id: duplicate.video_id ?? row.youtube_video_id
          });
          console.warn(`  ! #${row.id} is already in the songbook (#${duplicate.id}); marked duplicate.`);
          continue;
        }
      }

      if (action.status === 'pending') {
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          status: 'pending',
          match_confidence: null,
          youtube_video_id: null,
          youtube_video_title: null,
          youtube_channel_title: null,
          youtube_thumbnail_url: null,
          candidate_json: null,
          existing_songbook_id: null,
          existing_video_id: null,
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
      } else {
        const patch = {
          status: action.status,
          reviewed_at: now,
          reviewed_by: actor,
          error_text: null
        };
        if (action.status === 'approved') patch.approved_at = now;
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, patch);
      }

      await logEvent(db, {
        eventType: action.eventType,
        matchId: row.id,
        actorUserId: actor,
        details: { fromStatus: row.status }
      });
      done += 1;
    }
    console.log(`${action.status}: ${done} of ${rows.length} row(s) updated.`);
    return;
  }

  console.log('No action given. Run with --help for usage.');
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
