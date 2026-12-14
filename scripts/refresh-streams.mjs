import {fetchText} from './sync-jable.mjs';
import {readFileSync, writeFileSync, appendFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';

const read = path => JSON.parse(readFileSync(path,'utf8'));
const write = (path,value) => writeFileSync(path, JSON.stringify(value)+'\n');
const now = () => Math.floor(Date.now()/1000);
const expiry = url => Number(url?.match(/\/hls\/[^/]+\/(\d{10})\/|[?&]expires=(\d{10})\b/)?.slice(1).find(Boolean) || 0);
const groups = new Map();
function catalog(prefix) {
  const path = 'data/'+prefix+'manifest.json';
  const manifest = read(path);
  const rows = manifest.parts.flatMap(read);
  if (!rows.length || rows.length !== manifest.total) throw Error('Incomplete '+path);
  for (const v of rows) {
    if (!/^https:\/\/jable\.tv\/videos\/[\w-]+\/$/.test(v.source_url)) throw Error('Unexpected source');
    v.stream_expires_at = expiry(v.stream_url) || v.stream_expires_at;
    if (!groups.has(v.source_url)) groups.set(v.source_url, []);
    groups.get(v.source_url).push(v);
  }
  return {path,manifest,rows,prefix};
}
const zh = catalog(''), en = catalog('en-');
const queue = new Set();
function enqueue(v) {
  const copies = groups.get(v.source_url);
  const best = copies.reduce((a,b) => (a.stream_expires_at||0) >= (b.stream_expires_at||0) ? a : b);
  for (const item of copies) {
    if (best.stream_url && best.stream_expires_at > (item.stream_expires_at||0)) {
      item.stream_url = best.stream_url;
      item.stream_expires_at = best.stream_expires_at;
    }
  }
  if (!best.stream_url || !(best.stream_expires_at > now()+6000)) queue.add(v.source_url);
}
// Prioritize recent releases and both sections before the oldest expired links.
zh.rows.slice(0,100).forEach(enqueue);
en.rows.forEach(enqueue);
zh.rows.slice(100,720).forEach(enqueue);
zh.rows.slice(720).sort((a,b)=>(a.stream_expires_at||0)-(b.stream_expires_at||0)).forEach(enqueue);
const urls = [...queue].slice(0,process.env.PROBE==='true'?6:3200);
const deadline = now()+35*60;
let attempted=0, renewed=0, throttled=false, failures=0;
async function worker() {
  while (urls.length && !throttled && failures<10 && now()<deadline) {
    const url = urls.shift();
    attempted++;
    try {
      const html = await fetchText(url,1);
      const stream = html.match(/\bvar\s+hlsUrl\s*=\s*['"](https:\/\/[^'"\s]+\.m3u8(?:\?[^'"\s]*)?)['"]/)?.[1];
      const exp = expiry(stream);
      const copies = groups.get(url);
      if (exp<=now()+3600 || exp<=(copies[0].stream_expires_at||0)) throw Error('No later usable expiry');
      for (const v of copies) {
        v.stream_url=stream;
        v.stream_expires_at=exp;
      }
      renewed++;
      failures=0;
    } catch (err) {
      if (/429/.test(err.message)) throttled=true;
      failures++;
      if (failures<=10) console.warn(err.message);
    }
    await wait(1200);
  }
}
await Promise.all([worker(),worker()]);
const status={probe:process.env.PROBE==='true',run:process.env.GITHUB_RUN_ID,updated:new Date().toISOString(),due:queue.size,attempted,renewed,throttled};
for (const {path,manifest,rows,prefix} of [zh,en]) {
  status[prefix?'en':'zh']={total:rows.length,unexpired:rows.filter(v=>v.stream_url && v.stream_expires_at>now()).length};
  if (renewed) {
    manifest.parts.forEach((file,i)=>write(file,rows.slice(i*100,i*100+100)));
    write(path,{...manifest,updated:status.updated});
    write('data/'+prefix+'videos.json',rows);
  }
}
console.log(status);
if(process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,'    '+JSON.stringify(status)+'\n');
if (!renewed && queue.size) throw Error('No streams renewed');
write('data/stream-status.json',status);
