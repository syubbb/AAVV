// AAVV Jable listing-order repair (Jing, 2026-12-14).
// The list must follow Jable's own 「最近更新」 order, newest first —
// NOT release_date order (dozens of videos share one approximate
// release_date, so date-sorting shuffled the front page away from
// Jable's order: Jable page 1 starts MUDR-405, MNGS-089, MFYD-215…,
// ours started EBWH-384, GVH-896…).
//
// Every record gets `jable_seq` = (category total) − (its position in
// the category listing). Sort descending by jable_seq = Jable order.
// The seq is stable under new additions: when N new videos land on
// top, an old video's position grows by N and the total grows by N,
// so its seq does not change — partial re-scans (hourly hot pages +
// back-catalog cycle in sync-jable.mjs / sync-jable-uncensored.mjs)
// therefore keep the whole catalog correctly ordered without a full
// scan every run. This script does the one-time full scan that seeds
// jable_seq for every record, then re-sorts + re-shards both zones.
//
// Run: node scripts/sync-jable-order.mjs
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://jable.tv';
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const PER_PART = 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'zh-TW,zh;q=0.9' } });
      if (res.status === 429) { console.log(`429 ${url} backing off`); await sleep(20000 * (i + 1)); throw new Error('HTTP 429'); }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text || text.length < 100) throw new Error('empty');
      return text;
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}

// Cards in listing order, each with its raw position on the page
// (ads included — they occupy a slot in Jable's order even though we
// never store them).
function parseListing(html) {
  const out = [];
  const re = /<a href="https:\/\/jable\.tv\/videos\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\/"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    if (!m[2].includes('data-src')) continue; // title link, not the card
    out.push(m[1]);
  }
  return out;
}

async function scanSection(section) {
  const first = await fetchText(`${BASE}${section}/`);
  const cm = first.match(/(\d[\d,]*)\s*部影片/);
  const total = cm ? Number(cm[1].replace(/,/g, '')) : null;
  let totalPages = total ? Math.ceil(total / 24) : 1;
  for (const pm of first.matchAll(new RegExp(section.replace(/\//g, '\\/') + '\\/(\\d+)\\/', 'g'))) {
    totalPages = Math.max(totalPages, Number(pm[1]));
  }
  console.log(`${section}: total=${total} pages=${totalPages}`);
  const seqBySlug = new Map();
  const apply = (html, page) => {
    const slugs = parseListing(html);
    slugs.forEach((slug, i) => {
      if (!seqBySlug.has(slug)) seqBySlug.set(slug, total - ((page - 1) * 24 + i));
    });
    return slugs.length;
  };
  apply(first, 1);
  let next = 2, done = 1, failed = [];
  async function worker() {
    while (next <= totalPages) {
      const page = next++;
      try {
        const html = await fetchText(`${BASE}${section}/${page}/`);
        const n = apply(html, page);
        if (n === 0) failed.push(page);
      } catch (e) { failed.push(page); console.log(`page ${page} failed: ${e.message}`); }
      done++;
      if (done % 100 === 0) console.log(`${section}: ${done}/${totalPages} pages, ${seqBySlug.size} slugs`);
      await sleep(250);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  // One retry pass over failed/empty pages.
  for (const page of failed) {
    try {
      const html = await fetchText(`${BASE}${section}/${page}/`);
      if (apply(html, page)) console.log(`page ${page} recovered`);
      else console.log(`page ${page} still empty`);
    } catch (e) { console.log(`page ${page} retry failed: ${e.message}`); }
    await sleep(700);
  }
  return { total, seqBySlug };
}

function slugOf(v) {
  const m = String((v && v.source_url) || '').match(/\/videos\/([^/]+)\//);
  return m ? m[1] : String(v.code || '').toLowerCase();
}
function sortVideos(videos) {
  return videos.sort((a, b) => {
    const sa = a.jable_seq, sb = b.jable_seq;
    if (sa != null && sb != null) return sb - sa;
    if (sa != null) return -1;
    if (sb != null) return 1;
    return (b.release_date || '').localeCompare(a.release_date || '');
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
  console.log(`sharded ${prefix}: ${videos.length} into ${parts.length} parts`);
}

async function fixZone(section, dataFile, partsDir, manifestPath, prefix) {
  const { total, seqBySlug } = await scanSection(section);
  const videos = JSON.parse(readFileSync(dataFile, 'utf8'));
  let matched = 0;
  for (const v of videos) {
    const seq = seqBySlug.get(slugOf(v));
    if (seq != null) { v.jable_seq = seq; matched++; }
  }
  const sorted = sortVideos(videos);
  writeFileSync(dataFile, JSON.stringify(sorted) + '\n', 'utf8');
  shard(sorted, partsDir, manifestPath, prefix);
  console.log(`${section}: catalog=${videos.length} matched=${matched} unmatched=${videos.length - matched} (listing total ${total}, ads excluded from catalog)`);
  console.log(`${section} first 24: ${sorted.slice(0, 24).map((v) => v.code).join(' ')}`);
  return sorted;
}

await fixZone('/categories/chinese-subtitle', join(ROOT, 'data', 'videos.json'),
  join(ROOT, 'data', 'parts'), join(ROOT, 'data', 'manifest.json'), 'data/parts');
await fixZone('/categories/uncensored', join(ROOT, 'data', 'en-videos.json'),
  join(ROOT, 'data', 'en-parts'), join(ROOT, 'data', 'en-manifest.json'), 'data/en-parts');
console.log('DONE order repair');
