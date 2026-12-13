// AAVV standalone — Chinese-subtitle video library.
// Data: data/videos.json (newest first). Watched state + resume positions
// live in localStorage only. Playback: HLS via hls.js (native on Safari).
'use strict';

const VIDEOS_URL = 'data/manifest.json'; // kept for reference; the loader below fetches the manifest then all parts.
const LS_WATCHED = 'aavv-watched-v1';
const LS_PROGRESS = 'aavv-progress-v1';
const PAGE_SIZE = 60;

let videos = [];
let filtered = [];
let shown = 0;
let current = null;
let hls = null;
let hideTimer = null;
let scrubbing = false;
let lastSavedProgress = 0;

const $ = (id) => document.getElementById(id);
const grid = $('grid'), searchInput = $('searchInput'), genreChips = $('genreChips'),
  makerSelect = $('makerSelect'), actressSelect = $('actressSelect'),
  watchedSelect = $('watchedSelect'), sortSelect = $('sortSelect'),
  activeFilters = $('activeFilters'), countLabel = $('countLabel'),
  emptyState = $('emptyState'), moreBtn = $('moreBtn');
const overlay = $('playerOverlay'), video = $('video'), videoWrap = $('videoWrap'),
  seekBar = $('seekBar'), timeLabel = $('timeLabel'), jumpInput = $('jumpInput'),
  jumpBtn = $('jumpBtn'), jumpHint = $('jumpHint'), seekFlash = $('seekFlash'),
  playBtn = $('playBtn'), playIcon = $('playIcon'), pauseIcon = $('pauseIcon'),
  centerControls = $('centerControls'), noStream = $('noStream');

const watchedSet = new Set(JSON.parse(localStorage.getItem(LS_WATCHED) || '[]'));
const progressMap = JSON.parse(localStorage.getItem(LS_PROGRESS) || '{}');
const saveWatched = () => localStorage.setItem(LS_WATCHED, JSON.stringify([...watchedSet]));
const saveProgress = () => localStorage.setItem(LS_PROGRESS, JSON.stringify(progressMap));

const filters = { q: '', genres: new Set(), maker: '', actress: '', director: '', label: '', watched: 'all', sort: 'new' };

function fmtHMS(sec) {
  if (sec == null || isNaN(sec)) return '0:00:00';
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function fmtDur(sec) { return sec == null ? '' : fmtHMS(sec); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function titleOf(v) { return v.title_zh || v.title_jp || v.code; }

function applyFilters() {
  const q = filters.q.trim().toLowerCase();
  filtered = videos.filter((v) => {
    if (q) {
      const hay = [v.code, v.title_zh, v.title_jp, ...(v.actresses || [])].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filters.genres.size && ![...(filters.genres)].every((g) => (v.genres || []).includes(g))) return false;
    if (filters.maker && v.maker !== filters.maker) return false;
    if (filters.actress && !(v.actresses || []).includes(filters.actress)) return false;
    if (filters.director && v.director !== filters.director) return false;
    if (filters.label && v.label !== filters.label) return false;
    if (filters.watched === 'watched' && !watchedSet.has(v.code)) return false;
    if (filters.watched === 'unwatched' && watchedSet.has(v.code)) return false;
    return true;
  });
  if (filters.sort === 'old') filtered.sort((a, b) => (a.release_date || '9999').localeCompare(b.release_date || '9999'));
  else if (filters.sort === 'long') filtered.sort((a, b) => (b.duration_sec || 0) - (a.duration_sec || 0));
  else if (filters.sort === 'short') filtered.sort((a, b) => (a.duration_sec || 0) - (b.duration_sec || 0));
  else filtered.sort((a, b) => (b.release_date || '').localeCompare(a.release_date || ''));
  shown = 0;
  renderActiveFilters();
  renderGrid(true);
}

function cardHTML(v) {
  const watched = watchedSet.has(v.code);
  const cover = v.cover_url
    ? `<img loading="lazy" src="${esc(v.cover_url)}" alt="${esc(v.code)}" onerror="this.parentElement.innerHTML='<div class=&quot;nocover&quot;>${esc(v.code)}</div>'">`
    : `<div class="nocover">${esc(v.code)}</div>`;
  const sub = [ (v.actresses || []).join('、'), v.maker, v.release_date ].filter(Boolean).join(' · ');
  return `<button class="card" data-code="${esc(v.code)}" type="button">
    <div class="thumb">${cover}
      ${watched ? '<span class="watched-badge">已看</span>' : ''}
      ${v.duration_sec ? `<span class="dur">${fmtDur(v.duration_sec)}</span>` : ''}
    </div>
    <div class="card-body">
      <div class="code">${esc(v.code)}</div>
      <div class="title">${esc(titleOf(v))}</div>
      <div class="sub">${esc(sub)}</div>
    </div>
  </button>`;
}

function renderGrid(reset) {
  if (reset) grid.innerHTML = '';
  const slice = filtered.slice(shown, shown + PAGE_SIZE);
  grid.insertAdjacentHTML('beforeend', slice.map(cardHTML).join(''));
  shown += slice.length;
  countLabel.textContent = `共 ${videos.length} 部 · 已看 ${watchedSet.size} 部`;
  emptyState.hidden = filtered.length > 0;
  moreBtn.style.display = shown < filtered.length ? '' : 'none';
}

function renderActiveFilters() {
  const items = [];
  if (filters.actress) items.push(['女優：' + filters.actress, () => { filters.actress = ''; actressSelect.value = ''; }]);
  if (filters.maker) items.push(['發行商：' + filters.maker, () => { filters.maker = ''; makerSelect.value = ''; }]);
  if (filters.director) items.push(['導演：' + filters.director, () => { filters.director = ''; }]);
  if (filters.label) items.push(['標籤：' + filters.label, () => { filters.label = ''; }]);
  [...filters.genres].forEach((g) => items.push([g, () => { filters.genres.delete(g); syncGenreChips(); }]));
  activeFilters.innerHTML = items.map((it, i) => `<button class="chip" data-i="${i}" type="button">${esc(it[0])} ✕</button>`).join('');
  activeFilters.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { items[Number(b.dataset.i)][1](); applyFilters(); }));
}

