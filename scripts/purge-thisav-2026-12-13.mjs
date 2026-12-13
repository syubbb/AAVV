// ONE-OFF surgery, 2026-12-13 (Jing: remove ALL ThisAV/MissAV).
//   1. ZH catalog (data/videos.json): drop every record whose source
//      is not 'jable' (128 MissAV records, source field absent).
//   2. Add Jable 無碼影片 that have 中文字幕 but are not in the ZH
//      catalog yet (found via the uncensored category — the ZH
//      back-catalog scan had not reached their pages): they belong in
//      BOTH zones (rule 5). Taken from the freshly built EN catalog.
//   3. Refresh totals in data/sync-state.json and
//      data/jable-sync-state.json.
// Safety: aborts without writing anything if the Jable count would
// collapse (expected ~20,985 + ~60). Run scripts/shard.mjs after this
// to rebuild data/parts + data/manifest.json.
// Watched/progress live in the browser's localStorage keyed by code;
// Jable codes are unchanged, so they carry over. The removed MissAV
// records had zero watched/progress (verified before the purge).

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ZH = join(ROOT, 'data', 'videos.json');
const EN = join(ROOT, 'data', 'en-videos.json');
const ZH_STATE = join(ROOT, 'data', 'sync-state.json');
const JABLE_STATE = join(ROOT, 'data', 'jable-sync-state.json');

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

const zh = loadJson(ZH, []);
const en = loadJson(EN, []);
const removed = zh.filter((v) => v.source !== 'jable');
const kept = zh.filter((v) => v.source === 'jable');
const keptCodes = new Set(kept.map((v) => v.code));

// Uncensored + Chinese-subtitled, missing from ZH -> also belongs in ZH.
const toAdd = en.filter((v) => (v.jcats || []).includes('中文字幕') && !keptCodes.has(v.code));

if (kept.length < 20000) {
  console.error(`ABORT: ZH Jable count would be ${kept.length} (expected ~20,985) — refusing to write`);
  process.exit(1);
}

const merged = [...kept, ...toAdd.map((v) => ({ ...v }))];
merged.sort((a, b) => {
  if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
  if (a.release_date) return -1;
  if (b.release_date) return 1;
  return (b.code || '').localeCompare(a.code || '');
});
writeFileSync(ZH, JSON.stringify(merged) + '\n', 'utf8');

const withCover = merged.filter((v) => v.cover_url).length;
const withStream = merged.filter((v) => v.stream_url).length;
const now = new Date().toISOString();
try {
  const zs = loadJson(ZH_STATE, {});
  zs.total = merged.length;
  zs.withCover = withCover;
  zs.withStream = withStream;
  zs.lastRun = now;
  zs.note = '2026-12-13: MissAV removed, Jable-only; scripts/sync.mjs disabled (no-op).';
  writeFileSync(ZH_STATE, JSON.stringify(zs, null, 2) + '\n', 'utf8');
} catch (e) { console.log('sync-state update failed:', e.message); }
try {
  const js = loadJson(JABLE_STATE, {});
  js.total = merged.length;
  js.jableCount = merged.filter((v) => v.source === 'jable').length;
  js.withCover = withCover;
  js.withStream = withStream;
  js.jableWithStream = merged.filter((v) => v.source === 'jable' && v.stream_url).length;
  js.lastRun = now;
  writeFileSync(JABLE_STATE, JSON.stringify(js, null, 2) + '\n', 'utf8');
} catch (e) { console.log('jable-sync-state update failed:', e.message); }

console.log(`ZH purge: before=${zh.length} removedMissav=${removed.length} addedUncZhSub=${toAdd.length} after=${merged.length} withCover=${withCover} withStream=${withStream}`);
console.log(`removed MissAV codes (sample): ${removed.slice(0, 5).map((v) => v.code).join(', ')}`);
console.log(`added uncensored+zh-sub codes (sample): ${toAdd.slice(0, 5).map((v) => v.code).join(', ')}`);
