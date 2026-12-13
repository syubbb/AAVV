// Repair missing release_date on Jable records.
// The first sync-jable.mjs version did not recognise Jable's "N 個月前"
// upload-time format, so records fetched before the fix have
// release_date null and would sort to the bottom of the newest-first
// list. This script fetches ONLY those detail pages, parses the same
// relative upload time, and patches the date in place (never touches
// any other field, never touches EN). Run after the full sync.
// Run:  node scripts/repair-jable-dates.mjs
// Env:  CONCURRENCY (default 6).

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'videos.json');
const PARTS_DIR = join(ROOT, 'data', 'parts');
const MANIFEST = join(ROOT, 'data', 'manifest.json');
const PER_PART = 100;
const BASE = 'https://jable.tv';
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const CONCURRENCY = Number(process.env.CONCURRENCY || 6);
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
      await sleep(1200 * (i + 1));
    }
  }
}

function relTimeToDate(html) {
  const m = html.match(/<span class="mr-3">\s*(\d+)\s*(分鐘|小時|天|週|星期|個月|月|年)前\s*<\/span>/);
  if (m) {
    const n = Number(m[1]);
    const mins = { '分鐘': 1, '小時': 60, '天': 1440, '週': 10080, '星期': 10080, '個月': 43200, '月': 43200, '年': 525600 }[m[2]];
    return new Date(Date.now() - n * mins * 60000).toISOString().slice(0, 10);
  }
  const abs = html.match(/<span class="mr-3">\s*(\d{4})[-\/](\d{2})[-\/](\d{2})\s*<\/span>/);
  if (abs) return `${abs[1]}-${abs[2]}-${abs[3]}`;
  return null;
}

function loadJson(p, fb) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fb; } }
function loadCatalog() {
  if (existsSync(DATA)) return loadJson(DATA, []);
  const out = [];
  for (const f of readdirSync(PARTS_DIR).filter((x) => /^part-\d+\.json$/.test(x)).sort())
    out.push(...loadJson(join(PARTS_DIR, f), []));
  return out;
}

async function main() {
  const videos = loadCatalog();
  const missing = videos.filter((v) => v.source === 'jable' && !v.release_date);
  console.log(`jable total=${videos.filter((v) => v.source === 'jable').length}, missing date=${missing.length}`);
  if (!missing.length) { console.log('nothing to repair'); return; }
  const byCode = new Map(videos.map((v) => [v.code, v]));
  let done = 0, fixed = 0, failed = 0;
  const queue = [...missing];
  async function worker() {
    while (queue.length) {
      const v = queue.shift();
      const slug = String(v.code).toLowerCase();
      try {
        const html = await fetchText(`${BASE}/videos/${slug}/`);
        const d = relTimeToDate(html);
        if (d) { byCode.get(v.code).release_date = d; fixed++; }
      } catch (e) { failed++; }
      done++;
      if (done % 200 === 0) console.log(`done ${done}/${missing.length} fixed=${fixed} failed=${failed}`);
      await sleep(100);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  // Re-sort + rewrite (reload first: another writer may have changed
  // the catalog while this ran — re-apply only our date fixes).
  const fresh = loadCatalog();
  const freshBy = new Map(fresh.map((v) => [v.code, v]));
  let applied = 0;
  for (const v of missing) {
    const patched = byCode.get(v.code);
    const target = freshBy.get(v.code);
    if (target && patched && patched.release_date && !target.release_date) { target.release_date = patched.release_date; applied++; }
  }
  const sorted = [...freshBy.values()].sort((a, b) => {
    if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
    if (a.release_date) return -1;
    if (b.release_date) return 1;
    return (b.code || '').localeCompare(a.code || '');
  });
  writeFileSync(DATA, JSON.stringify(sorted) + '\n', 'utf8');
  rmSync(PARTS_DIR, { recursive: true, force: true });
  mkdirSync(PARTS_DIR, { recursive: true });
  const parts = [];
  for (let i = 0; i < sorted.length; i += PER_PART) {
    const name = `part-${String(parts.length + 1).padStart(4, '0')}.json`;
    writeFileSync(join(PARTS_DIR, name), JSON.stringify(sorted.slice(i, i + PER_PART)), 'utf8');
    parts.push(`data/parts/${name}`);
  }
  writeFileSync(MANIFEST, JSON.stringify({ total: sorted.length, updated: new Date().toISOString(), parts }, 'utf8'));
  console.log(`DONE: fixed=${fixed} applied=${applied} failed=${failed} total=${sorted.length}`);
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