function syncGenreChips() {
  genreChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', filters.genres.has(c.dataset.g)));
}

function buildFacets() {
  const genres = new Map(), makers = new Map(), actresses = new Map();
  for (const v of videos) {
    for (const g of v.genres || []) genres.set(g, (genres.get(g) || 0) + 1);
    if (v.maker) makers.set(v.maker, (makers.get(v.maker) || 0) + 1);
    for (const a of v.actresses || []) actresses.set(a, (actresses.get(a) || 0) + 1);
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map((e) => e[0]);
  genreChips.innerHTML = top(genres, 40).map((g) => `<button class="chip" data-g="${esc(g)}" type="button">${esc(g)}</button>`).join('');
  genreChips.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => {
    const g = c.dataset.g;
    filters.genres.has(g) ? filters.genres.delete(g) : filters.genres.add(g);
    syncGenreChips(); applyFilters();
  }));
  const fill = (sel, values) => { sel.innerHTML = `<option value="">${sel === makerSelect ? '全部發行商' : '全部女優'}</option>` + values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join(''); };
  fill(makerSelect, top(makers, 60));
  fill(actressSelect, top(actresses, 120));
}

// ---------- Player ----------
function openVideo(code) {
  const v = videos.find((x) => x.code === code);
  if (!v) return;
  current = v;
  $('pCode').textContent = v.code;
  $('pDur').textContent = v.duration_sec ? fmtDur(v.duration_sec) : '';
  $('pTitleZh').textContent = titleOf(v);
  $('pTitleJp').textContent = v.title_jp && v.title_jp !== titleOf(v) ? v.title_jp : '';
  const rows = [
    ['發行日期', v.release_date], ['番號', v.code],
    ['女優', (v.actresses || []).map((a) => `<button class="link" data-f="actress" data-v="${esc(a)}" type="button">${esc(a)}</button>`).join('、') || '—'],
    ['發行商', v.maker ? `<button class="link" data-f="maker" data-v="${esc(v.maker)}" type="button">${esc(v.maker)}</button>` : '—'],
    ['導演', v.director ? `<button class="link" data-f="director" data-v="${esc(v.director)}" type="button">${esc(v.director)}</button>` : '—'],
    ['系列', v.series || '—'],
    ['標籤', v.label ? `<button class="link" data-f="label" data-v="${esc(v.label)}" type="button">${esc(v.label)}</button>` : '—'],
  ];
  $('pMeta').innerHTML = rows.map(([k, val]) => `<dt>${k}</dt><dd>${val}</dd>`).join('');
  $('pGenres').innerHTML = (v.genres || []).map((g) => `<button class="chip" data-g="${esc(g)}" type="button">${esc(g)}</button>`).join('');
  $('pGenres').querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => { closePlayer(); filters.genres = new Set([c.dataset.g]); syncGenreChips(); applyFilters(); window.scrollTo({ top: 0 }); }));
  $('pMeta').querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => {
    closePlayer();
    const f = b.dataset.f, val = b.dataset.v;
    if (f === 'actress') { filters.actress = val; actressSelect.value = val; }
    if (f === 'maker') { filters.maker = val; makerSelect.value = val; }
    if (f === 'director') filters.director = val;
    if (f === 'label') filters.label = val;
    applyFilters(); window.scrollTo({ top: 0 });
  }));
  updateWatchedBtn();
  jumpInput.value = '';
  jumpHint.textContent = '打數字自動補冒號，例：10146 → 1:01:46';
  overlay.hidden = false;
  document.body.style.overflow = 'hidden';
  loadStream(v);
}

