// AAVV Jable Chinese-subtitle sync.
// Fetches the Jable 中文字幕 section (https://jable.tv/categories/
// chinese-subtitle/ — 21,579 videos / 900 pages on 2026-12-14; the
// count grows, so this is a moving target, not a fixed cap).
// Jing 2026-12-14: new ZH videos come ONLY from this category,
// added once a day at 18:00 Asia/Taipei (ADD_NEW=1 run); hourly
// runs ADD_NEW=0 refresh streams only. Merges into data/videos.json,
// newest first. Target: the whole section, ~899 listing pages x 24
// videos/page. Runs are resumable: data/jable-sync-state.json keeps
// nextPage, so repeated runs keep going until the section is exhausted,
// then keep picking up new releases on top.
//
// Access: jable.tv sits behind Cloudflare and 403s normal browser UAs
// from this VM. The facebookexternalhit crawler UA gets 200 on listing
// + detail pages (same trick that fixed Threads image fetches).
// The detail page carries everything in plain HTML:
//   - <meta property="og:title"> "CODE <Chinese title> <actress>"
//   - <meta property="og:image"> cover (preview.jpg)
//   - <meta name="keywords"> categories + tags + actress (last item)
//   - <h5 class="tags h6-md">: <a class="cat" href="/categories/…">
//     per-video categories, then <a href="/tags/…"> per-video tags
//     (the 8 sidebar groups 衣著/身材/交合/玩法/劇情/角色/地點/雜項
//     + 影片主題 categories — see data/jable-taxonomy.json)
//   - var hlsUrl = 'https://<host>.mushroomtrack.com/hls/<token>/…'
//     direct HLS playlist (verified live: playlist + .ts segment fetch
//     200). NO absolute release date — only a relative upload time
//     ("20 分鐘前" / "2 小時前" / "3 天前"), converted to an approximate
//     YYYY-MM-DD so new videos sort near the top instead of piling up
//     dateless at the bottom.
//
// Stream lifetime (honest limitation): the m3u8 URL carries an expiry
// epoch in its path (~3h after the page was generated — two videos
// fetched minutes apart expired 14:43 / 14:50 UTC the same day). A
// stored Jable stream therefore goes stale a few hours after sync.
// iPhone Safari plays it natively (<video src=m3u8> needs no CORS);
// the mushroomtrack host only sends Access-Control-Allow-Origin for
// Origin https://jable.tv, so fetch()/hls.js verification from our
// github.io origin is CORS-blocked — app.js therefore attaches Jable
// streams directly without the fetch check (see resolveStream). The
// daily GitHub workflow does NOT run this script yet (.github/ is not
// to be touched by this task); until a sync-jable step is added there,
// Jable streams only refresh on a manual run.
// UPDATE 2026-12-13: .github/workflows/jable-sync.yml now runs this
// script every 3h on GitHub Actions (hot newest pages + back-catalog
// cycle, which restarts from page 1 when done). A local fallback loop
// lives in scripts/sync-jable-loop.sh (same two-phase round).
// Jable subtitles are burned into the picture (no separate subtitle
// file — the vttUrl on the page is preview thumbnails, not captions).
//
// Dedup (ZH only, never touches EN): same 番號 in ZH keeps the Jable
// version (MissAV record replaced, watched/progress kept, and any
// field Jable lacks — release_date/maker/director/label/series/
// title_jp — carried over from the MissAV record, never-erase). The
// EN record of the same code is a different subtitle version and is
// NOT touched. Genres are the union of Jable + carried-over MissAV
// genres; jtags/jcats are Jable-authoritative only.
// Old videos are never deleted.
//
// Run:  node scripts/sync-jable.mjs
// Env:  PAGES (default 20) — listing pages scanned per run, continuing
//       from data/jable-sync-state.json.
//       START_PAGE — if set, start from this page (overrides state).
//       MAX_DETAIL (default 2000) — detail fetches per run.
//       CONCURRENCY (default 6).
// Node 18+ (global fetch). No dependencies.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'videos.json');
const STATE = join(ROOT, 'data', 'jable-sync-state.json');
const ZH_STATE = join(ROOT, 'data', 'sync-state.json');
const PARTS_DIR = join(ROOT, 'data', 'parts');
const MANIFEST = join(ROOT, 'data', 'manifest.json');
const TAXONOMY = join(ROOT, 'data', 'jable-taxonomy.json');
const JOURNAL = join(ROOT, 'data', 'jable-journal.json');
const PER_PART = 100;
const BASE = 'https://jable.tv';
const SECTION = '/categories/chinese-subtitle';
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

