// ONE-OFF surgery, 2026-12-13 (Jing: 廣告不要插進來).
// Removes every ad video from BOTH catalogs: a video is an ad iff
// its title contains "[廣告]" (Jable's own ad-slot marking, e.g.
// "[廣告] MDX-082 …", "[廣告]") — 8 videos, all Jable, all in both
// zones. Titles that merely MENTION 廣告 in the plot (e.g. 社群廣告,
// 廣告代理商, 廣告女郎) are NOT ads and are kept.
// Also purges the 8 from data/jable-journal.json (else a later
// REMERGE would re-add them) and refreshes the Whisper queue file.
// Safety: aborts without writing if the Jable count would collapse.
// Run scripts/shard.mjs after this for the ZH parts (it also filters
// ads now); the EN parts are re-sharded here.

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ZH = join(ROOT, 'data', 'videos.json');
const EN = join(ROOT, 'data', 'en-videos.json');
const JOURNAL = join(ROOT, 'data', 'jable-journal.json');
const EN_PARTS = join(ROOT, 'data', 'en-parts');
const EN_MANIFEST = join(ROOT, 'data', 'en-manifest.json');
const EN_STATE = join(ROOT, 'data', 'en-sync-state.json');
const EN_QUEUE = join(ROOT, 'data', 'en-whisper-queue.json');
const ZH_STATE = join(ROOT, 'data', 'sync-state.json');
const JABLE_STATE = join(ROOT, 'data', 'jable-sync-state.json');
const PER_PART = 100;

const isAd = (v) => /\[廣告\]/.test(v.title_zh || '') || /\[廣告\]/.test(v.title_jp || '');
function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

const zh = loadJson(ZH, []);
const en = loadJson(EN, []);
const journal = loadJson(JOURNAL, []);
const zhAds = zh.filter(isAd);
const enAds = en.filter(isAd);
const journalAds = journal.filter(isAd);

if (zh.length - zhAds.length < 20000) {
  console.error(`ABORT: ZH count would be ${zh.length - zhAds.length} (expected ~21,042) — refusing to write`);
  process.exit(1);
}

const zhKept = zh.filter((v) => !isAd(v));
const enKept = en.filter((v) => !isAd(v));
const journalKept = journal.filter((v) => !isAd(v));
writeFileSync(ZH, JSON.stringify(zhKept) + '\n', 'utf8');
writeFileSync(EN, JSON.stringify(enKept) + '\n', 'utf8');
writeFileSync(JOURNAL, JSON.stringify(journalKept) + '\n', 'utf8');

// Re-shard EN parts + manifest.
enKept.sort((a, b) => {
  if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
  if (a.release_date) return -1;
  if (b.release_date) return 1;
  return (b.code || '').localeCompare(a.code || '');
});
rmSync(EN_PARTS, { recursive: true, force: true });
mkdirSync(EN_PARTS, { recursive: true });
const enParts = [];
for (let i = 0; i < enKept.length; i += PER_PART) {
  const name = `part-${String(enParts.length + 1).padStart(4, '0')}.json`;
  writeFileSync(join(EN_PARTS, name), JSON.stringify(enKept.slice(i, i + PER_PART)), 'utf8');
  enParts.push(`data/en-parts/${name}`);
}
writeFileSync(EN_MANIFEST, JSON.stringify({ total: enKept.length, updated: new Date().toISOString(), parts: enParts }, 'utf8'));

const now = new Date().toISOString();
const zhCover = zhKept.filter((v) => v.cover_url).length;
const zhStream = zhKept.filter((v) => v.stream_url).length;
try {
  const zs = loadJson(ZH_STATE, {});
  zs.total = zhKept.length; zs.withCover = zhCover; zs.withStream = zhStream; zs.lastRun = now;
  writeFileSync(ZH_STATE, JSON.stringify(zs, null, 2) + '\n', 'utf8');
} catch {}
try {
  const js = loadJson(JABLE_STATE, {});
  js.total = zhKept.length; js.jableCount = zhKept.length;
  js.withCover = zhCover; js.withStream = zhStream;
  js.jableWithStream = zhKept.filter((v) => v.stream_url).length; js.lastRun = now;
  writeFileSync(JABLE_STATE, JSON.stringify(js, null, 2) + '\n', 'utf8');
} catch {}
try {
  const es = loadJson(EN_STATE, {});
  es.total = enKept.length;
  es.withZhSub = enKept.filter((v) => (v.jcats || []).includes('中文字幕')).length;
  es.withCover = enKept.filter((v) => v.cover_url).length;
  es.withStream = enKept.filter((v) => v.stream_url).length;
  es.lastRun = now;
  writeFileSync(EN_STATE, JSON.stringify(es, null, 2) + '\n', 'utf8');
} catch {}
writeFileSync(EN_QUEUE, JSON.stringify({ updated: now, total: enKept.length, codes: enKept.map((v) => v.code) }, null, 2) + '\n', 'utf8');

console.log(`AD purge: ZH before=${zh.length} removed=${zhAds.length} after=${zhKept.length}; EN before=${en.length} removed=${enAds.length} after=${enKept.length}; journal removed=${journalAds.length}`);
console.log(`removed: ${zhAds.map((v) => v.code).join(', ')}`);
