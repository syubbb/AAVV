#!/bin/bash
# OCR Chinese-subtitle batch for the WHOLE English section.
# Jing's rule (2026-12-13): EVERY English-section video must get Chinese
# subtitles, by any method. Method used: scripts/ocr-subs.py reads the
# burned-in English subtitles off the frames, translates them to
# Traditional Chinese with Bing, and the player overlays them
# (data/en-subs/<slug>.json). No video is left without subtitles on
# purpose — videos without a subs file yet are just not done yet.
#
# This runner is resumable and continuous: it walks data/en-videos.json
# newest-first, skips videos that already have a complete subs file
# (coverage end >= 95% of duration), and OCRs the rest one by one,
# full film (no --end cap). Run several workers in parallel with
# different WORKER_INDEX/WORKERS so each handles its own slice:
#   WORKERS=2 WORKER_INDEX=0 nohup scripts/ocr-batch.sh >> /home/hatch/ocr-work/batch-0.log 2>&1 &
#   WORKERS=2 WORKER_INDEX=1 nohup scripts/ocr-batch.sh >> /home/hatch/ocr-work/batch-1.log 2>&1 &
# A watchdog cron (aavv-en-subs-watchdog) restarts dead workers.
# Progress = number of files in data/en-subs/ (minus ebwh-365 partial
# redo); state lives in /home/hatch/ocr-work/batch.log, outside the repo.
# Throughput is honestly slow: ~1-1.5h per full film per worker, so
# 2 workers cover ~30-40 videos/week... 2,963 videos take months.
# It keeps running in the background until the section is fully covered;
# new videos added by daily sync join the back of the queue automatically
# (newest-first means they get done first, which matches "newest on top").
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
WORKERS="${WORKERS:-2}"
WORKER_INDEX="${WORKER_INDEX:-0}"
PY=/home/hatch/ocr-venv/bin/python
LOG=/home/hatch/ocr-work/batch.log
mkdir -p /home/hatch/ocr-work "$REPO/data/en-subs"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] worker=$WORKER_INDEX $*" | tee -a "$LOG"; }

# Build the queue: codes newest-first from the catalog.
QUEUE=$(mktemp)
"$PY" - "$REPO/data/en-videos.json" "$WORKERS" "$WORKER_INDEX" <<'PYEOF' > "$QUEUE"
import json, os, sys
cat_path, workers, idx = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
cat = json.load(open(cat_path))
subs_dir = os.path.join(os.path.dirname(cat_path), 'en-subs')
for i, v in enumerate(cat):
    if i % workers != idx:
        continue
    slug = v['code'].lower()
    out = os.path.join(subs_dir, slug + '.json')
    done = False
    if os.path.exists(out):
        try:
            d = json.load(open(out))
            cov = d.get('coverage', {})
            dur = v.get('duration_sec') or d.get('coverage', {}).get('duration_sec') or 0
            if d.get('cues') and cov.get('end', 0) >= 0.95 * (dur or cov.get('end', 0)):
                done = True
        except Exception:
            pass
    if not done:
        print(v['code'])
PYEOF

total=$(wc -l < "$QUEUE")
log "queue built: $total videos to subtitle (of $(python3 -c "import json;print(len(json.load(open('$REPO/data/en-videos.json'))))" 2>/dev/null) in catalog)"
n=0
while read -r code; do
  [ -z "$code" ] && continue
  n=$((n+1))
  log "[$n/$total] starting $code"
  if "$PY" "$REPO/scripts/ocr-subs.py" --code "$code" >> /home/hatch/ocr-work/batch-worker-$WORKER_INDEX.log 2>&1; then
    log "[$n/$total] done $code"
  else
    log "[$n/$total] FAILED $code (will retry on next pass)"
  fi
  sleep 5
done < "$QUEUE"
rm -f "$QUEUE"
log "queue finished; re-scan in 60s for newly synced videos"
sleep 60
exec "$0"
