#!/bin/bash
# Whisper subtitle queue runner for the WHOLE English section.
# Jing's rule (2026-12-13): EVERY English-section video must get Chinese
# subtitles, by any method. Whisper (faster-whisper small on the Japanese
# audio, Bing ja->zh-Hant) is now the PRIMARY route: ~37 min per full
# film vs 2.7-3.5h for OCR, and it works whether or not English subtitles
# are burned into the frames. OCR (scripts/ocr-batch.sh) continues as a
# parallel complement — the player prefers Whisper cues and fills gaps
# from OCR — and it skips videos Whisper already finished.
#
# ONE WORKER ONLY, sequential: this box has 1.5 CPUs and a single
# transcribe already saturates it. whisper-batch.sh also refuses a
# second concurrent run (flock). Do NOT parallelise this runner.
#
# Resumable and continuous: it rebuilds the queue from
# data/en-videos.json newest-first on every pass, skipping videos that
# already have a COMPLETE subs file of either kind (Whisper
# <slug>-whisper.json or OCR <slug>.json, coverage end >= 95% of
# duration), and videos with no stream_url. New videos from the daily
# sync join the queue automatically on the next pass. A failed video
# is logged and retried on the next pass, never blocking the queue.
# Progress = number of *-whisper.json files in data/en-subs/; state
# lives in /home/hatch/whisper-work/queue.log, outside the repo.
# Throughput (measured on EBWH-365, 118 min film): ~37 min/film, so
# ~39 films/day, ~2,962 films take ~76 days on this box. Faster needs
# a multi-core / GPU machine — not promised, not measured here.
# Kept alive by the aavv-en-subs-watchdog cron (checks this too).
# Start:  nohup scripts/whisper-queue.sh >> /home/hatch/whisper-work/queue.log 2>&1 &
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
WHISPER_WORK="${WHISPER_WORK:-/home/hatch/whisper-work}"
LOG=/home/hatch/whisper-work/queue.log
mkdir -p "$WHISPER_WORK" "$REPO/data/en-subs"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >> "$LOG"; }

# Build the queue: codes newest-first from the catalog.
QUEUE=$(mktemp)
python3 - "$REPO/data/en-videos.json" "$REPO/data/en-subs" > "$QUEUE" <<'PYEOF'
import json, os, sys
cat_path, subs_dir = sys.argv[1], sys.argv[2]
cat = json.load(open(cat_path))
def complete(path, dur):
    try:
        d = json.load(open(path))
        if not d.get('cues'):
            return False
        end = (d.get('coverage') or {}).get('end', 0) or 0
        return end >= 0.95 * (dur or end)
    except Exception:
        return False
def whisper_complete(path):
    # A Whisper file is complete when it covers its OWN audio: some
    # streams end early (e.g. HMN-605: 75s video, audio ends at 60s),
    # so comparing against the catalog duration would retry forever.
    # Truncated downloads are excluded upstream (download.py aborts
    # when >5% of segments are missing), so a written file's audio
    # length is trustworthy.
    try:
        d = json.load(open(path))
        if not d.get('cues'):
            return False
        cov = d.get('coverage') or {}
        end = cov.get('end', 0) or 0
        dur = cov.get('duration_sec', 0) or end
        return end >= 0.95 * dur
    except Exception:
        return False
for v in cat:
    if not v.get('stream_url'):
        continue
    # 2026-12-13: EN zone is now Jable 無碼區. A Jable video whose own
    # categories include 中文字幕 already has Chinese subtitles burned
    # into the picture — Whisper would waste ~37 min re-transcribing
    # it. Only queue Jable videos WITHOUT burned-in Chinese subs.
    if '中文字幕' in (v.get('jcats') or []) or '中文字幕' in (v.get('genres') or []):
        continue
    slug = v['code'].lower()
    dur = v.get('duration_sec') or 0
    # Complete Whisper subs -> done; complete OCR subs -> done too
    # (no need to redo a finished video by the slower route).
    if whisper_complete(os.path.join(subs_dir, slug + '-whisper.json')):
        continue
    if complete(os.path.join(subs_dir, slug + '.json'), dur):
        continue
    print(v['code'])
PYEOF

total=$(wc -l < "$QUEUE")
log "whisper queue built: $total videos pending (of $(python3 -c "import json;print(len(json.load(open('$REPO/data/en-videos.json'))))" 2>/dev/null) in catalog)"
n=0
while read -r code; do
  [ -z "$code" ] && continue
  n=$((n+1))
  log "[$n/$total] starting $code"
  if bash "$WHISPER_WORK/whisper-batch.sh" "$code" >> "$LOG" 2>&1; then
    log "[$n/$total] done $code"
  else
    log "[$n/$total] FAILED $code (will retry on next pass)"
  fi
  sleep 5
done < "$QUEUE"
rm -f "$QUEUE"
log "queue pass finished; re-scan in 60s for newly synced videos"
sleep 60
exec "$0"
