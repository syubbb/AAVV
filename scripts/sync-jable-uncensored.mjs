// AAVV Jable 無碼區 (uncensored) sync — owns the 無碼區 catalog.
// Fetches the Jable 無碼解放 section (https://jable.tv/categories/
// uncensored — 265 videos on 2026-12-13, 12 listing pages x 24) and
// builds data/en-videos.json + data/en-parts + data/en-manifest.json.
// This REPLACED the old MissAV English/no-subtitle section on
// 2026-12-13 (Jing: remove ALL ThisAV/MissAV videos, both sections;
// the old section becomes 無碼區 with Jable 無碼影片).
//
// How 無碼 is recognised (verified live 2026-12-13, not guessed):
// Jable has a standalone category "無碼解放" (slug `uncensored`,
// https://jable.tv/categories/uncensored/). A video is 無碼 iff its
// OWN detail page lists 無碼解放 among its categories (jcats).
// The listing is only discovery — the detail page decides.
// Uncensored videos WITH 中文字幕 are ALSO in the 中文區 catalog
// (same record, copied from data/videos.json); uncensored videos
// WITHOUT 中文字幕 live only here.
//
// Merge rules:
//   - Codes in the ZH catalog with jcats 無碼解放: copy the ZH record
//     verbatim (its stream is refreshed every ~2h by the sync-jable
//     loop, so no detail fetch is needed here).
//   - Codes only in this zone: fetch the detail page every run, so
//     their ~3h stream tokens stay fresh.
//   - New codes: fetch the detail page.
//   - NEVER erase: a Jable record that left the listing stays.
//   - Non-Jable records are ALWAYS dropped (this file is Jable-only
//     by construction — the anti-addback guarantee for the EN zone).
//   - CLEAN=1: rebuild from the listing only (surgery mode).
// Watched/progress are preserved from the previous EN record.
//
// Run:  node scripts/sync-jable-uncensored.mjs
// Env:  PAGES (default 0 = scan until the listing ends),
//       MAX_DETAIL (default 1000), CONCURRENCY (default 6),
//       CLEAN=1 (rebuild from listing only).
// Node 18+ (global fetch). No dependencies.

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ZH_DATA = join(ROOT, 'data', 'videos.json');
const EN_DATA = join(ROOT, 'data', 'en-videos.json');
const EN_PARTS = join(ROOT, 'data', 'en-parts');
const EN_MANIFEST = join(ROOT, 'data', 'en-manifest.json');
const EN_STATE = join(ROOT, 'data', 'en-sync-state.json');
const EN_QUEUE = join(ROOT, 'data', 'en-whisper-queue.json');
const PER_PART = 100;
const BASE = 'https://jable.tv';
const SECTION = '/categories/uncensored';
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

// GitHub Actions runners get HTTP 429 from jable.tv on (nearly) every
// detail fetch (loop run #1, 2026-12-14). In Actions only: cap
// concurrency, pace requests, fail 429 fast, circuit-break after 40
// straight 429s. Local runs keep the original behaviour. See
// sync-jable.mjs IN_GHA.
const IN_GHA = process.env.GITHUB_ACTIONS === 'true';
const PAGES = Number(process.env.PAGES || 0);
const MAX_DETAIL = Number(process.env.MAX_DETAIL || 1000);
const CONCURRENCY = IN_GHA
  ? Math.min(Number(process.env.CONCURRENCY || 6), 2)
  : Number(process.env.CONCURRENCY || 6);
const CLEAN = process.env.CLEAN === '1';
const ADD_NEW = process.env.ADD_NEW !== '0'; // see sync-jable.mjs:
// hourly runs ADD_NEW=0 (stream refresh only), daily 18:00 adds new.

// An ad video: Jable marks its own ad slots with "[廣告]" in the
// title. Titles that merely MENTION 廣告 in the plot are NOT ads.
const isAd = (v) => /\[廣告\]/.test(v.title_zh || '') || /\[廣告\]/.test(v.title_jp || '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = IN_GHA ? 2 : 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9' } });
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

