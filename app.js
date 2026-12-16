// AAVV standalone — Chinese + 無碼 video library.
// 1:1 replica of the Muse Space 成人中文影片 design.
// Data: zh: data/manifest.json + data/parts/*.json;
//       en (無碼區): data/en-manifest.json + data/en-parts/*.json (newest first).
// The two sections never mix: list, search, filters, sort, paging,
// player, tap-to-preview in place and watched/progress records are all
// per-section (watched/progress live in separate localStorage keys).
// 2026-12-13: BOTH sections are Jable-only (all MissAV/ThisAV videos
// removed). 無碼區 = Jable 無碼解放 videos; 237 of them also have
// 中文字幕 burned in and appear in the 中文區 too. Videos without
// Chinese subs have Japanese audio only — Whisper subtitles for those
// come from ~/whisper-work/whisper-batch.sh, saved as
// data/en-subs/<code>-whisper.json (full film); the player overlays
// those cues. Videos without a subs file yet show the honest note
// instead. The old OCR route (burned-in English subs) no longer
// applies — Jable videos have no burned-in English subtitles.
'use strict';

const LS_WATCHED = 'aavv-watched-v1';
const LS_PROGRESS = 'aavv-progress-v1';
const LS_WATCHED_EN = 'aavv-watched-en-v1';
const LS_PROGRESS_EN = 'aavv-progress-en-v1';
const LS_SECTION = 'aavv-section-v1';
const LS_SAVED = 'aavv-saved-v1';
const LS_SAVED_EN = 'aavv-saved-en-v1';
const PAGE_SIZE = 24;
// Sliding window (Jing, 2026-12-14): at most 10 pages of cards stay
// loaded in the DOM (was 100 — a jump loaded thousands of cards at
// once and the phone froze / previews died). A jump first expands
// 10 pages forward from the target (jump 500 -> pages 500-509),
// appended one page at a time so nothing freezes; scrolling near the
// bottom then auto-expands one page at a time, unloading the earliest
// page once the window would exceed 10 (at page 150 pages 141-150
// stay loaded; expanding to 151 drops 141, leaving 142-151).
// Scrolling back up near the top auto-loads the previous page the
// same way (jump 50 -> 50-59, scroll back up loads 49, 48, …,
// unloading the latest pages past 10), so earlier pages are reachable
// by scrolling, not only by jumping (Jing, 2026-12-14).
// The right-edge scrollbar represents ONLY the currently loaded
// pages (Jing, 2026-12-14 correction: 滑軌不該是全部頁面，應該是
// 目前已經載入的頁面比例去滑). Jump 50 expands 50-59: thumb at the
// top on page 50, at the bottom on page 59, sized by the loaded
// range; auto-expanding / loading previous pages updates it with
// the loaded window.
const MAX_LOADED_PAGES = 10;

// Section: 'zh' (default) or 'en' (無碼區). Persisted; the site always opens
// on the Chinese section unless the user last chose 無碼區.
let section = 'zh';
try {
  const saved = localStorage.getItem(LS_SECTION);
  if (saved === 'en' || saved === 'zh') section = saved;
} catch (e) { /* private mode: stay on zh */ }
function siteTitle() { return section === 'en' ? '成人無碼影片' : '成人中文影片'; }

const catalogs = { zh: [], en: [] };
const manifestUpdatedBy = { zh: null, en: null };
let videos = [];
let filtered = [];
let shown = 0; // end index (exclusive) of the loaded window in `filtered`
let viewPage = 1; // page at the top of the viewport — the pager follows
// the scroll position, not the last jump target (Jing, 2026-12-14)
let winStart = 0; // start index of the loaded window; grid holds filtered[winStart..shown]
let lastScrollY = 0; // scroll direction: auto-prepend only on a real upward scroll, never on jump landing
let lastScrollAt = 0; // last list scroll time: idle cleanup waits for a quiet moment
let warmHoldUntil = 0; // no preview warm-up until this time (set when returning to the list)
let restoreScrollUntil = 0; // ignore auto-expand for the programmatic scroll restore on return
let current = null;
let hls = null;
let hideTimer = null;
let scrubbing = false;
let scrubRatio = 0;
let lastSavedAt = 0;
let manifestUpdated = null;

const $ = (id) => document.getElementById(id);
const grid = $('grid'), searchInput = $('searchInput'), clearSearchBtn = $('clearSearchBtn'), filterBtn = $('filterBtn'),
  bulkRefreshBtn = $('bulkRefreshBtn'), bulkPanel = $('bulkPanel'), bulkText = $('bulkText'),
  bulkFill = $('bulkFill'), bulkStopBtn = $('bulkStopBtn'), bulkNote = $('bulkNote'),
  filterPanel = $('filterPanel'), filterFooter = $('filterFooter'),
  jableGroupsEl = $('jableGroups'),
  sortSelect = $('sortSelect'), activeFilters = $('activeFilters'),
  countLine = $('countLine'), syncLine = $('syncLine'),
  emptyState = $('emptyState'), moreBtn = $('moreBtn');
const overlay = $('playerOverlay'), video = $('video'), videoWrap = $('videoWrap'),
  seekTrack = $('seekTrack'), seekFill = $('seekFill'), seekKnob = $('seekKnob'),
  timeLabel = $('timeLabel'), jumpInput = $('jumpInput'),
  jumpBtn = $('jumpBtn'), jumpError = $('jumpError'),
  flashBack = $('flashBack'), flashFwd = $('flashFwd'),
  noStream = $('noStream');

// Watched state + resume positions live in localStorage only, kept
// SEPARATE per section so the two sections never mix records.
const watchedStore = {
  zh: new Set(JSON.parse(localStorage.getItem(LS_WATCHED) || '[]')),
  en: new Set(JSON.parse(localStorage.getItem(LS_WATCHED_EN) || '[]')),
};
const progressStore = {
  zh: JSON.parse(localStorage.getItem(LS_PROGRESS) || '{}'),
  en: JSON.parse(localStorage.getItem(LS_PROGRESS_EN) || '{}'),
};
let watchedSet = watchedStore[section];
let progressMap = progressStore[section];
// Saved （儲存） videos (Jing, 2026-12-14): bookmark icon in the detail
// page, remembered in localStorage per section, filterable via
// 篩選 → 已儲存. Separate keys per section like watched/progress.
const savedStore = {
  zh: new Set(JSON.parse(localStorage.getItem(LS_SAVED) || '[]')),
  en: new Set(JSON.parse(localStorage.getItem(LS_SAVED_EN) || '[]')),
};
let savedSet = savedStore[section];
const syncListeners = [];
const notifySync = () => syncListeners.forEach((fn) => { try { fn(); } catch (e) {} });
const saveSaved = () => { try { localStorage.setItem(section === 'en' ? LS_SAVED_EN : LS_SAVED, JSON.stringify([...savedSet])); } catch (e) { /* ignore */ } notifySync(); };
const saveWatched = () => { localStorage.setItem(section === 'en' ? LS_WATCHED_EN : LS_WATCHED, JSON.stringify([...watchedSet])); notifySync(); };
const saveProgress = () => { localStorage.setItem(section === 'en' ? LS_PROGRESS_EN : LS_PROGRESS, JSON.stringify(progressMap)); notifySync(); };
// Bridge for auth.js (Supabase login sync): exposes both sections'
// saved/watched/progress stores. Unauthenticated use stays local-only.
window.AAVVSyncBridge = {
  stores: { savedStore, watchedStore, progressStore },
  onChange: (fn) => syncListeners.push(fn),
  persistAll: () => {
    localStorage.setItem(LS_SAVED, JSON.stringify([...savedStore.zh]));
    localStorage.setItem(LS_SAVED_EN, JSON.stringify([...savedStore.en]));
    localStorage.setItem(LS_WATCHED, JSON.stringify([...watchedStore.zh]));
    localStorage.setItem(LS_WATCHED_EN, JSON.stringify([...watchedStore.en]));
    localStorage.setItem(LS_PROGRESS, JSON.stringify(progressStore.zh));
    localStorage.setItem(LS_PROGRESS_EN, JSON.stringify(progressStore.en));
  },
  refresh: () => { try { renderCounts(); applyFilters(); updateSaveBtn(); updateWatchedBtn(); } catch (e) {} },
};

const filters = { q: '', jtags: new Set(), actress: '', watched: 'all', saved: 'all', dur: 'all', sort: 'updated' };
// 2026-12-13: filter groups 熱門類型 / 發行商 / 導演 / 標籤 removed,
// and the 熱門女優 group was removed too (2026-12-13, Jing: 篩選女優
// 不要顯示) — the panel keeps only the 9 Jable 分類 groups.
// Jable records carry no maker/director/label data at all.
// (Actress filtering still works from a video's detail page: tapping an
// actress name there sets filters.actress, shown in the top pop-up.)

