#!/usr/bin/env python3
"""OCR + translate burned-in English subtitles for one EN-section video.

Pipeline (proofed on EBWH-365):
  1. Download the video's HLS segments for [start, end) (surrit playlist;
     segments are .jpeg-named MPEG-TS, so plain ffmpeg HLS input refuses
     them — download with urllib and concat instead).
  2. Extract 1 fps frames; crop the subtitle band (bottom ~18% of frame).
  3. White-pixel gate: bands with almost no bright pixels have no
     subtitle (validated: subtitle frames >= 0.3% white, blank <= 0.01%).
  4. Near-identical band to the previous frame -> reuse its text (safe:
     same pixels => same subtitle). Otherwise RapidOCR the band at 2x
     (best spacing accuracy in benchmarks).
  5. Merge consecutive frames with identical text into cues.
  6. Translate unique English lines to Traditional Chinese with Bing
     (translators lib; Google is 429-blocked from this host, MyMemory
     anonymous quota is exhausted). Batched by newline; line-count
     mismatch falls back to per-line. Failures keep zh=null — NEVER
     invent a translation.
Output: JSON { code, rendition, source, coverage, cues: [{start, end,
en, zh}] } — consumed by the site player overlay (data/en-subs/).
Work files live OUTSIDE the repo in /home/hatch/ocr-work/<slug>/.
Usage:
  /home/hatch/ocr-venv/bin/python scripts/ocr-subs.py --code EBWH-365 \
      [--start 0] [--end 600] [--fps 1] [--rendition 720p]
      [--out data/en-subs/ebwh-365.json]
"""
import argparse
import concurrent.futures
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.request

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKROOT = '/home/hatch/ocr-work'
UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'}


def fetch(url, timeout=30, tries=5):
    # curl, not urllib: this CDN truncates urllib responses mid-body
    # (IncompleteRead) but serves curl fine.
    last = None
    for i in range(tries):
        try:
            r = subprocess.run(
                ['curl', '-s', '-f', '--max-time', str(timeout),
                 '-A', UA['User-Agent'], url],
                capture_output=True, timeout=timeout + 15)
            if r.returncode == 0 and r.stdout:
                return r.stdout
            last = RuntimeError(f'curl exit {r.returncode}: {r.stderr[:200]!r}')
        except Exception as e:
            last = e
        time.sleep(2 * (i + 1))
    raise last


def fetch_text(url, timeout=30):
    return fetch(url, timeout).decode('utf-8', 'replace')


