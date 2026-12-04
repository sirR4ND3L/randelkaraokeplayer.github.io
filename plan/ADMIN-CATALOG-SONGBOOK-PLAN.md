# Admin Catalog → Web Songbook — Plan

**Status:** 📝 Planned — not implemented
**Date:** 2026-11-05
**Scope:** Import the Admin catalog (`data/index.tsv`) into the existing songbook as a browsable, searchable **title + artist** list.
**Source:** `D:/Admin/data/index.tsv` (2.8 MB)

---

## 1. Goal

Give the karaoke songbook the full Admin catalog:

- **47,998 songs** available on the website.
- Display **title + artist only** — no song numbers, no offsets, no playback.
- Instant search by title or artist, mobile-friendly, printable.
- Keep the existing YouTube songbook and queue working exactly as they do now.
- No dependency on `song.lsng`, the Admin app, or any encryption.

This is a **catalog-only** feature: the website becomes the digital songbook, not the player.

---

## 2. Non-goals

Explicitly out of scope for this plan:

| Not doing | Why |
|---|---|
| Decrypting or playing `data/song.lsng` | Proprietary encrypted MIDI container; separate project |
| Song numbers in the UI | Requested by the user — title + artist only |
| Sending songs to the Admin app | Requires app integration / protocol work |
| Replacing the YouTube player | Existing flow stays untouched |
| Copying audio or song files into the repo | Only public metadata (titles/artists) is used |
| Supabase schema changes | Phase 1 is a static file; no DB needed |

---

## 3. Source data

`index.tsv` is a 6-column, tab-separated file:

```
000001  000001  Trust in Me      Francesca Beghe  0       19973
   ↑       ↑          ↑                 ↑          ↑         ↑
 serial  number     TITLE            ARTIST     offset   length
```

Only **column 3 (title)** and **column 4 (artist)** are used.

### Verified facts

| Item | Value |
|---|---|
| Rows | 47,998 |
| Encoding | UTF-8 |
| Empty artists | 3 |
| Duplicate title+artist pairs | 4 |
| Non-ASCII / mojibake rows | 13 |
| Unique title+artist after cleaning | **47,990** |
| Longest title | 68 chars |
| Longest artist | 89 chars |
| Unique artists | 15,795 |

### Data quality issues found

| Issue | Count | Example |
|---|---:|---|
| `U+2019` curly apostrophe before a capital letter | 5 | `You’Re Having My Baby` |
| `â€™` mojibake (double-encoded apostrophe) | 1 | `Donâ€™T Wanna Cry` |
| `ã¢Â€Â™` mojibake | 1 | `Canã¢Â€Â™T Get over You` |
| `ã¯Â¬Â�` mojibake (the `ﬁ` ligature) | 5 | `Trafã¯Â¬Â�C Lights` → `Traffic Lights` |
| `Bubleî„` (broken `é`) | 1 | `Michael Bubleî„` → `Michael Bublé` |
| Empty artist | 3 | `Adam's Family Theme -` |
| Trailing `" -"` on title | 3 | `Gangsta's Paradise -` |
| Space before apostrophe | 1 | `It 'S Time for Me...` |

These are all fixed once at build time (§5), not in the browser.

---

## 4. Output format

### Chosen: one static JSON file

`data/admin-songs.json`

```json
{"version":1,"count":47990,"songs":[["Trust in Me","Francesca Beghe"],["Boom Boom Boom","Venga Boys"],["Listen to Me","Buddy Holly"]]}
```

| Property | Value |
|---|---|
| Format | Array of `[title, artist]` pairs |
| Raw size | 1,679,586 bytes (**1.6 MB**) |
| Gzip size | 625,198 bytes (**~625 KB**) |
| Sort order | Source order (UI can sort alphabetically) |
| Song number | **Not included** |

Array-of-arrays is used instead of `[{"t":…,"a":…}]` because it is ~380 KB smaller and parses faster.

### Alternatives considered

| Option | Why not |
|---|---|
| Serve `index.tsv` directly | 2.8 MB, client must parse TSV, includes unused offset/length columns |
| Split into one JSON per letter | More requests, more code, no real benefit |
| Supabase table | Adds latency and a write path for a read-only list; useful later only if you want requests/editing |
| Merge into `karaoke_search_cache` | That table expects `video_id`, `song_number`, `is_verified`; Admin rows would pollute the YouTube queue |
| Include hidden song numbers | Not needed now; can be added later without changing the UI (see §10) |

