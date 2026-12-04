#!/usr/bin/env node
/**
 * Normalization shared by the seed / scan / import tools.
 *
 * stripKaraokeQualifiers(), cleanSongTitle(), cleanSongArtist() and
 * buildSearchQuery() are copied verbatim from admin-songs.html so the
 * automation cannot drift from the manual add flow. If those functions change,
 * change them here too (and ideally share one module in a later refactor).
 */

// Exact copy of admin-songs.html:925-952 (kept in sync with admin.js).
const KARAOKE_QUALIFIER_RE =
  /[\(\[]\s*[^\)\]]*\b(karaoke|hd|hq|lyrics?|instrumental|version|videoke|minus|audio|official|guide)\b[^\)\]]*[\)\]]/gi;

export function stripKaraokeQualifiers(text) {
  return String(text || '')
    .replace(KARAOKE_QUALIFIER_RE, ' ')
    .replace(/\bkaraoke\s+version\b/gi, ' ')
    .replace(/\bkaraoke\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-–|,]+|[\s\-–|,]+$/g, '')
    .trim();
}

export function cleanSongTitle(text) {
  const original = String(text || '').trim();
  return stripKaraokeQualifiers(original) || original;
}

export function cleanSongArtist(text) {
  return stripKaraokeQualifiers(text);
}

export function buildSearchQuery(title) {
  let query = String(title || '').toLowerCase().replace(/['"]/g, '').replace(/\s+/g, ' ').trim();
  if (!query.includes('karaoke')) query += ' karaoke';
  return query.replace(/[^a-z0-9]/g, '');
}

/**
 * Stable dedup key: lowercased, cleaned title + artist.
 * U+001F (unit separator) is used instead of NUL because PostgreSQL text
 * cannot store \u0000. It is safe in both JS strings and Postgres text.
 */
export function catalogKey(title, artist) {
  return `${cleanSongTitle(title).toLowerCase()}\u001f${cleanSongArtist(artist).toLowerCase()}`;
}

/** Matches the video_id validation used by the karaoke backend. */
export function isValidVideoId(id) {
  return /^[A-Za-z0-9_-]{11}$/.test(String(id || ''));
}

/** Same shape as the manual flow: "TITLE - ARTIST" (title only if no artist). */
export function buildVideoTitle(title, artist) {
  const cleanTitle = cleanSongTitle(title).toUpperCase();
  const cleanArtist = cleanSongArtist(artist).toUpperCase();
  return cleanArtist ? `${cleanTitle} - ${cleanArtist}` : cleanTitle;
}

// ---------------------------------------------------------------------------
// Deterministic, conservative candidate scoring
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'feat', 'ft', 'with']);

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

function pickThumbnail(item) {
  const candidates = [
    item?.thumbnailUrl,
    item?.thumbnail?.url,
    item?.snippet?.thumbnails?.medium?.url,
    item?.snippet?.thumbnails?.default?.url
  ];
  return candidates.find((url) => typeof url === 'string' && /^https:\/\//.test(url)) ?? null;
}

/** Reduce a raw backend item to the small, sanitized shape we store. */
export function sanitizeCandidate(item) {
  const id = item?.id ?? item?.videoId ?? item?.video_id;
  if (!isValidVideoId(id)) return null;
  const title = String(item?.title ?? item?.snippet?.title ?? '').slice(0, 300);
  if (!title) return null;
  return {
    id,
    title,
    channelTitle: String(item?.channelTitle ?? item?.snippet?.channelTitle ?? '').slice(0, 200) || null,
    thumbnailUrl: pickThumbnail(item),
    description: String(item?.description ?? item?.snippet?.description ?? '').slice(0, 300) || null
  };
}

/**
 * Score one candidate 0..1 from catalog title/artist tokens plus karaoke
 * hints. Deterministic and auditable; raw candidates are kept for review.
 * The score never auto-imports anything on its own.
 */
export function scoreCandidate(catalogTitle, catalogArtist, candidate) {
  const wantedTitle = tokens(catalogTitle);
  const wantedArtist = tokens(catalogArtist);
  const videoTokens = tokens(candidate.title);
  const haystack = new Set([...videoTokens, ...tokens(candidate.channelTitle), ...tokens(candidate.description)]);

  let score = 0;
  if (wantedTitle.length && videoTokens.length) {
    const hits = wantedTitle.filter((word) => videoTokens.includes(word)).length;
    score += 0.5 * (hits / wantedTitle.length);
  }
  if (wantedArtist.length && haystack.size) {
    const hits = wantedArtist.filter((word) => haystack.has(word)).length;
    score += 0.3 * (hits / wantedArtist.length);
  }
  if (wantedTitle.length && wantedTitle.join(' ') === videoTokens.join(' ')) score += 0.15;
  if (/karaoke|lyrics?|videoke/i.test(candidate.title)) score += 0.1;
  if (/cover|live|reaction|tutorial|instrumental|parody|remix/i.test(candidate.title)) score -= 0.2;

  return Math.max(0, Math.min(1, Math.round(score * 10000) / 10000));
}

/** Sanitize, score and rank the backend items; return at most `maxCandidates`. */
export function rankCandidates(items, catalogTitle, catalogArtist, maxCandidates = 5) {
  const ranked = [];
  for (const item of Array.isArray(items) ? items : []) {
    const candidate = sanitizeCandidate(item);
    if (!candidate) continue;
    ranked.push({ ...candidate, score: scoreCandidate(catalogTitle, catalogArtist, candidate) });
  }
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return ranked.slice(0, maxCandidates);
}