// ---------- Jable 分類 (data/jable-taxonomy.json) ----------
// Jable's sidebar taxonomy: 影片主題 (12 categories) + 8 tag groups
// (衣著/身材/交合/玩法/劇情/角色/地點/雜項), 123 tags total. Every
// video carries its Jable tags in jtags (tags) + jcats (categories)
// from its own detail page. jableTagsOf() is the filterable set.
function jableTagsOf(v) {
  return [...new Set([...(v.jcats || []), ...(v.jtags || [])])];
}
const isJable = (v) => v.source === 'jable' || /mushroomtrack\.com/i.test(v.stream_url || '');
let jableTaxonomy = null, jableTaxonomyPromise = null;
function ensureJableTaxonomy() {
  if (!jableTaxonomyPromise) {
    jableTaxonomyPromise = fetch('data/jable-taxonomy.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { jableTaxonomy = j; renderJableGroups(); syncPanel(); })
      .catch(() => { /* taxonomy missing: fall back to ungrouped tags */ });
  }
  return jableTaxonomyPromise;
}
ensureJableTaxonomy();

function fmtHMS(sec) {
  if (sec == null || isNaN(sec)) return '0:00:00';
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
// Duration badge: H:MM:SS when >= 1h, otherwise M:SS.
function fmtDur(sec) {
  if (sec == null || isNaN(sec)) return '';
  sec = Math.max(0, Math.floor(sec));
  if (sec >= 3600) return fmtHMS(sec);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}
function fmtSyncDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const part = d.getHours() < 6 ? '凌晨' : d.getHours() < 12 ? '上午' : d.getHours() < 18 ? '下午' : '晚上';
  const hh = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  return `片單已更新 ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${part}${hh}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// Display code: strip the "-CHINESE-SUBTITLE" / "-ENGLISH-SUBTITLE"
// suffix stored in the data (e.g. "IPZZ-997-CHINESE-SUBTITLE" shows
// as "IPZZ-997", like the Space).
function displayCode(v) { return String(v.code || '').replace(/-(CHINESE|ENGLISH)-SUBTITLE$/i, ''); }
// Symbol-insensitive compare for search: strip every symbol so
// "IPZZ-997", "IPZZ997", "IPZZ 997" and "IPZZ_997" all match the same
// video. Only letters/digits (incl. CJK) are compared; full-width
// characters are folded to half-width first.
function norm(s) {
  return String(s || '').toLowerCase().normalize('NFKC')
    .replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\u3400-\u4dbf]/g, '');
}
function titleOf(v) { return v.title_zh || v.title_jp || v.code; }
function activeFilterCount() {
  return filters.jtags.size + (filters.actress ? 1 : 0)
    + (filters.watched !== 'all' ? 1 : 0) + (filters.saved !== 'all' ? 1 : 0) + (filters.dur !== 'all' ? 1 : 0)
    + (filters.q.trim() ? 1 : 0);
}

// Jable 「最近更新」 order (Jing, 2026-12-14): every record carries
// jable_seq = category total − listing position, seeded by
// scripts/sync-jable-order.mjs and kept current by the sync scripts.
// Descending jable_seq IS Jable's order; release_date alone shuffled
// same-day videos away from Jable's front page.
function bySeq(a, b) {
  const sa = a.jable_seq, sb = b.jable_seq;
  if (sa != null && sb != null) return sb - sa;
  if (sa != null) return -1;
  if (sb != null) return 1;
  return (b.release_date || '').localeCompare(a.release_date || '');
}
function applyFilters() {
  const q = filters.q.trim().toLowerCase();
  // Space-separated keywords search separately and merge into one list
  // (Jing, 2026-12-16): "妹妹 同事" finds videos matching 妹妹 OR 同事
  // (or both), not only the whole phrase. Full-width spaces split too
  // (NFKC folds them). Videos matching more keywords rank first; ties
  // keep the chosen sort below (Array.sort is stable).
  const terms = [...new Set(q.normalize('NFKC').split(/\s+/).filter(Boolean))];
  const multi = terms.length > 1;
  const qn = norm(q);
  const matchScore = multi ? new Map() : null;
  filtered = videos.filter((v) => {
    if (q) {
      const fields = [v.code, displayCode(v), v.title_zh, v.title_jp, ...(v.actresses || [])];
      const fieldsNorm = fields.map(norm);
      const raw = fields.join(' ').toLowerCase();
      // Symbol-insensitive match on every field; fall back to the raw
      // substring match so a query that is only symbols still works.
      const termHit = (t) => {
        const tn = norm(t);
        return (tn && fieldsNorm.some((f) => f.includes(tn))) || raw.includes(t);
      };
      if (multi) {
        let score = terms.reduce((n, t) => n + (termHit(t) ? 1 : 0), 0);
        if (!score) return false;
        // A code typed with a space ("IPZZ 997") still ranks its own
        // video first, ahead of every other IPZZ / 997 match.
        if (qn && (fieldsNorm[0].includes(qn) || fieldsNorm[1].includes(qn))) score += terms.length;
        matchScore.set(v, score);
      } else if (!termHit(q)) return false;
    }
    // Jable 分類 chips are OR too, against the video's Jable tags
    // (jtags + jcats) OR its original genres — the detail page's
    // merged chips filter by either, so a genre-only tag still finds
    // its videos. A video with neither never matches a selected tag.
    if (filters.jtags.size && ![...(filters.jtags)].some((t) => jableTagsOf(v).includes(t) || (v.genres || []).includes(t))) return false;
    if (filters.actress && !(v.actresses || []).includes(filters.actress)) return false;
    if (filters.watched === 'watched' && !watchedSet.has(v.code)) return false;
    if (filters.watched === 'unwatched' && watchedSet.has(v.code)) return false;
    if (filters.saved === 'saved' && !savedSet.has(v.code)) return false;
    if (filters.dur !== 'all') {
      const d = v.duration_sec || 0;
      if (filters.dur === 'under90' && d >= 5400) return false;
      if (filters.dur === '90-150' && (d < 5400 || d > 9000)) return false;
      if (filters.dur === 'over150' && d <= 9000) return false;
    }
    return true;
  });
  const byNew = (a, b) => (b.release_date || '').localeCompare(a.release_date || '') || bySeq(a, b);
  if (filters.sort === 'long') filtered.sort((a, b) => (b.duration_sec || 0) - (a.duration_sec || 0));
  else if (filters.sort === 'unwatched-first') filtered.sort((a, b) => ((watchedSet.has(a.code) ? 1 : 0) - (watchedSet.has(b.code) ? 1 : 0)) || bySeq(a, b));
  else if (filters.sort === 'new') filtered.sort(byNew); // 最新發行
  else filtered.sort(bySeq); // 最近更新 (default): Jable listing order
  // Multi-keyword search: more matched keywords first (stable sort, so
  // equal scores keep the order chosen above).
  if (multi) filtered.sort((a, b) => (matchScore.get(b) || 0) - (matchScore.get(a) || 0));
  shown = 0;
  filterBtn.textContent = '篩選';
  renderActiveFilters();
  renderPanelSelected();
  renderCounts();
  renderGrid(true);
  scheduleWarm(); // pre-start the first visible cards' previews (see warmPreview)
}

function fitCountLine() {
  // (2026-12-14) The count line must never wrap to a second line:
  // shrink the font until the whole line fits — more digits, smaller font.
  countLine.style.fontSize = '';
  let size = 14; // Jing 2026-12-14: count line smaller (was 18)
  while (size > 11 && countLine.scrollWidth > countLine.clientWidth) {
    size -= 1;
    countLine.style.fontSize = size + 'px';
  }
}
function renderCounts() {
  let t = `共 ${videos.length} 部 · 已看 ${watchedSet.size} 部`;
  if (activeFilterCount()) t += ` · 符合篩選 ${filtered.length} 部`;
  countLine.textContent = t;
  fitCountLine();
  syncLine.textContent = fmtSyncDate(manifestUpdated);
}

function cardHTML(v) {
  const watched = watchedSet.has(v.code);
  const code = displayCode(v);
  const cover = v.cover_url
    ? `<img loading="lazy" decoding="async" draggable="false" src="${esc(v.cover_url)}" alt="${esc(code)}" onerror="if(this.parentElement)this.parentElement.innerHTML='<div class=&quot;nocover&quot;>${esc(code)}</div>'">`
    : `<div class="nocover">${esc(code)}</div>`;
  const prog = progressMap[v.code];
  const progBar = (prog && v.duration_sec) ? `<div class="card-progress"><i style="width:${Math.min(100, (prog / v.duration_sec) * 100)}%"></i></div>` : '';
  const sub = [(v.actresses || []).join('、'), v.maker, v.release_date].filter(Boolean).join(' · ');
  return `<button class="card" data-code="${esc(v.code)}" type="button">
    <div class="thumb${watched ? ' watched' : ''}">${cover}
      ${watched ? '<span class="watched-badge">已看</span>' : ''}
      ${v.duration_sec ? `<span class="dur">${fmtDur(v.duration_sec)}</span>` : ''}
      ${progBar}
    </div>
    <div class="card-body">
      <div class="code">${esc(code)}</div>
      <div class="title">${esc(titleOf(v))}</div>
      <div class="sub">${esc(sub)}</div>
    </div>
  </button>`;
}

function loadedStartPage() { return Math.floor(winStart / PAGE_SIZE) + 1; }
function loadedEndPage() { return shown ? Math.ceil(shown / PAGE_SIZE) : 0; }
function updateListChrome() {
  scheduleScrollThumb(true); // list height changed: re-measure thumb geometry
  emptyState.hidden = filtered.length > 0;
  // Only the loaded window counts — after a jump to page 500 this used
  // to read 已顯示 12000, which is exactly the overload Jing reported.
  moreBtn.textContent = `載入更多（已載入第 ${loadedStartPage()}–${loadedEndPage()} 頁）`;
  moreBtn.style.display = shown < filtered.length ? '' : 'none';
  renderPager();
}
// Unload the earliest pages once more than MAX_LOADED_PAGES are loaded
// (Jing, 2026-12-14: at page 150 only pages 141-150 stay loaded;
// expanding to 151 drops page 141, leaving 142-151). Removal is page-aligned.
// A preview on an unloaded card is detached first so it keeps playing
// (muted) and re-attaches when its page is jumped back to; previews on
// cards that stay are never touched. Scroll is compensated by the
// exact height removed, so the viewport does not jump when the front
// of the list disappears under it.
function trimWindowFront() {
  const excess = (shown - winStart) - MAX_LOADED_PAGES * PAGE_SIZE;
  if (excess <= 0) return;
  const remove = Math.min(shown - winStart, Math.ceil(excess / PAGE_SIZE) * PAGE_SIZE);
  if (!remove || grid.children.length < remove) return;
  const removed = new Set();
  for (let i = 0; i < remove; i++) removed.add(grid.children[i]);
  previews.forEach((entry) => {
    if (entry.card && removed.has(entry.card) && entry.video && entry.video.parentNode) {
      entry.video.parentNode.removeChild(entry.video); // keep playing detached
    }
  });
  const anchor = grid.children[remove];
  const anchorTop = anchor ? anchor.getBoundingClientRect().top : null;
  for (let i = 0; i < remove; i++) grid.removeChild(grid.firstChild);
  winStart += remove;
  if (anchor && anchorTop != null) {
    // Compensate exactly for the height removed above the viewport,
    // so the anchor card stays where it was on screen.
    const delta = anchorTop - anchor.getBoundingClientRect().top;
    if (delta) window.scrollBy(0, -delta);
    lastScrollY = window.scrollY;
  }
}
// Mirror image for scrolling back up: unload the LATEST pages once
// prepending would exceed 10 pages (window 50-59, prepend 49 ->
// 49-58). Same preview-detach + residual scroll compensation.
function trimWindowBack() {
  const excess = (shown - winStart) - MAX_LOADED_PAGES * PAGE_SIZE;
  if (excess <= 0) return;
  const remove = Math.min(shown - winStart, Math.ceil(excess / PAGE_SIZE) * PAGE_SIZE);
  if (!remove || grid.children.length < remove) return;
  const removed = new Set();
  for (let i = 0; i < remove; i++) removed.add(grid.children[grid.children.length - 1 - i]);
  previews.forEach((entry) => {
    if (entry.card && removed.has(entry.card) && entry.video && entry.video.parentNode) {
      entry.video.parentNode.removeChild(entry.video); // keep playing detached
    }
  });
  for (let i = 0; i < remove; i++) grid.removeChild(grid.lastChild);
  shown -= remove;
}
// Load the page before the window (scrolling back up / 上一頁）.
// Scroll is compensated exactly for the prepended height, so the
// content under the viewport does not move.
function prependPrevPage() {
  if (winStart <= 0 || grid.children.length !== shown - winStart) return false;
  const newStart = Math.max(0, winStart - PAGE_SIZE);
  const slice = filtered.slice(newStart, winStart);
  if (!slice.length) return false;
  const anchor = grid.firstChild;
  const anchorTop = anchor ? anchor.getBoundingClientRect().top : null;
  grid.insertAdjacentHTML('afterbegin', slice.map(cardHTML).join(''));
  winStart = newStart;
  trimWindowBack();
  if (anchor && anchorTop != null && anchor.isConnected) {
    const delta = anchorTop - anchor.getBoundingClientRect().top;
    if (delta) window.scrollBy(0, -delta);
    lastScrollY = window.scrollY;
  }
  reattachPreviews();
  updateListChrome();
  return true;
}
let renderToken = 0;
let jumpFilling = false;
function nextFrame() {
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}
// Jump: first expand 10 pages forward from the target page (Jing,
// 2026-12-14: 跳轉過去後會先幫你展開10頁 — jump 500 loads 500-509).
// The target page renders at once; the other 9 pages append ONE PAGE
// AT A TIME, a frame apart — never thousands of cards in one go, so
// buttons stay responsive and cover previews work while it fills.
// A newer jump/filter bumps renderToken and cancels the fill.
// Scrolling near the bottom afterwards auto-expands one page at a
// time inside the same 10-page window (see maybeAutoExpand).
async function renderJumpWindow(p) {
  const token = ++renderToken;
  detachPreviews();
  const start = (p - 1) * PAGE_SIZE;
  const end = Math.min((p + MAX_LOADED_PAGES - 1) * PAGE_SIZE, filtered.length);
  grid.innerHTML = '';
  winStart = start;
  shown = start;
  viewPage = p;
  jumpFilling = true;
  // Target page first, immediately.
  const first = filtered.slice(shown, Math.min(shown + PAGE_SIZE, end));
  grid.insertAdjacentHTML('beforeend', first.map(cardHTML).join(''));
  shown += first.length;
  reattachPreviews();
  updateListChrome();
  while (shown < end) {
    await nextFrame();
    if (token !== renderToken) { jumpFilling = false; return; }
    const slice = filtered.slice(shown, Math.min(shown + PAGE_SIZE, end));
    grid.insertAdjacentHTML('beforeend', slice.map(cardHTML).join(''));
    shown += slice.length;
    updateListChrome();
  }
  jumpFilling = false;
  if (token !== renderToken) return;
  reattachPreviews();
  updateListChrome();
}
function renderGrid(reset) {
  // A reset re-renders the whole list (filter / search / section change,
  // or a catalog shard arriving late). Previews are NOT stopped by it:
  // detach them first so they keep playing across the wipe, then
  // re-attach the ones still on screen. Previews whose cards did not
  // survive the new list (filtered out / other section) are NOT closed
  // either — they keep playing detached, muted, and re-attach the
  // moment their card comes back (Jing, 2026-12-14: a preview must not
  // end because the list was touched). Killing every preview on every
  // shard arrival was the old bug: tap a cover while the catalog was
  // still loading and the preview died a second later when the next
  // shard landed.
  if (reset) { renderToken++; jumpFilling = false; detachPreviews(); grid.innerHTML = ''; winStart = 0; shown = 0; viewPage = 1; }
  const slice = filtered.slice(shown, shown + PAGE_SIZE);
  grid.insertAdjacentHTML('beforeend', slice.map(cardHTML).join(''));
  shown += slice.length;
  trimWindowFront(); // sliding window: never keep >10 pages loaded
  if (reset) {
    reattachPreviews();
  }
  updateListChrome();
}

// ---------- Custom scrollbar thumb: middle grid area only ----------
// Jing, 2026-12-14: 滑軌位置只會在中間的圖塊區域 — the right-edge
// thumb must travel only between the sticky top bar (search/buttons)
// and the fixed bottom pagination bar, never over either. The native
// scrollbar spans the whole viewport, so it is hidden in CSS and this
// thumb replaces it. Position/size reflect the LOADED pages only
// (document height = loaded window): jump 50 (50-59 loaded) thumb at
// the top of the grid area, page 59 at the bottom. Draggable.
let scrollThumbQueued = false, scrollThumbFadeTimer = null;
// Cached thumb geometry: reading scrollHeight + two rects forces a
// synchronous layout of the whole grid. That read used to run in the
// first frame after returning from a video — exactly when the list
// is repainting — and on the phone it was part of the ~0.5s return
// stutter (Jing, 2026-12-15). Geometry only changes when the list
// re-renders or the viewport resizes, so measure then (force=true)
// and reuse it for plain scrolling; position moves by transform.
let thumbGeom = null;
function updateScrollThumb(force) {
  const thumb = $('scrollThumb');
  if (!thumb) return;
  if (!overlay.hidden || !grid.children.length) { thumb.hidden = true; return; }
  if (force || !thumbGeom) {
    const docH = document.documentElement.scrollHeight;
    const topBar = document.querySelector('.topbar');
    const pageBar = $('pageBar');
    const trackTop = topBar ? Math.max(0, topBar.getBoundingClientRect().bottom) : 0;
    const trackBottom = pageBar ? Math.min(window.innerHeight, pageBar.getBoundingClientRect().top) : window.innerHeight;
    thumbGeom = { docH, maxScroll: docH - window.innerHeight, trackTop, trackH: trackBottom - trackTop };
    thumbGeom.thumbH = Math.max(28, Math.min(thumbGeom.trackH, thumbGeom.trackH * window.innerHeight / docH));
  }
  const { maxScroll, trackTop, trackH, thumbH } = thumbGeom;
  if (maxScroll <= 0 || trackH <= 40) { thumb.hidden = true; return; }
  const ratio = Math.min(1, Math.max(0, window.scrollY / maxScroll));
  thumb.hidden = false;
  thumb.style.transform = `translateY(${Math.round(trackTop + (trackH - thumbH) * ratio)}px)`;
  thumb.style.height = Math.round(thumbH) + 'px';
  thumb.dataset.trackTop = trackTop;
  thumb.dataset.trackH = trackH;
  thumb.dataset.thumbH = thumbH;
  thumb.dataset.maxScroll = maxScroll;
}
function scheduleScrollThumb(force) {
  if (force) thumbGeom = null;
  if (scrollThumbQueued) return;
  scrollThumbQueued = true;
  requestAnimationFrame(() => { scrollThumbQueued = false; updateScrollThumb(); });
}
(function initScrollThumbDrag() {
  const thumb = $('scrollThumb');
  if (!thumb) return;
  let startY = 0, startScroll = 0;
  thumb.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    startY = e.clientY; startScroll = window.scrollY;
    thumb.classList.add('dragging');
    thumb.setPointerCapture(e.pointerId);
  });
  thumb.addEventListener('pointermove', (e) => {
    if (!thumb.classList.contains('dragging')) return;
    const travel = Number(thumb.dataset.trackH || 0) - Number(thumb.dataset.thumbH || 0);
    const maxScroll = Number(thumb.dataset.maxScroll || 0);
    if (travel <= 0 || maxScroll <= 0) return;
    window.scrollTo(0, startScroll + (e.clientY - startY) / travel * maxScroll);
  });
  const end = () => thumb.classList.remove('dragging');
  thumb.addEventListener('pointerup', end);
  thumb.addEventListener('pointercancel', end);
})();

// ---------- Fixed bottom pagination ----------
// The bar itself is position:fixed in CSS (always visible while scrolling).
// Paging agrees on what "page N" means (videos (N-1)*24 .. N*24-1), but
// only a sliding window of at most MAX_LOADED_PAGES (10) pages stays in
// the DOM: a jump expands 10 pages forward from the target, scrolling near the bottom
// auto-expands one page at a time, and expanding past 10 pages unloads
// the earliest (141-150, expand -> 142-151). The pager shows the page
// at the top of the viewport and follows scrolling (viewPage).
const prevPageBtn = $('prevPageBtn'), nextPageBtn = $('nextPageBtn'),
  pageNums = $('pageNums'), pageInfo = $('pageInfo'),
  jumpPageInput = $('jumpPageInput'), jumpPageBtn = $('jumpPageBtn');
function totalPages() { return filtered.length ? Math.ceil(filtered.length / PAGE_SIZE) : 0; }
function currentPage() { return filtered.length ? Math.min(viewPage, totalPages()) : 0; }
function pageWindow(total, cur) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  // Narrow phones: only 3 consecutive pages around the current one
  // (plus first/last), so row 1 (上一頁 + numbers + 下一頁) still fits
  // on one row and the bar stays exactly two rows. Desktop keeps 5.
  const narrow = window.innerWidth < 480;
  const span = narrow ? 3 : 5;
  const start = Math.min(Math.max(cur - Math.floor(span / 2), 1), total - span + 1);
  const set = new Set([1, total]);
  for (let p = start; p < start + span; p++) set.add(p);
  const pages = [...set].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    if (i > 0 && pages[i] - pages[i - 1] > 1) out.push('…');
    out.push(pages[i]);
  }
  return out;
}
function renderPager() {
  const total = totalPages(), cur = currentPage();
  pageInfo.textContent = `第 ${cur} / ${total} 頁`;
  prevPageBtn.disabled = cur <= 1;
  nextPageBtn.disabled = total === 0 || cur >= total;
  pageNums.innerHTML = pageWindow(total, cur).map((p) => p === '…'
    ? '<span class="page-ellipsis">…</span>'
    : `<button class="page-num${p === cur ? ' on' : ''}" data-p="${p}" type="button">${p}</button>`).join('');
  pageNums.querySelectorAll('.page-num').forEach((b) => b.addEventListener('click', () => gotoPage(Number(b.dataset.p))));
}
// Re-render the page numbers when the viewport crosses the narrow
// breakpoint (the window shrinks from 5 to 3 consecutive pages).
let pagerNarrow = window.innerWidth < 480;
let pagerResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(pagerResizeTimer);
  pagerResizeTimer = setTimeout(() => {
    const narrow = window.innerWidth < 480;
    if (narrow !== pagerNarrow) { pagerNarrow = narrow; renderPager(); }
    fitCountLine(); // count line must stay on one line after any resize
    scheduleScrollThumb(true);
    // Card height changed with the width: keep the current page
    // anchored in the viewport.
    const anchor = grid.children[(viewPage - 1) * PAGE_SIZE - winStart];
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : null;
    if (anchor && anchorTop != null) {
      const delta = anchorTop - anchor.getBoundingClientRect().top;
      if (delta) window.scrollBy(0, -delta);
      lastScrollY = window.scrollY;
    }
  }, 200);
});
function scrollToPageTop(p) {
  const anchor = grid.children[(p - 1) * PAGE_SIZE - winStart];
  if (anchor) {
    const top = anchor.getBoundingClientRect().top + window.scrollY - 76;
    window.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
  } else {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
  viewPage = p;
  lastScrollY = window.scrollY; // programmatic scroll is not an upward user scroll
  renderPager();
}
function gotoPage(p) {
  const total = totalPages();
  if (!total) return;
  p = Math.min(total, Math.max(1, p));
  const domMismatch = grid.children.length !== shown - winStart;
  if (!domMismatch && p >= loadedStartPage() && p <= loadedEndPage()) {
    // Already loaded: just scroll to it, cards/previews untouched.
    scrollToPageTop(p);
    return;
  }
  if (!domMismatch && p === loadedEndPage() + 1 && shown < filtered.length) {
    // Next page: append exactly one page (24 cards), trim to the
    // 10-page window, then show it.
    renderGrid(false);
    reattachPreviews();
    scrollToPageTop(p);
    return;
  }
  if (!domMismatch && p === loadedStartPage() - 1 && winStart > 0) {
    // Previous page: prepend exactly one page, trim the back of the
    // 10-page window, then show it (same as scrolling back up).
    if (prependPrevPage()) { scrollToPageTop(p); return; }
  }
  // Far jump (or back before the window): expand 10 pages forward
  // from the target, one page at a time (500 -> 500-509).
  renderJumpWindow(p);
  scrollToPageTop(p);
  scheduleWarm();
}
// Auto-expand both ways (Jing, 2026-12-14): scrolling near the
// bottom loads the next page by itself — no tapping 載入更多 — and
// scrolling back up near the top loads the PREVIOUS page (jump 50
// expands 50-59; pulling back up loads 49, then 48, …). One page at
// a time; the trims keep at most 10 pages loaded, unloading the far
// end. The button stays as a fallback. Never expands while the
// player is open. The document is only as tall as the loaded pages,
// so the scrollbar thumb tracks the loaded range (Jing correction).
let autoExpandQueued = false;
function maybeAutoExpand(dir) {
  if (autoExpandQueued || jumpFilling || !overlay.hidden) return;
  if (Date.now() < restoreScrollUntil) return; // the return scroll itself must not render a new page
  if (!filtered.length || !grid.children.length) return;
  if (grid.children.length !== shown - winStart) return;
  const rect = grid.getBoundingClientRect();
  const nearBottom = dir >= 0 && shown < filtered.length
    && rect.bottom - window.innerHeight < 900;
  const nearTop = dir < 0 && winStart > 0 && rect.top > -900;
  if (!nearBottom && !nearTop) return;
  autoExpandQueued = true;
  requestAnimationFrame(() => {
    autoExpandQueued = false;
    if (!overlay.hidden || jumpFilling) return;
    if (grid.children.length !== shown - winStart) return;
    if (nearTop) {
      // One page back; if still near the top afterwards, the next
      // upward scroll tick loads another (49, then 48, …).
      if (prependPrevPage()) updateViewPageFromScroll();
    } else if (shown < filtered.length) {
      renderGrid(false); // exactly one page
      reattachPreviews();
      updateViewPageFromScroll();
    }
  });
}
// The pager follows the scroll position (Jing, 2026-12-14): whichever
// page is at the top of the viewport is the page shown at the bottom —
// scrolling through auto-expanded pages updates it, it never stays
// stuck on the jump target.
let viewPageQueued = false;
function updateViewPageFromScroll() {
  if (viewPageQueued || !overlay.hidden || !grid.children.length) return;
  if (Date.now() < restoreScrollUntil) return; // return frame: no rect reads, page did not change
  viewPageQueued = true;
  requestAnimationFrame(() => {
    viewPageQueued = false;
    if (!overlay.hidden || !grid.children.length) return;
    // First card whose bottom is below the sticky header (~76px).
    const kids = grid.children;
    let lo = 0, hi = kids.length - 1, idx = kids.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (kids[mid].getBoundingClientRect().bottom > 90) { idx = mid; hi = mid - 1; }
      else lo = mid + 1;
    }
    const p = Math.floor((winStart + idx) / PAGE_SIZE) + 1;
    if (p !== viewPage) { viewPage = p; renderPager(); }
  });
}
window.addEventListener('scroll', () => {
  const dir = window.scrollY - lastScrollY;
  lastScrollY = window.scrollY;
  lastScrollAt = Date.now();
  scheduleScrollThumb();
  const thumb = $('scrollThumb');
  if (thumb) {
    thumb.classList.add('scrolling');
    clearTimeout(scrollThumbFadeTimer);
    scrollThumbFadeTimer = setTimeout(() => thumb.classList.remove('scrolling'), 700);
  }
  updateViewPageFromScroll();
  maybeAutoExpand(dir);
}, { passive: true });
function doJumpPage() {
  const n = parseInt(jumpPageInput.value, 10);
  if (!isNaN(n)) gotoPage(n);
  jumpPageInput.value = '';
}
prevPageBtn.addEventListener('click', () => gotoPage(currentPage() - 1));
nextPageBtn.addEventListener('click', () => gotoPage(currentPage() + 1));
jumpPageBtn.addEventListener('click', doJumpPage);
jumpPageInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJumpPage(); });

// ---------- Selected filters: an in-flow strip at the very top, inside
// the sticky header. The old absolutely-positioned overlay floated over
// the content below (it covered the 片單已更新 line). Now the strip
// takes layout space, so showing it pushes the count/sync lines and
// the video list down instead of covering them. It only shows while
// the filter panel is closed (while the panel is open, its own chips
// already show the selection); the × at the strip's right dismisses
// it until the next filter change.
let selectedPopClosed = false;
// One shared list of currently-selected filters, as [label, removeIt]
// pairs, so the top pop-up and the in-panel strip below can never drift
// apart. Every active filter is listed: Jable tags, actress, watched,
// duration and the search query — each removes only itself.
function selectedFilterItems() {
  const items = [];
  if (filters.actress) items.push(['女優：' + filters.actress, () => { filters.actress = ''; }]);
  [...filters.jtags].forEach((t) => items.push([t, () => { filters.jtags.delete(t); }]));
  if (filters.watched !== 'all') items.push(['觀看狀態：' + (filters.watched === 'watched' ? '已看' : '未看'), () => { filters.watched = 'all'; }]);
  if (filters.saved !== 'all') items.push(['已儲存', () => { filters.saved = 'all'; }]);
  if (filters.dur !== 'all') items.push(['片長：' + ({ under90: '90分內', '90-150': '90–150分', over150: '150分以上' })[filters.dur], () => { filters.dur = 'all'; }]);
  if (filters.q.trim()) items.push(['搜尋：' + filters.q.trim(), () => { filters.q = ''; searchInput.value = ''; syncClearSearchBtn(); }]);
  return items;
}
function renderActiveFilters() {
  // (2026-12-14) Jing: the top selected-filters strip is not shown any
  // more — it took a whole row and blocked the list behind it. The
  // selected list lives only inside the filter panel (renderPanelSelected),
  // shown only while the panel is open. This function now only keeps the
  // strip hidden; callers still invoke it on every filter change.
  const pop = $('activeFilters');
  pop.hidden = true;
}
// (2026-12-14) Same selected list, inside the filter panel just under
// the 觀看狀態 row: while the panel is open the top pop-up is hidden,
// so the selection is shown here instead. Each chip's ✕ removes only
// that one filter; the rest stay selected.
function renderPanelSelected() {
  const el = $('panelSelected'), itemsEl = $('panelSelectedItems');
  const items = selectedFilterItems();
  // Only shown while the filter panel is open (Jing 2026-12-14: no
  // selected-filters strip outside the open panel at all).
  if (!items.length || filterPanel.hidden) { el.hidden = true; itemsEl.innerHTML = ''; return; }
  el.hidden = false;
  itemsEl.innerHTML = items.map((it, i) => `<button class="chip" data-i="${i}" type="button">${esc(it[0])} ✕</button>`).join('');
  itemsEl.querySelectorAll('button.chip').forEach((b) => b.addEventListener('click', () => { items[Number(b.dataset.i)][1](); syncPanel(); applyFilters(); }));
}

function chipHTML(values, selected) {
  return values.map((v) => `<button class="chip${selected(v) ? ' on' : ''}" data-v="${esc(v)}" type="button">${esc(v)}</button>`).join('');
}
function syncPanel() {
  document.querySelectorAll('#watchedSeg .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.v === filters.watched));
  document.querySelectorAll('#savedSeg .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.v === filters.saved));
  document.querySelectorAll('#durSeg .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.v === filters.dur));
  sortSelect.value = filters.sort;
  if (jableGroupsEl) jableGroupsEl.querySelectorAll('.chip:not(.more-chip)').forEach((c) => c.classList.toggle('on', filters.jtags.has(c.dataset.v)));
}

// ---------- Full facets: the 9 Jable 分類 groups, each showing its most
// common values first, with a "顯示全部（共 N 個）" button that expands
// to the complete list — nothing is cut off at top-20 any more.
// (2026-12-13: 熱門類型 / 發行商 / 導演 / 標籤 groups removed;
// 熱門女優 group removed too — no actress chips in the panel.)
const expandedGroups = new Set();
function renderChipGroup(el, values, key, defaultN, isSelected, onChipClick) {
  const showAll = expandedGroups.has(key);
  const list = showAll ? values : values.slice(0, defaultN);
  el.innerHTML = chipHTML(list, isSelected)
    + (values.length > defaultN ? `<button class="chip more-chip" type="button">${showAll ? '收起' : `顯示全部（共 ${values.length} 個）`}</button>` : '');
  el.querySelectorAll('.chip:not(.more-chip)').forEach((c) => c.addEventListener('click', () => onChipClick(c.dataset.v)));
  const more = el.querySelector('.more-chip');
  if (more) more.addEventListener('click', () => {
    if (expandedGroups.has(key)) expandedGroups.delete(key); else expandedGroups.add(key);
    renderChipGroup(el, values, key, defaultN, isSelected, onChipClick);
    syncPanel();
  });
}
function buildFacets() {
  renderJableGroups();
}

// ---------- Jable 分類 filter groups ----------
// One chip group per taxonomy group (影片主題 / 衣著 / 身材 / 交合 /
// 玩法 / 劇情 / 角色 / 地點 / 雜項), each showing only the tags that
// actually occur in the current section's catalog, most common first,
// expandable like the other groups. Same usage as the 類型 chips:
// tap to toggle (OR within the group), tap again to remove.
function renderJableGroups() {
  if (!jableGroupsEl) return;
  const counts = new Map();
  for (const v of videos) for (const t of jableTagsOf(v)) counts.set(t, (counts.get(t) || 0) + 1);
  if (!counts.size) { jableGroupsEl.innerHTML = ''; return; }
  const groups = jableTaxonomy && jableTaxonomy.groups && jableTaxonomy.groups.length
    ? jableTaxonomy.groups
    : [{ name: 'Jable 分類', kind: 'tag', tags: [...counts.keys()].map((name) => ({ slug: name, name })) }];
  const onToggle = (t) => {
    filters.jtags.has(t) ? filters.jtags.delete(t) : filters.jtags.add(t);
    syncPanel(); applyFilters();
  };
  jableGroupsEl.innerHTML = groups.map((g, i) => {
    const names = g.tags.map((t) => t.name).filter((n) => counts.has(n));
    if (!names.length) return '';
    names.sort((a, b) => counts.get(b) - counts.get(a));
    return `<div class="filter-group"><h3>${esc(g.name)}</h3><div class="chips" data-jgroup="${i}"></div></div>`;
  }).join('');
  jableGroupsEl.querySelectorAll('[data-jgroup]').forEach((el) => {
    const g = groups[Number(el.dataset.jgroup)];
    const names = g.tags.map((t) => t.name).filter((n) => counts.has(n));
    names.sort((a, b) => counts.get(b) - counts.get(a));
    renderChipGroup(el, names, 'jable:' + g.name, 20, (t) => filters.jtags.has(t), onToggle);
  });
  syncPanel();
}

// ---------- Player ----------
// iPhone Control Center / Now Playing shows the page title (or the
// Media Session title) on its media card. While a video is playing
// it must read "目前播放影片中..." — never "成人中文影片".
// Why the last round did not take effect on Jing's phone: the metadata
// was only set once in openVideo()/openPreview(), BEFORE the stream
// had loaded and playback had started. iOS Safari rebuilds the Now
// Playing info when playback actually starts and falls back to
// document.title — and the static <title> in index.html was still
// "成人中文影片". So (1) the static <title> is now the same text,
// (2) title/artist/album are all filled in, and (3) every 'play' /
// 'playing' event re-applies the metadata, on both the main player
// and the tap-to-preview. The version query (?v=...) is bumped
// too, so a cached app.js cannot survive.
const NOW_PLAYING_TITLE = '目前播放影片中...';
function setMediaTitle(playing) {
  try {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = playing ? new MediaMetadata({ title: NOW_PLAYING_TITLE, artist: NOW_PLAYING_TITLE, album: NOW_PLAYING_TITLE }) : null;
    }
  } catch (e) { /* older browsers: no Media Session */ }
  document.title = playing ? NOW_PLAYING_TITLE : siteTitle();
}
// Every video opened is one step in the browser history, exactly like
// opening a new page: opening pushes a state, a right swipe / ← 返回 /
// Esc goes one step BACK (history.back), a left swipe goes one step
// FORWARD (history.forward). Swiping never changes to the next or
// previous video in the list — that was the old behaviour Jing
// corrected on 2026-12-13. Going back to a video you left re-opens it
// and resumes where you left off (progress + detail scroll are saved
// on every exit); going back past the first video returns to the list
// at the scroll position you left it.
// We manage scroll positions ourselves; the browser's own history
// scroll restoration would fight the return paint on iOS Safari.
try { history.scrollRestoration = 'manual'; } catch (e) { /* older browsers */ }
let histStack = [{ kind: 'list', hid: 0 }];
let histIndex = 0;
let hidCounter = 0;
let listScrollY = 0;
const overlayScrollMap = {};
let navToastTimer = null;
function showNavToast(msg) {
  const t = $('navToast');
  if (!t) return;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(navToastTimer);
  navToastTimer = setTimeout(() => { t.hidden = true; }, 1200);
}
// Save the video time AND the detail-page scroll position, so coming
// back (back or forward) resumes in place instead of starting over.
function saveViewPosition() {
  saveCurrentProgress();
  if (current) overlayScrollMap[current.code] = overlay.scrollTop;
}
function openVideo(code, opts = {}) {
  const v = videos.find((x) => x.code === code);
  if (!v) return;
  closeAllPreviews(); // never let a sticky preview cover the full player
  current = v;
  if (!opts.fromHistory) listScrollY = window.scrollY;
  setMediaTitle(true);
  $('pCode').textContent = displayCode(v);
  $('pDur').textContent = v.duration_sec ? fmtDur(v.duration_sec) : '';
  $('pTitleZh').textContent = titleOf(v);
  // 無碼區: a video either has 中文字幕 burned into the picture
  // (its own categories say so — then no note is needed) or it has
  // no Chinese subtitles at all (Japanese audio only). For the latter
  // the Chinese translation is the Whisper overlay (loaded by
  // loadSubs below) when a subs file exists, otherwise the note
  // underneath says so plainly. No fake "translated subtitle" is
  // ever shown. (2026-12-13: the old MissAV English/OCR wording is
  // gone — Jable videos have no burned-in English subtitles.)
  const hasZhSub = (v.jcats || []).includes('中文字幕') || (v.genres || []).includes('中文字幕');
  $('pSubNote').hidden = section !== 'en' || hasZhSub;
  if (section === 'en' && !hasZhSub) $('pSubNote').textContent = '此片沒有中文字幕（原音日語）；中文字幕以 Whisper 聽打日語原音製作，尚未完成前只有原音。';
  loadSubs(v);
  const link = (f, val) => `<button class="link" data-f="${f}" data-v="${esc(val)}" type="button">${esc(val)}</button>`;
  const rows = [
    ['發行日期', v.release_date || '—'],
    ['番號', `<span class="code-font">${esc(displayCode(v))}</span>`],
    ...(v.title_jp ? [['標題', esc(v.title_jp)]] : []),
    ['女優', (v.actresses || []).map((a) => link('actress', a)).join('、') || '—'],
    ['類型', (v.genres || []).filter((g) => g !== '中文字幕' && g !== '英文字幕').join('、') || '—'],
  ];
  // Jing, 2026-12-14: the per-video stream-refresh button sits at the
  // far right of the 發行日期 row and says only 「更新串流」.
  // Jing, 2026-12-14: 儲存 is icon-only (bookmark logo, no text),
  // directly BELOW the 更新串流 button. It is absolutely positioned
  // in the empty right-hand space of the next row, so 發行日期 / 番號 /
  // 女優 / 類型 text layout never shifts or squeezes for it.
  $('pMeta').innerHTML = rows.map(([k, val], i) => i === 0
    ? `<dt>${k}</dt><dd class="release-row"><span>${val}</span><span class="release-actions"><button id="singleRefreshBtn" class="btn single-refresh-btn" type="button">更新串流</button><button id="saveBtn" class="save-btn" type="button" aria-label="儲存" title="儲存"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4.5L6 21z"/></svg></button></span></dd>`
    : `<dt>${k}</dt><dd>${val}</dd>`).join('');
  $('singleRefreshBtn').addEventListener('click', (e) => { e.stopPropagation(); if (current) refreshSingleStream(current); });
  $('saveBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!current) return;
    if (savedSet.has(current.code)) savedSet.delete(current.code); else savedSet.add(current.code);
    saveSaved(); updateSaveBtn();
  });
  updateSaveBtn();
  // One merged, de-duplicated, clickable chip row (Jing, 2026-12-13):
  // the MissAV genres and the Jable tags overlap heavily, so the same
  // tag used to appear twice (e.g. 角色劇情 in both rows). Merge by
  // string and render once. Every chip filters the list to videos
  // with that tag (matches Jable tags OR genres — see applyFilters).
  const mergedTags = [...new Set([
    ...(v.genres || []).filter((g) => g !== '中文字幕' && g !== '英文字幕'),
    ...jableTagsOf(v).filter((t) => t !== '中文字幕' && t !== '英文字幕'),
  ])];
  $('pGenres').innerHTML = '';
  const pJ = $('pJable');
  if (pJ) {
    pJ.innerHTML = mergedTags.map((t) => `<button class="chip" data-g="${esc(t)}" type="button">${esc(t)}</button>`).join('');
    pJ.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => { closeToList(); filters.jtags = new Set([c.dataset.g]); syncPanel(); applyFilters(); window.scrollTo({ top: 0 }); }));
  }
  $('pMeta').querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => {
    closeToList();
    const f = b.dataset.f, val = b.dataset.v;
    if (f === 'actress') filters.actress = val;
    syncPanel(); applyFilters(); window.scrollTo({ top: 0 });
  }));
  const src = $('sourceLink');
  if (v.source_url) { src.href = v.source_url; src.textContent = isJable(v) ? 'Jable 原始頁面' : '原始頁面'; src.style.display = ''; } else src.style.display = 'none';
  updateWatchedBtn();
  const srn = $('singleRefreshNote'); if (srn) srn.textContent = '';
  jumpInput.value = '';
  jumpError.hidden = true;
  videoWrap.style.aspectRatio = '16 / 9';
  overlay.hidden = false;
  scheduleScrollThumb();
  // No body overflow lock: locking/unlocking forced a full relayout
  // of the grid on return. The fixed overlay + overscroll-behavior:
  // contain keeps touches inside it, and the list scroll position
  // stays exactly where it was (seamless return, 2026-12-15).
  overlay.scrollTop = overlayScrollMap[v.code] || 0; // back to where you were in the details
  if (!opts.fromHistory) {
    try {
      const hid = ++hidCounter;
      history.pushState({ aavv: 'player', code: v.code, hid }, '');
      histStack = histStack.slice(0, histIndex + 1);
      histStack.push({ kind: 'player', code: v.code, hid });
      histIndex = histStack.length - 1;
    } catch (e) { /* history unavailable (sandboxed iframe): the player still works */ }
  }
  setSeekUI(0);
  timeLabel.textContent = '0:00:00 / 0:00:00';
  showControls(); // controls start visible when a video opens
  renderSimilar(v); // 相似推薦 row above the comments (Jing, 2026-12-15)
  loadComments(v); // other people's comments from the Jable page, under the details
  loadStream(v);
  // While the detail page is up, keep the home list's visible covers
  // decoded in idle time: under video + similar-row memory pressure
  // iOS evicts their bitmaps, and re-decoding ~8 covers in the
  // return frame was the visible ~0.5s hitch (2026-12-15).
  const warmCovers = () => {
    if (overlay.hidden) return;
    const kids = grid.children;
    let from = 0;
    if (kids.length > 60 && kids[0].offsetHeight) {
      const cols = window.innerWidth >= 1024 ? 4 : window.innerWidth >= 640 ? 3 : 2;
      const rowH = kids[0].offsetHeight + 14;
      const gridTop = grid.getBoundingClientRect().top + window.scrollY;
      from = Math.max(0, Math.floor((listScrollY - gridTop) / rowH) * cols - cols);
    }
    for (let i = from; i < Math.min(kids.length, from + 40); i++) {
      const r = kids[i].getBoundingClientRect();
      if (r.bottom < 0) continue;
      if (r.top > window.innerHeight) break;
      const img = kids[i].querySelector('img');
      if (img && img.complete && img.naturalWidth && img.decode) img.decode().catch(() => {});
    }
  };
  if ('requestIdleCallback' in window) requestIdleCallback(warmCovers, { timeout: 4000 });
  else setTimeout(warmCovers, 2500);
}