---

## 5. Cleaning rules (build time)

Apply in this order:

1. **Trim** and collapse internal whitespace.
2. **Strip trailing separators:** remove a trailing `" -"` / `"-"` from the title.
3. **Mojibake fixes** (exact sequences, before anything else touches them):
   - `â€™` and `ã¢Â€Â™` → `'`
   - `ã¯Â¬Â�` → `fi`
   - `Bubleî„` → `Bublé`
   - `â€“` → `–`, `â€”` → `—`, `â€œ` / `â€` → `"`
   - `U+FFFD` → `'`
4. **Typographic quotes** → straight quotes:
   - `’` / `‘` → `'`, `“` / `”` → `"`
5. **Apostrophe formatting:**
   - Remove whitespace before an apostrophe: `It 'S` → `It'S`
   - Lowercase the suffix of contractions: `'T` → `'t`, `'S` → `'s`, `'M` → `'m`, `'RE` → `'re`, `'LL` → `'ll`, `'VE` → `'ve`, `'D` → `'d`
6. **Word fixes** for words containing the repaired `ﬁ` ligature:
   - `TraffiC Lights` → `Traffic Lights`
   - `ElectrifiEd` → `Electrified`
   - `SelfiSh` → `Selfish`
   - `SelfiSh Love` → `Selfish Love`
   - `Mac MafiA` → `Mac Mafia`
7. **Empty artist** → `"Unknown"`.
8. **Deduplicate** by `(title.toLowerCase(), artist.toLowerCase())`, keeping the first occurrence.

### Reference implementation (Node, no dependencies)

```js
const MOJIBAKE = {
  'ã¢Â€Â™': "'", 'â€™': "'",
  'â€“': '–', 'â€”': '—', 'â€œ': '"', 'â€': '"',
  'ã¯Â¬Â�': 'fi',
  'Bubleî„': 'Bublé',
};

const WORD_FIXES = {
  'TraffiC Lights': 'Traffic Lights',
  'ElectrifiEd': 'Electrified',
  'SelfiSh': 'Selfish',
  'SelfiSh Love': 'Selfish Love',
  'Mac MafiA': 'Mac Mafia',
};

function clean(value) {
  let s = String(value ?? '');
  for (const [bad, good] of Object.entries(MOJIBAKE)) s = s.split(bad).join(good);
  s = s
    .replace(/\uFFFD/g, "'")
    .replace(/\u2019|\u2018/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+'/g, "'")
    .replace(/'(T|S|M|RE|LL|VE|D)\b/g, (_, suffix) => `'${suffix.toLowerCase()}`)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*-\s*$/, '')
    .trim();
  return WORD_FIXES[s] ?? s;
}
```

> `Bubleî„` must be replaced as a whole token; replacing only `î„` with `é` would produce `Bubleé`.

### Expected result

- `count: 47990`
- No `U+FFFD` anywhere.
- The only remaining non-ASCII value is `Michael Bublé`.
- Spot checks:
  - `Traffic Lights` / `Sara Kays`
  - `Electrified` / `M.Y.M.P.`
  - `Selfish` / `Nick Jonas`
  - `Don't Wanna Cry` / `Selena Gomez and Benny Blanco`
  - `Can't Get over You` / `Yuna`
  - `Gangsta's Paradise` / `Unknown`

---

## 6. Build script

**New file:** `tools/build-admin-songlist.mjs`

No `package.json` change — plain Node script, standard library only.

```
node tools/build-admin-songlist.mjs "D:/Admin/data/index.tsv" data/admin-songs.json
```

Behavior:

1. Read the TSV (default source path can be the CLI arg).
2. Keep rows with exactly 6 tab-separated fields.
3. Map columns 3 and 4 through `clean()`; empty artist → `Unknown`.
4. Deduplicate by case-insensitive title+artist.
5. Write compact JSON (`JSON.stringify(obj)`, no pretty-printing).
6. Print a summary: rows read, rows skipped, duplicates removed, final count, raw bytes.

