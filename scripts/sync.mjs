// *** DISABLED 2026-12-13 (Jing: remove ALL ThisAV/MissAV videos). ***
// This script used to fetch the MissAV Chinese-subtitle section into
// data/videos.json. It now exits immediately WITHOUT touching any file,
// so the daily GitHub workflow (.github/workflows/daily-sync.yml) can
// no longer add MissAV videos back. The ZH catalog is Jable-only and
// is maintained by scripts/sync-jable.mjs (+ the uncensored zone by
// scripts/sync-jable-uncensored.mjs). File kept for traceability —
// do NOT delete it, and do NOT re-enable it without Jing's say-so.
// AAVV standalone catalog sync.
// Fetches the MissAV Chinese-subtitle section (https://missav.living/
// chinese-subtitle, the index of the dm339 Chinese-subtitle collection)
// via the missav.living mirror (no Cloudflare block), parses listing +
// detail pages, unpacks the packed player script to get the surrit HLS
// playlist, and merges never-erase into data/videos.json, newest first.
// The section is paginated to ~2000 pages x 12 videos/page (~24,000
// videos); each run scans the newest pages plus a resumable back-catalog
// slice (data/sync-state.json backPage) so the archive keeps growing
// until the whole section is collected. There is NO total cap: 20,000 is
// a milestone, not a limit — once the back catalog is exhausted the daily
// runs keep adding new releases on top, past 20,000. Old videos are
// never deleted.
//
// Section definition (2026-12-13, Jing's correction): a video is
// Chinese-section iff its OWN tags / notes / title show "中文字幕"
// (raw 類型 / 標籤 / 標題 / og:title); otherwise it is English-section.
// The listing it was found in is NOT the definition. hasZhSub()
// classifies every fetched video by ITS OWN detail page.
//
// The tag is PER-VERSION (per detail page), not per-video: ROE-542's
// chinese-subtitle page lists 類型 ['中文字幕', ...] while its
// english-subtitle page lists the same genres WITHOUT 中文字幕. So a
// video with both subtitle versions belongs in BOTH sections (ZH
// record = chinese-subtitle page/stream, EN record = english-subtitle
// page/stream). This script therefore NEVER touches the EN catalog:
// a video whose ZH page lacks 中文字幕 is simply skipped for ZH.
// Genres are stored RAW (the source 類型, verbatim, no injection).
// Run:  node scripts/sync.mjs
// Env:  NEW_PAGES (default 2) — newest listing pages scanned every run.
//       BACK_PAGES (default 8) — back-catalog pages scanned per run,
//       continuing from data/sync-state.json so the archive grows daily.
//       MAX_DETAIL (default 400) — detail fetches per run (safety cap).
//       CONCURRENCY (default 4).
//       RANGE_START / RANGE_END — if set, scan only that listing-page
//       range (parallel backfill worker); OUT_FILE then receives the
//       merged catalog for that range and NO_STATE skips the state file.
// Node 18+ (global fetch). No dependencies.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// DISABLED 2026-12-13 — see the header comment. Exits before doing
// anything, so the daily workflow can never re-add MissAV videos.
console.log('sync.mjs is disabled (2026-12-13: MissAV removed, catalog is Jable-only) — exiting without changes.');
process.exit(0);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'videos.json');
const STATE = join(ROOT, 'data', 'sync-state.json');
const PARTS_DIR = join(ROOT, 'data', 'parts');
const MANIFEST = join(ROOT, 'data', 'manifest.json');
const PER_PART = 100;
const BASE = 'https://missav.living';
// The Chinese-subtitle section index. It is REALLY paginated
// (?page=1..~2000, 12 videos/page, newest first) — unlike /dm339, whose
// ?page= param is ignored and only ever shows a rotating ~40-video window.
const SECTION = '/chinese-subtitle';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const NEW_PAGES = Number(process.env.NEW_PAGES || 2);
const BACK_PAGES = Number(process.env.BACK_PAGES || 8);
const MAX_DETAIL = Number(process.env.MAX_DETAIL || 400);
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);
const RANGE_START = Number(process.env.RANGE_START || 0);
const RANGE_END = Number(process.env.RANGE_END || 0);
const OUT_FILE = process.env.OUT_FILE || null;
const NO_STATE = process.env.NO_STATE === '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      // The mirror intermittently returns an empty body under parallel
      // load; treat it as a failure so the retry loop re-fetches it.
      if (!text || text.length < 100) throw new Error('empty response');
      return text;
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(800 * (i + 1));
    }
  }
}