function updateSaveBtn() {
  const b = $('saveBtn');
  if (!b) return;
  const on = !!(current && savedSet.has(current.code));
  b.classList.toggle('on', on);
  b.setAttribute('aria-label', on ? '取消儲存' : '儲存');
  b.title = on ? '取消儲存' : '儲存';
}
function updateWatchedBtn() {
  $('watchedBtn').textContent = current && watchedSet.has(current.code) ? '標記為未看' : '標記為已看';
}

// ---------- Chinese subtitle overlay (Whisper first, OCR fills gaps, EN only) ----------
// Subs files are per-video JSON:
//   Whisper: data/en-subs/<slug>-whisper.json { cues: [{start, end, ja, zh, density, long_span}] }
//     from ~/whisper-work/whisper-batch.sh (full film).
//   OCR: data/en-subs/<slug>.json { cues: [{start, end, en, zh}] }
//     from scripts/ocr-subs.py (burned-in English off the frames).
// loadSubs merges them: Whisper cues first (filler excluded, see
// isWhisperFiller), OCR cues only where Whisper has none. The DOM
// overlay and the fullscreen native VTT track are built from the same
// merged list, so they never disagree.
// The overlay sits at the bottom of the video frame, over the burned-in
// English subtitle band, so the Chinese text covers it. Size persists
// (localStorage) and applies in fullscreen too (fullscreen shows the
// videoWrap, the size is read from the saved value, not the buttons).
// No subs file for a video = the honest note under the player stays.
// Default 15px (was 20px, up to 36px): at 20px the reported EBWH-365
// line「春翔君，你會留下來吃晚餐，對吧？」(17 chars) wrapped to 3
// lines and covered ~half the phone frame. The v2 storage key resets
// any previously saved large size back to the small default; A−/A＋
// still move it within 12–28px. Long cues are auto-shrunk (fitSubs)
// so the overlay never exceeds 2 lines.
const LS_SUB_SIZE = 'aavv-sub-size-v2';
const LS_SUB_ON = 'aavv-sub-on-v1';
let subCues = null;
let subOn = true;
let subSize = 15;
try {
  subOn = localStorage.getItem(LS_SUB_ON) !== '0';
  subSize = Math.min(28, Math.max(12, parseInt(localStorage.getItem(LS_SUB_SIZE) || '15', 10) || 15));
} catch (e) { /* private mode: defaults */ }
const subOverlay = $('subOverlay'), subText = $('subText'), subRow = $('subRow'),
  subToggleBtn = $('subToggleBtn'), subInfo = $('subInfo');