function updateWatchedBtn() {
  $('watchedBtn').textContent = current && watchedSet.has(current.code) ? '已看 ✓（點一下取消）' : '標記為已看';
}

function loadStream(v) {
  noStream.hidden = true;
  if (hls) { hls.destroy(); hls = null; }
  video.removeAttribute('src'); video.load();
  if (!v.stream_url) { noStream.hidden = false; setPlayIcon(false); return; }
  const resume = progressMap[v.code] || 0;
  const start = () => {
    if (resume > 5 && video.duration && resume < video.duration - 10) video.currentTime = resume;
    video.play().catch(() => {});
  };
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = v.stream_url;
    video.addEventListener('loadedmetadata', start, { once: true });
  } else if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ maxBufferLength: 30 });
    hls.loadSource(v.stream_url);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, start);
    hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) noStream.hidden = false; });
  } else { noStream.hidden = false; }
}

function closePlayer() {
  if (hls) { hls.destroy(); hls = null; }
  video.pause(); video.removeAttribute('src'); video.load();
  overlay.hidden = true;
  document.body.style.overflow = '';
  current = null;
}

function setPlayIcon(playing) {
  playIcon.style.display = playing ? 'none' : '';
  pauseIcon.style.display = playing ? '' : 'none';
}
function togglePlay() { if (video.paused) video.play().catch(() => {}); else video.pause(); }
function seekBy(sec) {
  if (!video.duration) return;
  video.currentTime = Math.min(Math.max(0, video.currentTime + sec), video.duration);
  flashSeek(sec > 0 ? `+${sec} 秒` : `${sec} 秒`);
}
function flashSeek(text) {
  seekFlash.textContent = text;
  seekFlash.hidden = false;
  clearTimeout(flashSeek._t);
  flashSeek._t = setTimeout(() => { seekFlash.hidden = true; }, 900);
}
function pokeControls() {
  videoWrap.classList.remove('hide-controls');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { if (!video.paused) videoWrap.classList.add('hide-controls'); }, 3000);
}

video.addEventListener('play', () => {
  setPlayIcon(true); pokeControls();
  if (current && !watchedSet.has(current.code)) { watchedSet.add(current.code); saveWatched(); updateWatchedBtn(); countLabel.textContent = `共 ${videos.length} 部 · 已看 ${watchedSet.size} 部`; }
});
video.addEventListener('pause', () => { setPlayIcon(false); pokeControls(); });
video.addEventListener('timeupdate', () => {
  if (!video.duration || scrubbing) return;
  seekBar.value = Math.round((video.currentTime / video.duration) * 1000);
  timeLabel.textContent = `${fmtHMS(video.currentTime)} / ${fmtHMS(video.duration)}`;
  if (current && Math.abs(video.currentTime - lastSavedProgress) > 5) {
    lastSavedProgress = video.currentTime;
    progressMap[current.code] = Math.floor(video.currentTime);
    saveProgress();
  }
});
video.addEventListener('loadedmetadata', () => {
  timeLabel.textContent = `${fmtHMS(video.currentTime)} / ${fmtHMS(video.duration)}`;
  seekBar.value = video.duration ? Math.round((video.currentTime / video.duration) * 1000) : 0;
});
video.addEventListener('click', () => { pokeControls(); });
videoWrap.addEventListener('mousemove', pokeControls);