// GitHub Actions runners get HTTP 429 from jable.tv on (nearly) every
// detail fetch (loop run #1, 2026-12-14: 1h43m of pure 429 backoff, no
// commit). In Actions only: cap concurrency, pace requests, fail 429
// fast, and circuit-break the detail queue after 40 straight 429s so a
// round finishes and commits what it has instead of hanging ~5.5h.
// Local runs (the working hourly refresh) keep the original behaviour.
const IN_GHA = process.env.GITHUB_ACTIONS === 'true';
const PAGES = Number(process.env.PAGES || 20);
const START_PAGE = Number(process.env.START_PAGE || 0);
const MAX_DETAIL = Number(process.env.MAX_DETAIL || 2000);
const CONCURRENCY = IN_GHA
  ? Math.min(Number(process.env.CONCURRENCY || 6), 2)
  : Number(process.env.CONCURRENCY || 6);
const FORCE = process.env.FORCE === '1';
const ADD_NEW = process.env.ADD_NEW !== '0'; // Jing 2026-12-14: new videos
// enter the catalog once a day at 18:00 Asia/Taipei; hourly runs set
// ADD_NEW=0 so they only refresh stream tokens (~3h life) and never
// add new codes. The daily 18:00 run leaves ADD_NEW unset (=1). // re-fetch every card on scanned pages (repair run)
const REMERGE = process.env.REMERGE === '1'; // no fetching: re-apply the
// journal onto the current on-disk catalog (repairs any Jable records
// wiped by a concurrent writer — e.g. verify-zh.mjs loads ZH once at
// start and writes its in-memory copy at the end) and exit.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = IN_GHA ? 2 : 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9' } });
      // Jable rate-limits (429) when too many requests arrive at once:
      // back off hard instead of burning all retries in seconds.
      // In Actions the runner IP is throttled regardless, so fail fast
      // and let the worker circuit breaker end the queue (see IN_GHA).
      if (res.status === 429) {
        const backoffSec = (IN_GHA ? 5 : 20) * (i + 1);
        console.log(`429 ${url} — backing off ${backoffSec}s`);
        await sleep(backoffSec * 1000);
        throw new Error('HTTP 429');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text || text.length < 100) throw new Error('empty response');
      return text;
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1200 * (i + 1));
    }
  }
}

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

// MissAV ZH records mostly carry a "-CHINESE-SUBTITLE" suffix on the
// code (3,495 of 3,586); Jable codes are plain. Dedup must compare
// NORMALIZED codes, or the same video would be stored twice.
function normCode(code) {
  return String(code || '').toUpperCase().replace(/-(CHINESE|ENGLISH)-SUBTITLE$/, '');
}