function applySubPrefs() {
  subToggleBtn.textContent = subOn ? '開' : '關';
  subOverlay.style.setProperty('--sub-size', subSize + 'px');
  // Same variable on the <video>: video::cue in style.css reads it,
  // so the fullscreen native track follows A−/A＋ too. Chrome does not
  // apply a var() inside ::cue, so also write the literal size into a
  // dedicated <style> element — that is what actually sizes the
  // fullscreen native track.
  video.style.setProperty('--sub-size', subSize + 'px');
  let cueStyleEl = document.getElementById('aavvCueStyle');
  if (!cueStyleEl) {
    cueStyleEl = document.createElement('style');
    cueStyleEl.id = 'aavvCueStyle';
    document.head.appendChild(cueStyleEl);
  }
  cueStyleEl.textContent = `video::cue{font-size:${subSize}px !important;line-height:1.35;}`;
  try { localStorage.setItem(LS_SUB_ON, subOn ? '1' : '0'); localStorage.setItem(LS_SUB_SIZE, String(subSize)); } catch (e) { /* ignore */ }
  fitSubs();
}
// Shrink the current cue until it fits in 2 lines (measured on the
// real rendered span, so it follows the actual video width, the
// fullscreen scale-up, and the user's A−/A＋ size). Never below 11px
// effective; the CSS max-height is the backstop if this ever misses.
// The user's saved subSize is untouched — this only lowers the
// effective size for this cue.
function fitSubs() {
  if (subOverlay.hidden) return;
  subOverlay.style.setProperty('--sub-size', subSize + 'px');
  for (let i = 0; i < 20; i++) {
    const fs = parseFloat(getComputedStyle(subText).fontSize) || subSize;
    const lineH = fs * 1.35;
    // scrollHeight, NOT offsetHeight: the CSS max-height caps the
    // visible box at 2 lines, so offsetHeight can never reveal a 3rd
    // line hiding underneath it — scrollHeight still can.
    if (subText.scrollHeight <= lineH * 2 + 7) return; // <= 2 lines (+ padding)
    const cur = parseFloat(getComputedStyle(subOverlay).getPropertyValue('--sub-size')) || subSize;
    if (cur <= 11) return;
    subOverlay.style.setProperty('--sub-size', Math.max(11, cur - 1) + 'px');
  }
}
window.addEventListener('resize', () => { if (!subOverlay.hidden) fitSubs(); });
// Native WebVTT track built from the same OCR cues. iPhone Safari
// plays fullscreen with video.webkitEnterFullscreen(), which shows
// only the <video> element — the DOM overlay is left behind, so
// without a native track the Chinese subs vanish in fullscreen.
// The track is shown only while fullscreen (syncSubTrackMode);
// inline playback keeps using the DOM overlay so subs never double.
function fmtVTT(sec) {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000),
    s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(r).padStart(3, '0')}`;
}
function syncSubTrackMode() {
  // Show the native track ONLY when the <video> itself is the
  // fullscreen element (iPhone webkitEnterFullscreen, or a browser
  // that fullscreens the video directly). Desktop fullscreen puts
  // videoWrap in fullscreen, where the DOM overlay is still visible —
  // showing the track there too would print every line twice.
  const fs = document.fullscreenElement === video || !!video.webkitDisplayingFullscreen;
  video.querySelectorAll('track[data-aavv-sub]').forEach((tr) => {
    try { if (tr.track) tr.track.mode = fs ? 'showing' : 'hidden'; } catch (e) { /* ignore */ }
  });
}
function attachSubTrack(cues) {
  video.querySelectorAll('track[data-aavv-sub]').forEach((tr) => tr.remove());
  const body = cues.filter((c) => c.zh)
    .map((c) => `${fmtVTT(c.start)} --> ${fmtVTT(c.end)} align:center size:90\n${String(c.zh).replace(/\n/g, ' ')}`).join('\n\n');
  const tr = document.createElement('track');
  tr.setAttribute('data-aavv-sub', '1');
  tr.kind = 'subtitles'; tr.label = '中文字幕'; tr.srclang = 'zh'; tr.default = true;
  // data: URI, not a blob URL: works in Safari and needs no
  // URL.createObjectURL (which some embedded webviews lack).
  tr.src = `data:text/vtt;charset=utf-8,${encodeURIComponent(`WEBVTT\n\n${body}\n`)}`;
  video.appendChild(tr);
  tr.addEventListener('load', syncSubTrackMode);
  setTimeout(syncSubTrackMode, 300);
}
video.addEventListener('webkitbeginfullscreen', syncSubTrackMode);
video.addEventListener('webkitendfullscreen', syncSubTrackMode);
document.addEventListener('fullscreenchange', syncSubTrackMode);
// Fetch one subs doc; null when missing/invalid (a 404 is normal:
// that route simply has not done this video yet).
async function fetchSubsDoc(name) {
  try {
    const r = await fetch(`data/en-subs/${name}.json`);
    if (!r.ok) return null;
    const doc = await r.json();
    return Array.isArray(doc.cues) && doc.cues.length ? doc : null;
  } catch (e) { return null; }
}
// Whisper filler: long cues stretched over non-dialogue audio
// (over 12s at under 0.5 chars/s) are hallucinated filler — the same
// rule postprocess.py uses for the .srt. They stay in the JSON flagged
// long_span/density but are NEVER shown, overlaid, or put in the
// native track.
function isWhisperFiller(c) {
  if (!c.long_span || typeof c.density !== 'number') return false;
  return (c.end - c.start) > 12 && c.density < 0.5;
}
// An OCR cue whose English source is mostly CJK is a misread
// Japanese line (dual-subtitle videos burn Japanese + English into
// the frames), not an English subtitle — never let it fill a gap.
// Whisper cues are exempt: their source field is Japanese by design.
function isMostlyCjk(s) {
  const t = String(s || '');
  if (!t) return false;
  const m = t.match(/[\u3040-\u30ff\u4e00-\u9fff]/g);
  return !!m && m.length / t.length > 0.3;
}
async function loadSubs(v) {
  subCues = null;
  subOverlay.hidden = true;
  subRow.hidden = true;
  video.querySelectorAll('track[data-aavv-sub]').forEach((tr) => tr.remove());
  if (section !== 'en') return;
  const slug = String(v.code || '').replace(/-(CHINESE|ENGLISH)-SUBTITLE$/i, '').toLowerCase();
  // Whisper first (full film), OCR fills gaps it missed. Fetched in
  // parallel; the merge below is the only place cues are combined, so
  // the overlay and the fullscreen native track always show the same
  // lines.
  const [wDoc, oDoc] = await Promise.all([
    fetchSubsDoc(`${slug}-whisper`), fetchSubsDoc(slug),
  ]);
  if (!current || current.code !== v.code) return; // user already moved on
  const wCues = (wDoc ? wDoc.cues : []).filter((c) => c.zh && !isWhisperFiller(c));
  // OCR cues only where Whisper has no cue at all (no time overlap),
  // so no line is ever shown twice. An OCR cue overlapping only an
  // excluded filler span still counts — it carries real burned-in
  // dialogue, not a guess.
  const oCues = (oDoc ? oDoc.cues : []).filter((c) => c.zh && !isMostlyCjk(c.en) &&
    !wCues.some((w) => c.start < w.end && w.start < c.end));
  const cues = [...wCues, ...oCues].sort((a, b) => a.start - b.start);
  if (!cues.length) return; // no subs file yet: the note under the player says so
  const doc = wDoc || oDoc; // coverage follows the primary source
  subCues = cues;
  subRow.hidden = false;
  const cov = doc.coverage ? `（${fmtHMS(doc.coverage.start)}–${fmtHMS(doc.coverage.end)}）` : '';
  const partial = (doc.coverage && v.duration_sec && doc.coverage.end < v.duration_sec - 60) ? ' · 全片製作中' : '';
  const untranslated = (wDoc ? wDoc.cues : []).filter((c) => !c.zh && !isWhisperFiller(c)).length
    + (oDoc ? oDoc.cues : []).filter((c) => !c.zh && !wCues.some((w) => c.start < w.end && w.start < c.end)).length;
  const method = wDoc ? 'Whisper 聽打' : 'OCR 翻譯';
  const gapFill = oCues.length ? ` · OCR 補 ${oCues.length} 句` : '';
  subInfo.textContent = `${method} · ${cues.length} 句${cov}${partial}${gapFill}${untranslated ? ` · ${untranslated} 句未翻` : ''}`;
  $('pSubNote').hidden = true; // this video has Chinese subs now
  attachSubTrack(cues);
  applySubPrefs();
  renderSubs();
}
function renderSubs() {
  if (!subCues || !subOn || !current) { subOverlay.hidden = true; return; }
  const t = video.currentTime;
  if (t == null || isNaN(t)) { subOverlay.hidden = true; return; }
  const cue = subCues.find((c) => t >= c.start && t < c.end);
  if (cue && cue.zh) { subText.textContent = cue.zh; subOverlay.hidden = false; fitSubs(); }
  else subOverlay.hidden = true;
}
subToggleBtn.addEventListener('click', () => { subOn = !subOn; applySubPrefs(); renderSubs(); });
$('subSmallerBtn').addEventListener('click', () => { subSize = Math.max(12, subSize - 2); applySubPrefs(); });
$('subBiggerBtn').addEventListener('click', () => { subSize = Math.min(28, subSize + 2); applySubPrefs(); });

// hls.js is loaded lazily, only when a video is opened — the CDN script
// used to sit in <head> and block the whole page (including the video
// list) whenever it was slow. Safari plays HLS natively and needs no lib.
let hlsScriptPromise = null;
function ensureHls() {
  if (window.Hls) return Promise.resolve(true);
  if (!hlsScriptPromise) {
    hlsScriptPromise = new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js';
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
  }
  return hlsScriptPromise;
}

function loadStream(v) {
  if (hls) { hls.destroy(); hls = null; }
  video.removeAttribute('src'); video.load();
  autoRefreshTried = null; // fresh automatic refresh attempt for this open
  resolveStream(v);
}

// ---------- Stream resolving: stored URL first, live re-fetch as fallback ----------
// The stored surrit playlist is verified live for FNS-283 / IPZZ-997, but
// FNS-283's detail page is currently 404 on the mirror, so a fetch-only
// design would make it unplayable. Order: (1) verify the stored URL is
// alive (fetch the playlist, it must contain #EXTM3U); (2) only if it is
// missing or dead, re-fetch the detail page in the browser (missav.living
// sends Access-Control-Allow-Origin: *) and unpack the packed player
// script, exactly like scripts/sync.mjs does on the server.
const noStreamText = $('noStreamText'), retryStreamBtn = $('retryStreamBtn');
function fetchWithTimeout(url, ms, opts) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...(opts || {}), signal: c.signal }).finally(() => clearTimeout(t));
}
function unpackPacked(src) {
  const m = src.match(/eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('((?:[^'\\]|\\.)*)',(\d+),(\d+),'((?:[^'\\]|\\.)*)'\.split\('\|'\)/);
  if (!m) return null;
  let p = m[1].replace(/\\'/g, "'");
  const a = Number(m[2]);
  let c = Number(m[3]);
  const k = m[4].replace(/\\'/g, "'").split('|');
  const dict = {};
  const rev = (n) => {
    let s = '';
    let x = n;
    do { s = '0123456789abcdefghijklmnopqrstuvwxyz'[x % a] + s; x = Math.floor(x / a); } while (x > 0);
    return s;
  };
  while (c--) {
    const key = rev(c);
    dict[key] = k[c] || key;
  }
  const keys = Object.keys(dict).sort((x, y) => y.length - x.length);
  for (const key of keys) {
    p = p.replace(new RegExp('\\b' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g'), dict[key]);
  }
  return p;
}
function extractStream(html) {
  let m = html.match(/https:\/\/[a-z0-9.\-]*surrit[^"'\s]*\.m3u8/);
  if (m) return m[0];
  const unpacked = unpackPacked(html);
  if (unpacked) {
    m = unpacked.match(/https:\/\/[a-z0-9.\-]*surrit[^"'\s\\]*\.m3u8/);
    if (m) return m[0];
    m = unpacked.match(/https:[^'"]*playlist\.m3u8/);
    if (m) return m[0];
  }
  return null;
}
function detailSlug(v) {
  // Full detail slug including the section suffix, e.g.
  // "ebwh-365-english-subtitle" or "ipzz-997-chinese-subtitle".
  // No-subtitle videos have no suffix: their detail page is the
  // plain slug (NOT the -english-subtitle page, which 404s for them).
  if (v.source_url) {
    const m = v.source_url.match(/\/([a-z0-9]+-\d+)-(chinese|english)-subtitle/i);
    if (m) return `${m[1]}-${m[2].toLowerCase()}-subtitle`;
    const plain = v.source_url.match(/\/([a-z0-9][a-z0-9\-_]*)\/?$/i);
    if (plain) return plain[1].toLowerCase();
  }
  const base = String(v.code || '').replace(/-(CHINESE|ENGLISH)-SUBTITLE$/i, '').toLowerCase();
  return section === 'en' ? `${base}-english-subtitle` : `${base}-chinese-subtitle`;
}
// kind: 'loading' | 'error' | 'ok'. The overlay is hidden the moment
// playback really starts (see the 'playing'/'loadeddata' listeners below);
// it must never stay visible over a playing video.
function showStreamState(kind, msg) {
  if (kind === 'ok') { noStream.hidden = true; retryStreamBtn.hidden = true; return; }
  noStreamText.textContent = msg;
  noStream.hidden = false;
  retryStreamBtn.hidden = kind !== 'error';
}
// Desktop Chrome (hls.js) cannot fetch Jable playlists/segments
// directly: mushroomtrack sends no Access-Control-Allow-Origin for
// our origin (verified 2026-12-14: direct ACAO null, via
// proxy.cors.dev ACAO echoes our origin and segments fetch 206).
// Route hls.js requests for those hosts through the proxy; Safari
// native HLS needs no CORS and keeps the direct URL.
function proxiedStreamUrl(url) {
  return /mushroomtrack|alonestreaming/.test(url) ? 'https://proxy.cors.dev/' + url : url;
}
function hlsConfig(extra) {
  return Object.assign({}, extra, {
    xhrSetup(xhr, url) {
      const proxied = proxiedStreamUrl(url);
      if (proxied !== url) xhr.open('GET', proxied, true);
    },
  });
}
function attachStream(url, v) {
  const resume = progressMap[v.code] || 0;
  const start = () => {
    if (resume > 10 && video.duration && resume < video.duration - 20) video.currentTime = resume;
    const p = video.play();
    if (p && p.catch) p.catch(() => { /* autoplay blocked: user taps play */ });
  };
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
    video.addEventListener('loadedmetadata', start, { once: true });
  } else {
    ensureHls().then((ok) => {
      if (current !== v) return; // player already closed / switched video
      if (ok && window.Hls && Hls.isSupported()) {
        hls = new Hls(hlsConfig({ maxBufferLength: 30 }));
        hls.loadSource(proxiedStreamUrl(url));
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, start);
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) showStreamState('error', '這個串流目前無法播放，可能來源已失效。按下方按鈕可重新取得。');
        });
      } else showStreamState('error', '這個串流目前無法播放，可能來源已失效。按下方按鈕可重新取得。');
    });
  }
}
// ---------- Fresh-stream refresh (Jable tokens expire ~3h) ----------
// A stored Jable m3u8 token lives only ~3h after the sync that fetched
// it, so a video opened later plays a dead URL (DLDSS-566, 2026-12-13:
// its token had expired minutes before Jing opened it, and the old
// retry button just re-attached the same dead URL).
// jable.tv sends no CORS headers, so its detail page cannot be fetched
// directly from this site. BUT a CORS proxy that returns
// Access-Control-Allow-Origin can fetch it for us (proxy.cors.dev,
// verified live 2026-12-14 — see fetchJableViaProxy; the earlier
// cors.eu.org route rate-limited Jing's phone the same day). That is
// what makes the per-video 「更新串流」 button real: one
// proxied fetch of THIS video's detail page mints a fresh ~3h token,
// no waiting for the hourly sync. Fallbacks, in order: the newest
// token the GitHub sync already published
// (refreshVideoRecord: re-download this video's part file), then the
// MissAV same-video fallback. allorigins/corsproxy.io/codetabs/corsfix were
// tried and fail against Jable — do not re-add them.
// A video's part index follows from its position in the sorted catalog
// (100 videos per part, same order as the files).
const PART_SIZE = 100;
function streamExpired(v) {
  const expiry = v.stream_expires_at || streamExpiryOf(v.stream_url);
  return expiry ? expiry * 1000 < Date.now() + 60 * 1000 : false;
}
function extractJableStream(html) {
  const m = html.match(/var hlsUrl = '(https:\/\/[^']+\.m3u8)'/);
  if (m) return m[1];
  const any = html.match(/https:\/\/[a-z0-9.\-]*(?:alonestreaming|mushroomtrack)[^"'\s\\]*\.m3u8/);
  return any ? any[0] : null;
}
function streamExpiryOf(url) {
  const m = String(url).match(/[?&]expires=(\d{10})\b/) || String(url).match(/\/hls\/[^/]+\/(\d{9,})\//);
  return m ? Number(m[1]) : null;
}
function jableDetailUrl(v) {
  return v.source_url && v.source_url.includes('jable.tv')
    ? v.source_url
    : `https://jable.tv/videos/${detailSlug(v).replace(/-(chinese|english)-subtitle$/, '')}/`;
}
// Fetch a Jable page through a CORS proxy. cors.eu.org worked on
// 2026-12-14 morning, then started returning 429 / Cloudflare
// challenge pages — Jing's phone showed 留言載入失敗 the same day.
// Verified live 2026-12-14: https://proxy.cors.dev/<jable url>
// returns the full detail page (comment-list + hlsUrl) with
// Access-Control-Allow-Origin echoing our origin, no key needed.
// Try proxy.cors.dev first, cors.eu.org as fallback, and VALIDATE
// the body (a challenge/rate-limit page is HTTP 200/429 HTML that
// must not be mistaken for the detail page).
const proxyInFlight = new Map(); // url -> Promise, so opening a video
// (comments + stream refresh both want the detail page) fetches it once.
const proxyCache = new Map(); // url -> { html, at }, 2 minutes: the two
// fetches are seconds apart, and a stream token minted <2 min ago is
// still fresh (~3h life).
function looksLikeJablePage(html) {
  return !!html && html.length > 500
    && (html.includes('comment-list') || html.includes('hlsUrl') || html.includes('Jable.TV'))
    && !/Just a moment|rate limited|challenge-platform/i.test(html.slice(0, 2000));
}
function fetchJableViaProxy(url) {
  const hit = proxyCache.get(url);
  if (hit && Date.now() - hit.at < 120000) return Promise.resolve(hit.html);
  if (proxyInFlight.has(url)) return proxyInFlight.get(url);
  // proxy.cors.dev egress is intermittently Cloudflare-403'd by
  // Jable (EBWH-391 failed 6/6 one minute, 200 the next), so retry
  // it, try the jp mirror, then cors.eu.org, then Firecrawl's
  // keyless scrape (verified 2026-12-14: returns detail HTML with
  // comment-list and ACAO *; scripts are stripped, so it serves
  // comments even when it cannot mint a stream token).
  const jpUrl = url.replace('https://jable.tv/', 'https://jp.jable.tv/');
  // Verified 2026-12-14: proxy.cors.dev egress is intermittently
  // 403'd by Jable, the very next retry returns the full page.
  // Eight alternating attempts with growing pauses ride that out.
  const attempts = [
    'https://proxy.cors.dev/' + url,
    'https://proxy.cors.dev/' + jpUrl,
    'https://proxy.cors.dev/' + url,
    'https://proxy.cors.dev/' + jpUrl,
    'https://proxy.cors.dev/' + url,
    'https://proxy.cors.dev/' + jpUrl,
    'https://proxy.cors.dev/' + url,
    'https://cors.eu.org/' + encodeURIComponent(url),
  ];
  const p = (async () => {
    for (const proxied of attempts) {
      try {
        const r = await fetchWithTimeout(proxied, 20000);
        if (r.ok) {
          const html = await r.text();
          if (looksLikeJablePage(html)) { proxyCache.set(url, { html, at: Date.now() }); return html; }
        }
      } catch (e) { /* next proxy */ }
      await new Promise((res) => setTimeout(res, 700 + attempts.indexOf(proxied) * 400));
    }
    try {
      const r = await fetchWithTimeout('https://api.firecrawl.dev/v2/scrape', 30000, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, formats: ['html'] }),
      });
      if (r.ok) {
        const j = await r.json();
        const html = j && j.data && j.data.html;
        if (looksLikeJablePage(html)) { proxyCache.set(url, { html, at: Date.now() }); return html; }
      }
    } catch (e) { /* no comments this time: honest failure + retry */ }
    return null;
  })();
  proxyInFlight.set(url, p);
  p.finally(() => proxyInFlight.delete(url));
  return p;
}
// ---------- Comments from the Jable detail page (Jing, 2026-12-14) ----------
// Every Jable video page carries other people's comments under it
// (server-rendered, no login needed to READ them — verified live
// 2026-12-14: EBWH-391 留言 (5), MUDR-353 留言 (7)). The first page
// (5 comments) is in the detail HTML itself; older pages come from
// the KVS async block endpoint on the same URL:
//   ?mode=async&function=get_block&block_id=video_comments_video_comments
//   &sort_by=&from=<page>&ipp=5
// (ipp is capped at 5 by Jable, so 「載入更多留言」 walks from=2,3,…).
// Fetched through the same CORS proxy as the per-video stream
// refresh. Comments are shown verbatim (author, relative time,
// original text) — never invented; a failed fetch says so and offers
// a retry, and a video with no comments says 還沒有留言.
const commentsCache = new Map(); // code -> { total, items, nextFrom, error }
let commentsLoadingFor = null;
function parseCommentsHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const list = doc.querySelector('.comment-list');
  if (!list) return null;
  const head = list.querySelector('h6');
  const totalM = head ? head.textContent.match(/\((\d+)\)/) : null;
  const items = [...list.querySelectorAll('.item[data-comment-id]')].map((item) => {
    const authorEl = item.querySelector('.title a');
    const timeEl = item.querySelector('.title .inactive-color');
    const textEl = item.querySelector('.comment-text .original-text') || item.querySelector('.comment-text');
    let text = '';
    if (textEl) {
      // Keep line breaks and emoji (:love: etc. live in img alt).
      const frag = textEl.innerHTML
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<img[^>]*\balt="([^"]*)"[^>]*>/gi, '$1');
      const tmp = doc.createElement('div');
      tmp.innerHTML = frag;
      text = tmp.textContent.trim();
    }
    const avatarEl = item.querySelector('img.avatar');
    return {
      id: item.getAttribute('data-comment-id'),
      author: authorEl ? authorEl.textContent.trim() : '',
      time: timeEl ? timeEl.textContent.trim() : '',
      text,
      avatar: avatarEl ? avatarEl.getAttribute('src') : '',
    };
  }).filter((c) => c.text || c.author);
  const moreEl = list.querySelector('.load-more a[data-parameters]');
  const fromM = moreEl ? moreEl.getAttribute('data-parameters').match(/from:(\d+)/) : null;
  return { total: totalM ? Number(totalM[1]) : items.length, items, nextFrom: fromM ? Number(fromM[1]) : null };
}
function renderComments(v) {
  const box = $('pComments'), title = $('commentsTitle'), listEl = $('commentsList'), moreBtn = $('commentsMore');
  if (!box) return;
  if (!isJable(v)) { box.hidden = true; return; }
  box.hidden = false;
  const entry = commentsCache.get(v.code);
  title.textContent = entry && entry.total != null && !entry.error ? `留言 (${entry.total})` : '留言';
  if (!entry) {
    listEl.innerHTML = '<p class="comments-note">載入留言中…</p>';
    moreBtn.hidden = true;
    return;
  }
  if (entry.error) {
    listEl.innerHTML = '<p class="comments-note">留言載入失敗。<button id="commentsRetry" type="button">重試</button></p>';
    const retry = $('commentsRetry');
    if (retry) retry.addEventListener('click', () => loadComments(v, true));
    moreBtn.hidden = true;
    return;
  }
  if (!entry.items.length) {
    listEl.innerHTML = '<p class="comments-note">還沒有留言。</p>';
    moreBtn.hidden = true;
    return;
  }
  listEl.innerHTML = entry.items.map((c) => `<div class="comment-item">`
    + (c.avatar ? `<img class="comment-avatar" src="${esc(c.avatar)}" alt="" loading="lazy">` : '')
    + `<div class="comment-body"><div class="comment-head"><span class="comment-author">${esc(c.author)}</span>`
    + (c.time ? `<span class="comment-time">${esc(c.time)}</span>` : '')
    + `</div><p class="comment-text">${esc(c.text)}</p></div></div>`).join('');
  if (entry.nextFrom) {
    moreBtn.hidden = false;
    moreBtn.disabled = false;
    moreBtn.textContent = entry.total > entry.items.length
      ? `載入更多留言（已顯示 ${entry.items.length}／共 ${entry.total}）`
      : '載入更多留言';
  } else moreBtn.hidden = true;
}
async function loadComments(v, force = false) {
  if (!isJable(v)) { renderComments(v); return; }
  renderComments(v); // cached, or 載入留言中…
  if (commentsCache.has(v.code) && !commentsCache.get(v.code).error && !force) return;
  if (commentsLoadingFor === v.code) return;
  commentsLoadingFor = v.code;
  const html = await fetchJableViaProxy(jableDetailUrl(v));
  commentsLoadingFor = null;
  const parsed = html ? parseCommentsHtml(html) : null;
  if (parsed) commentsCache.set(v.code, parsed);
  else if (!commentsCache.has(v.code) || commentsCache.get(v.code).error) {
    commentsCache.set(v.code, { total: null, items: [], nextFrom: null, error: true });
  }
  if (current === v) renderComments(v);
}
async function loadMoreComments() {
  const v = current;
  if (!v) return;
  const entry = commentsCache.get(v.code);
  if (!entry || !entry.nextFrom) return;
  const moreBtn = $('commentsMore');
  moreBtn.disabled = true;
  moreBtn.textContent = '載入中…';
  const base = jableDetailUrl(v);
  const url = `${base}${base.includes('?') ? '&' : '?'}mode=async&function=get_block&block_id=video_comments_video_comments&sort_by=&from=${entry.nextFrom}&ipp=5`;
  const html = await fetchJableViaProxy(url);
  const parsed = html ? parseCommentsHtml(html) : null;
  if (parsed) {
    const seen = new Set(entry.items.map((c) => c.id));
    entry.items.push(...parsed.items.filter((c) => !seen.has(c.id)));
    entry.nextFrom = parsed.nextFrom;
    if (parsed.total != null) entry.total = parsed.total;
    if (current === v) renderComments(v);
  } else if (current === v) {
    moreBtn.disabled = false;
    moreBtn.textContent = '載入失敗，再按一次重試';
  }
}
$('commentsMore').addEventListener('click', loadMoreComments);
// Mint a FRESH token for this one video via a CORS proxy (see above).
// Returns true and updates the in-memory record on success.
async function refreshSingleViaProxy(v) {
  const html = await fetchJableViaProxy(jableDetailUrl(v));
  if (!html) return false;
  // The same detail page carries the comments — cache them too, so
  // the comments section does not need a second proxied fetch.
  const parsed = parseCommentsHtml(html);
  if (parsed && (!commentsCache.has(v.code) || commentsCache.get(v.code).error)) {
    commentsCache.set(v.code, parsed);
    if (current === v) renderComments(v);
  }
  const url = extractJableStream(html);
  if (!url) return false;
  const exp = streamExpiryOf(url);
  if (exp && exp * 1000 < Date.now() + 60 * 1000) return false;
  v.stream_url = url;
  v.stream_expires_at = exp;
  return true;
}
async function refreshVideoRecord(v, key, manParts) {
  // Returns true if the live published record carries a newer, live
  // token for this video (and updates the in-memory record). The
  // cache-busting query makes sure the fetch is not a stale browser
  // cache copy — a refresh that returns yesterday's token is useless.
  try {
    const cat = catalogs[key] || [];
    const idx = cat.indexOf(v);
    if (idx < 0) return false;
    const parts = manParts || (await fetchJsonWithRetry((key === 'en' ? 'data/en-manifest.json' : 'data/manifest.json') + '?t=' + Date.now()) || {}).parts;
    if (!Array.isArray(parts)) return false;
    const partPath = parts[Math.floor(idx / PART_SIZE)];
    if (!partPath) return false;
    const chunk = await fetchJsonWithRetry(partPath + '?t=' + Date.now());
    if (!Array.isArray(chunk)) return false;
    const fresh = chunk.find((x) => x.code === v.code);
    if (!fresh || !fresh.stream_url || fresh.stream_url === v.stream_url) return false;
    if (fresh.stream_expires_at && fresh.stream_expires_at * 1000 < Date.now() + 60 * 1000) return false;
    v.stream_url = fresh.stream_url;
    v.stream_expires_at = fresh.stream_expires_at;
    return true;
  } catch (e) { return false; }
}
// One automatic refresh attempt per player open: if the stored token is
// dead (or playback errors on it), fetch the live record once and play
// the fresh token — no manual tap needed. The retry button re-runs the
// same check, so it works after a sync lands.
let autoRefreshTried = null; // code already auto-refreshed this open
async function autoRefreshAndPlay(v) {
  if (autoRefreshTried === v.code) return false;
  autoRefreshTried = v.code;
  showStreamState('loading', '串流已過期，正在更新這部的串流…');
  if (await refreshVideoRecord(v, section)) {
    if (current !== v) return false;
    attachStream(v.stream_url, v);
    return true;
  }
  if (current !== v) return false;
  if (await refreshSingleViaProxy(v)) {
    if (current !== v) return false;
    attachStream(v.stream_url, v);
    return true;
  }
  return false;
}
// MissAV fallback (2026-12-13, new method): when the Jable token is dead
// and no fresh token has been published yet, try the SAME video on
// missav.living. Unlike jable.tv, missav.living sends
// Access-Control-Allow-Origin: *, so the browser CAN fetch its detail
// pages and unpack the player script (the proven extractStream path).
// Coverage is limited — sampled 2026-12-13, only ~16% of Jable videos
// exist there as Chinese-subtitle versions (8/51; new releases and
// FC2/1pon/carib/paco codes mostly don't) — but when present, the
// surrit playlist is long-lived (no expiry in the URL) and plays
// directly. The fallback URL is kept on the record for this session
// (v.fallback_stream_url) and verified live before reuse.
// This is a PLAYBACK fallback only: MissAV videos never appear in the
// catalog (removed 2026-12-13). If Jing wants no MissAV at all, delete
// this function and its two call sites.
async function missavStreamFor(v) {
  if (v.fallback_stream_url) {
    try {
      const r = await fetchWithTimeout(v.fallback_stream_url, 8000);
      const txt = await r.text();
      if (r.ok && txt.includes('#EXTM3U')) return v.fallback_stream_url;
    } catch (e) { /* cached fallback died: re-fetch the detail page */ }
  }
  // MissAV codes look like XXXX-123; FC2/1pon/carib/paco codes
  // (010521-001-1pon, n0495, …) have no MissAV version — skip the fetch.
  const base = String(v.code || '').replace(/-(CHINESE|ENGLISH)-SUBTITLE$/i, '').toLowerCase();
  if (!/^[a-z0-9]+-\d+$/.test(base)) return null;
  try {
    const r = await fetchWithTimeout(`https://missav.living/${base}-chinese-subtitle`, 12000);
    if (!r.ok) return null;
    const html = await r.text();
    const url = extractStream(html);
    if (!url) return null;
    const r2 = await fetchWithTimeout(url, 8000);
    const txt = await r2.text();
    if (r2.ok && txt.includes('#EXTM3U')) {
      v.fallback_stream_url = url;
      return url;
    }
  } catch (e) { /* no MissAV version */ }
  return null;
}
async function resolveStream(v) {
  showStreamState('loading', '正在取得播放來源…');
  // Jable: the stored mushroomtrack playlist is attached DIRECTLY when
  // its token is still live (no fetch() liveness check — the host only
  // sends Access-Control-Allow-Origin for Origin https://jable.tv, so a
  // fetch() from this site is always CORS-blocked and would look dead
  // even when the stream is fine). iPhone Safari plays the m3u8
  // natively from a <video> element, which needs no CORS. Desktop
  // Chrome via hls.js cannot play it (same CORS wall) — a Jable-side
  // limitation, not a bug here. When the token is expired or missing,
  // the live published record is tried automatically (see above) —
  // the retry button does the same, so it actually works now.
  if (isJable(v)) {
    if (v.stream_url && !streamExpired(v)) { attachStream(v.stream_url, v); return; }
    if (await autoRefreshAndPlay(v)) return;
    if (current !== v) return;
    // Last resort: the same video on MissAV (see missavStreamFor).
    showStreamState('loading', '正在從備用來源取得串流…');
    const fb = await missavStreamFor(v);
    if (fb) { if (current !== v) return; attachStream(fb, v); return; }
    if (current !== v) return;
    showStreamState('error', '這部的串流更新失敗。按下方「更新串流」再試一次。');
    return;
  }
  // 1) Stored URL, verified live.
  if (v.stream_url) {
    try {
      const r = await fetchWithTimeout(v.stream_url, 8000);
      const txt = await r.text();
      if (current !== v) return;
      if (r.ok && txt.includes('#EXTM3U')) { attachStream(v.stream_url, v); return; }
    } catch (e) { /* fall through to live re-fetch */ }
    if (current !== v) return;
  }
  // 2) Live re-fetch from the detail page.
  try {
    const r = await fetchWithTimeout(`https://missav.living/${detailSlug(v)}`, 12000);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const html = await r.text();
    const url = extractStream(html);
    if (current !== v) return;
    if (url) { v.stream_url = url; attachStream(url, v); return; }
  } catch (e) { /* fall through to the error state */ }
  if (current !== v) return;
  showStreamState('error', '這個串流目前無法播放，可能來源已失效。按下方按鈕可重新取得。');
}
// Per-video 「更新串流」 (Jing, 2026-12-14): refresh ONLY
// this video — proxied Jable detail fetch first (fresh token now),
// then the published shard, then MissAV. Never runs the bulk refresh.
let singleRefreshing = false;
async function refreshSingleStream(v) {
  if (!v || singleRefreshing) return;
  singleRefreshing = true;
  const btn = $('singleRefreshBtn'), note = $('singleRefreshNote');
  if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
  if (note) note.textContent = '';
  showStreamState('loading', '正在更新這部的串流…');
  let ok = false;
  try {
    if (isJable(v) && await refreshSingleViaProxy(v)) ok = true;
    else if (await refreshVideoRecord(v, section)) ok = true;
    if (ok) {
      if (current === v) attachStream(v.stream_url, v);
      if (note) note.textContent = '這部的串流已更新。';
    } else {
      const fb = await missavStreamFor(v);
      if (fb) {
        if (current === v) attachStream(fb, v);
        if (note) note.textContent = '已用備用來源播放這部。';
        ok = true;
      }
    }
    if (!ok && current === v) showStreamState('error', '這部的串流更新失敗。按下方「更新串流」再試一次。');
  } finally {
    singleRefreshing = false;
    if (btn) { btn.disabled = false; btn.textContent = '更新串流'; }
  }
}
retryStreamBtn.addEventListener('click', (e) => { e.stopPropagation(); if (current) refreshSingleStream(current); });
// The overlay must disappear the moment playback really starts — this is
// what the old code never did, so a playing video could sit forever behind
// the opaque "正在取得播放來源…" text.
video.addEventListener('playing', () => showStreamState('ok'));
video.addEventListener('loadeddata', () => showStreamState('ok'));
video.addEventListener('error', async () => {
  // Ignore the empty-source error from loadStream's reset (no currentSrc yet).
  if (!current || !video.error || !video.currentSrc) return;
  // A live token can still fail (network blip), and a token with no
  // recorded expiry can already be dead: try once to refresh from the
  // live published record before showing the error state.
  if (isJable(current) && autoRefreshTried !== current.code) {
    const v = current;
    if (await autoRefreshAndPlay(v)) return;
    if (current !== v) return;
    const fb = await missavStreamFor(v);
    if (fb) { if (current !== v) return; attachStream(fb, v); return; }
    if (current !== v) return;
    showStreamState('error', '這部的串流更新失敗。按下方「更新串流」再試一次。');
    return;
  }
  showStreamState('error', '這個串流目前無法播放，可能來源已失效。按下方按鈕可重新取得。');
});

