#!/usr/bin/env node
/**
 * Shared configuration + CLI helpers for the admin catalog automation tools.
 *
 * No third-party dependencies: .env files are parsed here, and Supabase is
 * reached over its REST API with the built-in fetch(). Existing environment
 * variables always win over values from a .env file, and .env files are never
 * written to by these tools.
 *
 * Secrets belong in an untracked .env file (see tools/.env.example) or in the
 * shell environment. Never put a service-role key in browser code.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..');

/** Parse the tiny subset of .env syntax we need (KEY=VALUE, # comments). */
function parseEnvFile(contents) {
  const out = {};
  for (const raw of contents.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.replace(/^export\s+/, '');
    const eq = withoutExport.indexOf('=');
    if (eq < 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/** Load <repo>/.env then <repo>/tools/.env. Does not overwrite process.env. */
export function loadEnv() {
  const loaded = [];
  for (const file of [resolve(REPO_ROOT, '.env'), resolve(REPO_ROOT, 'tools', '.env')]) {
    if (!existsSync(file)) continue;
    const values = parseEnvFile(readFileSync(file, 'utf8'));
    let count = 0;
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) {
        process.env[key] = value;
        count += 1;
      }
    }
    loaded.push({ file, count });
  }
  return loaded;
}

// Load once at import time so every tool sees the same configuration.
loadEnv();

const str = (name, fallback = '') => {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : String(value);
};
const num = (name, fallback) => {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const bool = (name, fallback = false) => {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
};
const int = (name, fallback) => Math.max(0, Math.floor(num(name, fallback)));

/** Hand-rolled CLI parsing: --flag, --key value, --key=value, positionals. */
export function parseArgs(argv = process.argv.slice(2)) {
  const options = {};
  const positional = [];
  const toCamel = (s) => s.replace(/-([a-z0-9])/gi, (_, c) => c.toUpperCase());

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      options[toCamel(body.slice(0, eq))] = body.slice(eq + 1);
      continue;
    }
    const key = toCamel(body);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      options[key] = next;
      i += 1;
    } else {
      options[key] = 'true';
    }
  }
  return { options, positional };
}

/** True for --flag, --flag=true, --flag=1, --flag=yes. */
export function enabled(value, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

export function getSupabaseConfig() {
  const url = str('SUPABASE_URL').replace(/\/+$/, '');
  const key = str('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) {
    throw new Error(
      'Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY. Set them in the shell or in a local .env file (see tools/.env.example).'
    );
  }
  return { url, key };
}

/** All tunables with the conservative defaults from the automation plan. */
export function getConfig() {
  const backoff = str('CATALOG_BACKOFF_MINUTES', '1,5,15,60')
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);

  return {
    automationEnabled: bool('AUTOMATION_ENABLED', true),
    youtubeEndpoint: str(
      'CATALOG_YOUTUBE_ENDPOINT',
      'https://karaoke-backend-topaz.vercel.app/api/youtube-search'
    ),
    batchSize: int('CATALOG_BATCH_SIZE', 25),
    dailyLimit: int('CATALOG_DAILY_LIMIT', 80),
    delayMs: int('CATALOG_DELAY_MS', 2000),
    searchTimeoutMs: int('CATALOG_SEARCH_TIMEOUT_MS', 20000),
    maxRetries: int('CATALOG_MAX_RETRIES', 4),
    backoffMinutes: backoff.length ? backoff : [1, 5, 15, 60],
    noMatchCooldownDays: int('CATALOG_NO_MATCH_COOLDOWN_DAYS', 30),
    maxCandidates: Math.max(1, int('CATALOG_MAX_CANDIDATES', 5)),
    minConfidence: num('CATALOG_MIN_CONFIDENCE', 0.5),
    autoApprove: bool('CATALOG_AUTO_APPROVE', false),
    autoApproveMinConfidence: num('CATALOG_AUTO_APPROVE_MIN_CONFIDENCE', 0.95),
    autoReject: bool('CATALOG_AUTO_REJECT', false),
    autoRejectBelow: num('CATALOG_AUTO_REJECT_BELOW', 0.7),
    pageSize: Math.max(1, int('CATALOG_PAGE_SIZE', 1000)),
    upsertChunk: Math.max(1, int('CATALOG_UPSERT_CHUNK', 500)),
    bucket: str('CATALOG_BUCKET', 'catalogs'),
    object: str('CATALOG_OBJECT', 'admin-songs.json'),
    catalogFile: str('CATALOG_FILE', 'data/admin-songs.json'),
    actorUserId: str('CATALOG_ACTOR_USER_ID') || null
  };
}

/** Midnight Pacific Time, where the YouTube API daily quota resets. */
export function quotaWindow(now = new Date()) {
  const dateFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const offsetFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    timeZoneName: 'shortOffset'
  });
  const day = dateFmt.format(now); // YYYY-MM-DD
  const tzName = offsetFmt.formatToParts(now).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-8';
  const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(tzName);
  const minutes = match ? (Number(match[2]) * 60 + Number(match[3] ?? 0)) * (match[1] === '-' ? -1 : 1) : -480;
  const start = Date.parse(`${day}T00:00:00Z`) - minutes * 60_000;
  return { day, start, end: start + 24 * 60 * 60 * 1000 };
}

export const iso = (value) => new Date(value).toISOString();
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** Keep log/error text short and free of key-like strings. */
export function sanitizeText(value, maxLength = 500) {
  let text = String(value ?? '');
  text = text
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted-key]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted-token]')
    .replace(/Bearer\s+[^\s,"']+/gi, 'Bearer [redacted]');
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`;
  return text;
}
