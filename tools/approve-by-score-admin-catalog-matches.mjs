#!/usr/bin/env node
/**
 * Bulk-approve staging rows whose match score (match_confidence) reaches
 * 0.9000 — the bulk equivalent of review-admin-catalog-matches.mjs --approve-ids.
 *
 *   node tools/approve-by-score-admin-catalog-matches.mjs                 # preview score >= 0.9000
 *   node tools/approve-by-score-admin-catalog-matches.mjs --exact         # preview score == 0.9000
 *   node tools/approve-by-score-admin-catalog-matches.mjs --commit --yes  # approve score >= 0.9000
 *   node tools/approve-by-score-admin-catalog-matches.mjs --exact --commit --yes
 *   node tools/approve-by-score-admin-catalog-matches.mjs --ids 30,31 --commit --yes
 *   node tools/approve-by-score-admin-catalog-matches.mjs --score 0.95 --commit --yes
 *
 * Safety rules (same as the review/import tools):
 *   - dry run by default; --commit is required for any write
 *   - only 'needs_review'/'matched' rows with a valid youtube_video_id qualify
 *   - an existing songbook row (by search_query or video_id) is marked
 *     'duplicate_songbook' instead of approved, exactly as manual approval does
 *   - approval only sets status='approved'; nothing is imported to the
 *     songbook here — that remains import-admin-catalog-matches.mjs --commit
 *   - every approval/duplicate is recorded in admin_catalog_match_events
 *     (only event types allowed by the DB check constraint are used)
 */

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { enabled, getConfig, getSupabaseConfig, iso, parseArgs, sanitizeText } from './lib/admin-catalog-config.mjs';
import { SupabaseRest, logEvent, parseIdList } from './lib/admin-catalog-db.mjs';
import { isValidVideoId } from './lib/admin-catalog-normalize.mjs';

const { options } = parseArgs();

if (options.help) {
  console.log(`Usage: node tools/approve-by-score-admin-catalog-matches.mjs [options]

Approves staging rows in 'needs_review'/'matched' whose match score
(match_confidence) is at least 0.9000. Nothing is imported.

Options:
  --score <n>            threshold score 0..1 (aliases: --min-score, --threshold; default 0.9000)
  --exact                approve only scores exactly equal to the threshold (e.g. 0.9000)
  --ids <ids>            restrict to these staging row ids (comma-separated)
  --limit <n>            max rows considered without --ids (default 100)
  --commit               actually write (default: preview only)
  --yes                  skip the interactive confirmation prompt
  --help                 show this help`);
  process.exit(0);
}

const DEFAULT_SCORE = 0.9; // 0.9000 as shown by review --list (score=0.9000)

const scoreOption = options.score ?? options.minScore ?? options.threshold;
const threshold = scoreOption === undefined ? DEFAULT_SCORE : Number(scoreOption);
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
  console.error(`Score threshold must be a number between 0 and 1 (got: ${scoreOption}).`);
  process.exit(1);
}

const exact = enabled(options.exact);
const commit = enabled(options.commit);
const yes = enabled(options.yes);
const limit = options.limit ? Math.max(1, Math.floor(Number(options.limit) || 100)) : 100;
const ids = parseIdList(options.ids);

const config = getConfig();
const actor = config.actorUserId;

function short(text, max = 60) {
  return sanitizeText(text ?? '', max);
}

function scoreOf(row) {
  const score = Number(row.match_confidence);
  return Number.isFinite(score) ? score : null;
}

/** Compare at 4 decimal places, matching the numeric(5,4) column / score display. */
function qualifies(row) {
  const score = scoreOf(row);
  if (score === null) return false;
  if (exact) return score.toFixed(4) === threshold.toFixed(4);
  return Math.round(score * 10000) >= Math.round(threshold * 10000);
}

async function findSongbookDuplicate(db, column, value) {
  const { rows } = await db.select('karaoke_search_cache', {
    columns: 'id,video_id',
    filters: { [column]: `eq.${value}` },
    limit: 1
  });
  return rows[0] ?? null;
}