// Hide the player UI without touching history. The list underneath
// was never unlaid-out or scrolled (no body overflow lock any more),
// so returning is ONE paint: hide the overlay. Everything else —
// media teardown, progress save, media-session title, thumb,
// detail-DOM cleanup — is deferred to an idle moment after the
// list's first frames (Jing, 2026-12-15: 返回還卡約 0.5 秒，要無縫;
// the previous fix only held warm-up/cleanup, but video.load(),
// the body-overflow relayout, the scroll restore and the thumb's
// forced layout all still ran synchronously in the return frame).
let closeSeq = 0;
function closePlayerUI() {
  if (!current && overlay.hidden) return;
  const seq = ++closeSeq;
  // Capture resume state now (cheap reads), persist it later.
  if (current) overlayScrollMap[current.code] = overlay.scrollTop;
  const prog = (current && video.duration && video.currentTime > 10 && video.currentTime < video.duration - 20)
    ? { code: current.code, t: Math.floor(video.currentTime) } : null;
  video.pause(); // stop the audio NOW; teardown itself is deferred
  if (typeof similarRenderSeq !== 'undefined') similarRenderSeq++; // stop chunked similar render
  overlay.hidden = true;
  current = null;
  warmHoldUntil = Date.now() + 3000;
  restoreScrollUntil = Date.now() + 500;
  clearTimeout(warmTimer);
  // The list scroll position was never touched while the overlay was
  // open; only correct it if something (browser restore, resize)
  // actually moved it.
  if (Math.abs(window.scrollY - listScrollY) > 2) window.scrollTo(0, listScrollY);
  lastScrollY = window.scrollY;
  const later = () => {
    if (prog) { progressMap[prog.code] = prog.t; saveProgress(); }
    if (seq !== closeSeq || current) return; // reopened meanwhile: new video owns the element
    if (hls) { hls.destroy(); hls = null; }
    video.removeAttribute('src'); video.load();
    setMediaTitle(false);
    scheduleScrollThumb();
    scheduleDetailCleanup();
  };
  // Not just idle — idle fires within ~100ms of the return, while
  // the user is already flicking the list, and the teardown landed
  // as a hitch. Wait out the first second of scrolling, then idle.
  setTimeout(() => {
    if ('requestIdleCallback' in window) requestIdleCallback(later, { timeout: 2000 });
    else later();
  }, 900);
}
// Drop the hidden detail page's heavy DOM (100 similar cards with
// cover images + comment avatars) once the list is quiet, so their
// image downloads/decodes stop competing with home scrolling. Only
// while the overlay stays hidden — reopening rebuilds everything.
let detailCleanupTimer = null;
function scheduleDetailCleanup() {
  clearTimeout(detailCleanupTimer);
  const run = () => {
    if (!overlay.hidden) return; // reopened meanwhile: keep the DOM
    if (Date.now() - lastScrollAt < 500) { detailCleanupTimer = setTimeout(run, 600); return; }
    for (const [code, e] of [...previews]) {
      if (e.card && typeof similarRow !== 'undefined' && similarRow && similarRow.contains(e.card)) closePreview(code, false);
    }
    if (typeof similarRow !== 'undefined' && similarRow) similarRow.innerHTML = '';
    const cl = $('commentsList'); if (cl) cl.innerHTML = '';
  };
  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 2500 });
  else detailCleanupTimer = setTimeout(run, 1200);
}
// "Back one action": in the player this is ← 返回 / right swipe / Esc /
// tapping the overlay background. It steps back in the real browser
// history, so the previous step may be the list — or a video you were
// watching before this one, which then re-opens and resumes.
function goBack() {
  if (histIndex > 0) { try { history.back(); return; } catch (e) { /* fall through */ } }
  closePlayerUI();
}
// "Forward one action": a left swipe. A no-op with a hint when there
// is no next remembered action.
function goForward() {
  if (histIndex < histStack.length - 1) { try { history.forward(); return; } catch (e) { /* fall through */ } }
  showNavToast('沒有下一個動作');
}
// Close the player to go to a filtered list (genre chip / meta link):
// hide the UI and turn the current history entry into a list entry,
// so the browser Back button will not re-open this video.
function closeToList() {
  const hid = histStack[histIndex] ? histStack[histIndex].hid : 0;
  closePlayerUI();
  try { history.replaceState({ aavv: 'list', hid }, ''); } catch (e) { /* ignore */ }
  if (histStack[histIndex]) histStack[histIndex] = { kind: 'list', hid };
}
// The browser Back / Forward buttons (and the swipes above, which call
// history.back/forward) land here. Keep our own index in sync with the
// real history stack and render the step we landed on.
window.addEventListener('popstate', (e) => {
  const st = e.state;
  if (st && st.aavv === 'player' && st.code) {
    let idx = histStack.findIndex((h) => h.hid === st.hid);
    if (idx < 0) { histStack.push({ kind: 'player', code: st.code, hid: st.hid }); idx = histStack.length - 1; }
    histIndex = idx;
    saveViewPosition(); // save the video we are leaving before switching
    openVideo(st.code, { fromHistory: true });
  } else {
    if (st && st.hid != null) {
      const idx = histStack.findIndex((h) => h.hid === st.hid);
      if (idx >= 0) histIndex = idx;
    } else histIndex = 0;
    closePlayerUI();
  }
});

// Save where you are right now, so swiping away (or closing) and coming
// back resumes instead of starting over.
function saveCurrentProgress() {
  if (!current || !video.duration || !video.currentTime) return;
  if (video.currentTime > 10 && video.currentTime < video.duration - 20) {
    progressMap[current.code] = Math.floor(video.currentTime);
    saveProgress();
  }
}

// ---------- Swipe: back / forward, never next / previous video ----------
// In the player (the detail page), a RIGHT swipe goes back one
// remembered action (history.back — usually back to the list) and a
// LEFT swipe goes forward one remembered action (history.forward —
// re-opening a video you just went back from, resumed in place).
// Swiping never switches to the next/previous video in the list.
// A vertical swipe scrolls the details and does nothing: it only
// counts when the horizontal move is >= 60px and clearly dominant.
// The list itself supports the same two swipes, so after swiping back
// to the list you can swipe left to go forward into the video again.
let swipeStart = null;
function swipeTargetOk(t) { return !!t.closest && !t.closest('.timebar, input, select, textarea, .similar-row, .similar-arrow'); }
overlay.addEventListener('pointerdown', (e) => {
  if (overlay.hidden || !swipeTargetOk(e.target)) return;
  swipeStart = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
});
overlay.addEventListener('pointerup', (e) => {
  if (!swipeStart || e.pointerId !== swipeStart.id) { swipeStart = null; return; }
  const dx = e.clientX - swipeStart.x, dy = e.clientY - swipeStart.y;
  const dt = Date.now() - swipeStart.t;
  swipeStart = null;
  if (Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800) {
    suppressClickUntil = Date.now() + 400; // don't let the trailing tap pause/seek
    if (dx < 0) goForward(); else goBack();
  }
});
overlay.addEventListener('pointercancel', () => { swipeStart = null; });
let listSwipeStart = null;
grid.addEventListener('pointerdown', (e) => {
  if (!overlay.hidden || previewActive()) return;
  listSwipeStart = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
});
grid.addEventListener('pointerup', (e) => {
  if (!listSwipeStart || e.pointerId !== listSwipeStart.id) { listSwipeStart = null; return; }
  const dx = e.clientX - listSwipeStart.x, dy = e.clientY - listSwipeStart.y;
  const dt = Date.now() - listSwipeStart.t;
  listSwipeStart = null;
  if (Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800) {
    suppressClickUntil = Date.now() + 400; // don't let the trailing tap open a card
    if (dx < 0) goForward(); else goBack();
  }
});
grid.addEventListener('pointercancel', () => { listSwipeStart = null; });

// No centre play/pause or ±10s icon buttons (Jing, 2026-12-14:
// 我已經知道點畫面就可以了) — tapping the centre toggles play/pause,
// tapping the left/right halves seeks ∓10s (tap zones below).
function togglePlay() { if (video.paused) video.play().catch(() => {}); else video.pause(); }

// Seek flash: below where the corresponding ±10 button used to be,
// 650ms, accumulates on repeat taps.
const flashState = { back: { sec: 0, t: null }, fwd: { sec: 0, t: null } };
function flashSeek(side, delta) {
  const st = flashState[side];
  st.sec += delta;
  const el = side === 'back' ? flashBack : flashFwd;
  const n = st.sec;
  // Text only ("+10 秒" / "-10 秒", accumulating on repeat taps):
  // no circular-arrow icon in front of it.
  el.textContent = `${n > 0 ? '+' : ''}${n} 秒`;
  el.hidden = false;
  clearTimeout(st.t);
  st.t = setTimeout(() => { el.hidden = true; st.sec = 0; }, 650);
}
function seekBy(sec) {
  if (!video.duration) return;
  video.currentTime = Math.min(Math.max(0, video.currentTime + sec), video.duration);
  flashSeek(sec < 0 ? 'back' : 'fwd', sec);
  pokeControls();
}
// Controls visibility: "tap video to show, tap outside to hide".
// The centre tap (play/pause) and the left/right tap zones (±10s)
// are only live while the controls are shown. While hidden, a tap on the
// video only reveals the controls — it must NOT pause or seek, otherwise
// a stray touch moves the video. Tapping anywhere outside the video
// frame hides the controls immediately.
let controlsVisible = true;
function showControls() {
  controlsVisible = true;
  videoWrap.classList.remove('hide-controls');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { if (!video.paused) hideControls(); }, 2600);
}
function hideControls() {
  controlsVisible = false;
  videoWrap.classList.add('hide-controls');
  clearTimeout(hideTimer);
}
function pokeControls() { showControls(); }

function setSeekUI(ratio) {
  const pct = Math.min(100, Math.max(0, ratio * 100));
  seekFill.style.width = pct + '%';
  seekKnob.style.left = pct + '%';
  seekTrack.setAttribute('aria-valuenow', String(Math.round(ratio * 1000)));
}

video.addEventListener('play', () => {
  pokeControls();
  // Re-apply on every play: iOS rebuilds Now Playing when playback
  // starts and can drop metadata that was set before play began.
  if (current) setMediaTitle(true);
  try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; } catch (e) { /* ignore */ }
  if (current && !watchedSet.has(current.code)) { watchedSet.add(current.code); saveWatched(); updateWatchedBtn(); renderCounts(); }
});
video.addEventListener('playing', () => { if (current) setMediaTitle(true); });
video.addEventListener('pause', () => { pokeControls();
  try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; } catch (e) { /* ignore */ } });
video.addEventListener('loadedmetadata', () => {
  if (video.videoWidth && video.videoHeight) videoWrap.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  timeLabel.textContent = `${fmtHMS(video.currentTime)} / ${fmtHMS(video.duration)}`;
  setSeekUI(video.duration ? video.currentTime / video.duration : 0);
});
video.addEventListener('timeupdate', () => {
  // Subs render first: on iOS native HLS duration can be NaN/Infinity
  // at the start, and the old early-return below skipped renderSubs
  // entirely, so no Chinese subs showed until duration resolved.
  renderSubs();
  if (!video.duration || scrubbing) return;
  setSeekUI(video.currentTime / video.duration);
  timeLabel.textContent = `${fmtHMS(video.currentTime)} / ${fmtHMS(video.duration)}`;
  const now = Date.now();
  if (current && now - lastSavedAt > 15000) {
    lastSavedAt = now;
    progressMap[current.code] = Math.floor(video.currentTime);
    saveProgress();
  }
});
// Tap on the video itself: if the controls are hidden, the tap only
// reveals them (no pause, no seek); if they are shown, it toggles play.
// A tap that ends a swipe is ignored (the swipe already navigated).
video.addEventListener('seeked', renderSubs); // subs must update right after a seek/resume jump, not only on timeupdate
video.addEventListener('click', () => {
  if (Date.now() < suppressClickUntil) return;
  if (!controlsVisible) { showControls(); return; }
  togglePlay();
});
videoWrap.addEventListener('mousemove', pokeControls);