function stripTags(s) {
  return s.replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

// ---- Dean Edwards packer unpack (the player script is eval(packed)) ----
function unpackPacked(src) {
  // The packed payload contains escaped quotes (\'), so capture with a
  // quote-aware pattern instead of a naive non-greedy one.
  const m = src.match(/eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('((?:[^'\\]|\\.)*)',(\d+),(\d+),'((?:[^'\\]|\\.)*)'\.split\('\|'\)/);
  if (!m) return null;
  let p = m[1].replace(/\\'/g, "'");
  const a = Number(m[2]);
  let c = Number(m[3]);
  const k = m[4].replace(/\\'/g, "'").split('|');
  const e = (n) => n.toString(a);
  const dict = {};
  const rev = (n) => {
    // toString(36) style lookup used by the packer
    let s = '';
    let x = n;
    do { s = '0123456789abcdefghijklmnopqrstuvwxyz'[x % a] + s; x = Math.floor(x / a); } while (x > 0);
    return s;
  };
  while (c--) {
    const key = rev(c);
    dict[key] = k[c] || key;
  }
  // replace word-boundary tokens, longest keys first to avoid partial hits
  const keys = Object.keys(dict).sort((x, y) => y.length - x.length);
  for (const key of keys) {
    p = p.replace(new RegExp('\\b' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g'), dict[key]);
  }
  return p;
}

function extractStream(html) {
  // 1) direct m3u8 in page
  let m = html.match(/https:\/\/[a-z0-9.\-]*surrit[^"'\s]*\.m3u8/);
  if (m) return m[0];
  // 2) packed player script — unpack from the FULL page HTML; do not
  // pre-truncate the eval(...) call (its body contains "))" early).
  const unpacked = unpackPacked(html);
  if (unpacked) {
    m = unpacked.match(/https:\/\/[a-z0-9.\-]*surrit[^"'\s\\]*\.m3u8/);
    if (m) return m[0];
    m = unpacked.match(/https:[^'"]*playlist\.m3u8/);
    if (m) return m[0];
  }
  return null;
}

function parseDetail(html, slug) {
  const og = (prop) => {
    const m = html.match(new RegExp(`<meta[^>]*property="${prop}"[^>]*content="([^"]*)"`, 'i'));
    return m ? m[1] : null;
  };
  const cover = og('og:image');
  const ogTitle = og('og:title') || '';
  // Info block: each row is <div class="text-secondary"><span>LABEL:</span>
  // ...value links...</div>. Multi-value rows (類型, 女優) list EVERY
  // value as its own <a> — the old text-line parser only ever took the
  // first line after the label, so 3,505 of 3,647 videos ended up with
  // just ["中文字幕"] and multi-actress videos lost actresses. Parse the
  // divs and collect ALL values per row.
  const noScript = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ');
  const infoRows = {};
  {
    const rowRe = /<div class="text-secondary">\s*<span>([^<]+):<\/span>([\s\S]*?)<\/div>/g;
    let m;
    while ((m = rowRe.exec(noScript))) {
      const label = m[1].trim();
      if (infoRows[label]) continue; // first occurrence is the info block
      const inner = m[2];
      const vals = [];
      const linkRe = /<a[^>]*>([^<]*)<\/a>/g;
      let lm;
      while ((lm = linkRe.exec(inner))) { const t = lm[1].trim(); if (t) vals.push(t); }
      if (!vals.length) {
        const txt = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (txt) vals.push(txt);
      }
      infoRows[label] = vals;
    }
  }
  // Fallback: old text-line approach, for mirror layouts without the divs.
  const start = noScript.indexOf('發行日期');
  const infoHtml = start >= 0 ? noScript.slice(start, start + 6000) : '';
  const infoText = stripTags(infoHtml).split('\n').map((s) => s.trim()).filter(Boolean);
  const field = (label) => {
    if (infoRows[label] && infoRows[label].length) return infoRows[label][0];
    const i = infoText.findIndex((t) => t === label || t.startsWith(label + ':') || t === label + ':');
    if (i < 0) return null;
    let v = infoText[i].replace(/^[^:]*:\s*/, '');
    if (!v && infoText[i + 1]) v = infoText[i + 1];
    return v || null;
  };
  const listField = (label) => {
    if (infoRows[label] && infoRows[label].length) return infoRows[label];
    const v = field(label);
    if (!v) return [];
    return v.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
  };
  const code = (field('番號') || slug.replace(/-/g, '-').toUpperCase()).toUpperCase();
  const titleJp = field('標題') || null;
  // og:title is "CODE zh-title - actress"; derive zh title from it.
  let titleZh = null;
  if (ogTitle) {
    let t = ogTitle.replace(new RegExp('^' + code + '\\s*', 'i'), '');
    t = t.replace(/\s*-\s*[^-]+$/, '');
    titleZh = t.trim() || null;
  }
  const coverOk = cover && !/now_printing|logo-square|placeholder/i.test(cover);
  return {
    code,
    release_date: field('發行日期') || null,
    title_jp: titleJp,
    title_zh: titleZh,
    actresses: listField('女優'),
    // Genres are stored RAW (source 類型 verbatim). Section membership
    // is decided by hasZhSub(), not by editing the genres.
    genres: listField('類型'),
    maker: field('發行商') || null,
    director: field('導演') || null,
    label: field('標籤') || null,
    series: field('系列') || null,
    cover_url: coverOk ? cover : null,
    source_url: `https://missav.ai/${slug}-chinese-subtitle`,
    stream_url: extractStream(html),
  };
}

function parseListing(html) {
  // Each card is a <div class="thumbnail group">…</div> block.
  // Section links are https://missav.living/<slug>-chinese-subtitle.
  const blocks = html.split('class="thumbnail group"').slice(1);
  const out = [];
  for (const b of blocks) {
    const href = b.match(/href="https:\/\/missav\.living\/([a-z0-9]+-\d+)-chinese-subtitle"/);
    if (!href) continue;
    const slug = href[1];
    const cover = b.match(/data-src="(https:\/\/[^"]+)"/);
    const dur = b.match(/(\d+:\d+:\d+)\s*<\/span>/);
    const titleMatch = b.match(/class="text-secondary[^"]*"[^>]*>\s*([^<]+)</);
    out.push({
      slug,
      code: slug.toUpperCase(),
      cover_thumb: cover ? cover[1] : null,
      duration_text: dur ? dur[1] : null,
      list_title: titleMatch ? titleMatch[1].trim() : null,
    });
  }
  return out;
}

function hmsToSec(s) {
  if (!s) return null;
  const p = s.split(':').map(Number);
  if (p.some(isNaN)) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

function loadCatalog() {
  const fromParts = () => {
    // Fallback: rebuild from sharded parts (e.g. when videos.json was
    // never pushed because it is too large for the Contents API).
    // The site loads manifest + parts, so the parts ARE the catalog.
    const out = [];
    try {
      const files = readdirSync(join(ROOT, 'data', 'parts')).filter((f) => /^part-\d+\.json$/.test(f)).sort();
      for (const f of files) out.push(...loadJson(join(ROOT, 'data', 'parts', f), []));
    } catch {}
    return out;
  };
  if (existsSync(DATA)) {
    const v = loadJson(DATA, []);
    // Guard (2026-12-13, Jable import): videos.json is now ~19 MB and
    // can no longer be pushed through the snapshot API (16 MiB cap), so
    // the copy in the repo may lag behind data/parts. If the manifest
    // says the catalog is bigger than videos.json, the parts win —
    // otherwise the next daily sync would load the stale videos.json,
    // re-shard from it, and wipe every record that only exists in
    // parts (all 20,972 Jable videos).
    try {
      const man = loadJson(MANIFEST, null);
      if (man && man.total > v.length) {
        console.log(`videos.json stale (${v.length} < manifest ${man.total}): rebuilding from parts`);
        return fromParts();
      }
    } catch {}
    return v;
  }
  return fromParts();
}

// Section rule (2026-12-13): Chinese-section iff the video's OWN tags /
// notes / title show "中文字幕". Genres are raw, so this is a real check.
function hasZhSub(d) {
  const hay = [...(d.genres || []), d.label || '', d.title_jp || '', d.title_zh || ''].join(' ');
  return hay.includes('中文字幕');
}

// Codes differ in suffix between sections (ZH codes often carry
// '-CHINESE-SUBTITLE'); all key variants for one video.
function codeKeys(code) {
  const c = String(code || '').toUpperCase();
  const n = c.replace(/-(CHINESE|ENGLISH)-SUBTITLE$/, '');
  return [...new Set([c, n, `${n}-CHINESE-SUBTITLE`, `${n}-ENGLISH-SUBTITLE`])];
}
function findIn(map, code) {
  for (const k of codeKeys(code)) if (map.has(k)) return map.get(k);
  return undefined;
}
function deleteKeys(map, code) {
  const gone = [];
  for (const k of codeKeys(code)) if (map.has(k)) { map.delete(k); gone.push(k); }
  return gone;
}

function sortVideos(videos) {
  return videos.sort((a, b) => {
    if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
    if (a.release_date) return -1;
    if (b.release_date) return 1;
    return (b.code || '').localeCompare(a.code || '');
  });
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
  writeFileSync(manifestPath, JSON.stringify({
    total: videos.length,
    updated: new Date().toISOString(),
    parts,
  }, 'utf8'));
  console.log(`sharded ${prefix}: ${videos.length} videos into ${parts.length} parts`);
}

async function main() {
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  const catalog = loadCatalog();
  const byCode = new Map(catalog.map((v) => [v.code, v]));
  const state = loadJson(STATE, { backPage: 3, lastRun: null, total: catalog.length });
  const rangeMode = RANGE_START > 0 && RANGE_END >= RANGE_START;
  let skippedEn = 0; // fetched videos whose ZH page lacks 中文字幕

  // Pages to scan: newest first, then back-catalog continuation (unless
  // the back catalog is already exhausted — then only newest pages).
  // Range mode (parallel backfill): scan exactly that page range.
  const pages = [];
  if (rangeMode) {
    for (let p = RANGE_START; p <= RANGE_END; p++) pages.push(p);
  } else {
    for (let p = 1; p <= NEW_PAGES; p++) pages.push(p);
    if (!state.backDone) for (let p = state.backPage; p < state.backPage + BACK_PAGES; p++) pages.push(p);
  }
  console.log(`catalog: ${catalog.length} videos; scanning pages ${pages.join(',')}`);

  const seen = new Set();
  const toDetail = [];
  let backExhausted = false;
  let emptyStreak = 0;
  for (const page of pages) {
    const url = `${BASE}${SECTION}?page=${page}`;
    let html;
    try { html = await fetchText(url); } catch (e) { console.log(`page ${page} failed: ${e.message}`); continue; }
    let cards = parseListing(html);
    console.log(`page ${page}: ${cards.length} cards`);
    if (cards.length === 0) {
      // Save the card-less page for diagnosis (throttle/challenge page?).
      try { writeFileSync(`/tmp/empty-page-${page}.html`, html); } catch {}
    }
    // A back-catalog page with 0 cards means we may have passed the last
    // page — but the mirror also serves card-less pages transiently when
    // throttled, so wait and re-fetch once before counting it, and only
    // stop after 5 consecutive empty back pages.
    if (cards.length === 0 && page > NEW_PAGES) {
      await sleep(15000);
      try {
        const retryCards = parseListing(await fetchText(url));
        console.log(`page ${page} retry: ${retryCards.length} cards`);
        if (retryCards.length > 0) { cards = retryCards; emptyStreak = 0; }
        else {
          emptyStreak++;
          if (emptyStreak >= 5) { backExhausted = true; break; }
          continue;
        }
      } catch (e) {
        console.log(`page ${page} retry failed: ${e.message}`);
        emptyStreak++;
        if (emptyStreak >= 5) { backExhausted = true; break; }
        continue;
      }
    }
    emptyStreak = 0;
    let fresh = 0;
    for (const c of cards) {
      if (seen.has(c.code)) continue;
      seen.add(c.code);
      const existing = byCode.get(c.code);
      if (!existing) { toDetail.push(c); fresh++; }
      else if (!existing.cover_url && c.cover_thumb) { existing.cover_url = c.cover_thumb; }
      else if (existing.duration_sec == null && c.duration_text) { existing.duration_sec = hmsToSec(c.duration_text); }
      // Backfill: videos already stored without a stream (or cover) get
      // re-fetched so daily syncs repair them instead of leaving them empty.
      if (existing && (!existing.stream_url || !existing.cover_url)) {
        if (!toDetail.some((t) => t.code === c.code)) toDetail.push(c);
      }
    }
    console.log(`page ${page}: ${fresh} new`);
    await sleep(1200);
  }
  console.log(`detail fetches queued: ${toDetail.length} (cap ${MAX_DETAIL})`);

  // Fetch details with limited concurrency.
  let done = 0, failed = 0;
  const queue = toDetail.slice(0, MAX_DETAIL);
  async function worker() {
    while (queue.length) {
      const card = queue.shift();
      try {
        const html = await fetchText(`${BASE}/${card.slug}-chinese-subtitle`);
        const d = parseDetail(html, card.slug);
        d.duration_sec = hmsToSec(card.duration_text);
        if (!d.cover_url && card.cover_thumb) d.cover_url = card.cover_thumb;
        // Classify by the tag rule (this video's OWN ZH page). A video
        // whose ZH page lacks 中文字幕 is NOT a ZH video: skip it for
        // ZH (never touch the EN catalog — the EN sync owns EN records;
        // a video can legitimately live in both sections, one record
        // per subtitle version). Already-stored ZH records are kept.
        if (!rangeMode && !hasZhSub(d)) {
          skippedEn++;
          done++;
          continue;
        }
        const prev = findIn(byCode, d.code);
        if (prev) {
          // Merge never-erase: keep existing watched/progress and any
          // non-null field the fresh parse could not provide.
          for (const [k, v] of Object.entries(prev)) {
            if (v !== null && v !== undefined && (d[k] === null || d[k] === undefined || (Array.isArray(d[k]) && d[k].length === 0 && Array.isArray(v) && v.length))) d[k] = v;
          }
          d.watched = prev.watched; d.progress_sec = prev.progress_sec;
        } else { d.watched = false; d.progress_sec = 0; }
        deleteKeys(byCode, d.code);
        byCode.set(d.code, d);
        done++;
      } catch (e) {
        failed++;
        console.log(`detail ${card.slug} failed: ${e.message}`);
      }
      if (done % 20 === 0) console.log(`details done: ${done}, failed: ${failed}`);
      await sleep(150);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const videos = sortVideos([...byCode.values()]);
  writeFileSync(OUT_FILE || DATA, JSON.stringify(videos) + '\n', 'utf8');
  if (NO_STATE) {
    console.log(`DONE: total=${videos.length} (+${done} new, ${failed} failed) withCover=${videos.filter((v) => v.cover_url).length} withStream=${videos.filter((v) => v.stream_url).length} (range mode, state untouched)`);
    return;
  }
  // Normal mode: shard ZH here too (the workflow's shard.mjs step is
  // now redundant but harmless).
  shardCatalog(videos, PARTS_DIR, MANIFEST, 'data/parts');
  const newState = {
    backPage: backExhausted ? state.backPage : state.backPage + BACK_PAGES,
    backDone: backExhausted || state.backDone || false,
    lastRun: new Date().toISOString(),
    total: videos.length,
    withCover: videos.filter((v) => v.cover_url).length,
    withStream: videos.filter((v) => v.stream_url).length,
  };
  writeFileSync(STATE, JSON.stringify(newState, null, 2) + '\n', 'utf8');
  console.log(`DONE: total=${videos.length} (+${done} new, ${failed} failed) withCover=${newState.withCover} withStream=${newState.withStream} nextBackPage=${newState.backPage} backDone=${newState.backDone} skippedEn=${skippedEn}`);
}

import { pathToFileURL } from 'node:url';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
export { parseDetail, parseListing, extractStream, unpackPacked, hasZhSub };
