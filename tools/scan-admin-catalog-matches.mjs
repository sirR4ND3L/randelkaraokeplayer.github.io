#!/usr/bin/env node
/**
 * Rate-limited, resumable YouTube scan for the admin catalog staging table.
 *
 *   node tools/scan-admin-catalog-matches.mjs [options]
 *
 * Options:
 *   --dry-run               preview eligible rows; no YouTube calls or writes
 *   --limit <n>             rows to process this run (default: CATALOG_BATCH_SIZE)
 *   --daily-limit <n>       override the daily YouTube search cap
 *   --auto-approve          allow high-confidence rows to become 'approved'
 *                           (default policy: every match needs review)
 *   --help                  show this help
 *
 * Only admin_catalog_matches is written. The official songbook is read-only
 * here and is only ever touched by import-admin-catalog-matches.mjs.
 */

import {
  enabled,
  getConfig,
  getSupabaseConfig,
  iso,
  parseArgs,
  quotaWindow,
  sanitizeText,
  sleep
} from './lib/admin-catalog-config.mjs';
import { SupabaseRest, logEvent } from './lib/admin-catalog-db.mjs';
import { rankCandidates } from './lib/admin-catalog-normalize.mjs';

const { options } = parseArgs();

if (options.help) {
  console.log('Usage: node tools/scan-admin-catalog-matches.mjs [--dry-run] [--limit n] [--daily-limit n] [--auto-approve]');
  process.exit(0);
}

const config = getConfig();
const dryRun = enabled(options.dryRun) || enabled(options.dry);
const batchSize = options.limit ? Math.max(1, Math.floor(Number(options.limit) || 1)) : config.batchSize;
const dailyLimit = options.dailyLimit ? Math.max(0, Math.floor(Number(options.dailyLimit) || 0)) : config.dailyLimit;
const autoApprove = enabled(options.autoApprove, config.autoApprove);

function backoffFor(attemptCount, quotaEnd) {
  if (attemptCount >= config.maxRetries) return quotaEnd;
  const minutes = config.backoffMinutes[Math.min(Math.max(0, attemptCount - 1), config.backoffMinutes.length - 1)];
  return iso(Date.now() + minutes * 60_000);
}

function looksLikeQuotaProblem(status, text) {
  if (status === 429) return true;
  return /quota|rate\s*limit|too many requests|daily limit|exceeded your/i.test(String(text || ''));
}

