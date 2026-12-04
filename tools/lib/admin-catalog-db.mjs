#!/usr/bin/env node
/**
 * Minimal Supabase REST client (PostgREST + Storage) built on global fetch.
 * No package.json / third-party dependency is needed for these tools.
 *
 * The service-role key is sent only in request headers from Node. It bypasses
 * RLS by design, so these scripts must never be called from browser code.
 */

import { sanitizeText } from './admin-catalog-config.mjs';

export class SupabaseRest {
  constructor({ url, key }) {
    this.url = String(url).replace(/\/+$/, '');
    this.key = key;
  }

  headers(extra = {}) {
    return {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      Accept: 'application/json',
      ...extra
    };
  }

  async request(path, { method = 'GET', query = {}, body, prefer = [], range, signal } = {}) {
    const target = new URL(`${this.url}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      target.searchParams.set(key, String(value));
    }

    const headers = this.headers();
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer.length) headers.Prefer = prefer.join(',');
    if (range) headers.Range = range;

    const response = await fetch(target, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal
    });

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!response.ok) {
      const message = data && typeof data === 'object' ? data.message ?? data.error : data;
      const code = data && typeof data === 'object' && data.code ? ` (code ${data.code})` : '';
      throw new Error(
        `Supabase ${method} ${path} failed: ${response.status} ${sanitizeText(message ?? response.statusText)}${code}`
      );
    }

    const contentRange = response.headers.get('content-range');
    const countMatch = contentRange && /\/(\d+)$/.exec(contentRange);
    return { data, count: countMatch ? Number(countMatch[1]) : null };
  }

  /**
   * GET rows. `filters` values are PostgREST expressions, e.g.
   * { status: 'eq.pending', last_attempt_at: 'lte.2026-12-04T00:00:00Z' }.
   * `or` is a raw expression such as '(status.eq.pending,status.eq.error)'.
   */
  async select(table, { columns = '*', filters = {}, or, limit, order, range, count } = {}) {
    const query = { select: columns, ...filters };
    if (or) query.or = or;
    if (limit !== undefined) query.limit = String(limit);
    if (order) query.order = order;
    const result = await this.request(`/rest/v1/${table}`, {
      query,
      prefer: count === 'exact' ? ['count=exact'] : [],
      range: count === 'exact' ? (range ?? '0-0') : range
    });
    return { rows: Array.isArray(result.data) ? result.data : [], count: result.count };
  }

  /** Fetch every row in pages (keyset by Range) - used for bulk dedup maps. */
  async selectAll(table, { columns = '*', filters = {}, or, order = 'id.asc', pageSize = 1000 } = {}) {
    const all = [];
    for (let offset = 0; offset < Number.MAX_SAFE_INTEGER; offset += pageSize) {
      const { rows } = await this.select(table, {
        columns,
        filters,
        or,
        order,
        range: `${offset}-${offset + pageSize - 1}`
      });
      all.push(...rows);
      if (rows.length < pageSize) break;
    }
    return all;
  }

  async countRows(table, { filters = {}, or } = {}) {
    const { rows, count } = await this.select(table, {
      columns: 'id',
      filters,
      or,
      limit: 1,
      count: 'exact'
    });
    return count ?? rows.length;
  }

  async insert(table, rows, { onConflict, merge = false, prefer = [] } = {}) {
    const query = onConflict ? { on_conflict: onConflict } : {};
    const result = await this.request(`/rest/v1/${table}`, {
      method: 'POST',
      query,
      body: rows,
      prefer: [
        'return=representation',
        ...(merge ? ['resolution=merge-duplicates'] : []),
        ...prefer
      ]
    });
    return Array.isArray(result.data) ? result.data : result.data ? [result.data] : [];
  }

  async upsert(table, rows, { onConflict } = {}) {
    // PostgREST requires every object in a batch to have the same keys
    // (PGRST102). Seed rows can differ, so fill missing keys with null.
    const aligned = Array.isArray(rows) && rows.length > 1 ? (() => {
      const keys = new Set();
      for (const row of rows) if (row && typeof row === 'object') Object.keys(row).forEach((k) => keys.add(k));
      return rows.map((row) => {
        const out = {};
        for (const key of keys) out[key] = row && Object.hasOwn(row, key) ? row[key] : null;
        return out;
      });
    })() : rows;
    return this.insert(table, aligned, { onConflict, merge: true });
  }

  async update(table, filters, patch, { columns = '*', or } = {}) {
    const query = { select: columns, ...filters };
    if (or) query.or = or;
    const result = await this.request(`/rest/v1/${table}`, {
      method: 'PATCH',
      query,
      body: patch,
      prefer: ['return=representation']
    });
    return Array.isArray(result.data) ? result.data : result.data ? [result.data] : [];
  }

  async delete(table, filters, { columns = 'id', or } = {}) {
    const query = { select: columns, ...filters };
    if (or) query.or = or;
    const result = await this.request(`/rest/v1/${table}`, { method: 'DELETE', query });
    return Array.isArray(result.data) ? result.data : [];
  }

  /** Private Storage objects are readable with the service-role key. */
  async download(bucket, object) {
    const path = `/storage/v1/object/${encodeURIComponent(bucket)}/${object}`;
    const target = new URL(`${this.url}${path}`);
    const response = await fetch(target, { headers: this.headers() });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Storage download failed: ${response.status} ${sanitizeText(text.slice(0, 300))}`);
    }
    return response.text();
  }
}

/** Append an audit event. Run-level events pass matchId = null. */
export async function logEvent(db, { eventType, matchId = null, actorUserId = null, details = {} }) {
  await db.insert('admin_catalog_match_events', [{
    match_id: matchId,
    event_type: eventType,
    actor_user_id: actorUserId,
    details_jsonb: details
  }]);
}

export function chunks(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function parseIdList(value) {
  if (!value) return [];
  return String(value)
    .split(/[\s,]+/)
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}
