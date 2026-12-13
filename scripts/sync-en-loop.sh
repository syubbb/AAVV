#!/bin/bash
# English-section back-catalog growth loop (Jing: grow to the site's max,
# ~17,729 videos). The /tmp bulk loop from 2026-12-13 died with /tmp, so
# this persistent version lives in the repo.
# Runs scripts/sync-en.mjs round after round (NEW_PAGES=2 newest pages +
# BACK_PAGES=100 back-catalog pages per round, resumable from
# data/en-sync-state.json backPage) until backDone. Never deletes, newest
# first. New videos automatically join the OCR subtitle queue
# (scripts/ocr-batch.sh).
# Start:  nohup scripts/sync-en-loop.sh >> /home/hatch/ocr-work/sync-en-loop.log 2>&1 &
# Kept alive by the aavv-en-subs-watchdog cron (checks this too).
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOG=/home/hatch/ocr-work/sync-en-loop.log
mkdir -p /home/hatch/ocr-work
log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG"; }
cd "$REPO" || exit 1
while true; do
  done_flag=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('data/en-sync-state.json','utf8')).backDone)}catch(e){console.log(false)}" 2>/dev/null || echo false)
  if [ "$done_flag" = "true" ]; then
    log "back-catalog complete; sleeping 6h, then checking for new pages"
    sleep 21600
    continue
  fi
  log "sync round starting (backPage=$(node -e "console.log(JSON.parse(require('fs').readFileSync('data/en-sync-state.json','utf8')).backPage)" 2>/dev/null))"
  if NEW_PAGES=2 BACK_PAGES=100 MAX_DETAIL=3000 CONCURRENCY=4 node scripts/sync-en.mjs >> "$LOG" 2>&1; then
    log "sync round done: total=$(node -e "console.log(JSON.parse(require('fs').readFileSync('data/en-manifest.json','utf8')).total)" 2>/dev/null)"
  else
    log "sync round FAILED; retry in 10 min"
    sleep 600
  fi
  sleep 30
done
