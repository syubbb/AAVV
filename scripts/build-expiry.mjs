import {readFileSync, writeFileSync} from 'node:fs';
const read = path => JSON.parse(readFileSync(path,'utf8'));
const all = new Map();
function section(prefix) {
  const manifest = read('data/'+prefix+'manifest.json');
  const records = manifest.parts.flatMap(read);
  if (records.length !== manifest.total) throw Error('Incomplete catalog: '+prefix);
  return records.map(v => {
    const url = v.stream_url || '';
    const exp = Number(url.match(/[?&]expires=(\d{10})\b/)?.[1] ||
      url.match(/\/hls\/[^/]+\/(\d{10})\//)?.[1] || (url && v.stream_expires_at)) || 0;
    const key = v.source_url || v.code;
    if (!key) throw Error('Missing video identity');
    all.set(key, Math.max(all.get(key)||0,exp));
    return exp;
  });
}
const zh = section(''), en = section('en-');
const status = read('data/stream-status.json');
writeFileSync('data/expiry.json',JSON.stringify({status,zh,en,all:[...all.values()]}));