// Tap zones: same gate — a tap while the controls are hidden only
// reveals them; only a tap while they are shown actually seeks.
$('tapLeft').addEventListener('click', () => { if (Date.now() < suppressClickUntil) return; if (!controlsVisible) { showControls(); return; } seekBy(-10); });
$('tapRight').addEventListener('click', () => { if (Date.now() < suppressClickUntil) return; if (!controlsVisible) { showControls(); return; } seekBy(10); });
$('fsBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if (document.fullscreenElement) document.exitFullscreen();
  else videoWrap.requestFullscreen?.() || video.webkitEnterFullscreen?.();
});
$('backBtn').addEventListener('click', goBack);
// Tap outside the video frame (progress bar, meta text, anywhere else in
// the overlay) hides the controls immediately; tap the video again to
// bring them back.
// Tapping the EMPTY space beside the video/details column closes the
// player and goes straight back to the list (home) — PHONE ONLY
// (Jing, 2026-12-14). On a computer / wide screen the player card is
// a centred 1024px column with big black margins left and right, and
// clicking those margins closed the player by accident far too
// easily, so on wide screens clicking the black bars does NOT close
// (it only hides the controls, like tapping elsewhere outside the
// video); the back button still returns to the list. On a phone
// (<=640px wide) the original behaviour is kept: tapping either side
// margin closes, both sides exactly the same. This is NOT the video
// itself: tapping the video still only shows controls / toggles play,
// and the left/right halves INSIDE the video frame still seek ∓10s.
// It uses closeToList (not history.back) so a tap always lands on the
// list, never re-opens a previous video you came from.
overlay.addEventListener('click', (e) => {
  const card = overlay.querySelector('.player-card');
  const r = card ? card.getBoundingClientRect() : null;
  // Clicks outside the card, plus clicks in the card's own 12px side
  // padding strips (visually empty black space beside the video).
  const inSideGutter = !!r && (e.clientX < r.left + 12 || e.clientX > r.right - 12);
  const onSideMargin = e.target === overlay || !e.target.closest('.player-card') || inSideGutter;
  if (onSideMargin && window.innerWidth <= 640) { closeToList(); return; }
  if (!videoWrap.contains(e.target)) hideControls();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !overlay.hidden) goBack(); });

// Custom draggable progress bar: drag previews, release commits.
function trackRatio(e) {
  const r = seekTrack.getBoundingClientRect();
  return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
}
seekTrack.addEventListener('pointerdown', (e) => {
  if (!video.duration) return;
  scrubbing = true;
  seekTrack.setPointerCapture(e.pointerId);
  scrubRatio = trackRatio(e);
  setSeekUI(scrubRatio);
  timeLabel.textContent = `${fmtHMS(scrubRatio * video.duration)} / ${fmtHMS(video.duration)}`;
});
seekTrack.addEventListener('pointermove', (e) => {
  if (!scrubbing || !video.duration) return;
  scrubRatio = trackRatio(e);
  setSeekUI(scrubRatio);
  timeLabel.textContent = `${fmtHMS(scrubRatio * video.duration)} / ${fmtHMS(video.duration)}`;
});
seekTrack.addEventListener('pointerup', () => {
  if (!scrubbing) return;
  scrubbing = false;
  if (video.duration) video.currentTime = scrubRatio * video.duration;
});
seekTrack.addEventListener('keydown', (e) => {
  if (!video.duration) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); seekBy(-10); }
  if (e.key === 'ArrowRight') { e.preventDefault(); seekBy(10); }
});
document.querySelectorAll('.quick-jumps button').forEach((b) => b.addEventListener('click', () => { seekBy(Number(b.dataset.jump)); }));

// Jump input: digits fill H:MM:SS from the right (10146 -> 1:01:46,
// 0 -> 0:00:00). Reformat on EVERY input, including once colons are
// present — formatting only all-digit values let later digits pile up
// after the colon (0:000000). Backspace shifts digits right again.
function formatJumpDigits(raw) {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const sig = digits.replace(/^0+/, '').slice(-6);
  if (!sig) return '0:00:00';
  const p = sig.padStart(6, '0');
  return `${Number(p.slice(0, 2))}:${p.slice(2, 4)}:${p.slice(4, 6)}`;
}
jumpInput.addEventListener('input', (e) => {
  const v = jumpInput.value;
  // Deleting from 0:00:00 clears the box instead of reformatting to itself.
  if (e.inputType && e.inputType.startsWith('delete') && !/[1-9]/.test(v)) {
    jumpInput.value = '';
  } else {
    jumpInput.value = formatJumpDigits(v);
    const end = jumpInput.value.length;
    try { jumpInput.setSelectionRange(end, end); } catch (_) {}
  }
  jumpError.hidden = true;
});
function doJump() {
  const raw = jumpInput.value.trim();
  if (!raw) return;
  const parts = raw.split(/[:：]/).map(Number);
  if (parts.some(isNaN) || parts.length > 3) {
    jumpError.textContent = '時間格式不正確，直接打數字就好，例如 10146 會跳到 1:01:46';
    jumpError.hidden = false; return;
  }
  let sec = 0;
  if (parts.length === 2) sec = parts[0] * 60 + parts[1];
  else if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else sec = parts[0];
  // Minutes/seconds >= 60 (e.g. typing 90 -> 0:00:90) just carry over
  // in the total instead of erroring.
  if (!video.duration) { jumpError.textContent = '影片還沒載入，稍後再試'; jumpError.hidden = false; return; }
  video.currentTime = Math.min(sec, video.duration);
  video.play().catch(() => {});
  jumpInput.value = '';
  jumpError.hidden = true;
}
jumpBtn.addEventListener('click', doJump);
jumpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJump(); });

$('watchedBtn').addEventListener('click', () => {
  if (!current) return;
  if (watchedSet.has(current.code)) { watchedSet.delete(current.code); delete progressMap[current.code]; }
  else watchedSet.add(current.code);
  saveWatched(); saveProgress(); updateWatchedBtn(); renderCounts();
});

// ---------- Tap-to-preview: tap a cover once, it plays in place ----------
// Like MissAV's list: a single tap on a card cover turns the cover itself
// into a muted looping highlight clip, right where the card is — no
// full-screen overlay, no long press. Tap the playing preview again (or
// tap the card body) to open the full player. Tapping ANOTHER card starts
// a preview there too — previews are independent, several can play at
// once. The old long-press flow (500ms hold + full-screen overlay) is
// gone. Previews are STICKY (Jing, 2026-12-14): once a preview is
// playing, tapping anywhere else — empty space, another card, the
// pager, a filter, the search box, scrolling — must NOT stop it. It
// only ends when the previewing card is tapped again (which opens the
// full player, and openVideo closes all previews) or when its stream
// genuinely fails. A preview whose card leaves the list (filter /
// search / section / page change) keeps playing detached, muted, and
// re-attaches the moment its card comes back — same as a page switch.
// No on-card label: a preview just plays, nothing pops up over it.
//
// The clip is SHORT: only PREVIEW_SECONDS of the highlight, looped in
// place (see the timeupdate handler in openPreview). A 2-hour film is
// ~1,800 four-second segments; the old preview looped from 45% to the
// end of the film, so a tap kept downloading the film for as long as
// the card stayed open. Now the player only ever fetches the ~2
// segments inside the 6s window, and nothing past it.
//
// Speed: on pointerdown we prefetch the stream resolution and preload
// hls.js, so the tap's click usually finds the playlist already
// verified; on open we attach the stored stream immediately (optimistic)
// and verify in the background, re-attaching only if it turns out dead.
// The highlight seek does NOT wait for playback: hls.js is told the
// start position up front (startPosition) so the first segments fetched
// are already at ~45%, and native HLS seeks on loadedmetadata — the
// player never wastes time buffering from 0 first. hls.js itself is
// warmed up in the background after page load (see the bottom of this
// file), so a tap never waits on the CDN script either. For previews
// hls.js also starts at the lowest rendition (startLevel 0 — a card
// thumb is ~270px wide, 360p is plenty) and buffers at most the clip
// length, so the first frame only needs one small ~200KB segment
// instead of waiting behind megabytes of higher-rendition buffering.
const PREVIEW_SECONDS = 6; // preview clip length, looped in place
const previews = new Map(); // code -> { card, thumb, thumbHTML, video, hls, attachedUrl }
let previewPrefetch = null, suppressClickUntil = 0;
function previewActive() { return previews.size > 0; }
// Resolve a stream for the preview, exactly like the main player does:
// (1) verify the stored URL is alive (fetch the playlist, it must contain
// #EXTM3U); (2) only if it is missing or dead, re-fetch the detail page
// in the browser and unpack the player script. Returns a URL or null.
async function resolvePreviewStream(v) {
  // Jable: return the stored playlist when its token is still live;
  // an expired token is refreshed from the live published record first
  // (see refreshVideoRecord), then from MissAV (see missavStreamFor).
  // A failed refresh falls back to the stored URL — the preview just
  // won't play, same as before.
  if (isJable(v)) {
    if (v.stream_url && !streamExpired(v)) return v.stream_url;
    if (await refreshVideoRecord(v, section)) return v.stream_url;
    // Mint a fresh token via the CORS proxy, exactly like the
    // per-video 更新串流 button. Without this, tapping a cover on an
    // old page (e.g. after jumping to page 500, where every stored
    // token is long expired) silently did nothing (Jing, 2026-12-14).
    if (await refreshSingleViaProxy(v)) return v.stream_url;
    // The proxy egress is intermittently Cloudflare-403'd by Jable
    // (fails one minute, works the next): one delayed retry.
    await new Promise((r) => setTimeout(r, 2500));
    if (await refreshSingleViaProxy(v)) return v.stream_url;
    const fb = await missavStreamFor(v);
    if (fb) return fb;
    return null; // never hand back a known-dead URL
  }
  if (v.stream_url) {
    try {
      const r = await fetchWithTimeout(v.stream_url, 8000);
      const txt = await r.text();
      if (r.ok && txt.includes('#EXTM3U')) return v.stream_url;
    } catch (e) { /* fall through to live re-fetch */ }
  }
  try {
    const r = await fetchWithTimeout(`https://missav.living/${detailSlug(v)}`, 12000);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const html = await r.text();
    const url = extractStream(html);
    if (url) { v.stream_url = url; return url; }
  } catch (e) { /* no live stream either */ }
  return null;
}
// Lowest-quality-first previews (Jing, 2026-12-13: low quality is fine,
// it is only a rough look — what matters is that it starts fast).
// A master playlist may list several renditions (MissAV surrit:
// 360/480/720/1080). The preview only needs a rough look on a ~270px
// thumb, so play the LOWEST-bandwidth variant: the first frame arrives
// after one small segment instead of waiting behind a 1080p one. The
// same URL also forces low quality on Safari's native HLS, which has
// no quality picker of its own. A single-rendition playlist (Jable:
// one 720p URL, verified 2026-12-13 by decrypting a segment — the
// detail page lists no other rendition) passes through unchanged.
function pickLowestVariant(text, baseUrl) {
  const lines = String(text || '').split('\n');
  let best = null, pendingBw = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const m = line.match(/BANDWIDTH=(\d+)/);
      pendingBw = m ? Number(m[1]) : Infinity;
    } else if (pendingBw != null && line && !line.startsWith('#')) {
      if (best == null || pendingBw < best.bw) best = { bw: pendingBw, uri: line };
      pendingBw = null;
    }
  }
  if (!best) return null;
  try { return new URL(best.uri, baseUrl).href; } catch (e) { return best.uri; }
}
const lowestVariantCache = new Map();
async function lowestVariantUrl(masterUrl) {
  const hit = lowestVariantCache.get(masterUrl);
  if (hit && Date.now() - hit.at < 600000) return hit.url;
  let url = masterUrl;
  try {
    const r = await fetchWithTimeout(masterUrl, 6000);
    const txt = await r.text();
    if (r.ok && txt.includes('#EXTM3U')) {
      const low = pickLowestVariant(txt, masterUrl);
      if (low) url = low;
    }
  } catch (e) { /* keep the master URL */ }
  lowestVariantCache.set(masterUrl, { url, at: Date.now() });
  return url;
}
// Stream resolution is cached per video for 60s and shared: the prefetch
// on pointerdown, the optimistic open, and the error fallback all await
// the SAME promise instead of each fetching the playlist / detail page.
const previewStreamCache = new Map();
function getPreviewStream(v) {
  const hit = previewStreamCache.get(v.code);
  if (hit && Date.now() - hit.at < 60000) return hit.promise;
  const promise = resolvePreviewStream(v);
  previewStreamCache.set(v.code, { promise, at: Date.now() });
  return promise;
}
// Start resolving this video's stream (and preload hls.js) while the
// finger is going down, so playback can start the moment the tap lands
// instead of only then starting to fetch.
function prefetchPreview(code) {
  const v = videos.find((x) => x.code === code);
  if (!v) return;
  if (!window.Hls) ensureHls(); // Safari: native HLS, this is a no-op
  previewPrefetch = { code, promise: getPreviewStream(v) };
}
function makePreviewVideo(v) {
  const el = document.createElement('video');
  el.muted = true;
  // No native loop: the clip loops by seeking back to the highlight
  // start inside the short window (see openPreview). loop=true would
  // loop the whole remainder of the film, not the 6s clip.
  el.loop = false;
  el.playsInline = true;
  el.preload = 'auto';
  el.title = '目前播放影片中...';
  el.className = 'inline-preview';
  // Show the cover immediately so the thumb is never a black frame while
  // the stream buffers; real frames replace the poster once playback starts.
  if (v.cover_url) el.poster = v.cover_url;
  return el;
}
// Starts a preview entry for a card. With shown=true the video is put
// into the thumb at once (a tap); with shown=false it plays detached
// and muted as a warm-up — nothing visible changes — and openPreview()
// claims it later by moving the already-buffering video into the thumb,
// so the frame is there at once. Returns the entry, or null.
async function startPreview(code, shown, cardEl) {
  const v = videos.find((x) => x.code === code);
  if (!v) return null;
  // cardEl: the exact card tapped — the 相似推薦 row reuses previews,
  // and the same code may also exist as a (hidden) grid card.
  const card = cardEl || grid.querySelector(`.card[data-code="${CSS.escape(code)}"]`);
  if (!card) return null;
  if (previews.has(code)) return previews.get(code);
  // The highlight start, known up front from the stored duration — no
  // waiting for metadata to know where 45% is.
  const total = v.duration_sec || 0;
  const highlight = total ? Math.min(total * 0.45, Math.max(0, total - 20)) : 0;
  // Short clip window: [highlight, clipEnd]. For a film shorter than
  // the window the clip is just the remainder (clipEnd never passes
  // the end); a window under 2s is not looped at all.
  const clipEnd = highlight ? Math.min(highlight + PREVIEW_SECONDS, total) : 0;
  const clipLoops = clipEnd - highlight >= 2;
  const thumb = card.querySelector('.thumb');
  const entry = {
    card, thumb, thumbHTML: thumb.innerHTML, warming: !shown,
    video: makePreviewVideo(v), hls: null, attachedUrl: null,
  };
  previews.set(code, entry);
  const previewVideo = entry.video;
  if (shown) {
    thumb.innerHTML = '';
    thumb.appendChild(previewVideo);
    card.classList.add('previewing');
    tapFeedback(card); // the cover wobbles once: the tap is felt at once
    setMediaTitle(true); // the preview is also playback: same media title
  }
  // Why the old preview was black on iPhone (MANX-037's stored stream was
  // verified alive, so it was not a dead stream): the old code waited for
  // 'loadedmetadata' before calling play(), then set currentTime to
  // duration * 0.45 BEFORE play(). On iOS Safari's native HLS the master
  // playlist reports duration as Infinity until playback actually starts,
  // so the seek target became Infinity and the video stalled black
  // forever; Safari also often only starts loading HLS metadata after
  // play() is called, so waiting for metadata before play() can deadlock.
  // Fix: call play() FIRST, then seek to the 45% highlight only once
  // playback has really started, using the stored duration_sec as a
  // fallback when video.duration is still Infinity.
  let seekDone = false, triedRefetch = false;
  const seekToHighlight = () => {
    if (seekDone || !highlight) return;
    seekDone = true;
    previewVideo.currentTime = highlight;
  };
  const startPlayback = () => {
    const p = previewVideo.play();
    if (p && p.catch) p.catch(() => { /* tap the preview again to retry */ });
  };
  // Short-clip loop: as soon as playback reaches the end of the 6s
  // window, seek straight back to the highlight start. The seek stays
  // inside the ~2 already-buffered segments, so it is instant and
  // fetches nothing new; playback never runs past the window, so the
  // player never downloads the rest of the film. The 0.1s lead
  // compensates for timeupdate firing only ~4x/s.
  if (clipLoops) {
    previewVideo.addEventListener('timeupdate', () => {
      if (!previews.has(code)) return;
      if (previewVideo.currentTime >= clipEnd - 0.1) previewVideo.currentTime = highlight;
    });
    // Safety net: if 'ended' fires first (clipEnd == duration), loop
    // the same way instead of stopping on the last frame.
    previewVideo.addEventListener('ended', () => {
      if (!previews.has(code)) return;
      previewVideo.currentTime = highlight;
      startPlayback();
    });
  }
  // Native HLS (Safari): seek as soon as metadata lands, before the
  // first frame — never buffer from 0 and never wait for 'playing'.
  // 'playing' stays as a fallback in case metadata already fired.
  previewVideo.addEventListener('loadedmetadata', () => { seekToHighlight(); }, { once: true });
  previewVideo.addEventListener('playing', () => { seekToHighlight(); }, { once: true });
  // Preview re-applies the media title on every (re)start too: the
  // once-only handler above does not cover resume-after-pause.
  previewVideo.addEventListener('playing', () => { if (previews.has(code)) setMediaTitle(true); });
  // If the video pauses again after the seek (buffering), resume it.
  previewVideo.addEventListener('pause', () => {
    if (previews.has(code) && previewVideo.currentTime > 0) startPlayback();
  });
  // No label on failure either: an unplayable preview just quietly
  // restores its cover, so the card can be tapped again / opened fully.
  const onPreviewError = async () => {
    if (!previews.has(code)) return;
    if (!triedRefetch) {
      triedRefetch = true;
      const url = await getPreviewStream(v); // shared cached promise
      if (!previews.has(code)) return;
      if (url && url !== entry.attachedUrl) { attachPreview(url); return; }
    }
    closePreview(code, false);
  };
  previewVideo.addEventListener('error', onPreviewError, { once: true });
  const attachPreview = async (url) => {
    entry.attachedUrl = url;
    // Lowest quality first: resolve the master playlist to its
    // smallest rendition before attaching (see lowestVariantUrl) —
    // the first frame then comes from one small segment, on Safari's
    // native HLS as well as hls.js.
    const lowUrl = await lowestVariantUrl(url);
    if (!previews.has(code) || entry.attachedUrl !== url) return; // superseded
    if (previewVideo.canPlayType('application/vnd.apple.mpegurl')) {
      previewVideo.src = lowUrl;
      startPlayback(); // play first; the loadedmetadata seek jumps to the highlight
    } else {
      ensureHls().then((ok) => {
        if (!previews.has(code)) return;
        if (ok && window.Hls && Hls.isSupported()) {
          if (entry.hls) { entry.hls.destroy(); entry.hls = null; }
          // startPosition: the FIRST segments fetched are already at the
          // ~45% highlight — nothing is buffered from 0 and discarded.
          // The buffer caps are the short clip itself: at most ~8s
          // forward (the 6s window + one segment) and ~10s back, so a
          // preview fetches ~2 segments total and never the rest of the
          // film; startLevel 0 puts the first frame on the smallest
          // rendition instead of waiting for a high-quality one.
          entry.hls = new Hls(hlsConfig({ maxBufferLength: PREVIEW_SECONDS + 2, maxMaxBufferLength: PREVIEW_SECONDS + 4, backBufferLength: PREVIEW_SECONDS + 4, startLevel: 0, startPosition: highlight > 0 ? highlight : -1 }));
          entry.hls.loadSource(proxiedStreamUrl(lowUrl));
          entry.hls.attachMedia(previewVideo);
          entry.hls.on(Hls.Events.MANIFEST_PARSED, () => {
            // Lock the lowest rendition: auto-level must not climb to
            // 720p/1080p mid-clip — the preview is a rough look only.
            try { entry.hls.nextLevel = 0; } catch (e) { /* older hls.js */ }
            startPlayback();
          });
          entry.hls.on(Hls.Events.ERROR, (_e, data) => { if (data && data.fatal) onPreviewError(); });
        } else {
          closePreview(code, false);
        }
      });
    }
  };
  // Optimistic attach: play the stored stream AT ONCE instead of waiting
  // for verification — the playlist fetch usually finished during the
  // pointerdown prefetch, and a dead stored URL is caught by the error
  // handler / the background check below, which re-attaches a live one.
  if (v.stream_url && !streamExpired(v)) attachPreview(v.stream_url);
  // Expired token: do not attach the dead URL (it errors and the
  // preview silently closes); the poster shows while the background
  // resolution below mints a fresh token and attaches that.
  // Background verification (reuses the prefetched promise when the tap
  // already started it): only re-attach if the stored stream turned out
  // dead AND nothing is playing yet — never interrupt a playing preview.
  const prefetched = (previewPrefetch && previewPrefetch.code === code) ? previewPrefetch.promise : null;
  previewPrefetch = null;
  const url = await (prefetched || getPreviewStream(v));
  if (!previews.has(code)) return; // closed while resolving
  if (!url) {
    if (previewVideo.paused && !previewVideo.currentTime) closePreview(code, false);
    return;
  }
  if (url !== entry.attachedUrl && previewVideo.paused && !previewVideo.currentTime) attachPreview(url);
  return entry;
}
// A tap on a cover plays the preview in place. If the card was already
// warming (its preview was pre-started detached — see warmPreview), the
// tap claims it: the already-buffering video moves into the thumb, so
// the frame is there at once instead of starting to load now.
async function openPreview(code, cardEl) {
  const existing = previews.get(code);
  if (existing) {
    if (!existing.warming) return; // already previewing here
    existing.warming = false;
    // The entry's saved card may be stale (a re-render replaces the
    // grid's cards while the entry was warming detached), so look the
    // LIVE card up again instead of trusting the saved element —
    // otherwise the video lands in a detached thumb and nothing shows.
    const card = cardEl || grid.querySelector(`.card[data-code="${CSS.escape(code)}"]`) || existing.card;
    const thumb = card.querySelector('.thumb');
    if (thumb) { thumb.innerHTML = ''; thumb.appendChild(existing.video); }
    existing.card = card; existing.thumb = thumb;
    card.classList.add('previewing');
    tapFeedback(card); // the cover wobbles once: the tap is felt at once
    setMediaTitle(true);
    return;
  }
  startPreview(code, true, cardEl);
}
// Tap feedback (Jing, 2026-12-14): wobble the tapped cover once so the
// tap is felt before the first preview frame arrives. The class is
// removed when the animation ends; removing it first (with a reflow)
// lets repeat taps re-trigger it. Warm-ups never call this — nothing
// visible changes while warming, so there is nothing to feel.
function tapFeedback(card) {
  const thumb = card && card.querySelector('.thumb');
  if (!thumb) return;
  thumb.classList.remove('tap-shake');
  void thumb.offsetWidth;
  thumb.classList.add('tap-shake');
  thumb.addEventListener('animationend', () => thumb.classList.remove('tap-shake'), { once: true });
}
// Warm-up: start a card's preview detached (muted, nothing visible) so
// a later tap finds it already buffering. Used for the first visible
// cards — the tap then shows a frame at once.
function warmPreview(code) {
  if (previews.has(code)) return null;
  return startPreview(code, false);
}
// Warm the previews of the first visible cards so a tap shows a frame
// instantly instead of waiting on playlist + segment. At most 2 warming
// at once; a warming entry whose card scrolled out of view is closed
// again. Warming never starts while the full player is open.
const MAX_WARM = 2;
let warmTimer = null;
function warmVisiblePreviews() {
  if (!overlay.hidden || document.visibilityState !== 'visible') return;
  // Only scan cards near the viewport. Estimate the first
  // near-viewport index from row height.
  const kids = grid.children;
  let from = 0;
  if (kids.length > 60 && kids[0].offsetHeight) {
    const cols = window.innerWidth >= 1024 ? 4 : window.innerWidth >= 640 ? 3 : 2;
    const rowH = kids[0].offsetHeight + 14;
    const gridTop = grid.getBoundingClientRect().top + window.scrollY;
    from = Math.max(0, Math.floor((window.scrollY - gridTop) / rowH) * cols - cols * 2);
  }
  const visible = [];
  for (let i = from; i < Math.min(kids.length, from + 80); i++) {
    const r = kids[i].getBoundingClientRect();
    if (r.bottom > 0 && r.top < window.innerHeight) visible.push(kids[i]);
    else if (r.top >= window.innerHeight && visible.length) break;
  }
  for (const [code, e] of previews) {
    if (e.warming && !visible.some((c) => c.dataset.code === code)) closePreview(code, false);
  }
  let warming = [...previews.values()].filter((e) => e.warming).length;
  for (const card of visible) {
    if (warming >= MAX_WARM) break;
    if (previews.has(card.dataset.code)) continue;
    // Never warm an expired-token card: resolving it needs a proxied
    // detail fetch, and doing that for every card scrolled past would
    // rate-limit the proxy. A real tap resolves it (see below).
    const cv = videos.find((x) => x.code === card.dataset.code);
    if (cv && isJable(cv) && (!cv.stream_url || streamExpired(cv))) continue;
    if (warmPreview(card.dataset.code)) warming++;
  }
}
function scheduleWarm() {
  clearTimeout(warmTimer);
  // After returning from a video, warm-up waits out warmHoldUntil so
  // its detached preview fetches/decodes never stutter the home list.
  const delay = Math.max(600, warmHoldUntil - Date.now());
  warmTimer = setTimeout(warmVisiblePreviews, delay);
}
window.addEventListener('scroll', scheduleWarm, { passive: true });
function closePreview(code, suppress = true) {
  const entry = previews.get(code);
  if (!entry) return;
  previews.delete(code);
  if (suppress) suppressClickUntil = Date.now() + 400;
  if (entry.video) entry.video.pause();
  if (entry.hls) { entry.hls.destroy(); entry.hls = null; }
  // Restore the cover on the thumb that ACTUALLY holds the video right
  // now. After a page switch the card is a fresh element (the entry's
  // saved thumb is the old, detached one), so restoring the saved thumb
  // would leave the live card showing a paused frame instead of its
  // cover. The video's live parent is the thumb to restore; fall back
  // to the saved thumb only if it is still in the document.
  const liveParent = entry.video && entry.video.parentNode;
  if (liveParent && liveParent.classList && liveParent.classList.contains('thumb')) {
    liveParent.innerHTML = entry.thumbHTML;
  } else if (entry.thumb && entry.thumb.isConnected) {
    entry.thumb.innerHTML = entry.thumbHTML;
  }
  if (entry.card) entry.card.classList.remove('previewing');
  if (!previews.size) setMediaTitle(false);
}
// Close every in-place preview (re-render wipes the cards, opening the
// full player must never leave a sticky preview behind).
function closeAllPreviews(suppress = true) {
  [...previews.keys()].forEach((code) => closePreview(code, suppress));
}
// ---------- Previews survive page switches ----------
// A preview is a live <video> element with its stream attached. Taking
// it out of the document does NOT pause it, so a page switch detaches
// each preview video (playback + buffering continue untouched) and
// re-attaches the SAME element into the card's fresh thumb afterwards:
// no re-fetch, no re-buffer, no restart — the clip just keeps playing.
// A preview whose card is not on the new page stays detached and
// playing (muted), and re-attaches the moment its page comes back.
// A list reset (filter / search / section change, or a late catalog
// shard) goes through renderGrid, which uses the same detach /
// re-attach: previews whose cards survive the new list keep playing,
// and previews whose cards are gone (filtered out, other section)
// keep playing detached too — nothing closes them (Jing, 2026-12-14).
function detachPreviews() {
  previews.forEach((entry) => {
    if (entry.video && entry.video.parentNode) entry.video.parentNode.removeChild(entry.video);
  });
}
function reattachPreviews() {
  previews.forEach((entry, code) => {
    if (entry.warming) return; // still warming detached: not in any thumb yet
    const card = grid.querySelector(`.card[data-code="${CSS.escape(code)}"]`);
    if (!card) return; // card not on this page: keep playing detached
    const thumb = card.querySelector('.thumb');
    if (!thumb || thumb.contains(entry.video)) return;
    thumb.innerHTML = '';
    thumb.appendChild(entry.video);
    entry.card = card; entry.thumb = thumb;
    card.classList.add('previewing');
    // A preview that was still loading (no data yet) when it was
    // detached can come back paused: the pause-resume handler only
    // fires on a pause event while currentTime > 0, which never
    // happened for it. Resume explicitly — muted, so it always plays.
    if (entry.video.paused) {
      const p = entry.video.play();
      if (p && p.catch) p.catch(() => { /* tap the preview again to retry */ });
    }
  });
}
// Prefetch on pointerdown so the stream is usually verified by tap time.
// Hover prefetches too (desktop): by the time the mouse reaches a cover
// and clicks, its stream is normally already resolved.
grid.addEventListener('pointerdown', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  prefetchPreview(card.dataset.code);
});
grid.addEventListener('pointerover', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  prefetchPreview(card.dataset.code);
});
// Tapping empty space used to stop all previews and restore the covers.
// That handler is GONE (Jing, 2026-12-14): a preview must not end
// because the user touched something else — empty space, the pager,
// the search / filter bar, a scroll. There is deliberately no
// document-level pointerdown closer any more: the only ways a preview
// ends are a second tap on its own card (grid click handler below →
// openVideo, which closes all previews), tapping a card body (same),
// or its stream genuinely failing (error handler in startPreview).
// Block the system long-press menu on covers so it never appears.
grid.addEventListener('contextmenu', (e) => { if (e.target.closest('.card')) e.preventDefault(); });