$('playBtn').addEventListener('click', (e) => { e.stopPropagation(); togglePlay(); });
$('back10Btn').addEventListener('click', (e) => { e.stopPropagation(); seekBy(-10); });
$('fwd10Btn').addEventListener('click', (e) => { e.stopPropagation(); seekBy(10); });
$('tapLeft').addEventListener('click', () => seekBy(-10));
$('tapRight').addEventListener('click', () => seekBy(10));
$('fsBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if (document.fullscreenElement) document.exitFullscreen();
  else videoWrap.requestFullscreen?.() || video.webkitEnterFullscreen?.();
});
$('backBtn').addEventListener('click', closePlayer);
overlay.addEventListener('click', (e) => { if (e.target === overlay) closePlayer(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !overlay.hidden) closePlayer(); });

seekBar.addEventListener('input', () => {
  scrubbing = true;
  if (video.duration) {
    const t = (seekBar.value / 1000) * video.duration;
    timeLabel.textContent = `${fmtHMS(t)} / ${fmtHMS(video.duration)}`;
  }
});
seekBar.addEventListener('change', () => {
  if (video.duration) video.currentTime = (seekBar.value / 1000) * video.duration;
  scrubbing = false;
});
document.querySelectorAll('.quick-jumps button').forEach((b) => b.addEventListener('click', () => seekBy(Number(b.dataset.jump))));

// Jump input: typing digits auto-inserts colons (10146 -> 1:01:46).
function formatJumpDigits(raw) {
  const digits = raw.replace(/\D/g, '').slice(0, 6);
  if (!digits) return '';
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return digits.slice(0, digits.length - 2) + ':' + digits.slice(-2);
  return digits.slice(0, digits.length - 4) + ':' + digits.slice(-4, -2) + ':' + digits.slice(-2);
}
jumpInput.addEventListener('input', () => {
  const v = jumpInput.value;
  if (/^\d+$/.test(v.replace(/\s/g, ''))) jumpInput.value = formatJumpDigits(v);
  jumpHint.textContent = '打數字自動補冒號，例：10146 → 1:01:46';
});
function doJump() {
  const raw = jumpInput.value.trim();
  if (!raw) return;
  const parts = raw.split(/[:：]/).map(Number);
  if (parts.some(isNaN)) { jumpHint.textContent = '時間格式不正確，請輸入像 1:01:46 的時:分:秒'; return; }
  let sec = 0;
  if (parts.length === 2) sec = parts[0] * 60 + parts[1];
  else if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 1) sec = parts[0];
  else { jumpHint.textContent = '時間格式不正確，請輸入像 1:01:46 的時:分:秒'; return; }
  if (parts.length > 1 && (parts[parts.length - 1] >= 60 || (parts.length === 3 && parts[1] >= 60))) {
    jumpHint.textContent = '時間格式不正確，分／秒要小於 60'; return;
  }
  if (!video.duration) { jumpHint.textContent = '影片還沒載入，稍後再試'; return; }
  video.currentTime = Math.min(sec, video.duration);
  video.play().catch(() => {});
  jumpHint.textContent = `已跳到 ${fmtHMS(sec)}`;
}
jumpBtn.addEventListener('click', doJump);
jumpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJump(); });

$('watchedBtn').addEventListener('click', () => {
  if (!current) return;
  if (watchedSet.has(current.code)) { watchedSet.delete(current.code); delete progressMap[current.code]; }
  else watchedSet.add(current.code);
  saveWatched(); saveProgress(); updateWatchedBtn();
});

// ---------- Grid wiring ----------
grid.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) openVideo(card.dataset.code);
});
searchInput.addEventListener('input', () => { filters.q = searchInput.value; applyFilters(); });
makerSelect.addEventListener('change', () => { filters.maker = makerSelect.value; applyFilters(); });
actressSelect.addEventListener('change', () => { filters.actress = actressSelect.value; applyFilters(); });
watchedSelect.addEventListener('change', () => { filters.watched = watchedSelect.value; applyFilters(); });
sortSelect.addEventListener('change', () => { filters.sort = sortSelect.value; applyFilters(); });
moreBtn.addEventListener('click', () => renderGrid(false));
$('refreshBtn').addEventListener('click', () => {
  alert('片單由 GitHub Actions 每天凌晨 3 點自動更新；也可以在 repo 的 Actions 頁按 Run workflow 手動更新。');
});

fetch('data/manifest.json')
  .then((r) => r.json())
  .then((man) => Promise.all(
    man.parts.map((p) => fetch(p).then((r) => r.json())),
  ).then((chunks) => chunks.flat()))
  .then((data) => {
    videos = Array.isArray(data) ? data : [];
    buildFacets();
    applyFilters();
  })
  .catch(() => { grid.innerHTML = '<p class="empty">片單載入失敗，請確認 data/manifest.json 存在。</p>'; });
