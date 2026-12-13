// Restore ZH records wrongly deleted by sync-en.mjs run 1 (2026-12-13).
// Root cause: the section tag is PER-VERSION (per detail page), not
// per-video. ROE-542 proves it: its chinese-subtitle page lists
// 類型 ['中文字幕', '熟女', ...] while its english-subtitle page lists
// ['熟女', ...] — same video, same other genres, only the 中文字幕
// entry differs. A video with both subtitle versions belongs in BOTH
// sections (ZH record = chinese-subtitle page/stream, EN record =
// english-subtitle page/stream). The old cross-section move deleted
// the ZH record whenever the EN listing re-fetched the same code.
// This script restores exactly those deletions: backup-ZH records
// whose normalized code is in the current EN catalog but NOT in the
// current ZH catalog, re-verified against a fresh fetch of their
// chinese-subtitle page (has tag -> restore; no tag -> stays out,
// it is one of the 61 genuine no-tag moves; fetch fails -> restore,
// safe default, it was in ZH before the buggy deletion).
// Run:  node scripts/restore-zh.mjs
// Env:  CONCURRENCY (default 4). Writes data/videos.json + data/parts/
//       + data/manifest.json and refreshes the totals in sync-state.json.
//       Never touches the EN catalog.

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BACKUP_ZH = '/tmp/reclassify-backup-2026-12-13/videos.json';
const ZH_DATA = join(ROOT, 'data', 'videos.json');
const EN_DATA = join(ROOT, 'data', 'en-videos.json');
const ZH_PARTS = join(ROOT, 'data', 'parts');
const ZH_MANIFEST = join(ROOT, 'data', 'manifest.json');
const ZH_STATE = join(ROOT, 'data', 'sync-state.json');
const BASE = 'https://missav.living';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);
const PER_PART = 100;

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

function norm(code) {
  return String(code || '').toUpperCase().replace(/-(CHINESE|ENGLISH)-SUBTITLE$/, '');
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

function shard(videos, partsDir, manifestPath, prefix) {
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
  const backupZh = loadJson(BACKUP_ZH, []);
  const zh = loadJson(ZH_DATA, []);
  const en = loadJson(EN_DATA, []);
  console.log(`backup ZH=${backupZh.length} current ZH=${zh.length} current EN=${en.length}`);
  const enNorms = new Set(en.map((v) => norm(v.code)));
  const zhNorms = new Set(zh.map((v) => norm(v.code)));
  const candidates = backupZh.filter((v) => enNorms.has(norm(v.code)) && !zhNorms.has(norm(v.code)));
  console.log(`candidates to verify (in backup ZH + EN, missing from ZH): ${candidates.length}`);

  const restored = [], excluded = [], failed = [];
  let done = 0;
  const queue = [...candidates];
  async function worker() {
    while (queue.length) {
      const v = queue.shift();
      const slug = norm(v.code).toLowerCase();
      try {
        const html = await fetchText(`${BASE}/${slug}-chinese-subtitle`);
        const f = parseRawFields(html);
        if (hasZhSub(f)) {
          restored.push({ ...v, genres: f.genres.length ? f.genres : v.genres });
        } else {
          excluded.push(v.code);
        }
      } catch (e) {
        failed.push(v.code);
        restored.push({ ...v }); // safe default: was in ZH before the bug
      }
      done++;
      if (done % 100 === 0) console.log(`verified ${done}/${candidates.length}`);
      await sleep(150);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const zhVideos = sortVideos([...zh, ...restored]);
  writeFileSync(ZH_DATA, JSON.stringify(zhVideos) + '\n', 'utf8');
  shard(zhVideos, ZH_PARTS, ZH_MANIFEST, 'data/parts');
  const st = loadJson(ZH_STATE, {});
  st.total = zhVideos.length;
  st.withCover = zhVideos.filter((v) => v.cover_url).length;
  st.withStream = zhVideos.filter((v) => v.stream_url).length;
  st.lastRun = new Date().toISOString();
  writeFileSync(ZH_STATE, JSON.stringify(st, null, 2) + '\n', 'utf8');
  console.log(`DONE: ZH ${zh.length} -> ${zhVideos.length} (restored ${restored.length}, excluded no-tag ${excluded.length}, fetch-failed restored as-is ${failed.length})`);
  console.log(`excluded (no tag on ZH page): ${excluded.slice(0, 40).join(', ')}${excluded.length > 40 ? ' ...' : ''}`);
  console.log(`fetch-failed (restored as-is): ${failed.slice(0, 40).join(', ')}${failed.length > 40 ? ' ...' : ''}`);
  writeFileSync('/tmp/restore-zh-report.json', JSON.stringify({ restored: restored.map((v) => v.code), excluded, failed, zhTotal: zhVideos.length }, null, 2), 'utf8');
}

main().catch((e) => { console.error(e); process.exit(1); });