// ---------- Long-press peek (Jing, 2026-12-14) ----------
// Long-press a card: preview the detail screen you'd get by tapping
// into it (player frame / title / meta / tags), release to return to
// the list exactly where you were — no navigation, no history entry,
// list position and filters untouched. Short tap on the cover still
// plays the in-place preview; tap again / tap body still opens the
// full player. The peek overlay is pointer-events:none, so the
// release is always seen and always restores the list.
let peekTimer = null, peekState = null;
function peekHTML(v) {
  const code = displayCode(v);
  const rows = [
    ['發行日期', esc(v.release_date || '—')],
    ['番號', esc(code)],
    ['女優', esc((v.actresses || []).join('、') || '—')],
    ['類型', esc((v.genres || []).filter((g) => g !== '中文字幕' && g !== '英文字幕').join('、') || '—')],
  ];
  const tags = [...new Set([...(v.genres || []), ...jableTagsOf(v)])]
    .filter((t) => t !== '中文字幕' && t !== '英文字幕');
  return `<div class="player-card">
    <div class="player-head"><span class="back-btn">← 返回</span><span class="player-code">${esc(code)}</span><span class="player-dur">${v.duration_sec ? fmtDur(v.duration_sec) : ''}</span></div>
    <div class="video-wrap peek-video">${v.cover_url ? `<img src="${esc(v.cover_url)}" alt="">` : ''}</div>
    <div class="meta"><h2>${esc(titleOf(v))}</h2>
    <dl>${rows.map(([k, val], i) => i === 0
      ? `<dt>${k}</dt><dd class="release-row"><span>${val}</span><span class="release-actions"><span class="btn single-refresh-btn">更新串流</span><span class="save-btn${savedSet.has(v.code) ? ' on' : ''}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4.5L6 21z"/></svg></span></span></dd>`
      : `<dt>${k}</dt><dd>${val}</dd>`).join('')}</dl>
    <div class="chips">${tags.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>
    <div class="comments"><h3>留言</h3></div></div></div>`;
}
function showPeek(code) {
  const v = videos.find((x) => x.code === code);
  const el = $('peekOverlay');
  if (!v || !el) return;
  el.innerHTML = peekHTML(v);
  el.hidden = false;
  if (peekState) peekState.shown = true;
}
function hidePeek() {
  clearTimeout(peekTimer); peekTimer = null;
  const el = $('peekOverlay');
  if (el && !el.hidden) {
    el.hidden = true;
    el.innerHTML = '';
    suppressClickUntil = Date.now() + 500; // release must not become a tap
  }
  peekState = null;
}
grid.addEventListener('pointerdown', (e) => {
  if (!overlay.hidden) return;
  const card = e.target.closest('.card');
  if (!card) return;
  hidePeek();
  peekState = { code: card.dataset.code, x: e.clientX, y: e.clientY, shown: false };
  peekTimer = setTimeout(() => { if (peekState) showPeek(peekState.code); }, 450);
});
window.addEventListener('pointermove', (e) => {
  if (!peekState || peekState.shown) return;
  if (Math.hypot(e.clientX - peekState.x, e.clientY - peekState.y) > 12) hidePeek(); // scrolling, not long-press
}, { passive: true });
window.addEventListener('pointerup', hidePeek);
window.addEventListener('pointercancel', hidePeek);
window.addEventListener('blur', hidePeek);

// ---------- Similar recommendations （相似推薦， Jing, 2026-12-15) ----------
// Detail page, above the comments: ONE horizontal drag-scroll row of
// up to 100 videos similar to the one being watched — Jing likes a
// theme but does not know what else exists. Ranking is title-first:
// shared title keywords (CJK bigrams/trigrams + latin words, weighted
// by rarity across the catalog) dominate, then shared tags/genres,
// same actress, same maker. Self and same-番號 duplicates are
// excluded. Cards behave exactly like home cards: tap cover =
// preview in place, tap again / tap body = open that video,
// long-press = detail peek. Dragging the row scrolls the row only:
// swipeTargetOk() ignores touches starting in .similar-row, so the
// detail page's swipe back/forward never fires from here, and a
// drag suppresses the trailing tap. Below the row, 「全部更新串流」
// refreshes this row's streams (published shards first, then the
// per-video proxy mint for whatever is still expired).
const similarRow = $('similarRow'), similarRefreshBtn = $('similarRefreshBtn'), similarNote = $('similarNote');
const similarPrevBtn = $('similarPrevBtn'), similarNextBtn = $('similarNextBtn');
function syncSimilarArrows() {
  if (!similarRow) return;
  const max = Math.max(0, similarRow.scrollWidth - similarRow.clientWidth);
  if (similarPrevBtn) similarPrevBtn.disabled = similarRow.scrollLeft <= 2;
  if (similarNextBtn) similarNextBtn.disabled = similarRow.scrollLeft >= max - 2;
}
let similarList = [], similarFor = null, similarRefreshing = false;
const similarIndexCache = {}; // section -> { df: Map, grams: Map<code,Set>, size }
const SIMILAR_STOP = new Set(['中文字幕', '英文字幕', '中文', '字幕', '影片', '的', '了', '和', '與', '在', '是', '我', '你', '他', '她', '們', '這', '那', '有', '被', '讓', '把', '到', '上', '下', '中', '裡', '後', '前', '時', '日', '年', '月', '大', '小', '超', '最', '更', '很', '都', '也', '就', '要', '會', '能', '可', '以', '為', '之', '及', '或', '而', '但', '卻', '還', '又', '再', '已經', '一個', '自己', '什麼', '怎麼', '這樣', '那樣', '真的', '完全', '非常', '特別']);
function titleGrams(v) {
  const grams = new Set();
  const text = `${v.title_zh || ''} ${v.title_jp || ''}`.toLowerCase().normalize('NFKC');
  for (const run of text.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff]+/g) || []) {
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= run.length; i++) {
        const g = run.slice(i, i + n);
        if (!SIMILAR_STOP.has(g)) grams.add(g);
      }
    }
  }
  for (const w of text.match(/[a-z][a-z0-9]{2,}/g) || []) {
    if (!SIMILAR_STOP.has(w)) grams.add(w);
  }
  return grams;
}
function similarIndex() {
  const cat = catalogs[section] || [];
  const hit = similarIndexCache[section];
  if (hit && hit.size === cat.length) return hit;
  const df = new Map(), grams = new Map();
  for (const v of cat) {
    const g = titleGrams(v);
    grams.set(v.code, g);
    for (const x of g) df.set(x, (df.get(x) || 0) + 1);
  }
  const idx = { df, grams, size: cat.length };
  similarIndexCache[section] = idx;
  return idx;
}
function similarVideos(v, limit = 100) {
  const cat = catalogs[section] || [];
  if (!cat.length) return [];
  const { df, grams } = similarIndex();
  const mine = grams.get(v.code) || titleGrams(v);
  const myTags = new Set([...jableTagsOf(v), ...(v.genres || [])].filter((t) => t !== '中文字幕' && t !== '英文字幕'));
  const myActresses = new Set(v.actresses || []);
  const selfBase = displayCode(v).toUpperCase();
  const seen = new Set([selfBase]);
  const scored = [];
  for (const c of cat) {
    if (c.code === v.code) continue;
    const base = displayCode(c).toUpperCase();
    if (seen.has(base)) continue;
    let score = 0;
    const cg = grams.get(c.code);
    if (cg && mine.size) {
      let shared = 0;
      for (const g of mine) {
        if (!cg.has(g)) continue;
        // Rarity weight: a keyword in 20 titles says far more about
        // theme than one in 5,000. Trigrams count extra.
        shared += Math.log(1 + cat.length / (df.get(g) || 1)) * (g.length >= 3 ? 1.6 : 1);
      }
      score += shared / Math.sqrt(mine.size); // normalise long titles
    }
    let tagHits = 0;
    for (const t of [...jableTagsOf(c), ...(c.genres || [])]) {
      if (myTags.has(t)) tagHits++;
    }
    score += Math.min(tagHits, 8) * 1.5;
    if ((c.actresses || []).some((a) => myActresses.has(a))) score += 6;
    if (v.maker && c.maker === v.maker) score += 2;
    if (score > 0) scored.push({ c, score });
  }
  scored.sort((a, b) => b.score - a.score || bySeq(a.c, b.c));
  const out = [];
  for (const { c } of scored) {
    const base = displayCode(c).toUpperCase();
    if (seen.has(base)) continue;
    seen.add(base);
    out.push(c);
    if (out.length >= limit) break;
  }
  // Always offer a full row when the catalog has enough videos:
  // fill any remainder with the newest others (still no self/dupes).
  if (out.length < limit) {
    for (const c of [...cat].sort(bySeq)) {
      const base = displayCode(c).toUpperCase();
      if (seen.has(base)) continue;
      seen.add(base);
      out.push(c);
      if (out.length >= limit) break;
    }
  }
  return out;
}
// Pre-build the title-keyword index in idle time after the catalog
// loads, so the first detail open does not pay for scanning 21k titles.
function scheduleSimilarIndex() {
  const build = () => { try { similarIndex(); } catch (e) { /* built on demand instead */ } };
  if ('requestIdleCallback' in window) requestIdleCallback(build, { timeout: 5000 });
  else setTimeout(build, 2000);
}
let similarRenderSeq = 0;
function renderSimilar(v) {
  if (!similarRow) return;
  similarFor = v.code;
  similarList = similarVideos(v, 100);
  // Chunked render: 100 cards + cover decodes in one go competed
  // with the video start and, on return, with the home list paint
  // (return stutter, 2026-12-15). First screenful now, the rest in
  // idle chunks; a newer open/return cancels the remainder.
  const seq = ++similarRenderSeq;
  const list = similarList;
  similarRow.innerHTML = list.slice(0, 12).map(cardHTML).join('');
  similarRow.scrollLeft = 0;
  let at = 12;
  const chunk = () => {
    if (seq !== similarRenderSeq || similarFor !== v.code || overlay.hidden) return;
    similarRow.insertAdjacentHTML('beforeend', list.slice(at, at + 22).map(cardHTML).join(''));
    at += 22;
    syncSimilarArrows();
    if (at < list.length) scheduleChunk();
  };
  const scheduleChunk = () => {
    if ('requestIdleCallback' in window) requestIdleCallback(chunk, { timeout: 900 });
    else setTimeout(chunk, 120);
  };
  if (at < list.length) scheduleChunk();
  syncSimilarArrows();
  if (similarNote) similarNote.textContent = similarList.length ? `共 ${similarList.length} 部相似影片，左右滑一次換一整排。` : '';
  if (similarRefreshBtn) { similarRefreshBtn.disabled = !similarList.length || similarRefreshing; similarRefreshBtn.textContent = '全部更新串流'; }
}
// 「全部更新串流」 for this row only: first pick up fresh tokens the
// sync already published (one fetch per shard this row touches),
// then mint fresh tokens via the proxy for whatever is still
// expired, 3 at a time, with honest progress. Live streams are
// left alone.
async function refreshSimilarStreams() {
  if (similarRefreshing || !similarList.length) return;
  similarRefreshing = true;
  const forCode = similarFor;
  const list = similarList.slice();
  const btn = similarRefreshBtn, note = similarNote;
  if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
  const say = (msg) => { if (note && similarFor === forCode) note.textContent = msg; };
  let renewed = 0, done = 0;
  const live = (x) => x.stream_url && !streamExpired(x);
  try {
    const dead = list.filter((x) => !live(x));
    if (!dead.length) { say(`這排 ${list.length} 部串流都是新的，不用更新。`); return; }
    say(`正在更新這排串流… 已處理 0／${dead.length} 部（共 ${list.length} 部）`);
    // Phase 1: published shards, grouped so each shard fetches once.
    try {
      const man = await fetchJsonWithRetry((section === 'en' ? 'data/en-manifest.json' : 'data/manifest.json') + '?t=' + Date.now());
      const parts = man && Array.isArray(man.parts) ? man.parts : null;
      if (parts) {
        const cat = catalogs[section] || [];
        const byPart = new Map();
        for (const x of dead) {
          const pi = Math.floor(cat.indexOf(x) / PART_SIZE);
          if (pi >= 0 && parts[pi]) {
            if (!byPart.has(pi)) byPart.set(pi, []);
            byPart.get(pi).push(x);
          }
        }
        for (const [pi, targets] of byPart) {
          let chunk = null;
          try { chunk = await fetchJsonWithRetry(parts[pi] + '?t=' + Date.now()); } catch (e) { /* proxy phase below */ }
          if (Array.isArray(chunk)) {
            const freshByCode = new Map(chunk.map((x) => [x.code, x]));
            for (const x of targets) {
              const fresh = freshByCode.get(x.code);
              if (fresh && fresh.stream_url && fresh.stream_url !== x.stream_url
                && !(fresh.stream_expires_at && fresh.stream_expires_at * 1000 < Date.now() + 60 * 1000)) {
                x.stream_url = fresh.stream_url;
                x.stream_expires_at = fresh.stream_expires_at;
                previewStreamCache.delete(x.code);
                renewed++;
              }
            }
          }
          done = dead.filter(live).length;
          say(`正在更新這排串流… 已處理 ${done}／${dead.length} 部 · 已更新 ${renewed} 部`);
        }
      }
    } catch (e) { /* proxy phase below still runs */ }
    // Phase 2: proxy-mint whatever is still expired.
    const queue = dead.filter((x) => !live(x));
    const worker = async () => {
      while (queue.length) {
        const x = queue.shift();
        if (await refreshSingleViaProxy(x)) { previewStreamCache.delete(x.code); renewed++; }
        done = dead.filter(live).length;
        say(`正在更新這排串流… 已處理 ${done}／${dead.length} 部 · 已更新 ${renewed} 部`);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    const stillDead = list.filter((x) => !live(x)).length;
    say(stillDead
      ? `更新完成：已更新 ${renewed} 部，仍有 ${stillDead} 部串流失效（點開該部會再自動更新）。`
      : `更新完成：這排 ${list.length} 部串流都可用（更新了 ${renewed} 部）。`);
  } finally {
    similarRefreshing = false;
    if (btn && similarFor === forCode) { btn.disabled = false; btn.textContent = '全部更新串流'; }
  }
}
if (similarRefreshBtn) similarRefreshBtn.addEventListener('click', (e) => { e.stopPropagation(); refreshSimilarStreams(); });
// Row wiring: same tap/long-press behaviour as home cards, plus
// drag-to-scroll that suppresses the trailing tap and never reaches
// the overlay swipe handler (see swipeTargetOk).
let similarDrag = null;
if (similarRow) {
  // One swipe replaces the whole screen (Jing, 2026-12-15): a
  // deliberate left/right swipe pages by exactly one visible width
  // and snaps to that page boundary, instead of scrolling one card.
  // Page step = one screen of WHOLE cards: cards are sized so an
  // integer number fits the row (see --similar-per in style.css),
  // so stepping by per*(card+gap) lands exactly on a card boundary
  // and no card is cut off at either edge (Jing, 2026-12-15).
  const similarStep = () => {
    const card = similarRow.querySelector('.card');
    if (!card) return similarRow.clientWidth;
    const gap = parseFloat(getComputedStyle(similarRow).columnGap) || 12;
    const unit = card.getBoundingClientRect().width + gap;
    const per = Math.max(1, Math.round((similarRow.clientWidth + gap) / unit));
    return per * unit;
  };
  const similarPageTo = (page) => {
    const step = similarStep();
    const max = Math.max(0, similarRow.scrollWidth - similarRow.clientWidth);
    const target = Math.min(max, Math.max(0, page * step));
    similarRow.scrollTo({ left: target, behavior: 'smooth' });
  };
  // Round arrows: tap = one whole screen, same as one swipe.
  const arrowPage = (dir) => (e) => {
    e.stopPropagation();
    similarPageTo(Math.round(similarRow.scrollLeft / similarStep()) + dir);
  };
  if (similarPrevBtn) similarPrevBtn.addEventListener('click', arrowPage(-1));
  if (similarNextBtn) similarNextBtn.addEventListener('click', arrowPage(1));
  similarRow.addEventListener('scroll', syncSimilarArrows, { passive: true });
  similarRow.addEventListener('pointerdown', (e) => {
    const card = e.target.closest('.card');
    similarDrag = { x: e.clientX, y: e.clientY, sl: similarRow.scrollLeft, moved: false, id: e.pointerId, t: performance.now(), lx: e.clientX, lt: performance.now() };
    if (!card) return;
    prefetchPreview(card.dataset.code);
    hidePeek();
    peekState = { code: card.dataset.code, x: e.clientX, y: e.clientY, shown: false };
    peekTimer = setTimeout(() => { if (peekState) showPeek(peekState.code); }, 450);
  });
  similarRow.addEventListener('pointermove', (e) => {
    if (!similarDrag || e.pointerId !== similarDrag.id) return;
    const dx = e.clientX - similarDrag.x;
    if (Math.abs(dx) > 8) {
      similarDrag.moved = true;
      hidePeek(); // dragging, not long-press
      // Follow the finger, capped at one screen so release settles
      // on the adjacent page. touch-action: pan-y keeps vertical
      // page scroll native; horizontal is ours (no back/forward).
      const step = similarStep();
      similarRow.scrollLeft = similarDrag.sl - Math.max(-step, Math.min(step, dx));
    }
    similarDrag.lx = e.clientX; similarDrag.lt = performance.now();
  }, { passive: true });
  const endSimilarDrag = (e) => {
    if (!similarDrag) return;
    const d = similarDrag;
    similarDrag = null;
    if (!d.moved) return;
    suppressClickUntil = Date.now() + 400;
    const startPage = Math.round(d.sl / similarStep());
    if (!e || e.type === 'pointercancel') { similarPageTo(startPage); return; }
    const dx = e.clientX - d.x;
    const dt = Math.max(1, performance.now() - d.lt);
    const vx = (e.clientX - d.lx) / dt; // px/ms at release
    let dir = 0;
    if (dx <= -40 || vx <= -0.3) dir = 1;       // swipe left → next screen
    else if (dx >= 40 || vx >= 0.3) dir = -1;   // swipe right → previous screen
    similarPageTo(startPage + dir);
  };
  similarRow.addEventListener('pointerup', endSimilarDrag);
  similarRow.addEventListener('pointercancel', endSimilarDrag);
  // Trackpad / shift-wheel: one gesture, one screen (throttled).
  let similarWheelAt = 0;
  similarRow.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    e.preventDefault();
    const now = Date.now();
    if (now - similarWheelAt < 450) return;
    similarWheelAt = now;
    similarPageTo(Math.round(similarRow.scrollLeft / similarStep()) + (e.deltaX > 0 ? 1 : -1));
  }, { passive: false });
  similarRow.addEventListener('contextmenu', (e) => { if (e.target.closest('.card')) e.preventDefault(); });
  similarRow.addEventListener('click', (e) => {
    e.stopPropagation(); // never let a recommendation tap reach the overlay's tap-outside-to-close
    if (Date.now() < suppressClickUntil) return; // drag / long-press release
    const card = e.target.closest('.card');
    if (!card) return;
    const code = card.dataset.code;
    const pe = previews.get(code);
    if (pe && !pe.warming) { openVideo(code); return; }
    if (e.target.closest('.thumb')) { openPreview(code, card); return; }
    openVideo(code);
  });
}

