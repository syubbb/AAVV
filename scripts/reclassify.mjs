// One-time reclassification by the NEW section definition (2026-12-13):
//   A video is Chinese-section iff its own tags / notes / title show
//   "中文字幕"; otherwise it is English-section.
//   - The section is decided from the video's OWN detail-page fields
//     (類型 links, 標籤, 標題, og:title) — NOT from which listing it was
//     found in, and NOT from a whole-page grep (both sections' pages
//     mention 中文字幕 in nav / related videos).
//   - NOTE (2026-12-13, per-version correction): the tag is PER-VERSION
//     (per detail page), not per-video — ROE-542's chinese-subtitle
//     page lists 中文字幕 while its english-subtitle page does not.
//     So a video with both subtitle versions belongs in BOTH sections,
//     one record per version. This script's ZH->EN moves (61 videos
//     whose ZH page lacks the tag) are still correct, but DO NOT re-run
//     it expecting EN-page videos to be moved out of ZH: the sync
//     scripts (sync.mjs / sync-en.mjs) now classify per-page and never
//     delete the other section's record.
//   - The old scripts INJECTED the marker genre ('中文字幕' in sync.mjs,
//     '英文字幕' in sync-en.mjs), so stored genres cannot be trusted for
//     this check. This script re-fetches every detail page, reads the RAW
//     類型, and moves videos between catalogs accordingly.
//   - Stored codes are kept verbatim (3,555 ZH codes carry the
//     '-CHINESE-SUBTITLE' suffix; renaming them would orphan users'
//     watched/progress records). Only genres are rewritten to the raw
//     類型 (no injection) and the section assignment changes.
//   - Videos whose detail page cannot be fetched stay where they are
//     and are logged as unverified — never deleted, never guessed.
//   - Never erases: cover/stream/duration/watched/progress are kept
//     from the stored record; only genres (+ section) are updated.
// Run:  node scripts/reclassify.mjs
// Env:  CONCURRENCY (default 4). Writes data/videos.json + data/parts/
//       + data/manifest.json and data/en-videos.json + data/en-parts/
//       + data/en-manifest.json, and refreshes the totals in both
//       sync-state files. Backs the two catalog JSONs up under
//       /tmp/reclassify-backup-<date>/ first.

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ZH_DATA = join(ROOT, 'data', 'videos.json');
const EN_DATA = join(ROOT, 'data', 'en-videos.json');
const ZH_PARTS = join(ROOT, 'data', 'parts');
const EN_PARTS = join(ROOT, 'data', 'en-parts');
const ZH_MANIFEST = join(ROOT, 'data', 'manifest.json');
const EN_MANIFEST = join(ROOT, 'data', 'en-manifest.json');
const ZH_STATE = join(ROOT, 'data', 'sync-state.json');
const EN_STATE = join(ROOT, 'data', 'en-sync-state.json');
const BASE = 'https://missav.living';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);
const PER_PART = 100;
// Retry mode: ONLY_CODES=CODE1,CODE2 re-checks just those videos
// (failed fetches from a previous run) and leaves the rest untouched.
const ONLY = process.env.ONLY_CODES ? new Set(process.env.ONLY_CODES.split(',').map((s) => s.trim()).filter(Boolean)) : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text || text.length < 100) throw new Error('empty response');
      return text;
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(800 * (i + 1));
    }
  }
}

// Raw own-fields of one detail page: 類型 links, 標籤, 標題, og:title.
// No injection, no filtering — exactly what the source page shows.
function parseRawFields(html) {
  const og = (prop) => {
    const m = html.match(new RegExp(`<meta[^>]*property="${prop}"[^>]*content="([^"]*)"`, 'i'));
    return m ? m[1] : null;
  };
  const noScript = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ');
  const infoRows = {};
  const rowRe = /<div class="text-secondary">\s*<span>([^<]+):<\/span>([\s\S]*?)<\/div>/g;
  let m;
  while ((m = rowRe.exec(noScript))) {
    const label = m[1].trim();
    if (infoRows[label]) continue;
    const vals = [];
    const linkRe = /<a[^>]*>([^<]*)<\/a>/g;
    let lm;
    while ((lm = linkRe.exec(m[2]))) { const t = lm[1].trim(); if (t) vals.push(t); }
    if (!vals.length) {
      const txt = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (txt) vals.push(txt);
    }
    infoRows[label] = vals;
  }
  return {
    genres: infoRows['類型'] || [],
    label: (infoRows['標籤'] && infoRows['標籤'][0]) || null,
    titleJp: (infoRows['標題'] && infoRows['標題'][0]) || null,
    ogTitle: og('og:title') || '',
  };
}

function hasZhSub(f) {
  const hay = [...(f.genres || []), f.label || '', f.titleJp || '', f.ogTitle || ''].join(' ');
  return hay.includes('中文字幕');
}

function slugOf(v, section) {
  return String(v.code || '').toLowerCase().replace(/-(chinese|english)-subtitle$/, '');
}

function detailUrl(v, section) {
  const slug = slugOf(v, section);
  return `${BASE}/${slug}-${section === 'zh' ? 'chinese' : 'english'}-subtitle`;
}

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

function sortVideos(videos) {
  return videos.sort((a, b) => {
    if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
    if (a.release_date) return -1;
    if (b.release_date) return 1;
    return (b.code || '').localeCompare(a.code || '');
  });
}