def norm_text(s):
    return re.sub(r'\s+', ' ', (s or '').strip())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--code', required=True)
    ap.add_argument('--start', type=float, default=0)
    ap.add_argument('--end', type=float, default=0)
    ap.add_argument('--fps', type=float, default=1)
    ap.add_argument('--rendition', default='720p')
    ap.add_argument('--out', default=None)
    ap.add_argument('--catalog', default=os.path.join(REPO, 'data', 'en-videos.json'))
    args = ap.parse_args()
    code = args.code.upper()
    slug = code.lower()
    t0 = time.time()

    catalog = json.load(open(args.catalog))
    rec = next((v for v in catalog if v['code'] == code), None)
    if not rec or not rec.get('stream_url'):
        print(f'no stream_url for {code} in catalog', file=sys.stderr)
        return 1
    duration = rec.get('duration_sec') or 0
    end = args.end if args.end > 0 else duration
    if end <= args.start:
        print('empty range', file=sys.stderr)
        return 1

    work = os.path.join(WORKROOT, slug)
    os.makedirs(work, exist_ok=True)
    segdir = os.path.join(work, 'segs')
    framedir = os.path.join(work, 'frames')
    os.makedirs(segdir, exist_ok=True)
    os.makedirs(framedir, exist_ok=True)

    # --- 1. playlists ---
    master = fetch_text(rec['stream_url'])
    renditions = re.findall(r'RESOLUTION=(\d+)x(\d+),CLOSED-CAPTIONS=NONE\s*\n([^\s]+\.m3u8)', master)
    base = rec['stream_url'].rsplit('/', 1)[0] + '/'
    want = args.rendition
    pick = None
    for w, h, path in renditions:
        label = f'{h}p'
        if label == want:
            pick = (label, base + path)
            break
    if not pick:
        # fall back: highest rendition listed
        w, h, path = renditions[-1]
        pick = (f'{h}p', base + path)
    rendition, media_url = pick
    media = fetch_text(media_url)
    segs = []  # (duration, name)
    lines = media.splitlines()
    for i, ln in enumerate(lines):
        m = re.match(r'#EXTINF:([\d.]+),', ln)
        if m and i + 1 < len(lines):
            segs.append((float(m.group(1)), lines[i + 1].strip()))
    total_dur = sum(d for d, _ in segs)
    print(f'rendition={rendition} segments={len(segs)} total={total_dur:.0f}s')
    mbase = media_url.rsplit('/', 1)[0] + '/'

    # --- 2. select + download segments covering [start, end) ---
    sel = []
    t = 0.0
    concat_start = None
    for idx, (d, name) in enumerate(segs):
        if t + d > args.start and t < end:
            if concat_start is None:
                concat_start = t
            sel.append((idx, name))
        t += d
    if concat_start is None:
        print('no segments in range', file=sys.stderr)
        return 1
    print(f'selected {len(sel)} segments for {args.start:.0f}-{end:.0f}s (concat starts at {concat_start:.1f}s)')

    def dl(item):
        idx, name = item
        dest = os.path.join(segdir, f'seg_{idx:05d}.ts')
        if os.path.exists(dest) and os.path.getsize(dest) > 10000:
            return idx, True
        for _ in range(3):
            try:
                data = fetch(mbase + name, timeout=120)
                with open(dest, 'wb') as f:
                    f.write(data)
                return idx, True
            except Exception:
                time.sleep(1)
        return idx, False

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        results = list(ex.map(dl, sel))
    bad = [i for i, ok in results if not ok]
    print(f'downloaded {len(sel) - len(bad)}/{len(sel)} segments, failed={bad[:10]}')
    if bad:
        print('segment download failures; continuing with what we have', file=sys.stderr)

    concat = os.path.join(work, 'sample.ts')
    with open(concat, 'wb') as out:
        for idx, name in sel:
            p = os.path.join(segdir, f'seg_{idx:05d}.ts')
            if os.path.exists(p):
                with open(p, 'rb') as f:
                    out.write(f.read())
    # trim to the requested range with ffmpeg (re-encode nothing: -c copy
    # on TS can mis-cut; decode to frames directly instead)
    # --- 3. extract frames at --fps ---
    # Clear stale frames first: the work dir may hold frames from an
    # earlier manual inspection (different names), which would otherwise
    # be scanned as if they belonged to this range.
    for f in os.listdir(framedir):
        if f.endswith('.jpg'):
            os.remove(os.path.join(framedir, f))
    # The concat timeline starts at concat_start (absolute video time),
    # so seek relative to it.
    step = 1.0 / args.fps
    nframes = int((end - args.start) * args.fps)
    print(f'extracting {nframes} frames at {args.fps} fps ...')
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y',
        '-ss', str(max(0.0, args.start - concat_start)), '-i', concat,
        '-vf', f'fps={args.fps}',
        '-frames:v', str(nframes),
        '-qscale:v', '2',
        os.path.join(framedir, 'f%05d.jpg'),
    ], check=True)

    # --- 4. OCR with white gate + near-identical reuse ---
    from PIL import Image
    import numpy as np
    from rapidocr_onnxruntime import RapidOCR
    eng = RapidOCR()
    files = sorted(f for f in os.listdir(framedir) if re.match(r'^f\d{5}\.jpg$', f))
    print(f'{len(files)} frames to scan')
    frame_text = {}  # abs second -> text ('' = no subtitle)
    ocr_calls = 0
    prev_sig = None
    prev_text = ''
    for i, fn in enumerate(files):
        sec = args.start + i * step
        im = Image.open(os.path.join(framedir, fn)).convert('RGB')
        w, h = im.size
        y0 = int(h * 0.82)
        band = im.crop((0, y0, w, h))
        a = np.asarray(band).astype(int)
        white_frac = ((a > 210).all(axis=2)).mean()
        if white_frac < 0.001:
            frame_text[sec] = ''
            prev_sig = None
            prev_text = ''
            continue
        small = np.asarray(band.resize((128, 13)).convert('L')).astype(int)
        if prev_sig is not None:
            dist = float(np.abs(small - prev_sig).mean())
            if dist < 1.0:
                frame_text[sec] = prev_text
                continue
        up = band.resize((w * 2, (h - y0) * 2))
        res, _ = eng(up)
        ocr_calls += 1
        text = norm_text(' '.join(x[1] for x in res)) if res else ''
        frame_text[sec] = text
        prev_sig = small
        prev_text = text
        if (i + 1) % 100 == 0:
            print(f'  scanned {i + 1}/{len(files)} ocr_calls={ocr_calls} elapsed={time.time() - t0:.0f}s', flush=True)
    print(f'OCR done: {ocr_calls} calls for {len(files)} frames, elapsed={time.time() - t0:.0f}s')

    # --- 5. merge into cues ---
    cues = []
    cur_text, cur_start, cur_end = '', None, None
    for sec in sorted(frame_text):
        tx = frame_text[sec]
        if tx and tx == cur_text:
            cur_end = sec + step
        else:
            if cur_text:
                cues.append({'start': round(cur_start, 1), 'end': round(cur_end, 1), 'en': cur_text})
            cur_text, cur_start, cur_end = tx, sec, sec + step
    if cur_text:
        cues.append({'start': round(cur_start, 1), 'end': round(cur_end, 1), 'en': cur_text})
    # merge cues with same text separated by <= 1.5s (OCR flicker)
    merged = []
    for c in cues:
        if merged and merged[-1]['en'] == c['en'] and c['start'] - merged[-1]['end'] <= 1.5:
            merged[-1]['end'] = c['end']
        else:
            merged.append(dict(c))
    cues = merged
    print(f'cues: {len(cues)}')

    # --- 6. translate unique lines (Bing; batched, per-line fallback) ---
    import translators as ts
    uniq = []
    seen = set()
    for c in cues:
        if c['en'] not in seen:
            seen.add(c['en'])
            uniq.append(c['en'])
    print(f'unique lines to translate: {len(uniq)}')
    zh_map = {}
    BATCH = 15
    for i in range(0, len(uniq), BATCH):
        chunk = uniq[i:i + BATCH]
        try:
            out = ts.translate_text('\n'.join(chunk), translator='bing', from_language='en', to_language='zh-Hant')
            parts = out.split('\n')
            if len(parts) == len(chunk):
                for e, z in zip(chunk, parts):
                    zh_map[e] = norm_text(z)
            else:
                raise ValueError(f'line count {len(parts)} != {len(chunk)}')
        except Exception as e:
            print(f'batch {i} failed ({str(e)[:100]}); retrying per line')
            for e in chunk:
                try:
                    zh_map[e] = norm_text(ts.translate_text(e, translator='bing', from_language='en', to_language='zh-Hant'))
                except Exception:
                    zh_map[e] = None
                time.sleep(0.5)
        time.sleep(1)
    for c in cues:
        c['zh'] = zh_map.get(c['en'])
    translated = sum(1 for c in cues if c.get('zh'))
    print(f'translated cues: {translated}/{len(cues)}')

    out_path = args.out or os.path.join(REPO, 'data', 'en-subs', f'{slug}.json')
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    doc = {
        'code': code,
        'rendition': rendition,
        'source': 'ocr+bing',
        'generated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'coverage': {'start': args.start, 'end': end, 'duration_sec': duration},
        'cues': cues,
    }
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(doc, f, ensure_ascii=False)
        f.write('\n')
    print(f'wrote {out_path}: {len(cues)} cues, {translated} translated, ocr_calls={ocr_calls}, elapsed={time.time() - t0:.0f}s')
    return 0


if __name__ == '__main__':
    sys.exit(main())