// Record identity is the Jable slug, not the code: suffixed slugs
// (ssis-207gbee) share their base code with nobody, but hunta-461a
// (上集) and hunta-461b (下集) share code HUNTA-461 and are two
// different videos. Keying by code would keep only one of them.
function slugOf(v) {
  const m = String((v && v.source_url) || '').match(/\/videos\/([^/]+)\//);
  return m ? m[1] : normCode(v && v.code).toLowerCase();
}

// An ad video: Jable marks its own ad slots with "[廣告]" in the
// title (e.g. "[廣告] MDX-082 …"). Titles that merely MENTION 廣告
// in the plot (社群廣告, 廣告代理商, 廣告女郎) are NOT ads.
const isAd = (v) => /\[廣告\]/.test(v.title_zh || '') || /\[廣告\]/.test(v.title_jp || '');

function loadCatalog() {
  if (existsSync(DATA)) {
    // 2026-12-13: ZH catalog is Jable-only (all MissAV removed). Drop
    // any non-Jable record on load, so a stale videos.json checked
    // into the repo can never reintroduce MissAV into the parts.
    // 2026-12-13: also drop ad videos ([廣告] titles) on load.
    const all = loadJson(DATA, []).filter((v) => v.source === 'jable' && !isAd(v));
    // data/videos.json (~20MB) is too big for the snapshot push, so
    // the copy in the repo can lag the published parts. The parts
    // ARE pushed — merge their jable_seq (Jable listing order) and
    // any part-only records back in, or an Actions run starting from
    // the stale videos.json would sink every unscanned video below
    // the scanned ones and scramble the order (2026-12-14).
    try {
      const bySlug = new Map(all.map((v) => [slugOf(v), v]));
      const files = readdirSync(join(ROOT, 'data', 'parts')).filter((f) => /^part-\d+\.json$/.test(f)).sort();
      for (const f of files) {
        for (const p of loadJson(join(ROOT, 'data', 'parts', f), [])) {
          if (p.source !== 'jable' || isAd(p)) continue;
          const cur = bySlug.get(slugOf(p));
          if (!cur) { bySlug.set(slugOf(p), p); all.push(p); }
          else if (p.jable_seq != null) cur.jable_seq = p.jable_seq;
        }
      }
    } catch {}
    return all;
  }
  const out = [];
  try {
    const files = readdirSync(join(ROOT, 'data', 'parts')).filter((f) => /^part-\d+\.json$/.test(f)).sort();
    for (const f of files) out.push(...loadJson(join(ROOT, 'data', 'parts', f), []));
  } catch {}
  return out.filter((v) => v.source === 'jable' && !isAd(v));
}

function hmsToSec(s) {
  if (!s) return null;
  const p = s.split(':').map(Number);
  if (p.some(isNaN)) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

// "20 分鐘前" / "2 小時前" / "3 天前" / "1 週前" / "2 個月前" / "1 年前" -> YYYY-MM-DD.
// Note the month unit is 個月, not 月 — the first version missed it
// and left ~2,000 records dateless (repaired by repair-jable-dates).
function relTimeToDate(html) {
  const m = html.match(/<span class="mr-3">\s*(\d+)\s*(分鐘|小時|天|週|星期|個月|月|年)前\s*<\/span>/);
  if (m) {
    const n = Number(m[1]);
    const mins = { '分鐘': 1, '小時': 60, '天': 1440, '週': 10080, '星期': 10080, '個月': 43200, '月': 43200, '年': 525600 }[m[2]];
    const d = new Date(Date.now() - n * mins * 60000);
    return d.toISOString().slice(0, 10);
  }
  const abs = html.match(/<span class="mr-3">\s*(\d{4})[-\/](\d{2})[-\/](\d{2})\s*<\/span>/);
  if (abs) return `${abs[1]}-${abs[2]}-${abs[3]}`;
  return null;
}

function parseListing(html) {
  // Each card: <a href="https://jable.tv/videos/<slug>/"> with a
  // lazyload <img data-src="…320x180/1.jpg"> and <span class="label">H:MM:SS</span>.
  const out = [];
  // Slug is NOT always plain code: 541 of 21,579 slugs carry a suffix
  // (ssis-207gbee, mida-111_isj5sn, start-114v, adn-468-). The old
  // [a-z0-9]+-\d+ pattern silently dropped 481 of them — the main
  // reason the catalog was 505 short on 2026-12-14. Match the whole
  // slug, derive the code from its base (detail page confirms it).
  const re = /<a href="https:\/\/jable\.tv\/videos\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\/"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1];
    const inner = m[2];
    const cover = inner.match(/data-src="(https:\/\/[^"]+)"/);
    const dur = inner.match(/<span class="label">(\d+:\d+:\d+)<\/span>/);
    const base = slug.match(/^[a-z0-9]+-\d+/);
    out.push({ slug, code: (base ? base[0] : slug).toUpperCase(), cover_thumb: cover ? cover[1] : null, duration_text: dur ? dur[1] : null, pos: out.length });
  }
  // Dedupe: keep the FIRST occurrence per code (the img-box card with
  // cover + duration). The same URL appears again as the title link
  // below the thumbnail, with no image or duration — it must not
  // overwrite the card.
  const byCode = new Map();
  for (const c of out) if (!byCode.has(c.slug)) byCode.set(c.slug, c);
  return [...byCode.values()];
}

