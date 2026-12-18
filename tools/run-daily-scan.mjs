#!/usr/bin/env node
/**
 * One-command daily job: seed (idempotent) then scan one quota-safe batch.
 *
 *   node tools/run-daily-scan.mjs            # seed + scan
 *   node tools/run-daily-scan.mjs --no-seed  # scan only
 *
 * Output is printed and appended to tools/logs/scan-<timestamp>.log.
 * This job never imports anything into karaoke_search_cache: review and
 * import remain explicit human actions. Respects AUTOMATION_ENABLED=false
 * and CATALOG_DAILY_LIMIT from .env.
 */

import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { REPO_ROOT, enabled, getConfig, iso, parseArgs } from './lib/admin-catalog-config.mjs';

const { options } = parseArgs();
const skipSeed = enabled(options.noSeed);

const logDir = resolve(REPO_ROOT, 'tools', 'logs');
mkdirSync(logDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const logFile = resolve(logDir, `scan-${stamp}.log`);

function log(line) {
  const text = `[${iso(Date.now())}] ${line}`;
  console.log(text);
  appendFileSync(logFile, `${text}\n`, 'utf8');
}

async function run(script, args = []) {
  log(`start: ${script} ${args.join(' ')}`);
  const child = spawn(process.execPath, [resolve(REPO_ROOT, 'tools', script), ...args], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) log(`  ${line}`);
  });
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) log(`  ERR ${line}`);
  });
  const code = await new Promise((done) => child.on('close', done));
  log(`done: ${script} exit=${code}`);
  return code;
}

async function main() {
  const config = getConfig();
  if (!config.automationEnabled) {
    log('AUTOMATION_ENABLED=false - daily scan skipped by kill switch.');
    return;
  }

  log(`daily run started; batch=${config.batchSize} dailyLimit=${config.dailyLimit}`);
  if (!skipSeed) {
    const seedCode = await run('seed-admin-catalog-matches.mjs');
    if (seedCode !== 0) throw new Error('seed failed; scan not started.');
  }
  const scanCode = await run('scan-admin-catalog-matches.mjs');
  if (scanCode !== 0) throw new Error('scan failed; see the log for details.');
  if (config.autoReject) {
    log(`auto-reject: scores below ${config.autoRejectBelow.toFixed(4)} -> skipped`);
    const rejectCode = await run('reject-by-score-admin-catalog-matches.mjs', ['--commit', '--yes']);
    if (rejectCode !== 0) throw new Error('auto-reject failed; see the log for details.');
  }
  log('daily run completed. Review with: node tools/review-admin-catalog-matches.mjs --report');
}

main()
  .catch((error) => {
    log(`FAILED: ${error.message || error}`);
    process.exitCode = 1;
  })
  .finally(() => log(`log: ${logFile}`));