// ---------- Grid wiring ----------
// First tap on a cover plays the preview in place; a second tap on the
// previewing card (or a tap on its body) opens the full player.
grid.addEventListener('click', (e) => {
  if (Date.now() < suppressClickUntil) return; // just closed a preview / swiped: ignore the trailing tap
  const card = e.target.closest('.card');
  if (!card) return;
  const code = card.dataset.code;
  const pe = previews.get(code);
  if (pe && !pe.warming) { openVideo(code); return; } // second tap on a previewing card → full player
  if (e.target.closest('.thumb')) { openPreview(code); return; } // first tap on the cover → preview in place (claims a warming entry)
  openVideo(code); // tap on the card body → full player
});
// Search clear (×): show only when there is text; tap clears the box and restores the full list.
function syncClearSearchBtn() { clearSearchBtn.hidden = !searchInput.value; }
searchInput.addEventListener('input', () => { filters.q = searchInput.value; syncClearSearchBtn(); applyFilters(); });
clearSearchBtn.addEventListener('click', () => {
  searchInput.value = ''; filters.q = ''; syncClearSearchBtn(); applyFilters(); searchInput.focus();
});
filterBtn.addEventListener('click', () => { filterPanel.hidden = !filterPanel.hidden; filterFooter.hidden = filterPanel.hidden; renderActiveFilters(); renderPanelSelected(); });
$('collapseFilterBtn').addEventListener('click', () => { filterPanel.hidden = true; filterFooter.hidden = true; renderActiveFilters(); renderPanelSelected(); });
// Dismiss the top selected-filters pop-up (it comes back on the next
// filter change, when renderActiveFilters runs with new selections).
$('selectedPopClose').addEventListener('click', () => { selectedPopClosed = true; $('activeFilters').hidden = true; });
document.querySelectorAll('#watchedSeg .seg-btn').forEach((b) => b.addEventListener('click', () => { filters.watched = b.dataset.v; syncPanel(); applyFilters(); }));
document.querySelectorAll('#savedSeg .seg-btn').forEach((b) => b.addEventListener('click', () => { filters.saved = b.dataset.v; syncPanel(); applyFilters(); }));
document.querySelectorAll('#durSeg .seg-btn').forEach((b) => b.addEventListener('click', () => { filters.dur = b.dataset.v; syncPanel(); applyFilters(); }));
sortSelect.addEventListener('change', () => { filters.sort = sortSelect.value; applyFilters(); });
$('clearFiltersBtn').addEventListener('click', () => {
  filters.jtags = new Set(); filters.actress = '';
  filters.watched = 'all'; filters.saved = 'all'; filters.dur = 'all'; filters.sort = 'updated'; filters.q = ''; searchInput.value = ''; syncClearSearchBtn();
  syncPanel(); applyFilters();
});

// ---------- Bulk stream refresh （更新串流） ----------
// What this can and cannot do — read before "fixing" it:
// The browser cannot mint a fresh Jable token (no CORS to jable.tv, no
// working public proxy — see refreshVideoRecord). This button
// re-downloads the PUBLISHED catalog parts and picks up whatever fresh
// tokens the GitHub sync has already published since the page loaded.
// It can only renew videos the sync has already refreshed — typically
// the newest videos; older ones stay expired until their turn in the
// sync cycle (hourly runs, newest first). It covers BOTH sections
// （中文區 + 無碼區） in one run — the button lives in the header, so it
// is there whichever section is open. NOTE 2026-12-14: the 無碼區 half
// only works if the published en-* parts are actually refreshed: the
// hourly workflow must run sync-jable-uncensored.mjs AND commit
// data/en-* (see .github/workflows/jable-sync.yml) — otherwise the
// en manifest never changes and this skips 無碼區 as "unchanged".
// never simulated: checked / renewed / still-expired. One part at a
// time (100 videos each) with a short pause so the page stays
// responsive, stoppable mid-run; a stopped or finished run reports
// exactly how far it got. If a section's published manifest has not
// changed since the page loaded, that section is skipped outright
// (nothing new to pick up) instead of re-downloading ~19MB for nothing.
let bulkRunning = false, bulkStop = false;
function bulkSetProgress(checked, total, renewed, stillDead, sectionName) {
  bulkText.textContent = `正在更新串流${sectionName ? `（${sectionName}）` : ''}… 已檢查 ${checked}／共 ${total} 部 · 已更新 ${renewed} 部 · 仍失效 ${stillDead} 部`;
  bulkFill.style.width = total ? `${Math.round((checked / total) * 100)}%` : '0%';
}
async function runBulkRefresh() {
  if (bulkRunning) return;
  bulkRunning = true; bulkStop = false;
  bulkRefreshBtn.disabled = true; bulkRefreshBtn.textContent = '更新中…';
  bulkPanel.hidden = false; bulkStopBtn.hidden = false; bulkStopBtn.textContent = '停止';
  bulkNote.textContent = '中文區＋無碼區一起更新：先取最新發布的片單，再直接為目前畫面和最新的影片抓新串流。';
  const keys = ['zh', 'en'];
  const sectionName = { zh: '中文區', en: '無碼區' };
  const total = catalogs.zh.length + catalogs.en.length;
  let checked = 0, renewed = 0, stillDead = 0, failedParts = 0, skippedSections = 0;
  const skippedNames = [];
  bulkSetProgress(0, total, renewed, stillDead);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const key of keys) {
    if (bulkStop) break;
    const cat = catalogs[key] || [];
    if (!cat.length) continue;
    // Skip the section outright if the published manifest is unchanged
    // since this page loaded — re-downloading it could renew nothing.
    let man = null;
    try {
      man = await fetchJsonWithRetry((key === 'en' ? 'data/en-manifest.json' : 'data/manifest.json') + '?t=' + Date.now());
    } catch (e) { /* fall through: try the parts anyway */ }
    // Even when the published manifest is unchanged (GitHub schedule
    // has never fired - verified 2026-12-14, 0 schedule runs), do not
    // skip: the proxy phase below still mints fresh tokens for the
    // videos on screen. Skipping made this button renew 0 forever.
    const parts = (man && Array.isArray(man.parts)) ? man.parts : null;
    if (!parts) { failedParts++; checked += cat.length; bulkSetProgress(checked, total, renewed, stillDead, sectionName[key]); continue; }
    const byCode = new Map(cat.map((v) => [v.code, v]));
    for (let pi = 0; pi < parts.length; pi++) {
      if (bulkStop) break;
      let chunk = null;
      try { chunk = await fetchJsonWithRetry(parts[pi] + '?t=' + Date.now()); } catch (e) { failedParts++; }
      if (Array.isArray(chunk)) {
        for (const fresh of chunk) {
          checked++;
          const v = byCode.get(fresh.code);
          if (!v) continue;
          if (v.stream_url && !streamExpired(v)) continue; // live already
          if (fresh.stream_url && fresh.stream_url !== v.stream_url
            && !(fresh.stream_expires_at && fresh.stream_expires_at * 1000 < Date.now() + 60 * 1000)) {
            v.stream_url = fresh.stream_url;
            v.stream_expires_at = fresh.stream_expires_at;
            renewed++;
          } else if (!v.stream_url || streamExpired(v)) {
            stillDead++;
          }
        }
      } else {
        // A failed part: count its videos as checked so the total stays honest.
        checked += Math.max(0, Math.min(PART_SIZE, cat.length - pi * PART_SIZE));
      }
      bulkSetProgress(checked, total, renewed, stillDead, sectionName[key]);
      await sleep(30);
    }
    if (man && man.updated) manifestUpdatedBy[key] = man.updated;
  }
  // Proxy phase: mint fresh tokens directly for the videos Jing can
  // see (loaded window) plus the newest of each section, so this
  // button works even when no sync has published anything new.
  if (!bulkStop) {
    const targets = [];
    const seenCodes = new Set();
    const addTargets = (list) => {
      for (const v of list) {
        if (!v || seenCodes.has(v.code)) continue;
        if (v.stream_url && !streamExpired(v)) continue;
        seenCodes.add(v.code); targets.push(v);
      }
    };
    addTargets(filtered.slice(winStart, Math.min(shown, winStart + 24)));
    addTargets((catalogs.zh || []).slice(0, 24));
    addTargets((catalogs.en || []).slice(0, 24));
    let done = 0;
    const queue = targets.slice();
    const worker = async () => {
      while (queue.length && !bulkStop) {
        const v = queue.shift();
        const wasDead = !v.stream_url || streamExpired(v);
        if (await refreshSingleViaProxy(v)) { if (wasDead && stillDead > 0) stillDead--; renewed++; }
        done++;
        bulkText.textContent = `正在更新串流（目前畫面＋最新）… 已處理 ${done}／${targets.length} 部 · 已更新 ${renewed} 部`;
        bulkFill.style.width = targets.length ? `${Math.round((done / targets.length) * 100)}%` : '100%';
      }
    };
    await Promise.all([worker(), worker()]);
  }
  bulkRunning = false;
  bulkRefreshBtn.disabled = false; bulkRefreshBtn.textContent = '更新串流';
  bulkStopBtn.textContent = '收起';
  bulkFill.style.width = total ? `${Math.round((checked / total) * 100)}%` : '0%';
  const stopped = bulkStop ? '已停止。' : '更新完成。';
  const skipped = skippedSections ? `${skippedNames.join('、')}片單自打開後沒有更新，已跳過。` : '';
  const failed = failedParts ? ` ${failedParts} 個分片讀取失敗。` : '';
  bulkText.textContent = `${stopped}已檢查 ${checked}／共 ${total} 部（中文區＋無碼區）。`;
  bulkNote.textContent = `共更新 ${renewed} 部串流；目前畫面和最新的影片已直接抓新串流。點開其他影片時也會自動更新這部的串流。${failed}`;
}
bulkRefreshBtn.addEventListener('click', runBulkRefresh);
bulkStopBtn.addEventListener('click', () => {
  if (bulkRunning) { bulkStop = true; bulkStopBtn.textContent = '停止中…'; }
  else bulkPanel.hidden = true;
});
moreBtn.addEventListener('click', () => {
  // Fallback only — scrolling near the bottom auto-expands. One page.
  if (grid.children.length !== shown - winStart) gotoPage(loadedEndPage() + 1);
  else { renderGrid(false); reattachPreviews(); }
});

// ---------- Catalog loading: progressive, fault-tolerant ----------
// Old behaviour: fetch ALL 37 parts with one Promise.all and render only
// at the very end — one slow/failed part (or a slow CDN script) left the
// page blank with no message. Now each part renders as soon as it arrives,
// a failed part is retried once then skipped (never blanks the whole list),
// and the grid always shows a loading state instead of silent emptiness.
async function fetchJsonWithRetry(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((res) => setTimeout(res, 800));
    }
  }
}
const byNew = bySeq; // catalog order = Jable 最近更新 order
async function loadCatalog() {
  // Load BOTH sections (each into its own catalog, never mixed). Each
  // part renders as soon as it arrives; a failed part is retried once
  // then skipped, never blanking the whole list.
  let facetsBuiltFor = null;
  const renderIfActive = (key, done, totalParts) => {
    if (key !== section) return;
    videos = catalogs[key];
    manifestUpdated = manifestUpdatedBy[key];
    if (videos.length) {
      if (facetsBuiltFor !== key) { buildFacets(); facetsBuiltFor = key; }
      applyFilters();
    } else {
      countLine.textContent = `片單載入中… ${done}/${totalParts}`;
    }
  };
  const loadOne = async (manifestPath, key) => {
    try {
      const man = await fetchJsonWithRetry(manifestPath);
      manifestUpdatedBy[key] = man.updated || null;
      const totalParts = man.parts.length;
      let done = 0;
      await Promise.all(man.parts.map((p) => fetchJsonWithRetry(p)
        .then((chunk) => {
          catalogs[key].push(...(Array.isArray(chunk) ? chunk : []));
          catalogs[key].sort(byNew);
        })
        .catch(() => { /* one bad part must not blank the whole list */ })
        .finally(() => { done++; renderIfActive(key, done, totalParts); })));
    } catch (e) { /* e.g. the 無碼區 manifest is not deployed yet */ }
  };
  try {
    await Promise.all([loadOne('data/manifest.json', 'zh'), loadOne('data/en-manifest.json', 'en')]);
    videos = catalogs[section];
    manifestUpdated = manifestUpdatedBy[section];
    if (!videos.length) throw new Error('empty catalog');
    buildFacets();
    applyFilters();
    scheduleSimilarIndex();
  } catch (e) {
    grid.innerHTML = '<p class="empty">片單載入失敗，請重新整理頁面再試一次。</p>';
    countLine.textContent = '';
  }
}

// ---------- Section switch: 中文區 / 無碼區 ----------
// Everything follows the section: list, search, filters, sort, paging,
// Load More, player, tap-to-preview and watched/progress records.
// Filters reset on switch (each section starts unfiltered); the two
// catalogs are never merged.
function switchSection(next) {
  if (next === section || (next !== 'zh' && next !== 'en')) return;
  section = next;
  try { localStorage.setItem(LS_SECTION, section); } catch (e) { /* ignore */ }
  watchedSet = watchedStore[section];
  progressMap = progressStore[section];
  savedSet = savedStore[section];
  videos = catalogs[section] || [];
  manifestUpdated = manifestUpdatedBy[section];
  filters.jtags = new Set(); filters.actress = '';
  filters.watched = 'all'; filters.saved = 'all'; filters.dur = 'all'; filters.sort = 'updated'; filters.q = ''; searchInput.value = ''; syncClearSearchBtn();
  document.querySelectorAll('#sectionSeg .seg-btn').forEach((b) => {
    const on = b.dataset.section === section;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.title = siteTitle();
  buildFacets();
  syncPanel();
  applyFilters();
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('#sectionSeg .seg-btn').forEach((b) => b.addEventListener('click', () => switchSection(b.dataset.section)));
// The saved section may be 無碼區: reflect it in the toggle on load
// (default is Chinese, so nothing changes for a first visit).
document.querySelectorAll('#sectionSeg .seg-btn').forEach((b) => {
  const on = b.dataset.section === section;
  b.classList.toggle('on', on);
  b.setAttribute('aria-selected', on ? 'true' : 'false');
});
document.title = siteTitle();
loadCatalog();
// Warm up hls.js in the background once the page is up, so a tap-to-
// preview on a non-Safari browser never waits for the CDN script first.
// Safari plays HLS natively and skips this entirely.
if (!document.createElement('video').canPlayType('application/vnd.apple.mpegurl')) {
  const warmHls = () => ensureHls();
  if ('requestIdleCallback' in window) requestIdleCallback(warmHls, { timeout: 3000 });
  else setTimeout(warmHls, 1500);
}