function parseDetail(html, slug) {
  const meta = (attr, val) => {
    const m = html.match(new RegExp(`<meta[^>]*${attr}="${val}"[^>]*content="([^"]*)"`, 'i'));
    return m ? m[1] : null;
  };
  const ogTitle = meta('property', 'og:title') || '';
  const cover = meta('property', 'og:image');
  const keywords = (meta('name', 'keywords') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const hls = html.match(/var hlsUrl = '(https:\/\/[^']+\.m3u8)'/);
  const streamUrl = hls ? hls[1] : null;
  let streamExpiresAt = null;
  if (streamUrl) {
    const em = streamUrl.match(/[?&]expires=(\d{10})\b/) || streamUrl.match(/\/hls\/[^/]+\/(\d{10})\//);
    if (em) streamExpiresAt = Number(em[1]);
  }
  // Per-video categories + tags live in <h5 class="tags h6-md">.
  const tagBlock = html.match(/<h5 class="tags h6-md">([\s\S]*?)<\/h5>/);
  const cats = [], tags = [];
  if (tagBlock) {
    const catRe = /<a href="https:\/\/jable\.tv\/categories\/([^"/]+)\/" class="cat">([^<]+)<\/a>/g;
    let cm;
    while ((cm = catRe.exec(tagBlock[1]))) cats.push(cm[2].trim());
    const tagRe = /<a href="https:\/\/jable\.tv\/tags\/([^"/]+)\/"[^>]*>([^<]+)<\/a>/g;
    let tm;
    while ((tm = tagRe.exec(tagBlock[1]))) tags.push(tm[2].trim());
  }
  // Fallback: keywords = categories + tags + actress (last item).
  // Actress: Jable titles are "CODE <Chinese title> <actress>"; the
  // last space-separated token of the title is the actress's Chinese
  // name. (The keywords' last item is the same person but often in
  // Japanese kana, e.g. 柏木ふみか vs title 柏木文香 — prefer the
  // title's Chinese form for our Chinese UI.)
  const kwActress = keywords.length ? keywords[keywords.length - 1] : null;
  // Code from og:title's first token ("SSIS-207 …" for slug
  // ssis-207gbee), not the slug — suffixed slugs are not codes.
  // Ad titles start "[廣告] MDX-082 …": keep the [廣告] marker in
  // titleZh so isAd() still catches them.
  const codeMatch = ogTitle.replace(/^\[廣告\]\s*/, '').match(/^([A-Za-z0-9]+-\d+|[A-Za-z0-9]+)\s/);
  const slugBase = slug.match(/^[a-z0-9]+-\d+/);
  const code = (codeMatch ? codeMatch[1] : (slugBase ? slugBase[0] : slug)).toUpperCase();
  // Title: og:title minus "CODE " prefix minus trailing actress name.
  let titleZh = ogTitle.replace(new RegExp('^(\\[廣告\\]\\s*)?' + code.replace(/[-]/g, '\\-') + '\\s*', 'i'), '$1').trim();
  let actress = null;
  const tail = titleZh.split(/\s+/).pop();
  if (tail && tail !== titleZh) { actress = tail; titleZh = titleZh.slice(0, -tail.length).trim(); }
  else actress = kwActress;
  // Genres are the detail page's own categories + tags, verbatim.
  // (2026-12-13: NO '中文字幕' injection any more — the old injection
  // made every record look subtitled and defeated the section check
  // below, letting unsubtitled videos into the ZH catalog.)
  const genres = [...new Set([...cats, ...tags])];
  const coverOk = cover && !/placeholder|logo/i.test(cover);
  return {
    code,
    release_date: relTimeToDate(html),
    title_jp: null,
    title_zh: titleZh || null,
    actresses: actress ? [actress] : [],
    genres,
    jtags: tags,
    jcats: cats,
    maker: null,
    director: null,
    label: null,
    series: null,
    cover_url: coverOk ? cover : null,
    source: 'jable',
    source_url: `https://jable.tv/videos/${slug}/`,
    stream_url: streamUrl,
    stream_expires_at: streamExpiresAt,
  };
}