function hmsToSec(s) {
  if (!s) return null;
  const p = s.split(':').map(Number);
  if (p.some(isNaN)) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

// "20 分鐘前" / "2 小時前" / "3 天前" / "1 週前" / "2 個月前" / "1 年前" -> YYYY-MM-DD.
function relTimeToDate(html) {
  const m = html.match(/<span class="mr-3">\s*(\d+)\s*(分鐘|小時|天|週|星期|個月|月|年)前\s*<\/span>/);
  if (m) {
    const n = Number(m[1]);
    const mins = { '分鐘': 1, '小時': 60, '天': 1440, '週': 10080, '星期': 10080, '個月': 43200, '月': 43200, '年': 525600 }[m[2]];
    const d = new Date(Date.now() - n * mins * 60000);
    return d.toISOString().slice(0, 10);
  }
  const abs = html.match(/<span class="mr-3">\s*(\d{4})[-\\/](\d{2})[-\\/](\d{2})\s*<\/span>/);
  if (abs) return `${abs[1]}-${abs[2]}-${abs[3]}`;
  return null;
}

// Listing cards: <a href="https://jable.tv/videos/<slug>/"> with a
// lazyload <img data-src="…"> and <span class="label">H:MM:SS</span>.
// Slugs here are broader than the chinese-subtitle section's
// ([a-z0-9]+-\d+): uncensored includes FC2 / 1pon / carib / paco /
// 10musume codes like "010521-001-1pon", "fc2-491887", "n0495".
function parseListing(html) {
  const out = [];
  const re = /<a href="https:\/\/jable\.tv\/videos\/([a-zA-Z0-9][a-zA-Z0-9\-_]*)\/"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1];
    const inner = m[2];
    if (!inner.includes('data-src')) continue; // title link, not the card
    const cover = inner.match(/data-src="(https:\/\/[^"]+)"/);
    const dur = inner.match(/<span class="label">(\d+:\d+:\d+)<\/span>/);
    out.push({ slug, code: slug.toUpperCase(), cover_thumb: cover ? cover[1] : null, duration_text: dur ? dur[1] : null, pos: out.length });
  }
  const byCode = new Map();
  for (const c of out) if (!byCode.has(c.code)) byCode.set(c.code, c);
  return [...byCode.values()];
}

