// AAVV 登入同步（Supabase Auth + user_state 資料表）
// 未登入：維持原本 localStorage，不擋瀏覽。
// 登入後：本機與雲端合併（儲存/已看取聯集、進度取較大值），
// 之後每次變更自動上傳，換裝置登入同一帳號即同步。
// 密碼只送 Supabase Auth，不存在 GitHub、不存在本機。
'use strict';
(function () {
  const cfg = window.AAVV_SUPABASE || {};
  const configured = !!(cfg.url && cfg.anonKey);
  const bridge = window.AAVVSyncBridge;
  if (!bridge) return;
  const LS_SESSION = 'aavv-auth-session-v1';
  let session = null;
  try { session = JSON.parse(localStorage.getItem(LS_SESSION) || 'null'); } catch (e) { session = null; }
  let pushTimer = null;
  let syncing = false;

  // ---------- UI ----------
  const btn = document.createElement('button');
  btn.id = 'authBtn'; btn.type = 'button'; btn.className = 'btn ghost';
  const topbar = document.querySelector('.topbar-inner');
  if (topbar) topbar.appendChild(btn);

  const modal = document.createElement('div');
  modal.id = 'authModal'; modal.className = 'auth-modal'; modal.hidden = true;
  modal.innerHTML = `
    <div class="auth-card" role="dialog" aria-label="登入同步">
      <h2>登入同步</h2>
      <p class="auth-note">登入後，儲存影片、已看和播放進度會同步到其他裝置。未登入也能正常看，只是存在這台裝置。</p>
      <div id="authLoggedOut">
        <label>Email<input id="authEmail" type="email" autocomplete="email" placeholder="you@example.com"></label>
        <label>密碼<input id="authPassword" type="password" autocomplete="current-password" placeholder="至少 6 個字"></label>
        <div class="auth-actions">
          <button id="authLoginBtn" class="btn" type="button">登入</button>
          <button id="authSignupBtn" class="btn ghost" type="button">註冊新帳號</button>
        </div>
      </div>
      <div id="authLoggedIn" hidden>
        <p id="authWho" class="auth-who"></p>
        <div class="auth-actions">
          <button id="authSyncNowBtn" class="btn" type="button">立即同步</button>
          <button id="authLogoutBtn" class="btn ghost" type="button">登出</button>
        </div>
      </div>
      <p id="authMsg" class="auth-msg" role="status"></p>
      <button id="authCloseBtn" class="btn ghost auth-close" type="button">關閉</button>
    </div>`;
  document.body.appendChild(modal);
  const $ = (id) => document.getElementById(id);
  const msg = (t) => { $('authMsg').textContent = t || ''; };

  function renderAuth() {
    const loggedIn = !!(session && session.user);
    btn.textContent = loggedIn ? '已登入' : '登入';
    $('authLoggedOut').hidden = loggedIn;
    $('authLoggedIn').hidden = !loggedIn;
    if (loggedIn) $('authWho').textContent = '目前帳號：' + (session.user.email || '');
  }
  btn.addEventListener('click', () => {
    modal.hidden = false; msg('');
    if (!configured) msg('登入同步尚未設定完成（需要先建立免費 Supabase 專案）。目前儲存仍存在這台裝置。');
    renderAuth();
  });
  $('authCloseBtn').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });

  // ---------- state merge ----------
  function localState() {
    const st = bridge.stores;
    return {
      saved: { zh: [...st.savedStore.zh], en: [...st.savedStore.en] },
      watched: { zh: [...st.watchedStore.zh], en: [...st.watchedStore.en] },
      progress: { zh: { ...st.progressStore.zh }, en: { ...st.progressStore.en } },
    };
  }
  function mergeInto(remote) {
    if (!remote || typeof remote !== 'object') return;
    const st = bridge.stores;
    for (const sec of ['zh', 'en']) {
      (remote.saved && remote.saved[sec] || []).forEach((c) => st.savedStore[sec].add(c));
      (remote.watched && remote.watched[sec] || []).forEach((c) => st.watchedStore[sec].add(c));
      const rp = (remote.progress && remote.progress[sec]) || {};
      for (const code of Object.keys(rp)) {
        const v = Number(rp[code]) || 0;
        if (v > (Number(st.progressStore[sec][code]) || 0)) st.progressStore[sec][code] = v;
      }
    }
    bridge.persistAll();
    bridge.refresh();
  }

  // ---------- Supabase REST ----------
  async function api(path, opts) {
    const res = await fetch(cfg.url.replace(/\/$/, '') + path, {
      ...opts,
      headers: {
        apikey: cfg.anonKey,
        'Content-Type': 'application/json',
        ...(session && session.access_token ? { Authorization: 'Bearer ' + session.access_token } : {}),
        ...(opts && opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) throw new Error((data && (data.msg || data.message || data.error_description || data.error)) || ('HTTP ' + res.status));
    return data;
  }
  function saveSession(s) {
    session = s;
    try {
      if (s) localStorage.setItem(LS_SESSION, JSON.stringify(s));
      else localStorage.removeItem(LS_SESSION);
    } catch (e) { /* ignore */ }
    renderAuth();
  }
  async function ensureFresh() {
    if (!session) return false;
    if (session.expires_at && session.expires_at * 1000 > Date.now() + 60000) return true;
    if (!session.refresh_token) return false;
    try {
      const data = await api('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST', body: JSON.stringify({ refresh_token: session.refresh_token }),
      });
      saveSession(data); return true;
    } catch (e) { saveSession(null); return false; }
  }
  async function pullMergePush() {
    if (!configured || syncing || !(await ensureFresh())) return;
    syncing = true;
    try {
      const rows = await api('/rest/v1/user_state?select=state&user_id=eq.' + encodeURIComponent(session.user.id), { method: 'GET' });
      if (rows && rows[0]) mergeInto(rows[0].state);
      await pushNow();
      msg('同步完成。');
    } catch (e) {
      msg('同步失敗：' + e.message + '（本機資料還在，稍後會再試）');
    } finally { syncing = false; }
  }
  async function pushNow() {
    if (!configured || !(await ensureFresh())) return;
    await api('/rest/v1/user_state?on_conflict=user_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ user_id: session.user.id, state: localState(), updated_at: new Date().toISOString() }),
    });
  }
  function schedulePush() {
    if (!configured || !session) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushNow().catch(() => { /* 下次變更或登入時再同步 */ }); }, 1500);
  }
  bridge.onChange(schedulePush);

  // ---------- actions ----------
  function credentials() {
    const email = $('authEmail').value.trim();
    const password = $('authPassword').value;
    if (!email || !password) { msg('請輸入 Email 和密碼。'); return null; }
    if (password.length < 6) { msg('密碼至少 6 個字。'); return null; }
    return { email, password };
  }
  $('authLoginBtn').addEventListener('click', async () => {
    if (!configured) { msg('登入同步尚未設定完成。'); return; }
    const c = credentials(); if (!c) return;
    msg('登入中…');
    try {
      const data = await api('/auth/v1/token?grant_type=password', { method: 'POST', body: JSON.stringify(c) });
      saveSession(data); $('authPassword').value = '';
      msg('登入成功，同步中…');
      await pullMergePush();
    } catch (e) { msg('登入失敗：' + e.message); }
  });
  $('authSignupBtn').addEventListener('click', async () => {
    if (!configured) { msg('登入同步尚未設定完成。'); return; }
    const c = credentials(); if (!c) return;
    msg('註冊中…');
    try {
      const data = await api('/auth/v1/signup', { method: 'POST', body: JSON.stringify(c) });
      $('authPassword').value = '';
      if (data && data.access_token) {
        saveSession(data); msg('註冊成功，同步中…');
        await pullMergePush();
      } else {
        msg('註冊成功，請去 Email 點確認信，再回來登入。');
      }
    } catch (e) { msg('註冊失敗：' + e.message); }
  });
  $('authLogoutBtn').addEventListener('click', async () => {
    try { if (configured && session) await api('/auth/v1/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
    saveSession(null); msg('已登出。本機的儲存和已看紀錄還在。');
  });
  $('authSyncNowBtn').addEventListener('click', () => { msg('同步中…'); pullMergePush(); });

  renderAuth();
  if (configured && session) pullMergePush();
})();
