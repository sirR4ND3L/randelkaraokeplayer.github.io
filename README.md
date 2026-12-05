# 🎤 RCC Karaoke

A premium, modern web-based Karaoke player designed with a sleek **Glassmorphism** aesthetic and an **Apple-style Dynamic Island** interface. Built for a seamless "Karaoke Box" experience directly in your browser.

![Version](https://img.shields.io/badge/version-2.9.0-blue)
![License](https://img.shields.io/badge/license-MIT-green)

## ✨ Features

- **💎 Premium Glass UI:** Sophisticated glassmorphism design with blur effects, interactive shimmers, and smooth floating animations.
- **🏝️ Dynamic Island Header:** A smart, sticky header that reacts to playback states and displays "Now Playing" information.
- **🎙️ Tuned Microphone Input:** Real-time mic metering with a live input-level bar, a high-pass filter that removes rumble and handling noise, and a saved sensitivity control (🎚️ button) for quiet microphones. The pulse dot on the mic button reacts to your voice.
- **💯 Performance Scoring System:** Evaluates vocal energy, pitch clarity and pitch steadiness in real time. Clear, steady singing is rewarded and erratic or breathy pitch loses ground, while breathing between phrases is not punished. Includes a live floating score badge and a final overlay showing your rank (Legendary, Rockstar, Pro, Amateur, Beginner).

### How the score is calculated
Every 50ms (the `TICK_MS` setting in `SCORING`) the app takes one sample of the microphone:

1. **Rest or voice?** Samples below the voice gate are ignored entirely — breathing between phrases cannot drag the score down.
2. **How loud?** Energy above the gate maps to a credit that saturates, so a hotter microphone or a louder singer cannot simply buy a better score.
3. **Is the note clear?** A detectable pitch earns a bonus scaled by *clarity* (how periodic the waveform is). Breathy syllables and breath noise earn only part of the bonus, while a clean held note earns the full amount.
4. **How steady?** Frame-to-frame pitch movement is tracked in *cents* with a smoothed moving average, so an expressive melody and natural vibrato are not punished while an untrackable pitch still loses ground.

Those points feed a **rolling meter**, not a cumulative average: the displayed score follows how the singer is doing *right now*, rising as the phrases land and drifting down more slowly. Simply singing audibly earns a solid score, so volume, a clear pitch and steadiness are bonuses rather than gates. The **final score is the peak the singer actually held**, so a quiet outro or a soft last line cannot erase a strong performance.

Typical results: soft singing ≈ 77, ordinary singing ≈ 84, loud/clear/steady ≈ 90+. Breathy or off-key singing now lands lower than it did before, because clarity and steadiness carry more weight. All thresholds live in the `SCORING` block of `CONFIG` in `app.js` and can be retuned without touching the scoring logic.

Pitch is detected by **normalized autocorrelation** over the vocal range (70–1200Hz): each lag is divided by its overlap count so long lags are not unfairly penalised, the first strong local peak is chosen to avoid octave errors, and parabolic interpolation gives sub-sample accuracy. A sample only counts as pitched when its clarity clears `CLARITY_GATE`.

Capture uses browser auto-gain disabled (no pumping between phrases), echo cancellation on (ignores the backing track from the speakers), and a 70Hz high-pass filter ahead of the analyser to remove rumble and HVAC hum. The signal chain is `source → high-pass → gain → analyser` and is never routed to the speakers, so there is no feedback. Sensitivity (0.5×–2.5×, default 1.0×) is saved in `localStorage`; open the 🎚️ button next to the mic to adjust it while the mic is on.

- **🎉 Custom Score Sounds:** Plays celebration or feedback sounds (`scoreSound.mp3`) when a song ends.
- **📋 Smart Queue System:** Reserved songs appear in a top-left card (`R` count, 6-digit numbers, and `NEXT: title - artist`) with a top-right songbook for adding more. The queue seamlessly auto-plays the next song the moment your score sound finishes.
- **🔍 Robust Search:** Integrated YouTube search through the backend proxy, with a Supabase-backed cache in front of it and a relevance filter that rejects off-target results. The same cache-first flow is available in the admin console (`manage.html`): search YouTube, save the result to Supabase, and it is instantly playable by title from the remote.
- **🔢 6-Digit Song Numbers:** Every song carries a unique auto-generated 6-digit number (`song_number`, from a Postgres sequence) that replaces the internal database id as the public "songbook number". Numbers are generated for new songs in every path (manual add, YouTube cache, public submissions) and can never collide.
- **👑 Admin Console with Public Access:** `manage.html` has a real admin login (Supabase Auth). Admins can edit, verify, delete and run maintenance; signed-out guests can still search YouTube and add songs, which are saved as "pending review" and published once an admin verifies them.
- **🧹 Self-Cleaning Presence Tables:** stale rows in `online_players` and old `remote_commands` entries are pruned automatically once a day by the backend (`/api/cleanup`), with a manual "Clean up now" button for admins.
- **📱 Phone Remote:** Pair via QR code or the printed Player ID to queue songs from a phone (`remote.html`) or the Android app.
- **📈 SEO & Accessibility Optimized:** Valid `title`/description/canonical/robots meta, inline `WebSite` + `WebApplication` JSON-LD, Open Graph and Twitter cards, a `sitemap.xml` declared in `robots.txt`, a custom `404.html`, and visible on-page copy (no hidden keyword text). `remote.html`, `songbook.html` and `manage.html` are `noindex` app surfaces and stay out of the sitemap.
- **⌨️ Power-User Shortcuts:** 
  - `Z` - Play/Pause
  - `C` - Restart
  - `B` - Skip to the next queued song
  - `M` - Toggle Microphone
  - `Q` - Show/Hide the QR code
  - `H` - Show/Hide the control strip (there is also an on-stage 👁️ button)
  - `F` - Fullscreen

  The idle stage also has a six-slot song number display: type a songbook number
  (no need to click the field first), preview its title, then press `Enter` to
  play it. Digit keys click like the phone remote's keypad. Full song search
  lives on the phone remote.

## 🚀 Getting Started

### Prerequisites
YouTube search runs through the backend proxy at `https://karaoke-backend-topaz.vercel.app/api/youtube-search`. No key is needed in this repo:
1. Set the `YOUTUBE_API_KEY` environment variable in the backend (Vercel Dashboard -> Settings -> Environment Variables) for Production and Preview.
2. Create the key in the **Google Cloud Console** (YouTube Data API v3) and restrict it to that API only.

### Installation
The project is built entirely with frontend technologies.
1. Download or clone this repository.
2. Ensure you have the core files (`index.html`, `style.css`, `app.js`, `soundEffects/scoreSound.mp3`).
3. Run the project using a local development server (e.g., VS Code Live Server or Python HTTP Server).
4. Open the local address in any modern web browser and start singing!

## 🛠️ Tech Stack
- **HTML5:** Semantic structure and accessibility-first markup.
- **CSS3:** Custom variables, Glassmorphism, hardware-accelerated animations, and responsive layout.
- **Vanilla JavaScript:** Core logic, YouTube IFrame API integration, Web Audio API, and modular event handling.
- **Web Audio API:** `AnalyserNode` for real-time energy metering and autocorrelation-based pitch detection.

## 🔐 Security & Protection
The YouTube API key is never exposed to the browser — it lives only in the backend's Vercel environment variables. The Supabase anon key in `app.js` is a public key by design; access is governed by Row Level Security.

### Backend requirements (not enforced client-side)
These are **required** in the `karaoke-backend-topaz` Vercel project and cannot be fixed from this repo:

1. **Deploy the updated API routes.** `karaoke-cache` validates and rate-limits its payload, `public-songs` handles guest submissions, and `cleanup` prunes stale presence/command rows.
2. **Add the `CRON_SECRET` environment variable** (Production + Preview) so the daily `/api/cleanup` cron can run. `vercel.json` schedules it at 03:00.
3. **Review RLS on `remote_commands` and `online_players`.** Any client holding the anon key can insert command rows addressed to a specific `player_id`, so the policies should be reviewed to confirm only intended writes are permitted. The cleanup job runs server-side and is unaffected by these policies.
4. `remote_commands.status` is expected to be `pending` → `ack` | `failed`. The player tolerates a `processing` value for atomic command claiming, but only if the column's `CHECK` constraint allows it.

### Songbook admin access (Supabase Auth + RLS)

`manage.html` (with `admin.js`) is a write console for `karaoke_search_cache`.
It now has two modes:

| Capability | Guest (signed out) | Admin (signed in) |
|---|---|---|
| Browse/search the songbook | ✅ | ✅ |
| Search YouTube + cache results | ✅ | ✅ |
| Add songs manually / from search | ✅ saved as **pending review** | ✅ published immediately |
| Edit, verify, delete songs | ❌ | ✅ |
| Regenerate numbers, run cleanup | ❌ | ✅ |

Enforcement lives in Supabase, not in the browser:

1. Run `supabase/migrations/2026-10-19_song_numbers_admin_cleanup.sql`
   (see `supabase/README.md` for the full walkthrough).
2. Enable **Authentication → Providers → Email**, disable public sign-up,
   and create the admin user by hand.
3. Add that user's UID to `public.admin_users`. Only UIDs in that table pass
   `is_admin()`.
4. Reads stay public (`songbook_read_all`). Writes are admin-only. Public
   submissions go through the backend `/api/public-songs` endpoint, which
   validates and rate-limits them, then inserts with `is_verified = false`.
   Set `PUBLIC_AUTO_VERIFY=true` in the backend to publish them instantly
   instead of pending review.
5. Admins get a **🎵 Add songs from the Admin library** button on
   `manage.html`. `admin-songs.html` is admin-only: it reuses the same
   Supabase session, checks `admin_users`, and inserts verified songs tagged
   `origin = 'admin'` (see
   `supabase/migrations/2026-11-06_admin_origin.sql`). `manage.html` then
   shows a **From Admin** badge. Karaoke qualifiers are stripped from the
   title/artist before saving. The catalog JSON lives in a **private** Supabase
   Storage bucket (`catalogs`) and is downloaded only after the admin check, so
   non-admins cannot fetch it from the public site. Guests cannot open the
   catalog page.

### 6-digit song numbers

- `karaoke_search_cache.song_number` is a random code in the six-slot range
  `000000`–`999999`, assigned by the `karaoke_random_song_number` trigger for
  every new song and enforced unique by an index. The UI zero-pads for display
  (`42` shows as `000042`).
- The player, remote, songbook and deep links (`?code=`) all use this number.
  The internal `id` remains for CRUD keys and RLS only.
- Old numeric links that used the internal id still resolve through the
  backend's id fallback, but printed songbooks should be regenerated.

### Scheduled cleanup (online_players / remote_commands)

The backend runs `GET /api/cleanup` daily at 03:00 (`vercel.json` cron) and
deletes `online_players` rows stale for more than 2 days and `remote_commands`
rows older than 2 days. It is protected by `CRON_SECRET` (fails closed when
the variable is missing). Admins can trigger the same cleanup from
`manage.html` via the `cleanup_presence_and_commands()` RPC.

### Optional: now-playing status for the remote

Add this column once in the Supabase SQL editor and the phone remote can tell
whether "Play Now" starts immediately or is queued behind the current song:

```sql
alter table public.online_players add column if not exists now_playing text;
```

The player includes the current song in its heartbeat and the remote reads it
next to `last_seen`. Until the column exists the remote shows a neutral
"Accepted" confirmation for play commands instead, and everything else —
presence, discovery, commands — works exactly the same either way.

### Known limitation: duplicated tabs
The Player ID is persisted in `window.name`, so duplicating a player tab produces a second tab with the **same** Player ID. Both tabs will then poll and act on the same remote commands. Open a single player tab per Player ID. (`window.name` is also origin-scoped and reset on cross-origin navigation; `sessionStorage` would be a cleaner store if a behavior change is ever wanted.)

## 📜 License
This project is open-source and available under the [MIT License](LICENSE).

---
*Created with ❤️ by Randel*