The source path is **not hardcoded into the site**; the generated JSON is what gets committed.

### Why not generate at runtime

- Browsers cannot read `D:\Admin`.
- Generating once keeps the site static and fast.
- Re-running the script is the only update path when a new `index.tsv` appears.

---

## 7. UI plan

### New page: `admin-songs.html`

A standalone page, reusing `style.css` and the existing glass look. This avoids touching the current YouTube songbook logic.

**Layout**

```
┌──────────────────────────────────────────────┐
│  🎵 Admin Song Library         47,990 songs │
│  [ Search title or artist…              ]    │
│                                              │
│  Boom Boom Boom                              │
│  Venga Boys                                  │
│  ────────────────────────────────────────    │
│  Listen to Me                                │
│  Buddy Holly                                 │
│  …                                           │
│                                              │
│  Showing 100 of 1,234 matches                │
│  [ Load more ]                               │
└──────────────────────────────────────────────┘
```

**Behavior**

1. `fetch('data/admin-songs.json')` once on page load.
2. Build an in-memory array of `{ title, artist, search }` where `search` is the lowercased, accent-stripped `"title artist"` string.
3. Debounce input (~120 ms), tokenize the query, require every token to be present.
4. Rank results:
   - exact title match first,
   - then title starts with the query,
   - then artist starts with the query,
   - then any substring match.
5. Render **only the first 100** results, with a **Load more** button. Never render all 47,990 rows.
6. Show the total match count.
7. Each row is plain text (title + artist). No play button, no number.
8. Optional: tap a row to copy `"Title — Artist"` to the clipboard, useful for requesting the song from the host.
9. Optional A–Z filter chips that filter by the first letter of the title (ignoring a leading `"The "`).
10. Print button prints the **current filtered list**, not the whole catalog (printing 47,990 songs is impractical).

**Performance**

- 47,990 entries × ~35 chars ≈ 1.7 MB of strings; filtering on each keystroke is ~5–15 ms.
- Rendering is capped at 100 rows, so the DOM stays small.
- The JSON is cached by the browser and by the service worker; only the first visit pays the download.

### Entry points

| File | Change |
|---|---|
| `songbook.html` | Add a **"Admin Library"** button/link near the header, linking to `admin-songs.html` |
| `index.html` | Optional: add the same link in the footer or songbook section |
| `sw.js` | Add `data/admin-songs.json` to runtime caching; bump the cache version |
| `style.css` | Reuse existing classes; add only a few page-specific rules if needed |

The existing `songbook.html` stays YouTube-only. Its `renderSongbook()` renders every row, which is fine for the current catalog but would freeze on 47,990 rows — that is the main reason for a separate page.

---

## 8. Real-world usage flow

1. Host opens the player/songbook as usual; singers scan the QR code.
2. Singer taps **Admin Library**.
3. Types `venga` → sees **Boom Boom Boom — Venga Boys**.
4. They tell the host, or tap **Copy** and send the title.
5. Host searches/plays that title in whichever system is used (YouTube, Admin app, etc.).

No song number is involved because this list is a catalog, not a playback source.

---

## 9. Rollout phases

| Phase | Deliverable | Depends on |
|---|---|---|
| **1. This plan** | `build-admin-songlist.mjs`, `data/admin-songs.json`, `admin-songs.html`, link from `songbook.html` | Nothing |
| **2. Optional requests** | A "Request" button that inserts `{title, artist}` into the existing queue/`remote_commands` | Supabase/backend decision |
| **3. Optional hidden numbers** | Add `n` back to the JSON for the host view without showing it publicly | User decision |
| **4. Optional playback** | Convert LSNG → MIDI and play in the browser | Separate plan; blocked on decryption/rights |

Phase 1 is intentionally self-contained and reversible: deleting the JSON and the new page restores the status quo.

---

## 10. Future options (not in this phase)

- **Hidden song numbers:** add `["Title","Artist","000002"]` to the JSON. The public UI ignores index 2; a host-only view can show it so the number can be typed into the Admin app.
- **Supabase source:** if requests/editing are needed, add a `admin_songs` table with `title`, `artist`, `source='admin'`. Keep it separate from `karaoke_search_cache`.
- **Unified search:** query both YouTube songs and Admin titles from one search box, tagging each result with its source. Requires the DB option above.
- **Playback:** only after the LSNG format is legally/technically available.