async function confirm(count) {
  if (yes) return true;
  if (!input.isTTY) {
    throw new Error('Non-interactive shell: pass --yes together with --commit to confirm the approvals.');
  }
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question(`Approve ${count} row(s) with score ${exact ? '==' : '>='} ${threshold.toFixed(4)}? Type yes: `);
    return /^yes$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const db = new SupabaseRest(getSupabaseConfig());
  const columns = 'id,status,catalog_title,catalog_artist,search_query,match_confidence,youtube_video_id,youtube_video_title';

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
      filters: { match_confidence: `${exact ? 'eq' : 'gte'}.${threshold}` },
      or: '(status.eq.needs_review,status.eq.matched)',
      order: 'id.asc',
      limit
    });
    rows = found.rows;
  }

  // Re-check locally: never trust the query filter alone (e.g. --ids path).
  const eligible = [];
  for (const row of rows) {
    if (!['needs_review', 'matched'].includes(row.status)) {
      console.warn(`  ! #${row.id} status ${row.status} is not reviewable; skipped.`);
      continue;
    }
    if (!qualifies(row)) {
      console.warn(`  ! #${row.id} score=${scoreOf(row)?.toFixed(4) ?? '-'} does not ${exact ? 'equal' : 'reach'} ${threshold.toFixed(4)}; skipped.`);
      continue;
    }
    eligible.push(row);
  }

  console.log(`--- approval plan (score ${exact ? '==' : '>='} ${threshold.toFixed(4)}) ---`);
  const plan = [];
  const stats = { eligible: eligible.length, approved: 0, duplicates: 0, invalid: 0 };
  for (const row of eligible) {
    const label = `#${row.id} [${row.status}] ${short(row.catalog_title, 40)} / ${short(row.catalog_artist, 30)} score=${scoreOf(row).toFixed(4)} video=${row.youtube_video_id ?? '-'}`;
    if (!isValidVideoId(row.youtube_video_id)) {
      console.warn(`  ! ${label} has no valid selected video; skipped.`);
      stats.invalid += 1;
      continue;
    }
    const duplicateByQuery = await findSongbookDuplicate(db, 'search_query', row.search_query);
    const duplicateByVideo = duplicateByQuery ? null : await findSongbookDuplicate(db, 'video_id', row.youtube_video_id);
    const duplicate = duplicateByQuery ?? duplicateByVideo;
    if (duplicate) {
      console.log(`#${row.id} DUPLICATE of songbook #${duplicate.id} (no approval)`);
      plan.push({ row, duplicate, by: duplicateByQuery ? 'search_query' : 'video_id' });
      stats.duplicates += 1;
      continue;
    }
    console.log(label);
    plan.push({ row });
  }
  console.log(`Eligible: ${stats.eligible}, approve: ${plan.length - stats.duplicates}, duplicates: ${stats.duplicates}, invalid: ${stats.invalid}`);

  if (!commit) {
    console.log('DRY RUN - no writes were made. Re-run with --commit to approve.');
    return;
  }
  if (!plan.length) {
    console.log('Nothing to approve.');
    return;
  }
  if (!await confirm(plan.length - stats.duplicates)) {
    console.log('Approval cancelled.');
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
        actorUserId: actor,
        details: { phase: 'approve_by_score', by: item.by, songbook_id: item.duplicate.id, score: scoreOf(row), threshold }
      });
      continue;
    }

    await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
      status: 'approved',
      reviewed_at: now,
      reviewed_by: actor,
      approved_at: now,
      error_text: null
    });
    await logEvent(db, {
      eventType: 'approved',
      matchId: row.id,
      actorUserId: actor,
      details: { fromStatus: row.status, score: scoreOf(row), threshold, exact, source: 'approve_by_score' }
    });
    stats.approved += 1;
  }

  console.log('--- approval summary ---');
  console.log(`Approved:   ${stats.approved}`);
  console.log(`Duplicates: ${stats.duplicates}`);
  console.log(`Invalid:    ${stats.invalid}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
