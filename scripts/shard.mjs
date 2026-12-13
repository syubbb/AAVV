// Split data/videos.json into small part files so the catalog can be
// pushed through the GitHub Contents API (single argv strings are capped
// at 128KB) and fetched by the site in parallel.
// Run:  node scripts/shard.mjs [videos.json]
// Writes data/parts/part-0001.json ... (150 videos each, compact) and
// data/manifest.json { total, updated, parts: [...] }.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.argv[2] || join(ROOT, 'data', 'videos.json');
const PARTS_DIR = join(ROOT, 'data', 'parts');
const PER_PART = 100; // keep each part well under the 128KB argv cap for GitHub API pushes

const allVideos = JSON.parse(readFileSync(SRC, 'utf8'));
// 2026-12-13: catalogs are Jable-only (all MissAV removed) and
// ad-free. Drop any non-Jable record AND any ad video ([廣告]
// titles) while sharding, so a stale videos.json can never
// reintroduce MissAV or ads into the parts the site reads.
const videos = allVideos.filter((v) => v.source === 'jable' && !/\[廣告\]/.test(v.title_zh || '') && !/\[廣告\]/.test(v.title_jp || ''));
if (videos.length !== allVideos.length) console.log(`shard: dropped ${allVideos.length - videos.length} non-Jable/ad records`);
rmSync(PARTS_DIR, { recursive: true, force: true });
mkdirSync(PARTS_DIR, { recursive: true });
const parts = [];
for (let i = 0; i < videos.length; i += PER_PART) {
  const name = `part-${String(parts.length + 1).padStart(4, '0')}.json`;
  writeFileSync(join(PARTS_DIR, name), JSON.stringify(videos.slice(i, i + PER_PART)), 'utf8');
  parts.push(`data/parts/${name}`);
}
writeFileSync(join(ROOT, 'data', 'manifest.json'), JSON.stringify({
  total: videos.length,
  updated: new Date().toISOString(),
  parts,
}, 'utf8'));
console.log(`sharded ${videos.length} videos into ${parts.length} parts`);
