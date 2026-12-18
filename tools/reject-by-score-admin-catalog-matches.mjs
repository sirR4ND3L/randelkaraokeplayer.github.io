#!/usr/bin/env node
/**
 * Bulk-reject staging rows whose match score (match_confidence) is below the
 * auto-reject floor — the bulk equivalent of review-admin-catalog-matches.mjs
 * --reject-ids. Default floor is 0.7000, so the triage policy is:
 *
 *   score >= 0.9000   -> approve-by-score-admin-catalog-matches.mjs
 *   0.7000 .. 0.8999  -> stays 'needs_review' for a human
 *   score <  0.7000   -> rejected here (status 'skipped')
 *
 *   node tools/reject-by-score-admin-catalog-matches.mjs                  # preview score < 0.7000
 *   node tools/reject-by-score-admin-catalog-matches.mjs --commit --yes   # reject score < 0.7000
 *   node tools/reject-by-score-admin-catalog-matches.mjs --score 0.9     # stricter floor
 *   node tools/reject-by-score-admin-catalog-matches.mjs --inclusive      # score <= floor
 *   node tools/reject-by-score-admin-catalog-matches.mjs --ids 30,31 --commit --yes
 *
 * Safety rules:
 *   - dry run by default; --commit is required for any write
 *   - only 'needs_review'/'matched' rows with a numeric score qualify
 *   - rejected rows become 'skipped', exactly like manual rejection; the scan
 *     never rescans them, and review --reset-ids can always undo it
 *   - every rejection is recorded in admin_catalog_match_events
 *     (event type 'rejected', allowed by the DB check constraint)
 */

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { enabled, getConfig, getSupabaseConfig, iso, parseArgs, sanitizeText } from './lib/admin-catalog-config.mjs';
import { SupabaseRest, logEvent, parseIdList } from './lib/admin-catalog-db.mjs';

const { options } = parseArgs();

if (options.help) {
  console.log(`Usage: node tools/reject-by-score-admin-catalog-matches.mjs [options]

Rejects staging rows in 'needs_review'/'matched' whose match score
(match_confidence) is below the floor (default 0.7000). Nothing is imported.

Options:
  --score <n>            reject scores below n, 0..1 (aliases: --below, --threshold,
                         --min-score; default: CATALOG_AUTO_REJECT_BELOW or 0.7000)
  --inclusive            reject scores equal to the floor too (<= instead of <)
  --ids <ids>            restrict to these staging row ids (comma-separated)
  --limit <n>            max rows per run (default 1000)
  --commit               actually write (default: preview only)
  --yes                  skip the interactive confirmation prompt
  --help                 show this help`);
  process.exit(0);
}

const config = getConfig();
const actor = config.actorUserId;
const DEFAULT_SCORE = config.autoRejectBelow; // 0.7000 unless CATALOG_AUTO_REJECT_BELOW is set

const scoreOption = options.score ?? options.below ?? options.threshold ?? options.minScore;
const threshold = scoreOption === undefined ? DEFAULT_SCORE : Number(scoreOption);
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
  console.error(`Score threshold must be a number between 0 and 1 (got: ${scoreOption}).`);
  process.exit(1);
}

const inclusive = enabled(options.inclusive);
const commit = enabled(options.commit);
const yes = enabled(options.yes);
const limit = options.limit ? Math.max(1, Math.floor(Number(options.limit) || 1000)) : 1000;
const ids = parseIdList(options.ids);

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
  const a = Math.round(score * 10000);
  const b = Math.round(threshold * 10000);
  return inclusive ? a <= b : a < b;
}

async function confirm(count) {
  if (yes) return true;
  if (!input.isTTY) {
    throw new Error('Non-interactive shell: pass --yes together with --commit to confirm the rejections.');
  }
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question(
      `Reject ${count} row(s) with score ${inclusive ? '<=' : '<'} ${threshold.toFixed(4)}? Type yes: `
    );
    return /^yes$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const db = new SupabaseRest(getSupabaseConfig());
  const columns = 'id,status,catalog_title,catalog_artist,search_query,match_confidence,youtube_video_id';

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
      filters: { match_confidence: `${inclusive ? 'lte' : 'lt'}.${threshold}` },
      or: '(status.eq.needs_review,status.eq.matched)',
      order: 'id.asc',
      limit
    });
    rows = found.rows;
    if (rows.length >= limit) {
      console.warn(`  ! limit reached (${limit}); more low-score rows may remain. Re-run or raise --limit.`);
    }
  }

  // Re-check locally: never trust the query filter alone (e.g. --ids path).
  const eligible = [];
  for (const row of rows) {
    if (!['needs_review', 'matched'].includes(row.status)) {
      console.warn(`  ! #${row.id} status ${row.status} is not reviewable; skipped.`);
      continue;
    }
    if (!qualifies(row)) {
      console.warn(`  ! #${row.id} score=${scoreOf(row)?.toFixed(4) ?? '-'} is not ${inclusive ? '<=' : '<'} ${threshold.toFixed(4)}; skipped.`);
      continue;
    }
    eligible.push(row);
  }

  console.log(`--- reject plan (score ${inclusive ? '<=' : '<'} ${threshold.toFixed(4)}) ---`);
  for (const row of eligible) {
    console.log(
      `#${row.id} [${row.status}] ${short(row.catalog_title, 40)} / ${short(row.catalog_artist, 30)} ` +
      `score=${scoreOf(row).toFixed(4)} video=${row.youtube_video_id ?? '-'}`
    );
  }
  console.log(`Threshold: ${threshold.toFixed(4)} (${inclusive ? '<=' : '<'}), eligible: ${eligible.length}`);

  if (!eligible.length) {
    console.log('Nothing to reject.');
    return;
  }
  if (!commit) {
    console.log('DRY RUN - no writes were made. Re-run with --commit to reject.');
    return;
  }
  if (!await confirm(eligible.length)) {
    console.log('Rejection cancelled.');
    return;
  }

  const now = iso(Date.now());
  let rejected = 0;
  for (const row of eligible) {
    await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
      status: 'skipped',
      reviewed_at: now,
      reviewed_by: actor,
      error_text: null
    });
    await logEvent(db, {
      eventType: 'rejected',
      matchId: row.id,
      actorUserId: actor,
      details: {
        fromStatus: row.status,
        score: scoreOf(row),
        threshold,
        inclusive,
        source: 'reject_by_score'
      }
    });
    rejected += 1;
  }

  console.log('--- rejection summary ---');
  console.log(`Rejected: ${rejected}`);
  console.log('Undo a row with: node tools/review-admin-catalog-matches.mjs --reset-ids <ids>');
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
