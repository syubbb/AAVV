// One-off backfill: re-fetch every video's detail page and repair the
// genres / actresses that the old text-line parser truncated.
// Old bug: field() only took the single line after the label, so 3,505 of
// 3,647 videos ended up with genres == ["中文字幕"] only, and multi-actress
// videos lost actresses. The fixed parseDetail (div-based) returns ALL
// values. This script only ever EXTENDS lists (new list must be longer
// than the stored one); it never erases stored data, stream URLs, covers,
// watched state or progress.
// SUJI-327's detail page is 404 on the mirror, so its 9 genres come from
// Jing's screenshot of the original MissAV page (user-provided fact):
// 美少女、亂倫、單體作品、姐妹、NTR、中出、高清、獨家、妄想.
// Run: node scripts/backfill-genres.mjs
// Env: CONCURRENCY (default 4).
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDetail } from './sync.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'videos.json');
const BASE = 'https://missav.living';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CONCURRENCY = Number(process.env.CONCURRENCY || 4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Jing-provided genres for videos whose detail page is gone from the mirror.
const KNOWN_GENRES = {
  'SUJI-327': ['中文字幕', '美少女', '亂倫', '單體作品', '姐妹', 'NTR', '中出', '高清', '獨家', '妄想'],
};

function loadCatalog() {
  if (existsSync(DATA)) return JSON.parse(readFileSync(DATA, 'utf8'));
  const out = [];
  for (const f of readdirSync(join(ROOT, 'data', 'parts')).filter((f) => /^part-\d+\.json$/.test(f)).sort()) {
    out.push(...JSON.parse(readFileSync(join(ROOT, 'data', 'parts', f), 'utf8')));
  }
  return out;
}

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

const realGenres = (g) => (g || []).filter((x) => x !== '中文字幕');
function longerList(oldList, newList) {
  // Return the merged list if the new one has more real entries, else old.
  const oldReal = realGenres(oldList);
  const newReal = realGenres(newList);
  if (newReal.length <= oldReal.length) return oldList;
  // Keep stored order for shared values, append genuinely new ones.
  const out = ['中文字幕'];
  for (const g of oldReal) if (!out.includes(g)) out.push(g);
  for (const g of newReal) if (!out.includes(g)) out.push(g);
  return out;
}

async function main() {
  const catalog = loadCatalog();
  const byCode = new Map(catalog.map((v) => [v.code, v]));
  console.log(`catalog: ${catalog.length} videos`);
  let updated = 0, unchanged = 0, dead = [];
  const queue = [...catalog];
  let done = 0;
  async function worker() {
    while (queue.length) {
      const v = queue.shift();
      const slug = String(v.code).replace(/-CHINESE-SUBTITLE$/i, '').toLowerCase();
      try {
        const html = await fetchText(`${BASE}/${slug}-chinese-subtitle`);
        const d = parseDetail(html, slug);
        let changed = false;
        const ng = longerList(v.genres, d.genres);
        if (JSON.stringify(ng) !== JSON.stringify(v.genres)) { v.genres = ng; changed = true; }
        if ((d.actresses || []).length > (v.actresses || []).length) { v.actresses = d.actresses; changed = true; }
        for (const k of ['director', 'label', 'series', 'maker']) {
          if ((v[k] === null || v[k] === undefined) && d[k]) { v[k] = d[k]; changed = true; }
        }
        if (changed) updated++; else unchanged++;
      } catch (e) {
        dead.push(`${v.code}:${e.message}`);
      }
      done++;
      if (done % 200 === 0) console.log(`progress ${done}/${catalog.length} updated=${updated} dead=${dead.length}`);
      await sleep(120);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  // Known-good overrides for mirror-404 videos (user-provided).
  for (const [code, genres] of Object.entries(KNOWN_GENRES)) {
    const v = byCode.get(code);
    if (v) {
      const ng = longerList(v.genres, genres);
      if (JSON.stringify(ng) !== JSON.stringify(v.genres)) { v.genres = ng; updated++; console.log(`override ${code}: genres now ${JSON.stringify(ng)}`); }
      dead = dead.filter((d) => !d.startsWith(code + ':'));
    }
  }
  const videos = [...byCode.values()].sort((a, b) => {
    if (a.release_date && b.release_date) return b.release_date.localeCompare(a.release_date);
    if (a.release_date) return -1;
    if (b.release_date) return 1;
    return (b.code || '').localeCompare(a.code || '');
  });
  writeFileSync(DATA, JSON.stringify(videos) + '\n', 'utf8');
  const dist = {};
  for (const v of videos) { const n = realGenres(v.genres).length; dist[n] = (dist[n] || 0) + 1; }
  console.log(`DONE: total=${videos.length} updated=${updated} unchanged=${unchanged} dead=${dead.length}`);
  console.log('real-genre-count distribution:', JSON.stringify(dist));
  console.log('still dead (detail page gone, genres kept as stored):', dead.slice(0, 100).join(' '));
  console.log('SUJI-327 genres:', JSON.stringify(byCode.get('SUJI-327')?.genres));
}

main().catch((e) => { console.error(e); process.exit(1); });