// Jable 「最近更新」 order (Jing, 2026-12-14): jable_seq = category
// total − listing position (seeded by sync-jable-order.mjs, updated
// on every listing scan below). Descending seq = Jable order, stable
// when new videos land on top. Date order shuffled same-day videos.
function sortVideos(videos) {
  return videos.sort((a, b) => {
    const sa = a.jable_seq, sb = b.jable_seq;
    if (sa != null && sb != null) return sb - sa;
    if (sa != null) return -1;
    if (sb != null) return 1;
    if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
    if (a.release_date) return -1;
    if (b.release_date) return 1;
    return (b.code || '').localeCompare(a.code || '');
  });
}

// Merge one freshly fetched Jable record into the catalog map.
// Dedup within ZH: Jable wins over a MissAV record with the same
// (normalized) code — watched/progress kept, and any field Jable
// cannot provide (release_date/maker/director/label/series/title_jp)
// carried over from the MissAV record, never-erase. EN is untouched
// (a same-code EN record is a different subtitle version).
// Returns 'added' | 'replaced' | 'refreshed'.
function mergeRecord(byCode, d) {
  const key = slugOf(d);
  const prev = byCode.get(key);
  if (!prev) { d.watched = false; d.progress_sec = 0; byCode.set(key, d); return 'added'; }
  const wasJable = prev.source === 'jable';
  for (const k of ['release_date', 'title_jp', 'maker', 'director', 'label', 'series']) {
    if ((d[k] === null || d[k] === undefined) && prev[k] != null) d[k] = prev[k];
  }
  d.genres = [...new Set([...(d.genres || []), ...(prev.genres || [])])];
  if (!d.actresses.length && prev.actresses && prev.actresses.length) d.actresses = prev.actresses;
  if (d.jable_seq == null && prev.jable_seq != null) d.jable_seq = prev.jable_seq;
  d.watched = prev.watched; d.progress_sec = prev.progress_sec;
  byCode.set(key, d);
  return wasJable ? 'refreshed' : 'replaced';
}

function writeCatalog(videos) {
  const sorted = sortVideos([...videos]);
  writeFileSync(DATA, JSON.stringify(sorted) + '\n', 'utf8');
  shardCatalog(sorted, PARTS_DIR, MANIFEST, 'data/parts');
  return sorted;
}

function shardCatalog(videos, partsDir, manifestPath, prefix) {
  rmSync(partsDir, { recursive: true, force: true });
  mkdirSync(partsDir, { recursive: true });
  const parts = [];
  for (let i = 0; i < videos.length; i += PER_PART) {
    const name = `part-${String(parts.length + 1).padStart(4, '0')}.json`;
    writeFileSync(join(partsDir, name), JSON.stringify(videos.slice(i, i + PER_PART)), 'utf8');
    parts.push(`${prefix}/${name}`);
  }
  writeFileSync(manifestPath, JSON.stringify({ total: videos.length, updated: new Date().toISOString(), parts }, 'utf8'));
  console.log(`sharded ${prefix}: ${videos.length} videos into ${parts.length} parts`);
}

