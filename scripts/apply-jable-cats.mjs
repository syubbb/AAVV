// Apply Jable taxonomy tags to EXISTING (MissAV) videos, ZH + EN.
// Jable videos already carry authoritative jtags/jcats from their own
// detail page (scripts/sync-jable.mjs) and are left untouched here.
// For every other video:
//   jtags = exact matches of its genres against the 111 Jable tags,
//           plus a small conservative synonym map (near-identical
//           meaning only — 美乳 is NOT mapped to 巨乳, 制服 is NOT
//           mapped to 校服, etc.)
//   jcats = exact matches of its genres against the 12 影片主題
//           categories (ZH videos: 中文字幕 matches by genre).
// Nothing is deleted; only jtags/jcats fields are added. Run AFTER
// the Jable sync and the verify-zh worker have finished, because this
// rewrites both catalogs + parts + manifests wholesale.
// Run:  node scripts/apply-jable-cats.mjs   (DRY_RUN=1 to preview)

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TAX = JSON.parse(readFileSync(join(ROOT, 'data', 'jable-taxonomy.json'), 'utf8'));
const DRY = process.env.DRY_RUN === '1';
const PER_PART = 100;

// MissAV genre -> Jable tag. Only near-identical meanings; when in
// doubt the mapping is left OUT (a missed tag is better than a wrong
// tag — the video just won't appear under that filter).
const SYNONYMS = {
  '女教師': '老師',
  '亂交': '多P',
  '多人運動': '多P',
  '不倫': '出軌',
  '羞辱': '凌辱',
  '美少女': '少女',
  '大屁股': '美尻',
  '出道作': '處女作/引退作',
  '按摩油': '按摩',
  '回春按摩': '按摩',
  '亂倫': '親屬',
};

const tagSet = new Set();
const catSet = new Set();
const tagGroup = new Map();
for (const g of TAX.groups) {
  for (const t of g.tags) {
    if (g.kind === 'category') catSet.add(t.name);
    else { tagSet.add(t.name); tagGroup.set(t.name, g.name); }
  }
}

function loadJson(p, fb) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fb; } }
function loadCatalog(dataFile, partsDir) {
  if (existsSync(dataFile)) return loadJson(dataFile, []);
  const out = [];
  try {
    for (const f of readdirSync(partsDir).filter((x) => /^part-\d+\.json$/.test(x)).sort())
      out.push(...loadJson(join(partsDir, f), []));
  } catch {}
  return out;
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
}

function derive(v) {
  const genres = v.genres || [];
  const jtags = new Set(), jcats = new Set();
  for (const g of genres) {
    if (tagSet.has(g)) jtags.add(g);
    if (catSet.has(g)) jcats.add(g);
    if (SYNONYMS[g]) jtags.add(SYNONYMS[g]);
  }
  return { jtags: [...jtags], jcats: [...jcats] };
}

function processSection(name, dataFile, partsDir, manifestPath) {
  const videos = loadCatalog(dataFile, partsDir);
  let withTags = 0, withCats = 0, withEither = 0, jableKept = 0, changed = 0;
  const groupCover = new Map(); // group -> videos with >=1 tag in it
  const tagCover = new Map();
  for (const v of videos) {
    if (v.source === 'jable') {
      jableKept++;
      if ((v.jtags && v.jtags.length) || (v.jcats && v.jcats.length)) withEither++;
      if (v.jtags && v.jtags.length) withTags++;
      if (v.jcats && v.jcats.length) withCats++;
      continue;
    }
    const { jtags, jcats } = derive(v);
    if (JSON.stringify(v.jtags || []) !== JSON.stringify(jtags) || JSON.stringify(v.jcats || []) !== JSON.stringify(jcats)) {
      v.jtags = jtags; v.jcats = jcats; changed++;
    }
    if (jtags.length) withTags++;
    if (jcats.length) withCats++;
    if (jtags.length || jcats.length) withEither++;
    const groups = new Set(jtags.map((t) => tagGroup.get(t)).filter(Boolean));
    for (const g of groups) groupCover.set(g, (groupCover.get(g) || 0) + 1);
    for (const t of jtags) tagCover.set(t, (tagCover.get(t) || 0) + 1);
  }
  if (!DRY) {
    writeFileSync(dataFile, JSON.stringify(videos) + '\n', 'utf8');
    shard(videos, partsDir, manifestPath, partsDir.split('/').slice(-2).join('/').replace('data/', 'data/'));
  }
  console.log(`[${name}] total=${videos.length} jable-kept=${jableKept} missav-changed=${changed} withJtags=${withTags} withJcats=${withCats} withEither=${withEither}`);
  console.log(`  group coverage: ${[...groupCover.entries()].sort((a, b) => b[1] - a[1]).map(([g, n]) => `${g} ${n}`).join(' · ')}`);
  const zeroTags = [...tagSet].filter((t) => !tagCover.has(t));
  console.log(`  tags with 0 MissAV matches (${zeroTags.length}): ${zeroTags.join('、') || '—'}`);
  return { total: videos.length, withTags, withCats, withEither };
}

const zh = processSection('zh', join(ROOT, 'data', 'videos.json'), join(ROOT, 'data', 'parts'), join(ROOT, 'data', 'manifest.json'));
const en = processSection('en', join(ROOT, 'data', 'en-videos.json'), join(ROOT, 'data', 'en-parts'), join(ROOT, 'data', 'en-manifest.json'));
console.log(DRY ? 'DRY RUN — nothing written.' : 'DONE — both catalogs rewritten with jtags/jcats.');