const normToken = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Detail parse (same page layout as sync-jable.mjs, but WITHOUT the
// '中文字幕' injection — an uncensored video has Chinese subtitles
// only if its own categories say so). Title: og:title minus the
// leading code token (the token may use "_" where the slug uses "-",
// e.g. og:title "010521_001 …" for slug 010521-001-1pon) minus the
// trailing actress name.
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
  const kwActress = keywords.length ? keywords[keywords.length - 1] : null;
  const code = slug.toUpperCase();
  let titleZh = ogTitle.trim();
  // Strip the leading code token: exact match, or a prefix of the code
  // once "-" / "_" are ignored ("010521_001" is a prefix of
  // "010521-001-1PON").
  const firstTok = titleZh.split(/\s+/)[0] || '';
  if (firstTok && (normToken(firstTok) === normToken(code) || normToken(code).startsWith(normToken(firstTok)))) {
    titleZh = titleZh.slice(firstTok.length).trim();
  }
  let actress = null;
  const tail = titleZh.split(/\s+/).pop();
  if (tail && tail !== titleZh) { actress = tail; titleZh = titleZh.slice(0, -tail.length).trim(); }
  else actress = kwActress;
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

// Jable 無碼解放「最近更新」 order: jable_seq = category total −
// listing position, descending = Jable order (see sync-jable.mjs).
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

function shardCatalog(videos) {
  rmSync(EN_PARTS, { recursive: true, force: true });
  mkdirSync(EN_PARTS, { recursive: true });
  const parts = [];
  for (let i = 0; i < videos.length; i += PER_PART) {
    const name = `part-${String(parts.length + 1).padStart(4, '0')}.json`;
    writeFileSync(join(EN_PARTS, name), JSON.stringify(videos.slice(i, i + PER_PART)), 'utf8');
    parts.push(`data/en-parts/${name}`);
  }
  writeFileSync(EN_MANIFEST, JSON.stringify({ total: videos.length, updated: new Date().toISOString(), parts }, 'utf8'));
  console.log(`sharded data/en-parts: ${videos.length} videos into ${parts.length} parts`);
  return parts;
}

async function main() {
  const zh = loadJson(ZH_DATA, []);
  const zhByCode = new Map(zh.map((v) => [v.code, v]));
  const prevEn = CLEAN ? [] : loadJson(EN_DATA, []);
  const prevByCode = new Map(prevEn.map((v) => [v.code, v]));
  const droppedMissav = prevEn.filter((v) => v.source !== 'jable').length;

  // Scan the uncensored listing until it ends (a page with <24 cards
  // is the last one; 404 / empty pages end the scan after a retry).
  const seen = new Set();
  const cards = [];
  let listingTotal = null;
  let totalPages = 0;
  let page = 1;
  for (;;) {
    if (PAGES > 0 && page > PAGES) break;
    const url = page === 1 ? `${BASE}${SECTION}/` : `${BASE}${SECTION}/${page}/`;
    let html;
    try { html = await fetchText(url); } catch (e) { console.log(`page ${page} failed: ${e.message}`); break; }
    const list = parseListing(html);
    const cm = html.match(/(\d[\d,]*)\s*部影片/);
    if (cm) listingTotal = Number(cm[1].replace(/,/g, ''));
    for (const c of list) c.jable_seq = listingTotal != null ? listingTotal - ((page - 1) * 24 + (c.pos || 0)) : null;
    console.log(`page ${page}: ${list.length} cards`);
    totalPages = page;
    for (const c of list) {
      if (seen.has(c.code)) continue;
      seen.add(c.code);
      cards.push(c);
    }
    if (list.length < 24) break; // last page
    page++;
    await sleep(700);
  }
  console.log(`listing: ${cards.length} unique uncensored videos across ${totalPages} pages`);
  // Safety: an empty listing means the fetch failed (rate-limit /
  // challenge page), NOT an empty category — never write an empty
  // catalog over the live one. Abort before touching any file.
  if (cards.length === 0) {
    console.error('ABORT: uncensored listing returned 0 cards — refusing to overwrite the catalog');
    process.exit(1);
  }
  if (cards.length < 100) console.log(`WARNING: only ${cards.length} uncensored videos (expected ~265) — proceeding, check the listing`);

  // Decide what to fetch: ZH-covered codes are copied (their streams
  // are refreshed by the sync-jable loop); EN-only codes are re-fetched
  // every run (their ~3h tokens go stale otherwise); new codes fetched.
  const toDetail = [];
  let copiedZh = 0;
  const byCode = new Map();
  // Keep Jable records that left the listing (never erase) — unless CLEAN.
  // Ads are never kept (2026-12-13).
  if (!CLEAN) {
    for (const v of prevEn) {
      if (v.source === 'jable' && !isAd(v)) byCode.set(v.code, v);
    }
  }
  const keptStale = byCode.size;
  for (const c of cards) {
    if (!ADD_NEW && !prevByCode.has(c.code) && !zhByCode.has(c.code)) continue;
    if (process.env.DISCOVER_ONLY && prevByCode.has(c.code)) continue;
    const zhRec = zhByCode.get(c.code);
    // Only copy the ZH record if its stream token is still fresh.
    // The ZH back-catalog cycle takes ~10h to revisit a video, far
    // longer than the ~3h token life, so most copied streams were
    // already dead (2026-12-14: en sample 1/8 alive). Expired or
    // unknown-expiry records go through a detail fetch instead.
    const zhFresh = zhRec && typeof zhRec.stream_expires_at === 'number'
      && zhRec.stream_expires_at > Date.now() / 1000 + 1800;
    if (zhRec && zhFresh && !isAd(zhRec) && (zhRec.jcats || []).includes('無碼解放')) {
      const prev = prevByCode.get(c.code);
      const rec = { ...zhRec };
      if (c.jable_seq != null) rec.jable_seq = c.jable_seq; // EN order, not ZH
      if (prev) { rec.watched = prev.watched; rec.progress_sec = prev.progress_sec; }
      else { rec.watched = rec.watched || false; rec.progress_sec = rec.progress_sec || 0; }
      byCode.set(c.code, rec);
      copiedZh++;
      continue;
    }
    toDetail.push(c);
  }
  console.log(`copied from ZH catalog: ${copiedZh}; detail fetches queued: ${toDetail.length} (cap ${MAX_DETAIL}); kept off-listing Jable: ${keptStale}`);

  let done = 0, failed = 0, skippedNotUnc = 0, skippedAd = 0, noStream = 0, added = 0, refreshed = 0;
  const queue = toDetail.slice(0, MAX_DETAIL);
  let consecutive429 = 0;
  async function worker() {
    while (queue.length) {
      if (IN_GHA && consecutive429 >= 40) {
        const rest = queue.splice(0);
        failed += rest.length;
        console.log(`circuit breaker: 40 straight 429s in Actions, deferring ${rest.length} detail fetches`);
        break;
      }
      const card = queue.shift();
      try {
        const html = await fetchText(`${BASE}/videos/${card.slug}/`);
        consecutive429 = 0;
        const d = parseDetail(html, card.slug);
        if (card.jable_seq != null) d.jable_seq = card.jable_seq;
        d.duration_sec = hmsToSec(card.duration_text);
        if (!d.cover_url && card.cover_thumb) d.cover_url = card.cover_thumb;
        // Ad videos ([廣告] titles) are never collected (2026-12-13).
        if (isAd(d)) { skippedAd++; done++; continue; }
        // Section check: the detail page itself must list 無碼解放.
        if (!d.jcats.includes('無碼解放') && !d.genres.includes('無碼解放')) { skippedNotUnc++; done++; continue; }
        if (!d.stream_url || !(d.stream_expires_at > Date.now()/1000 + 3600)) { noStream++; continue; }
        const prev = prevByCode.get(d.code);
        if (prev) { d.watched = prev.watched; d.progress_sec = prev.progress_sec; refreshed++; }
        else { d.watched = false; d.progress_sec = 0; added++; }
        byCode.set(d.code, d);
        done++;
      } catch (e) {
        failed++;
        if (/429/.test(e.message)) consecutive429++; else consecutive429 = 0;
        console.log(`detail ${card.slug} failed: ${e.message}`);
      }
      if (done % 100 === 0) console.log(`details done: ${done}, failed: ${failed}`);
      await sleep(IN_GHA ? 1200 : 100);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (process.env.DISCOVER_ONLY && (failed || noStream || cards.length < 100)) throw Error('Incomplete daily discovery');
  if (failed || noStream) console.warn("Keeping previous records for unavailable streams");
  const videos = sortVideos([...byCode.values()]);
  writeFileSync(EN_DATA, JSON.stringify(videos) + '\n', 'utf8');
  shardCatalog(videos);
  const withZhSub = videos.filter((v) => (v.jcats || []).includes('中文字幕')).length;
  writeFileSync(EN_STATE, JSON.stringify({
    source: 'jable-uncensored',
    section: 'https://jable.tv/categories/uncensored/',
    totalPages,
    lastRun: new Date().toISOString(),
    total: videos.length,
    withZhSub,
    withCover: videos.filter((v) => v.cover_url).length,
    withStream: videos.filter((v) => v.stream_url).length,
    backDone: true,
    note: '2026-12-13: EN zone rebuilt as Jable 無碼區; MissAV removed. scripts/sync-en.mjs is a no-op.',
  }, null, 2) + '\n', 'utf8');
  // Whisper queue source of truth (the runner rebuilds from
  // en-videos.json each pass; this file just mirrors the catalog).
  writeFileSync(EN_QUEUE, JSON.stringify({ updated: new Date().toISOString(), total: videos.length, codes: videos.map((v) => v.code) }, null, 2) + '\n', 'utf8');
  console.log(`DONE uncensored: total=${videos.length} (withZhSub=${withZhSub}, noZhSub=${videos.length - withZhSub}) copiedZh=${copiedZh} +${added} new ${refreshed} refreshed ${failed} failed ${skippedNotUnc} skipped-not-unc ${skippedAd} skipped-ad ${noStream} no-stream droppedMissav=${droppedMissav} keptOffListing=${keptStale} pages=${totalPages}`);
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