---

## 11. Acceptance criteria

- [ ] `data/admin-songs.json` exists and is valid JSON.
- [ ] `count === 47990`.
- [ ] No `U+FFFD` characters in the output.
- [ ] `Michael Bublé` renders correctly (the only intentional non-ASCII value).
- [ ] No duplicate title+artist pairs.
- [ ] The 3 empty artists show `Unknown`.
- [ ] Searching `venga` returns `Boom Boom Boom — Venga Boys`.
- [ ] Searching `selfish` returns both `Selfish` and `Selfish Love`.
- [ ] Searching `buble` returns `Michael Bublé`.
- [ ] The page renders at most 100 rows at a time and remains responsive while typing.
- [ ] `songbook.html` and the YouTube flow are unchanged.
- [ ] The page works on mobile Chrome and Safari.
- [ ] Print preview shows only the filtered list.
- [ ] No console errors.

---

## 12. Test checklist (manual)

1. Run the build script twice → identical output (idempotent).
2. Open `admin-songs.html` with the network throttled → shows a loading state, then the list.
3. Type one letter at a time → no lag, result count updates.
4. Search by artist only (`venga`), by title only (`boom`), and by both (`venga boom`).
5. Filter by an A–Z chip, then combine it with a search query.
6. Scroll and press **Load more** → next 100 rows append.
7. Copy a row → clipboard contains `Title — Artist`.
8. Print → only the current filter is printed.
9. Open `songbook.html` → YouTube songbook still loads and plays.
10. Hard-refresh offline (after first load) → JSON is served from cache.

---

## 13. Files

| File | Action |
|---|---|
| `tools/build-admin-songlist.mjs` | **New** — TSV → cleaned JSON |
| `data/admin-songs.json` | **New** — generated, ~1.6 MB (625 KB gzip) |
| `admin-songs.html` | **New** — searchable catalog page |
| `songbook.html` | **Changed** — add the "Admin Library" link |
| `style.css` | **Changed** — small page-specific styles (optional) |
| `sw.js` | **Changed** — cache the JSON, bump cache version |
| `plan/ADMIN-CATALOG-SONGBOOK-PLAN.md` | **New** — this document |

No backend, Supabase, or `karaoke-backend` changes in Phase 1.

---

## 14. Effort estimate

| Task | Time |
|---|---:|
| Build script + cleaning + verify JSON | 1–2 hours |
| `admin-songs.html` shell + data loading + search | 2–3 hours |
| Pagination, A–Z, copy, print, mobile polish | 2–3 hours |
| Link from `songbook.html`, service worker, testing | 1 hour |
| **Total** | **~1 day** |

---

## 15. Risks and open questions

| Risk | Mitigation |
|---|---|
| 47,990 rows freeze the page | Cap rendering at 100 + Load more; separate page |
| Catalog becomes outdated | Re-run the build script when a new `index.tsv` is available |
| Titles differ from YouTube versions | Keep the lists separate; show source labels if merged later |
| Broken characters in the source | Explicit mojibake map + validation acceptance criteria |
| GitHub Pages repo grows by 1.6 MB | Acceptable; the file compresses to ~625 KB over the wire |
| Song numbers intentionally omitted | Add a hidden third field later if the host needs them |
| Copyright | Only titles/artists are stored; no audio or song data is copied |

**Open questions**

1. Standalone page vs. a tab inside `songbook.html`? This plan recommends standalone (`admin-songs.html`) for performance and safety.
2. Should the optional **Copy** button be included, or is search-only enough?
3. Should the page be linked from the phone remote too, or only from the songbook?
4. Do you want the A–Z chips, or is search enough?

---

## 16. Decision summary

| Decision | Choice |
|---|---|
| Data source | `index.tsv`, columns 3–4 only |
| Storage | Static `data/admin-songs.json` |
| Includes song numbers | No |
| Includes playback | No |
| UI location | New `admin-songs.html`, linked from `songbook.html` |
| Rendering | Top 100 + Load more |
| Database changes | None in Phase 1 |
| Rebuild method | `node tools/build-admin-songlist.mjs <index.tsv> <out.json>` |