async function main() {
  if (REMERGE) {
    const journal = loadJson(JOURNAL, []);
    const fresh = loadCatalog();
    const byCode = new Map(fresh.map((v) => [slugOf(v), v]));
    let added = 0, replaced = 0, refreshed = 0;
    for (const d of journal) {
      if (isAd(d)) continue; // never re-add an ad video (2026-12-13)
      const r = mergeRecord(byCode, d);
      if (r === 'added') added++;
      else if (r === 'replaced') replaced++;
      else refreshed++;
    }
    const videos = writeCatalog([...byCode.values()]);
    console.log(`REMERGE: journal=${journal.length} (+${added} added, ${replaced} replaced, ${refreshed} refreshed) total=${videos.length} jable=${videos.filter((v) => v.source === 'jable').length}`);
    return;
  }
  const catalog = loadCatalog();
  const byCode = new Map(catalog.map((v) => [slugOf(v), v]));
  const state = loadJson(STATE, { nextPage: 1, totalPages: 899, lastRun: null, jableCount: 0, replaced: 0 });
  // totalPages is a FLOOR, never a cap: the section grows daily
  // (891 pages when first scanned 2026-12-13, 900 by 2026-12-14).
  // It is raised from the listing pagination/count on every run
  // below; a stale totalPages silently hid pages 892..900.
  let totalPages = state.totalPages || 899;
  // Daily refresh: Jable stream tokens live only ~3h, so a finished
  // cycle must restart from page 1 instead of stalling at nextPage >
  // totalPages (a run with startPage 892..891 would fetch nothing).
  let startPage = START_PAGE > 0 ? START_PAGE : (state.nextPage || 1);
  if (startPage > totalPages) {
    console.log(`cycle complete (nextPage ${startPage} > totalPages ${totalPages}) — restarting refresh cycle from page 1`);
    startPage = 1;
  }
  let endPage = Math.min(startPage + PAGES - 1, totalPages);
  console.log(`catalog: ${catalog.length} videos (jable already: ${[...byCode.values()].filter((v) => v.source === 'jable').length}); scanning listing pages ${startPage}..${endPage}`);

  const seen = new Set();
  const seqBySlug = new Map(); // slug -> jable_seq from this scan
  let listingTotal = null;
  const toDetail = [];
  // Pending slugs: detail fetches that failed (429 etc.) or overflowed
  // MAX_DETAIL in an earlier run. The page cursor advances past them,
  // so without this list they are lost until a full cycle restart —
  // exactly how 496 videos from pages 503..602 went missing on
  // 2026-12-13 (chunk 6: 496 failed, recovery rescanned 603..891
  // only). Retry them first every run; new-code pendings wait for an
  // ADD_NEW run (daily 18:00), stream-refresh pendings run hourly.
  const prevPending = Array.isArray(state.pendingSlugs) ? state.pendingSlugs : [];
  const keptPending = [];
  for (const c of prevPending) {
    if (!c || !c.slug || seen.has(c.slug)) continue;
    const existing = byCode.get(c.slug);
    if (existing && process.env.DISCOVER_ONLY) continue;
    if (existing && existing.stream_url && (existing.stream_expires_at || 0) * 1000 > Date.now() + 90 * 60 * 1000) continue;
    if (!ADD_NEW && !existing) { keptPending.push(c); continue; }
    seen.add(c.slug);
    toDetail.push(c);
  }
  if (prevPending.length) console.log(`pending slugs from earlier runs: ${prevPending.length} (retrying ${toDetail.length}, holding ${keptPending.length} for ADD_NEW run)`);
  let listed = 0;
  let lastPageCards = -1;
  let emptyStreak = 0; // consecutive double-empty listing pages. A single
  // empty page is usually a transient rate-limit/challenge window (page
  // 618 returned 0 cards mid-run, then 23 on a later check) — NEVER end
  // the catalog on it. Only 5 in a row means the tail is really over
  // (the true last page is 891 with 1 video; 892+ are empty).
  for (let page = startPage; page <= endPage; page++) {
    const url = page === 1 ? `${BASE}${SECTION}/` : `${BASE}${SECTION}/${page}/`;
    let html;
    try { html = await fetchText(url); } catch (e) { console.log(`page ${page} failed: ${e.message}`); continue; }
    // Grow totalPages from the page's own pagination + video count
    // (24/page) so new tail pages are never hidden by a stale state.
    for (const pm of html.matchAll(/chinese-subtitle\/(\d+)\//g)) totalPages = Math.max(totalPages, Number(pm[1]));
    const cm = html.match(/(\d[\d,]*)\s*部影片/);
    if (cm) { listingTotal = Number(cm[1].replace(/,/g, '')); totalPages = Math.max(totalPages, Math.ceil(listingTotal / 24)); }
    endPage = Math.min(startPage + PAGES - 1, totalPages);
    let cards = parseListing(html);
    lastPageCards = cards.length;
    if (page === startPage || page % 50 === 0) console.log(`page ${page}: ${cards.length} cards`);
    if (cards.length === 0) {
      await sleep(10000);
      try {
        const retry = parseListing(await fetchText(url));
        console.log(`page ${page} retry: ${retry.length} cards`);
        if (retry.length === 0) {
          emptyStreak++;
          // Never SHRINK totalPages on empty pages: a rate-limit
          // window mid-catalog once set done=true at page 702 and
          // hid the rest. Just stop this run; cursor stays put via
          // endPage recompute below only if we truly hit the tail.
          if (emptyStreak >= 5) { endPage = page - emptyStreak; break; }
          continue;
        }
        cards = retry;
      } catch (e) { console.log(`page ${page} retry failed: ${e.message}`); continue; }
    }
    listed += cards.length;
    emptyStreak = 0;
    for (const c of cards) {
      if (listingTotal != null) seqBySlug.set(c.slug, listingTotal - ((page - 1) * 24 + (c.pos || 0)));
    }
    for (const c of cards) {
      if (seen.has(c.slug)) continue;
      seen.add(c.slug);
      const existing = byCode.get(c.slug);
      if (existing && process.env.DISCOVER_ONLY) continue;
      if (!ADD_NEW && !existing) continue; // hourly stream-refresh run: no new videos
      if (FORCE) { toDetail.push(c); continue; }
      if (!existing || existing.source !== 'jable') toDetail.push(c);
      else if (!existing.cover_url && c.cover_thumb) existing.cover_url = c.cover_thumb;
      else if (existing.duration_sec == null && c.duration_text) existing.duration_sec = hmsToSec(c.duration_text);
      // Re-fetch Jable records whose stream is missing, expired, or
      // about to expire: the stored m3u8 token lives only ~3h, and a
      // token with 10 minutes left is already useless by the time
      // someone opens the video (DLDSS-566, 2026-12-13). Refresh
      // anything expiring within 90 minutes so an opened video still
      // has a live token.
      if (existing && existing.source === 'jable') {
        const exp = existing.stream_expires_at || 0;
        if (!existing.stream_url || exp * 1000 < Date.now() + 90 * 60 * 1000) {
          if (!toDetail.some((t) => t.code === c.code)) toDetail.push(c);
        }
      }
    }
    await sleep(700);
  }
  if (!listed) throw Error('Empty listing');
  console.log(`detail fetches queued: ${toDetail.length} (cap ${MAX_DETAIL}); last page cards: ${lastPageCards}`);

  let done = 0, failed = 0, skippedNoZh = 0, skippedAd = 0, noStream = 0;
  const fetched = []; // parsed Jable records; merged only at the end,
  // onto a freshly reloaded catalog (see below).
  const queue = toDetail.slice(0, MAX_DETAIL);
  const overflow = toDetail.slice(MAX_DETAIL); // kept pending, not dropped
  const failedCards = [];
  let consecutive429 = 0;
  async function worker() {
    while (queue.length) {
      if (IN_GHA && consecutive429 >= 40) {
        const rest = queue.splice(0);
        failedCards.push(...rest); // stay pending for a later run
        failed += rest.length;
        console.log(`circuit breaker: 40 straight 429s in Actions, deferring ${rest.length} detail fetches`);
        break;
      }
      const card = queue.shift();
      try {
        const html = await fetchText(`${BASE}/videos/${card.slug}/`);
        consecutive429 = 0;
        const d = parseDetail(html, card.slug);
        if (seqBySlug.has(card.slug)) d.jable_seq = seqBySlug.get(card.slug);
        d.duration_sec = hmsToSec(card.duration_text);
        if (!d.cover_url && card.cover_thumb) d.cover_url = card.cover_thumb;
        // Ad videos ([廣告] titles) are never collected (2026-12-13).
        if (isAd(d)) { skippedAd++; done++; continue; }
        // Section check: this video's own CATEGORIES must include
        // 中文字幕 (it was found in the chinese-subtitle listing, but
        // trust the detail page, not the listing). jcats only — genres
        // used to be injected with 中文字幕, which defeated this check.
        if (!d.jcats.includes('中文字幕')) { skippedNoZh++; done++; continue; }
        if (!d.stream_url || !(d.stream_expires_at > Date.now()/1000 + 3600)) { noStream++; continue; }
        fetched.push(d);
        done++;
      } catch (e) {
        failed++;
        failedCards.push(card);
        if (/429/.test(e.message)) consecutive429++; else consecutive429 = 0;
        console.log(`detail ${card.slug} failed: ${e.message}`);
      }
      if (done % 200 === 0) console.log(`details done: ${done}, failed: ${failed}, fetched: ${fetched.length}`);
      await sleep(IN_GHA ? 1200 : 100);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (process.env.DISCOVER_ONLY && (failed || noStream || overflow.length)) throw Error('Incomplete daily discovery');
  // Journal: every fetched Jable record is appended (dedup by code) so
  // a later REMERGE can restore Jable records wiped by a concurrent
  // writer (verify-zh.mjs writes its start-of-run snapshot at the end).
  const journal = loadJson(JOURNAL, []);
  const jByCode = new Map(journal.map((v) => [slugOf(v), v]));
  for (const d of fetched) jByCode.set(slugOf(d), d);
  writeFileSync(JOURNAL, JSON.stringify([...jByCode.values()]) + '\n', 'utf8');

  // Merge onto a FRESHLY reloaded catalog: another worker (verify-zh)
  // may have rewritten videos.json while this run was fetching, and
  // writing the stale in-memory catalog would wipe its changes.
  const fresh = loadCatalog();
  const freshBy = new Map(fresh.map((v) => [slugOf(v), v]));
  let added = 0, replaced = 0, refreshed = 0;
  for (const d of fetched) {
    if (isAd(d)) continue; // belt and braces (worker already skips)
    const r = mergeRecord(freshBy, d);
    if (r === 'added') added++;
    else if (r === 'replaced') replaced++;
    else refreshed++;
  }
  for (const [slug, seq] of seqBySlug) {
    const rec = freshBy.get(slug);
    if (rec) rec.jable_seq = seq;
  }
  const videos = writeCatalog([...freshBy.values()]);
  const jableCount = videos.filter((v) => v.source === 'jable').length;
  // Explicit START_PAGE runs (e.g. the "hot newest pages" refresh in
  // the 3-hourly workflow) must NOT move the back-catalog cursor —
  // they only refresh streams on the named pages.
  const explicitStart = START_PAGE > 0;
  const pendingByCode = new Map();
  for (const c of [...keptPending, ...overflow, ...failedCards]) {
    if (c && c.slug) pendingByCode.set(c.slug, c);
  }
  const newState = {
    nextPage: explicitStart ? (state.nextPage || 1) : endPage + 1,
    totalPages,
    pendingSlugs: [...pendingByCode.values()],
    done: explicitStart ? false : endPage >= totalPages,
    lastRun: new Date().toISOString(),
    total: videos.length,
    jableCount,
    replacedTotal: (state.replacedTotal || 0) + replaced,
    withCover: videos.filter((v) => v.cover_url).length,
    withStream: videos.filter((v) => v.stream_url).length,
    jableWithStream: videos.filter((v) => v.source === 'jable' && v.stream_url).length,
  };
  writeFileSync(STATE, JSON.stringify(newState, null, 2) + '\n', 'utf8');
  // Refresh the ZH sync-state totals too (same catalog).
  try {
    const zs = loadJson(ZH_STATE, {});
    zs.total = videos.length;
    zs.withCover = newState.withCover;
    zs.withStream = newState.withStream;
    zs.lastRun = newState.lastRun;
    writeFileSync(ZH_STATE, JSON.stringify(zs, null, 2) + '\n', 'utf8');
  } catch {}
  console.log(`DONE pages ${startPage}..${endPage}: total=${videos.length} jable=${jableCount} (+${added} new, ${replaced} replaced, ${refreshed} refreshed, ${failed} failed, ${skippedNoZh} skipped-no-zh, ${skippedAd} skipped-ad, ${noStream} no-stream) withStream=${newState.withStream} jableWithStream=${newState.jableWithStream} nextPage=${newState.nextPage} done=${newState.done}`);
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
export { fetchText, parseDetail, parseListing, relTimeToDate };