async function youtubeSearch(query) {
  const target = new URL(config.youtubeEndpoint);
  target.searchParams.set('q', query);
  const response = await fetch(target, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(config.searchTimeoutMs)
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { status: response.status, data, text };
}

async function findSongbookDuplicate(db, column, value) {
  const { rows } = await db.select('karaoke_search_cache', {
    columns: 'id,video_id,search_query',
    filters: { [column]: `eq.${value}` },
    limit: 1
  });
  return rows[0] ?? null;
}

async function main() {
  if (!config.automationEnabled) {
    console.log('AUTOMATION_ENABLED=false - scan stopped by kill switch.');
    return;
  }

  const db = new SupabaseRest(getSupabaseConfig());
  const quota = quotaWindow(new Date());
  const usedBefore = await db.countRows('admin_catalog_matches', {
    filters: { last_attempt_at: `gte.${iso(quota.start)}` }
  });
  const remaining = Math.max(0, dailyLimit - usedBefore);

  console.log(`Quota day (PT):        ${quota.day}`);
  console.log(`Searches used today:   ${usedBefore} / ${dailyLimit}`);
  console.log(`Batch size:            ${batchSize}`);
  console.log(`Policy:                ${autoApprove ? 'auto-approve high-confidence' : 'always needs review'}`);

  const stats = {
    scanned: 0,
    searches: 0,
    needsReview: 0,
    approved: 0,
    noMatch: 0,
    duplicates: 0,
    errors: 0,
    stopReason: 'batch_complete'
  };

  if (remaining === 0) {
    stats.stopReason = 'daily_cap';
  }

  if (!dryRun && remaining > 0) {
    const nowIso = iso(Date.now());
    const { rows } = await db.select('admin_catalog_matches', {
      columns: 'id,catalog_title,catalog_artist,search_query,status,attempt_count',
      or: `(status.eq.pending,and(status.eq.error,next_retry_at.lte.${nowIso}))`,
      order: 'id.asc',
      limit: Math.min(batchSize, remaining)
    });

    for (const row of rows) {
      stats.scanned += 1;
      const attemptCount = (Number(row.attempt_count) || 0) + 1;
      const attemptAt = iso(Date.now());
      const currentQuotaEnd = quotaWindow(new Date()).end;

      // Cache-first: never spend quota on a song already in the songbook.
      const byQuery = await findSongbookDuplicate(db, 'search_query', row.search_query);
      if (byQuery) {
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          status: 'duplicate_songbook',
          existing_songbook_id: byQuery.id,
          existing_video_id: byQuery.video_id ?? null,
          error_text: null,
          next_retry_at: null
        });
        await logEvent(db, {
          eventType: 'duplicate_found',
          matchId: row.id,
          details: { by: 'search_query', songbook_id: byQuery.id }
        });
        stats.duplicates += 1;
        continue;
      }

      let result;
      try {
        result = await youtubeSearch(row.search_query);
      } catch (error) {
        const message = sanitizeText(error?.message ?? error);
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          status: 'error',
          attempt_count: attemptCount,
          last_attempt_at: attemptAt,
          next_retry_at: backoffFor(attemptCount, currentQuotaEnd),
          error_text: message
        });
        await logEvent(db, { eventType: 'error', matchId: row.id, details: { message, transport: true } });
        stats.errors += 1;
        await sleep(config.delayMs);
        continue;
      }

      stats.searches += 1;
      const bodyText = result.text || JSON.stringify(result.data ?? {});
      const apiError = result.data && typeof result.data === 'object' ? result.data.error : null;
      // Only inspect response text for quota words on failures: successful
      // video titles may legitimately contain words like "live" or "cover".
      const quotaText = result.status >= 300 ? bodyText : apiError ? JSON.stringify(apiError) : '';
      const quotaHit = looksLikeQuotaProblem(result.status, quotaText);
      const failed = result.status >= 300 || Boolean(apiError);

      if (failed) {
        const message = sanitizeText(
          apiError?.message ?? apiError ?? result.text ?? `HTTP ${result.status}`
        );
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          status: 'error',
          attempt_count: attemptCount,
          last_attempt_at: attemptAt,
          last_http_status: result.status,
          next_retry_at: quotaHit ? currentQuotaEnd : backoffFor(attemptCount, currentQuotaEnd),
          error_text: message
        });
        await logEvent(db, {
          eventType: 'error',
          matchId: row.id,
          details: { httpStatus: result.status, message, quotaHit }
        });
        stats.errors += 1;
        if (quotaHit) {
          stats.stopReason = 'quota_exceeded';
          break; // never probe further after a hard quota/rate-limit failure
        }
        await sleep(config.delayMs);
        continue;
      }

      const candidates = rankCandidates(
        result.data?.items ?? result.data ?? [],
        row.catalog_title,
        row.catalog_artist,
        config.maxCandidates
      );
      const best = candidates[0] ?? null;
      const common = {
        attempt_count: attemptCount,
        last_attempt_at: attemptAt,
        last_http_status: result.status,
        searched_at: attemptAt,
        error_text: null,
        next_retry_at: null,
        candidate_json: candidates,
        match_confidence: best?.score ?? null
      };

      if (!best || best.score < config.minConfidence) {
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          ...common,
          status: 'no_match',
          next_retry_at: iso(Date.now() + config.noMatchCooldownDays * 24 * 60 * 60 * 1000),
          error_text: best ? 'best candidate below minimum confidence' : 'no usable YouTube candidates'
        });
        await logEvent(db, {
          eventType: 'no_match',
          matchId: row.id,
          details: { bestScore: best?.score ?? null, candidates: candidates.length }
        });
        stats.noMatch += 1;
        await sleep(config.delayMs);
        continue;
      }

      const byVideo = await findSongbookDuplicate(db, 'video_id', best.id);
      if (byVideo) {
        await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
          ...common,
          status: 'duplicate_songbook',
          existing_songbook_id: byVideo.id,
          existing_video_id: byVideo.video_id ?? best.id
        });
        await logEvent(db, {
          eventType: 'duplicate_found',
          matchId: row.id,
          details: { by: 'video_id', songbook_id: byVideo.id }
        });
        stats.duplicates += 1;
        await sleep(config.delayMs);
        continue;
      }

      const approve = autoApprove && best.score >= config.autoApproveMinConfidence;
      await db.update('admin_catalog_matches', { id: `eq.${row.id}` }, {
        ...common,
        status: approve ? 'approved' : 'needs_review',
        youtube_video_id: best.id,
        youtube_video_title: best.title,
        youtube_channel_title: best.channelTitle,
        youtube_thumbnail_url: best.thumbnailUrl,
        ...(approve ? { approved_at: attemptAt, reviewed_at: attemptAt } : {})
      });
      await logEvent(db, {
        eventType: 'search_succeeded',
        matchId: row.id,
        details: { videoId: best.id, score: best.score, status: approve ? 'approved' : 'needs_review' }
      });
      if (approve) stats.approved += 1;
      else stats.needsReview += 1;

      if (usedBefore + stats.searches >= dailyLimit) {
        stats.stopReason = 'daily_cap';
        break;
      }
      await sleep(config.delayMs);
    }
  } else if (dryRun) {
    const { rows } = await db.select('admin_catalog_matches', {
      columns: 'id,catalog_title,search_query,status,attempt_count',
      or: `(status.eq.pending,and(status.eq.error,next_retry_at.lte.${iso(Date.now())}))`,
      order: 'id.asc',
      limit: Math.min(batchSize, Math.max(remaining, 1))
    });
    for (const row of rows) {
      console.log(`  #${row.id} [${row.status}] ${row.catalog_title} -> ${row.search_query}`);
    }
    console.log(`Eligible rows shown: ${rows.length} (dry run: no searches, no writes)`);
    return;
  }

  if (!dryRun) {
    const usedAfter = await db.countRows('admin_catalog_matches', {
      filters: { last_attempt_at: `gte.${iso(quotaWindow(new Date()).start)}` }
    });
    await logEvent(db, {
      eventType: 'scan_run',
      actorUserId: config.actorUserId,
      details: {
        quotaDay: quota.day,
        usedBefore,
        usedAfter,
        searches: stats.searches,
        scanned: stats.scanned,
        needsReview: stats.needsReview,
        approved: stats.approved,
        noMatch: stats.noMatch,
        duplicates: stats.duplicates,
        errors: stats.errors,
        stopReason: stats.stopReason,
        batchSize,
        dailyLimit
      }
    });
  }

  console.log('--- scan summary ---');
  console.log(`Rows scanned:          ${stats.scanned}`);
  console.log(`YouTube searches:      ${stats.searches}`);
  console.log(`Needs review:          ${stats.needsReview}`);
  console.log(`Approved:              ${stats.approved}`);
  console.log(`Duplicates (no quota): ${stats.duplicates}`);
  console.log(`No match:              ${stats.noMatch}`);
  console.log(`Errors:                ${stats.errors}`);
  console.log(`Stop reason:           ${stats.stopReason}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
