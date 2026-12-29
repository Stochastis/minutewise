// Runs on every page. On a page that belongs to a limited group it shows the
// corner timer, reports active time to the background worker, covers the page
// when a session ends or the day's budget runs out, and on YouTube puts a
// prompt in front of each new video.
(() => {
  if (window.top !== window || window.__minutewiseLoaded) return;
  window.__minutewiseLoaded = true;

  const IDLE_MS = 2 * 60 * 1000;      // no input for 2 min = idle
  const REPORT_EVERY_S = 5;

  let group = null;
  let status = null;
  let statusAt = 0;
  let lastInput = Date.now();
  let tickCount = 0;
  let reporting = false;

  // Session sites
  let pendingSeconds = 0;

  // YouTube
  let currentVideoId = null;
  let gateFor = null;          // video id waiting on the prompt
  let gateShownFor = null;
  const approved = new Set();
  let lastTime = null;
  let pendingVideoSeconds = 0;
  let pendingBrowseSeconds = 0;
  let pendingVideoMeta = null;

  const log = (...a) => console.info('[Minutewise]', ...a);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const onYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  let helloPending = true;

  // ---------- diagnostics ----------
  // On YouTube, each step is written straight to the extension's storage (one
  // key per entry, so tabs never overwrite each other). Settings → Diagnostics
  // shows it and copies it out. Kept for a day, pruned by the background worker.
  const loadId = Math.random().toString(36).slice(2, 6);
  let traceSeq = 0;
  const pageRef = () => {
    if (location.pathname === '/watch') return `watch?v=${new URLSearchParams(location.search).get('v')}`;
    return location.pathname;
  };
  function trace(ev, data = {}) {
    if (!onYouTube) return;
    const entry = { t: Date.now(), src: 'page', load: loadId, page: pageRef(), vis: document.visibilityState[0], ev, ...data };
    try {
      chrome.storage.local.set({ [`diag:${entry.t}:${loadId}:${traceSeq++}`]: entry }).catch(() => {});
    } catch { /* extension reloaded */ }
  }

  // ---------- tab shown / hidden ----------
  // Don't trust the page's 'visibilitychange' event alone: on YouTube, Brave's
  // background-playback feature (and similar scripts) swallow it so the site
  // thinks it's always visible. This script's own view of visibilityState is
  // still accurate, so it is also checked directly a few times a second.
  const visWatchers = new Set();
  let lastVis = document.visibilityState;
  let visWatching = false;
  function checkVis(via) {
    const v = document.visibilityState;
    if (v === lastVis) return;
    lastVis = v;
    trace(v === 'visible' ? 'tab shown' : 'tab hidden', via === 'event' ? {} : { via: 'check (no event)' });
    for (const f of [...visWatchers]) { try { f(v); } catch (e) { console.error('[Minutewise]', e); } }
  }
  function watchVisibility() {
    if (visWatching) return;
    visWatching = true;
    addEventListener('visibilitychange', () => checkVis('event'), true);
    document.addEventListener('visibilitychange', () => checkVis('event'));
    addEventListener('focus', () => checkVis('focus'), true);
    setInterval(() => checkVis('poll'), 250);
  }
  const onShown = f => { const w = v => { if (v === 'visible') f(); }; visWatchers.add(w); return () => visWatchers.delete(w); };

  const send = msg => new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(msg, r => { void chrome.runtime.lastError; resolve(r); });
    } catch { resolve(null); } // extension was reloaded; this page is orphaned
  });

  for (const ev of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'scroll']) {
    addEventListener(ev, () => { lastInput = Date.now(); }, { capture: true, passive: true });
  }

  // On YouTube, nothing plays until this script has heard from the extension
  // and the video has been approved. This doesn't depend on the 1-second loop,
  // so a tab that loads in the background is covered from the first moment.
  if (onYouTube) {
    let lastPlayTrace = '';
    document.addEventListener('play', e => {
      const hold = helloPending || (group && group.type === 'youtube' && mustHold());
      const id = ytVideoId();
      const why = helloPending ? 'still checking in' : !group ? 'page not limited'
        : overlayKind ? `cover up (${overlayKind})` : id ? (approved.has(id) ? 'approved' : 'not approved') : 'not a video page';
      const key = `${hold}|${why}|${id}`;
      if (key !== lastPlayTrace) { // one line per change, not per play event
        lastPlayTrace = key;
        trace(hold ? 'play stopped' : 'play allowed', { why, video: id, ad: !!document.querySelector('.ad-showing') });
      }
      if (hold) e.target.pause();
    }, true);
    trace('script loaded', { version: chrome.runtime.getManifest().version, ready: document.readyState });
    watchVisibility();
    addEventListener('pagehide', () => trace('page closing'));
  }

  const visibleAndFocused = () => document.visibilityState === 'visible' && document.hasFocus();
  const mediaPlaying = () => [...document.querySelectorAll('video, audio')]
    .some(m => !m.paused && !m.muted && m.readyState > 2 && m.currentTime > 0);
  const isActive = () => (visibleAndFocused() && Date.now() - lastInput < IDLE_MS) || mediaPlaying();
  const pauseAllMedia = () => document.querySelectorAll('video, audio').forEach(m => { if (!m.paused) m.pause(); });

  const fmtClock = s => {
    s = Math.max(0, Math.round(s));
    const m = Math.floor(s / 60);
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m}:${String(s % 60).padStart(2, '0')}`;
  };
  const fmtMin = s => {
    const m = Math.max(0, Math.round(s / 60));
    return m >= 60 ? (m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`) : `${m} min`;
  };

  // ---------- UI (shadow root so site styles can't touch it) ----------

  let host, root, timerEl, coverEl, overlayKind = null;

  function buildUi() {
    host = document.createElement('minutewise-ui');
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
        .timer { position: fixed; right: 16px; bottom: 16px; pointer-events: auto; cursor: grab; user-select: none;
          background: #1d1f24; color: #f2f2f2; border-radius: 999px; padding: 8px 14px; font-size: 13px;
          box-shadow: 0 2px 10px rgba(0,0,0,.35); display: flex; flex-direction: column; gap: 2px; max-width: 320px; }
        .timer.warn { background: #b45309; }
        .timer .why { font-size: 11px; opacity: .75; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .cover { position: fixed; inset: 0; pointer-events: auto; background: rgba(16,17,20,.97);
          display: flex; align-items: center; justify-content: center; padding: 24px; }
        .card { max-width: 460px; width: 100%; color: #f2f2f2; text-align: center; }
        .card h1 { font-size: 26px; font-weight: 600; margin: 0 0 12px; }
        .card .vt { font-size: 15px; opacity: .8; margin: 0 0 18px; }
        .card p { font-size: 16px; line-height: 1.5; margin: 0 0 10px; color: #d6d6d6; }
        .buttons { display: flex; flex-direction: column; gap: 10px; margin-top: 24px; }
        button { font-size: 16px; border-radius: 10px; padding: 12px 16px; cursor: pointer; border: 1px solid #555;
          background: transparent; color: #f2f2f2; }
        button.primary { background: #f2f2f2; color: #111; border-color: #f2f2f2; font-weight: 600; }
        button:hover { filter: brightness(1.1); }
        [hidden] { display: none !important; }
      </style>
      <div class="timer" hidden><span class="main"></span><span class="why" hidden></span></div>
      <div class="cover" hidden><div class="card"></div></div>`;
    timerEl = root.querySelector('.timer');
    coverEl = root.querySelector('.cover');
    makeDraggable(timerEl);
    attach();
  }

  function attach() {
    if (!host.isConnected) (document.documentElement || document).appendChild(host);
  }

  function makeDraggable(el) {
    let start = null;
    el.addEventListener('pointerdown', e => {
      const r = el.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
      el.setPointerCapture(e.pointerId);
      el.style.cursor = 'grabbing';
    });
    el.addEventListener('pointermove', e => {
      if (!start) return;
      const left = Math.min(innerWidth - 60, Math.max(0, start.left + e.clientX - start.x));
      const top = Math.min(innerHeight - 30, Math.max(0, start.top + e.clientY - start.y));
      Object.assign(el.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });
    });
    el.addEventListener('pointerup', () => { start = null; el.style.cursor = 'grab'; });
  }

  function showCover(kind, { title, subtitle, lines = [], buttons = [] }) {
    overlayKind = kind;
    const card = coverEl.querySelector('.card');
    card.textContent = '';
    const h = document.createElement('h1');
    h.textContent = title;
    card.append(h);
    if (subtitle) {
      const st = document.createElement('div');
      st.className = 'vt';
      st.textContent = subtitle;
      card.append(st);
    }
    for (const line of lines) {
      const p = document.createElement('p');
      if (Array.isArray(line)) {
        const b = document.createElement('b');
        b.textContent = `${line[0]}: `;
        p.append(b, line[1]);
      } else {
        p.textContent = line;
      }
      card.append(p);
    }
    const box = document.createElement('div');
    box.className = 'buttons';
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.textContent = b.label;
      if (b.primary) btn.className = 'primary';
      btn.addEventListener('click', b.onClick);
      box.append(btn);
    }
    card.append(box);
    coverEl.hidden = false;
    pauseAllMedia();
    // A fullscreen video would sit on top of the cover, so leave fullscreen.
    const fs = document.fullscreenElement;
    if (fs && !fs.contains(host)) document.exitFullscreen().catch(() => {});
  }

  function hideCover() {
    overlayKind = null;
    coverEl.hidden = true;
  }

  const closeTab = () => send({ type: 'closeTab' });

  function showStateCover(st) {
    const name = st.groupName;
    if (st.state === 'closed') {
      showCover('state', {
        title: `${name} is closed`,
        lines: [`It opens again at ${prettyTime(st.opensAt)} ${st.opensDay}.`],
        buttons: [{ label: 'Close this tab', primary: true, onClick: closeTab }],
      });
    } else if (st.state === 'done') {
      showCover('state', {
        title: 'Done for today',
        lines: [`You've used all ${fmtMin(st.budgetSeconds)} of ${name} today.`, `It resets at ${st.resetAt}.`],
        buttons: [{ label: 'Close this tab', primary: true, onClick: closeTab }],
      });
    } else if (st.state === 'gate') {
      showCover('state', {
        title: 'Session over',
        lines: [`${name}: ${fmtMin(st.usedSeconds)} used today, ${fmtMin(st.leftSeconds)} left.`],
        buttons: [
          { label: 'Close this tab', primary: true, onClick: closeTab },
          { label: 'Open again', onClick: () => location.reload() },
        ],
      });
    }
  }

  function prettyTime(hhmm) {
    const [h, m] = String(hhmm).split(':').map(Number);
    if (h === 12 && !m) return 'noon';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h >= 12 ? 'PM' : 'AM'}`;
  }

  // True when a video fills the screen: real fullscreen, or a video as big
  // as the window (e.g. browser fullscreen with the player maximised).
  function videoIsFullscreen() {
    if (document.fullscreenElement) return true;
    return [...document.querySelectorAll('video')].some(v => {
      const r = v.getBoundingClientRect();
      return r.width >= innerWidth * 0.98 && r.height >= innerHeight * 0.98;
    });
  }

  function renderTimer() {
    if (!status || status.state !== 'open' || videoIsFullscreen()) { timerEl.hidden = true; return; }
    const elapsed = (Date.now() - statusAt) / 1000;
    const main = timerEl.querySelector('.main');
    const why = timerEl.querySelector('.why');
    let left;
    if (group.type === 'session') {
      const sessionLeft = (status.sessionLeftSeconds ?? Infinity) - elapsed;
      left = Math.min(sessionLeft, status.leftSeconds - pendingSeconds);
      main.textContent = `${group.name} · ${fmtClock(left)} left`;
      why.hidden = !status.intent;
      why.textContent = status.intent || '';
    } else {
      left = status.leftSeconds;
      main.textContent = `${group.name} · ${left < 600 ? fmtClock(left) : fmtMin(left)} left today`;
      why.hidden = true;
    }
    timerEl.classList.toggle('warn', left <= 60);
    timerEl.hidden = false;
    if (group.type === 'session' && left <= 0) report(true);
  }

  function applyStatus(st) {
    if (!st) return;
    status = st;
    statusAt = Date.now();
    if (st.state !== 'open') {
      if (overlayKind !== 'state' || coverEl.dataset.state !== st.state) {
        showStateCover(st);
        coverEl.dataset.state = st.state;
      }
    } else if (overlayKind === 'state') {
      hideCover();
      if (group.type === 'youtube' && gateFor) { gateShownFor = null; maybeShowVideoGate(gateFor); }
    }
    renderTimer();
  }

  // ---------- reporting ----------

  async function report(force = false) {
    if (reporting) return;
    reporting = true;
    try {
      let msg;
      if (group.type === 'youtube') {
        msg = { type: 'usage', groupId: group.id, browseSeconds: pendingBrowseSeconds, video: pendingVideoMeta && pendingVideoSeconds > 0 ? { ...pendingVideoMeta, seconds: pendingVideoSeconds } : null };
        pendingBrowseSeconds = 0;
        pendingVideoSeconds = 0;
      } else {
        msg = { type: 'usage', groupId: group.id, seconds: pendingSeconds };
        pendingSeconds = 0;
      }
      if (force || msg.seconds || msg.browseSeconds || msg.video || tickCount % REPORT_EVERY_S === 0) {
        applyStatus(await send(msg));
      }
    } finally {
      reporting = false;
    }
  }

  // ---------- YouTube ----------

  // A video page whose video hasn't been approved on this page load, or any
  // page with a cover up, must not play.
  const mustHold = () => {
    if (overlayKind) return true;
    const id = ytVideoId();
    return !!id && !approved.has(id);
  };
  const ytVideoId = () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null);
  const ytVideo = () => document.querySelector('#movie_player video, video.html5-main-video') || document.querySelector('video');
  const ytAd = () => !!document.querySelector('.html5-video-player.ad-showing');
  // Ask YouTube's player (through youtube-main.js) about the current video.
  function ytPlayer() {
    const root = document.documentElement;
    delete root.dataset.minutewisePlayer;
    document.dispatchEvent(new CustomEvent('minutewise:ask'));
    try { return JSON.parse(root.dataset.minutewisePlayer || '{}'); } catch { return {}; }
  }
  const ytPageOn = id => {
    const flexy = document.querySelector('ytd-watch-flexy[video-id]');
    return !flexy || flexy.getAttribute('video-id') === id; // false while the page still shows the previous video
  };
  const parseClock = t => String(t).trim().split(':').reduce((acc, n) => acc * 60 + Number(n), 0);

  function ytTitle(id) {
    const p = ytPlayer();
    if (p.id === id && p.title) return p.title;
    const h = document.querySelector('ytd-watch-metadata h1, h1.title');
    return (h && h.textContent.trim()) || document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '').trim();
  }

  function ytDuration(id) {
    const p = ytPlayer();
    if (p.id === id && !p.ad && p.duration > 0) return p.duration;
    if (ytAd() || !ytPageOn(id)) return 0;
    const v = ytVideo();
    if (v && isFinite(v.duration) && v.duration > 0) return v.duration;
    const shown = document.querySelector('#movie_player .ytp-time-duration');
    const secs = shown ? parseClock(shown.textContent) : 0;
    return secs > 0 ? secs : 0;
  }

  // The video's channel and upload date (for special channels).
  function ytChannel(id) {
    const p = ytPlayer();
    const out = { channelId: null, handle: null, name: '', publishDate: null };
    if (p.id === id) Object.assign(out, { channelId: p.channelId || null, handle: p.handle || null, name: p.author || '', publishDate: p.publishDate || null });
    if (!out.handle && ytPageOn(id)) {
      const a = document.querySelector('ytd-watch-metadata a[href^="/@"], ytd-video-owner-renderer a[href^="/@"]');
      const m = a && a.getAttribute('href').match(/^\/@([^/?#]+)/);
      if (m) out.handle = decodeURIComponent(m[1]);
      if (!out.name && a) out.name = a.textContent.trim();
    }
    return out;
  }

  const fmtLength = s => {
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
  };

  function leaveVideo() {
    if (history.length > 1) history.back();
    else location.href = `${location.origin}/`;
  }

  let gateView = null; // what the video prompt currently shows
  const leftText = s => (s < 600 ? fmtClock(s) : fmtMin(s));

  const whenVisible = () => new Promise(resolve => {
    if (document.visibilityState === 'visible') return resolve();
    const stop = onShown(() => { stop(); resolve(); });
  });

  async function maybeShowVideoGate(id) {
    if (gateShownFor === id) return;
    gateShownFor = id;
    trace('prompt: preparing', { video: id });
    // A tab opened in the background waits until you look at it, so the
    // prompt shows today's numbers as they are then.
    if (document.visibilityState !== 'visible') trace('prompt: waiting for tab to be shown', { video: id });
    await whenVisible();
    // Give the player a moment (up to ~3 s) to know the length.
    for (let i = 0; i < 6 && ytVideoId() === id && !ytDuration(id); i++) {
      await new Promise(r => setTimeout(r, 500));
    }
    if (ytVideoId() !== id || gateFor !== id || overlayKind === 'state') {
      trace('prompt: dropped', { video: id, now: ytVideoId(), gateFor, overlayKind });
      return;
    }
    const channel = ytChannel(id);
    const info = await send({ type: 'videoInfo', groupId: group.id, videoId: id, channel });
    if (!info) { trace('prompt: no answer', { video: id }); log('no answer for video', id, '- will try again'); gateShownFor = null; return; }
    // Every fresh load of a video asks again (reloads included). Only going
    // back and forth within this page skips the prompt (the 'approved' set).
    applyStatus(info.status);
    if (overlayKind === 'state' || gateFor !== id) { trace('prompt: dropped after answer', { video: id, gateFor, overlayKind }); return; }
    renderVideoGate(id, info.charged, info.cost || { rate: 1 }, channel.name);
    trace('prompt: shown', { video: id, length: Math.round(ytDuration(id)), cover: !coverEl.hidden, attached: host.isConnected });
    log('asking about video', id);
  }

  function renderVideoGate(id, charged, price, channelName) {
    const left = status.leftSeconds;
    const title = ytTitle(id);
    const duration = ytDuration(id);
    const rate = price.rate;
    const remaining = duration ? Math.max(0, duration - charged) : 0; // minutes of video still unpaid
    const cost = remaining * rate;                                     // what they'd take from the budget
    gateView = { id, charged, duration, leftText: leftText(left), title, price, channelName };

    const lines = [['Title', title]];
    const chan = price.channel || channelName || price.key;
    if (chan) {
      let note = '';
      if (price.note) note = ` (special channel, but this video is ${price.note})`;
      else if (price.mode === 'free') note = ' (free channel: doesn\'t count)';
      else if (price.mode === 'cheap') note = ' (cheap channel: counts at half rate)';
      lines.push(['Channel', `${chan}${note}`]);
    }
    lines.push(['Length', duration ? `${fmtLength(duration)}${charged ? ` (${fmtMin(charged)} already watched today)` : ''}` : 'checking…']);
    if (duration && rate !== 1) lines.push(['Costs', rate === 0 ? 'nothing' : `${fmtMin(cost)} of your time`]);
    lines.push(['Time left', `${leftText(left)} today`]);
    const buttons = [];
    if (duration && cost > left) {
      lines.push('This video is longer than the time you have left.');
      buttons.push({ label: `Watch the first ${fmtMin(left / rate)}`, primary: true, onClick: () => approve(id, true, title, duration) });
      buttons.push({
        label: 'Save for later',
        onClick: async () => {
          await send({ type: 'saveForLater', videoId: id, title, url: location.href, duration });
          leaveVideo();
        },
      });
    } else {
      buttons.push({ label: 'Watch', primary: true, onClick: () => approve(id, true, title, duration) });
    }
    buttons.push({ label: 'Not now', onClick: leaveVideo });
    showCover('video', { title: 'Watch this video?', lines, buttons });
  }

  // Redraw the prompt if the length turns up or the time left changes
  // (e.g. you watched something in another tab).
  function refreshVideoGate(id) {
    if (overlayKind !== 'video' || !gateView || gateView.id !== id || !status) return;
    const d = ytDuration(id);
    const changed = (d && Math.round(d) !== Math.round(gateView.duration))
      || leftText(status.leftSeconds) !== gateView.leftText
      || ytTitle(id) !== gateView.title;
    if (changed) renderVideoGate(id, gateView.charged, gateView.price, gateView.channelName);
  }

  async function approve(id, tell, title, duration) {
    trace('watch pressed', { video: id });
    approved.add(id);
    if (tell) await send({ type: 'approveVideo', groupId: group.id, videoId: id, title, duration });
    if (gateFor === id) gateFor = null;
    if (overlayKind === 'video') hideCover();
    const v = ytVideo();
    if (v && v.paused) v.play().catch(() => {});
  }

  function showShortsCover() {
    showCover('shorts', {
      title: 'Shorts are blocked',
      lines: ['Shorts are turned off in your settings.'],
      buttons: [{ label: 'Go to YouTube home', primary: true, onClick: () => { location.href = `${location.origin}/`; } }],
    });
  }

  // Pages that don't count as browsing at all: finite lists you chose, not an
  // endless stream of recommendations. Subscriptions feed, Watch Later and
  // other playlists (/playlist?list=...), your list of playlists, and history.
  // Videos opened from them are /watch pages and count as usual.
  const FREE_YT_PAGES = ['/feed/subscriptions', '/playlist', '/feed/playlists', '/feed/history'];
  let unheldWarned = null;
  function youtubeTick() {
    const yt = group.youtube || {};
    if (yt.blockShorts && location.pathname.startsWith('/shorts')) {
      if (overlayKind !== 'shorts' && overlayKind !== 'state') showShortsCover();
      return;
    }
    if (overlayKind === 'shorts') hideCover();

    const id = ytVideoId();
    if (id !== currentVideoId) {
      if (pendingVideoSeconds > 0) report(true); // charge the old video before switching
      currentVideoId = id;
      lastTime = null;
      pendingVideoMeta = id ? { id, duration: 0 } : null;
      gateShownFor = null;
      if (overlayKind === 'video') hideCover();
      gateView = null;
      gateFor = id && !approved.has(id) ? id : null;
      trace('video page', { video: id, gateFor });
    }
    const v = ytVideo();
    if (gateFor && overlayKind !== 'state') maybeShowVideoGate(gateFor);
    if (gateFor) refreshVideoGate(gateFor);
    if (id && !approved.has(id) && !gateFor) gateFor = id; // belt and braces
    if (mustHold() || gateFor) {
      if (v && !v.paused && unheldWarned !== id) { unheldWarned = id; trace('video was playing while held; pausing', { video: id, overlayKind, gateFor }); }
      pauseAllMedia(); if (v) lastTime = v.currentTime; return;
    }

    if (id && v && !v.paused && !ytAd()) {
      const t = v.currentTime;
      const delta = lastTime == null ? 0 : t - lastTime;
      // Count minutes of video played. A jump bigger than the playback speed
      // allows is a seek, which doesn't count.
      if (delta > 0 && delta <= Math.max(4.5, v.playbackRate * 1.6)) pendingVideoSeconds += delta;
      lastTime = t;
      const d = ytDuration(id);
      if (d && pendingVideoMeta) pendingVideoMeta.duration = d;
      if (pendingVideoMeta && !pendingVideoMeta.channelChecked) {
        const c = ytChannel(id);
        if (c.channelId || c.handle) Object.assign(pendingVideoMeta, c, { channelChecked: true });
      }
    } else if (id) {
      // On a video page, nothing counts while the video isn't playing.
      if (v) lastTime = v.currentTime;
    } else if (!FREE_YT_PAGES.some(p => location.pathname.startsWith(p))
        && visibleAndFocused() && Date.now() - lastInput < IDLE_MS) {
      // Home page, search, channels: browsing time, at the group's browsing rate.
      pendingBrowseSeconds += 1;
    }
  }

  function youtubeSetup() {
    if (group.youtube && group.youtube.blockShorts) {
      const css = document.createElement('style');
      css.textContent = `ytd-reel-shelf-renderer, ytd-rich-shelf-renderer[is-shorts],
        ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
        ytd-guide-entry-renderer:has(a[title="Shorts"]), ytd-mini-guide-entry-renderer[aria-label="Shorts"],
        yt-chip-cloud-chip-renderer:has(a[href^="/shorts"]) { display: none !important; }`;
      (document.head || document.documentElement).appendChild(css);
    }
  }

  // Turn YouTube's own autoplay switch off when we see it on.
  function youtubeAutoplayOff() {
    const t = document.querySelector('.ytp-autonav-toggle-button[aria-checked="true"]');
    if (t) t.click();
  }

  // ---------- main loop ----------

  let tickFailed = false;
  function tick() {
    try { tickInner(); } catch (e) {
      console.error('[Minutewise] tick failed', e);
      if (!tickFailed) { tickFailed = true; trace('error in loop', { error: String((e && e.stack) || e).slice(0, 300) }); }
    }
  }

  function tickInner() {
    tickCount++;
    attach();
    if (group.type === 'youtube') {
      youtubeTick();
      if (tickCount % 5 === 0) youtubeAutoplayOff();
    } else if (overlayKind) {
      pauseAllMedia();
    } else if (status && status.state === 'open' && isActive()) {
      pendingSeconds += 1;
    }
    renderTimer();
    if (tickCount % REPORT_EVERY_S === 0) report();
  }

  // Ask the extension whether this site is limited. Keep asking if there's no
  // answer (e.g. the extension's background worker was still waking up), and
  // ask again straight away when the tab is brought to the front.
  async function hello() {
    let wake = null;
    const stopWatch = onShown(() => { if (wake) wake(); });
    try {
      for (let i = 0; ; i++) {
        if (!chrome.runtime || !chrome.runtime.id) return null; // extension removed or reloaded
        const res = await send({ type: 'hello', url: location.href, load: loadId });
        trace('check-in', { try: i + 1, answer: res ? (res.limited ? `limited (${res.group.name}, ${res.status && res.status.state})` : 'not limited') : 'none' });
        if (res) return res;
        log(`no answer from the extension (try ${i + 1}), trying again`);
        if (i === 4 && onYouTube) { trace('showing "starting" notice'); showWaitingCover(); }
        await Promise.race([sleep(Math.min(5000, 250 * 2 ** i)), new Promise(r => { wake = r; })]);
      }
    } finally {
      stopWatch();
    }
  }

  function showWaitingCover() {
    if (!host) buildUi();
    showCover('waiting', {
      title: 'Minutewise is starting…',
      lines: ['Videos stay paused until it has checked your limits. If this doesn\'t go away, reload the page.'],
      buttons: [{ label: 'Reload page', primary: true, onClick: () => location.reload() }],
    });
  }

  async function start() {
    const res = await hello();
    helloPending = false;
    if (!res || !res.limited) {
      trace('not limiting this page', { reason: res ? 'site not in a group' : 'extension unavailable' });
      if (host) host.remove();
      log(res ? 'this site is not limited' : 'extension unavailable; not limiting this page');
      return;
    }
    group = res.group;
    if (!host) buildUi();
    if (overlayKind === 'waiting') hideCover();
    if (group.type === 'youtube') youtubeSetup();
    applyStatus(res.status);
    trace('set up', { group: group.name, state: res.status && res.status.state, timerShown: !timerEl.hidden, attached: host.isConnected });
    log(`limiting this page (group "${group.name}", ${document.visibilityState})`);
    tick();
    setInterval(tick, 1000);
    watchVisibility();
    onShown(() => { tick(); report(true); });
    document.addEventListener('fullscreenchange', renderTimer);
  }

  start();
})();