function shard(videos, partsDir, manifestPath, partsPrefix) {
  rmSync(partsDir, { recursive: true, force: true });
  mkdirSync(partsDir, { recursive: true });
  const parts = [];
  for (let i = 0; i < videos.length; i += PER_PART) {
    const name = `part-${String(parts.length + 1).padStart(4, '0')}.json`;
    writeFileSync(join(partsDir, name), JSON.stringify(videos.slice(i, i + PER_PART)), 'utf8');
    parts.push(`${partsPrefix}/${name}`);
  }
  writeFileSync(manifestPath, JSON.stringify({ total: videos.length, updated: new Date().toISOString(), parts }, 'utf8'));
  console.log(`sharded ${partsPrefix}: ${videos.length} videos into ${parts.length} parts`);
}

async function main() {
  const zh = loadJson(ZH_DATA, []);
  const en = loadJson(EN_DATA, []);
  console.log(`loaded ZH=${zh.length} EN=${en.length}`);

  // Backup the two catalog JSONs (+ manifests + states) before touching anything.
  const stamp = new Date().toISOString().slice(0, 10);
  const backupDir = `/tmp/reclassify-backup-${stamp}`;
  mkdirSync(backupDir, { recursive: true });
  for (const f of [ZH_DATA, EN_DATA, ZH_MANIFEST, EN_MANIFEST, ZH_STATE, EN_STATE]) {
    if (existsSync(f)) writeFileSync(join(backupDir, f.split('/').pop()), readFileSync(f));
  }
  console.log(`backup in ${backupDir}`);

  const jobs = [
    ...zh.map((v) => ({ v, from: 'zh' })),
    ...en.map((v) => ({ v, from: 'en' })),
  ].filter((j) => !ONLY || ONLY.has(j.v.code));
  // Assembly always walks the FULL catalogs: codes not in this run's
  // fetch subset (retry mode) keep their current section and genres.
  const all = [
    ...zh.map((v) => ({ v, from: 'zh' })),
    ...en.map((v) => ({ v, from: 'en' })),
  ];
  const results = new Map(); // code -> { from, hasZh|null, genres|null, error? }
  let done = 0, failed = 0;
  const queue = [...jobs];
  async function worker() {
    while (queue.length) {
      const job = queue.shift();
      try {
        const html = await fetchText(detailUrl(job.v, job.from));
        const f = parseRawFields(html);
        results.set(job.v.code, { from: job.from, hasZh: hasZhSub(f), genres: f.genres });
      } catch (e) {
        failed++;
        results.set(job.v.code, { from: job.from, hasZh: null, genres: null, error: e.message });
      }
      done++;
      if (done % 200 === 0) console.log(`checked ${done}/${jobs.length} failed=${failed}`);
      await sleep(150);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`fetch done: ${done} checked, ${failed} failed`);

  const zhOut = new Map(), enOut = new Map();
  const movedZhToEn = [], movedEnToZh = [], unverified = [], noTagZh = [];
  for (const job of all) {
    const r = results.get(job.v.code);
    const rec = { ...job.v };
    if (!r) {
      // Not fetched in this run (retry subset): keep as-is.
      (job.from === 'zh' ? zhOut : enOut).set(job.v.code, rec);
      continue;
    }
    if (r.genres) rec.genres = r.genres; // raw 類型, no injection
    if (r.hasZh === null) {
      unverified.push(job.v.code);
      (job.from === 'zh' ? zhOut : enOut).set(job.v.code, rec);
      continue;
    }
    if (r.hasZh) {
      if (job.from === 'en') movedEnToZh.push(job.v.code);
      if (!zhOut.has(job.v.code)) zhOut.set(job.v.code, rec);
    } else {
      if (job.from === 'zh') { movedZhToEn.push(job.v.code); noTagZh.push(job.v.code); }
      if (!enOut.has(job.v.code)) enOut.set(job.v.code, rec);
    }
  }

  const zhVideos = sortVideos([...zhOut.values()]);
  const enVideos = sortVideos([...enOut.values()]);
  writeFileSync(ZH_DATA, JSON.stringify(zhVideos) + '\n', 'utf8');
  writeFileSync(EN_DATA, JSON.stringify(enVideos) + '\n', 'utf8');
  shard(zhVideos, ZH_PARTS, ZH_MANIFEST, 'data/parts');
  shard(enVideos, EN_PARTS, EN_MANIFEST, 'data/en-parts');
  // Refresh totals in both state files; keep backPage/backDone.
  for (const [statePath, videos] of [[ZH_STATE, zhVideos], [EN_STATE, enVideos]]) {
    const st = loadJson(statePath, {});
    st.total = videos.length;
    st.withCover = videos.filter((v) => v.cover_url).length;
    st.withStream = videos.filter((v) => v.stream_url).length;
    st.lastRun = new Date().toISOString();
    writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n', 'utf8');
  }
  console.log(`DONE: ZH ${zh.length} -> ${zhVideos.length} (moved out ${movedZhToEn.length}), EN ${en.length} -> ${enVideos.length} (moved in ${movedZhToEn.length}, moved out ${movedEnToZh.length}), unverified ${unverified.length}`);
  console.log(`moved ZH->EN (${movedZhToEn.length}): ${movedZhToEn.slice(0, 40).join(', ')}${movedZhToEn.length > 40 ? ' ...' : ''}`);
  console.log(`moved EN->ZH (${movedEnToZh.length}): ${movedEnToZh.slice(0, 40).join(', ')}${movedEnToZh.length > 40 ? ' ...' : ''}`);
  console.log(`unverified (${unverified.length}): ${unverified.slice(0, 40).join(', ')}${unverified.length > 40 ? ' ...' : ''}`);
  writeFileSync('/tmp/reclassify-report.json', JSON.stringify({ movedZhToEn, movedEnToZh, unverified, zhTotal: zhVideos.length, enTotal: enVideos.length }, null, 2), 'utf8');
}

main().catch((e) => { console.error(e); process.exit(1); });
