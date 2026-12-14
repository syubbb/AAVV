#!/bin/bash
# Jable Chinese-subtitle refresh loop — LOCAL fallback in case the
# GitHub Actions workflow (.github/workflows/jable-sync.yml, every hour)
# is not live yet (e.g. the workflow file could not be pushed).
# Same two-phase round as the workflow: hot newest 30 pages first
# (fresh streams for the videos people open first), then 90 back-catalog
# pages from data/jable-sync-state.json; the cycle restarts from page 1
# when done. Sleeps 1h between rounds (streams live ~3h, so an hourly
# refresh keeps tokens fresh). ADD_NEW=0 everywhere here (Jing
# 2026-12-14): new videos enter only in the daily 18:00
# Asia/Taipei Actions run, from the Jable 中文字幕 category
# (https://jable.tv/categories/chinese-subtitle/) for ZH and
# 無碼解放 for the uncensored zone.
# NOTE: this loop only syncs LOCAL files. Pushing to GitHub still needs
# a manual push (approval) — run scripts push in batches like the other
# syncs, or wait for the Actions workflow to take over.
# Start:  nohup scripts/sync-jable-loop.sh >> /home/hatch/ocr-work/sync-jable-loop.log 2>&1 &
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOG=/home/hatch/ocr-work/sync-jable-loop.log
mkdir -p /home/hatch/ocr-work
log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG"; }
cd "$REPO" || exit 1
while true; do
  log "hot refresh starting (newest 30 pages)"
  if ADD_NEW=0 START_PAGE=1 PAGES=30 MAX_DETAIL=800 CONCURRENCY=6 node scripts/sync-jable.mjs >> "$LOG" 2>&1; then
    log "hot refresh done"
  else
    log "hot refresh FAILED; continuing to back-catalog anyway"
  fi
  log "back-catalog round starting"
  if ADD_NEW=0 PAGES=90 MAX_DETAIL=2400 CONCURRENCY=6 node scripts/sync-jable.mjs >> "$LOG" 2>&1; then
    log "back-catalog round done: total=$(node -e "console.log(JSON.parse(require('fs').readFileSync('data/manifest.json','utf8')).total)" 2>/dev/null)"
  else
    log "back-catalog round FAILED; retry after sleep"
  fi
  # Uncensored refresh (2026-12-13: EN zone is now Jable 無碼區).
  # Runs AFTER sync-jable so dual-listed (zh-subbed uncensored) codes
  # are copied with their freshly refreshed ZH streams; EN-only codes
  # get their ~3h tokens re-fetched here. Never touches MissAV.
  log "uncensored refresh starting (Jable 無碼區)"
  if ADD_NEW=0 PAGES=0 MAX_DETAIL=1000 CONCURRENCY=6 node scripts/sync-jable-uncensored.mjs >> "$LOG" 2>&1; then
    log "uncensored refresh done: total=$(node -e "console.log(JSON.parse(require('fs').readFileSync('data/en-manifest.json','utf8')).total)" 2>/dev/null)"
  else
    log "uncensored refresh FAILED; continuing anyway"
  fi
  log "sleeping 1h (streams live ~3h, hourly refresh keeps tokens fresh)"
  sleep 3600
done
