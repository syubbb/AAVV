// ZH-only re-verification (2026-12-13, task: check all ZH videos):
//   For every record in data/videos.json, fetch its chinese-subtitle
//   detail page on missav.living, read the RAW 類型/標籤/標題/og:title,
//   and keep it in ZH iff the page shows "中文字幕".
//   - No tag -> move the record to data/en-videos.json (never deleted).
//     If EN already holds the exact same code, keep EN's existing record
//     and count it as already-in-EN (no duplicate). A same-video
//     english-version record (different code) is a different version
//     and is NOT touched — dual-version videos keep both records.
//   - Fetch fails (404 / network) -> unverified: stays in ZH as-is,
//     listed in the report, never guessed, never moved.
//   - Stored genres are NOT trusted (old scripts injected the marker);
//     only the freshly fetched raw page decides. Genres of kept records
//     are rewritten to the raw 類型 from the page.
//   - Never touches EN records except appending moved ones; never
//     touches index.html / style.css / app.js / .github/.
// Run:  node scripts/verify-zh.mjs
// Env:  CONCURRENCY (default 6), ONLY_CODES=CODE1,CODE2 (retry subset;
//       codes outside the subset keep current section untouched).
// Writes data/videos.json + data/parts/ + data/manifest.json and
// data/en-videos.json + data/en-parts/ + data/en-manifest.json,
// refreshes totals in both sync-state files. Backs catalogs up under
// /tmp/zh-verify-backup-<date>/ first. Report: /tmp/zh-verify-report.json

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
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
const CONCURRENCY = Number(process.env.CONCURRENCY || 6);
const PER_PART = 100;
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
  return [...(f.genres || []), f.label || '', f.titleJp || '', f.ogTitle || ''].join(' ').includes('中文字幕');
}

// Slug from the stored source_url (most reliable): missav.ai/<slug>-chinese-subtitle
function slugOf(v) {
  const m = String(v.source_url || '').match(/\/([^/]+)-chinese-subtitle\/?$/);
  if (m) return m[1];
  return String(v.code || '').toLowerCase().replace(/-(chinese|english)-subtitle$/, '');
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

  const stamp = new Date().toISOString().slice(0, 10);
  const backupDir = `/tmp/zh-verify-backup-${stamp}`;
  mkdirSync(backupDir, { recursive: true });
  for (const f of [ZH_DATA, EN_DATA, ZH_MANIFEST, EN_MANIFEST, ZH_STATE, EN_STATE]) {
    if (existsSync(f)) writeFileSync(join(backupDir, f.split('/').pop()), readFileSync(f));
  }
  console.log(`backup in ${backupDir}`);

  const jobs = zh.filter((v) => !ONLY || ONLY.has(v.code));
  console.log(`to check: ${jobs.length}`);
  const results = new Map(); // code -> { hasZh|null, genres|null, error? }
  let done = 0, failed = 0;
  const queue = [...jobs];
  async function worker() {
    while (queue.length) {
      const v = queue.shift();
      try {
        const html = await fetchText(`${BASE}/${slugOf(v)}-chinese-subtitle`);
        const f = parseRawFields(html);
        results.set(v.code, { hasZh: hasZhSub(f), genres: f.genres });
      } catch (e) {
        failed++;
        results.set(v.code, { hasZh: null, genres: null, error: e.message });
      }
      done++;
      if (done % 200 === 0) console.log(`checked ${done}/${jobs.length} failed=${failed}`);
      await sleep(100);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`fetch done: ${done} checked, ${failed} failed`);

  const enCodes = new Set(en.map((v) => v.code));
  const zhOut = [], enOut = [...en];
  const kept = [], moved = [], alreadyInEn = [], unverified = [];
  for (const v of zh) {
    const r = results.get(v.code);
    const rec = { ...v };
    if (!r) { zhOut.push(rec); continue; } // not in retry subset: keep as-is
    if (r.genres && r.genres.length) rec.genres = r.genres;
    if (r.hasZh === null) { unverified.push({ code: v.code, error: r.error }); zhOut.push(rec); continue; }
    if (r.hasZh) { kept.push(v.code); zhOut.push(rec); }
    else if (enCodes.has(v.code)) { alreadyInEn.push(v.code); /* drop from ZH, EN already has it */ }
    else { moved.push(v.code); enCodes.add(v.code); enOut.push(rec); }
  }

  const zhVideos = sortVideos(zhOut);
  const enVideos = sortVideos(enOut);
  writeFileSync(ZH_DATA, JSON.stringify(zhVideos) + '\n', 'utf8');
  writeFileSync(EN_DATA, JSON.stringify(enVideos) + '\n', 'utf8');
  shard(zhVideos, ZH_PARTS, ZH_MANIFEST, 'data/parts');
  shard(enVideos, EN_PARTS, EN_MANIFEST, 'data/en-parts');
  for (const [statePath, videos] of [[ZH_STATE, zhVideos], [EN_STATE, enVideos]]) {
    const st = loadJson(statePath, {});
    st.total = videos.length;
    st.withCover = videos.filter((v) => v.cover_url).length;
    st.withStream = videos.filter((v) => v.stream_url).length;
    st.lastRun = new Date().toISOString();
    writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n', 'utf8');
  }
  console.log(`DONE: ZH ${zh.length} -> ${zhVideos.length} (kept ${kept.length}, moved out ${moved.length}, already-in-EN ${alreadyInEn.length}, unverified kept ${unverified.length}), EN ${en.length} -> ${enVideos.length}`);
  console.log(`moved ZH->EN (${moved.length}): ${moved.slice(0, 40).join(', ')}${moved.length > 40 ? ' ...' : ''}`);
  console.log(`already-in-EN, dropped from ZH (${alreadyInEn.length}): ${alreadyInEn.slice(0, 40).join(', ')}${alreadyInEn.length > 40 ? ' ...' : ''}`);
  console.log(`unverified (${unverified.length}): ${unverified.slice(0, 40).map((u) => u.code + '(' + u.error + ')').join(', ')}${unverified.length > 40 ? ' ...' : ''}`);
  writeFileSync('/tmp/zh-verify-report.json', JSON.stringify({ checked: done, kept, moved, alreadyInEn, unverified, zhTotal: zhVideos.length, enTotal: enVideos.length, zhBefore: zh.length, enBefore: en.length }, null, 2), 'utf8');
}

main().catch((e) => { console.error(e); process.exit(1); });
