// Runs on every page. On a page that belongs to a limited group it shows the
// corner timer, reports active time to the background worker, covers the page
// when a session ends or the day's budget runs out, and on YouTube puts a
// prompt in front of each new video.
(() => {
  if (window.top !== window || window.__thresholdLoaded) return;
  window.__thresholdLoaded = true;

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

  const send = msg => new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(msg, r => { void chrome.runtime.lastError; resolve(r); });
    } catch { resolve(null); } // extension was reloaded; this page is orphaned
  });

  for (const ev of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'scroll']) {
    addEventListener(ev, () => { lastInput = Date.now(); }, { capture: true, passive: true });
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
    host = document.createElement('threshold-ui');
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
      p.textContent = line;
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

  function renderTimer() {
    if (!status || status.state !== 'open') { timerEl.hidden = true; return; }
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

  const ytVideoId = () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null);
  const ytVideo = () => document.querySelector('#movie_player video, video.html5-main-video') || document.querySelector('video');
  const ytAd = () => !!document.querySelector('.html5-video-player.ad-showing');
  const ytTitle = () => {
    const h = document.querySelector('ytd-watch-metadata h1, h1.title');
    return (h && h.textContent.trim()) || document.title.replace(/ - YouTube$/, '').trim();
  };
  function ytDuration(id) {
    const v = ytVideo();
    if (!v || ytAd() || !isFinite(v.duration) || v.duration <= 0) return 0;
    const flexy = document.querySelector('ytd-watch-flexy[video-id]');
    if (flexy && flexy.getAttribute('video-id') !== id) return 0; // player still on the previous video
    return v.duration;
  }

  function leaveVideo() {
    if (history.length > 1) history.back();
    else location.href = `${location.origin}/`;
  }

  async function maybeShowVideoGate(id) {
    if (gateShownFor === id) return;
    gateShownFor = id;
    // Wait (up to ~6 s) for the player to know the length and title.
    let duration = 0;
    for (let i = 0; i < 12 && ytVideoId() === id; i++) {
      duration = ytDuration(id);
      if (duration) break;
      await new Promise(r => setTimeout(r, 500));
    }
    if (ytVideoId() !== id || gateFor !== id || overlayKind === 'state') return;
    const info = await send({ type: 'videoInfo', groupId: group.id, videoId: id });
    if (!info) return;
    if (info.approved) { approve(id, false); return; }
    applyStatus(info.status);
    if (overlayKind === 'state') return;
    const left = info.status.leftSeconds;
    const title = ytTitle();
    const cost = duration ? Math.max(0, duration - info.charged) : 0;
    const lines = [];
    const buttons = [];
    if (!duration) {
      lines.push(`Length unknown. You have ${fmtMin(left)} left today.`);
      buttons.push({ label: 'Watch', primary: true, onClick: () => approve(id, true, title, 0) });
    } else if (cost <= left) {
      lines.push(`This video is ${fmtMin(duration)}${info.charged ? ` (${fmtMin(cost)} still to count)` : ''}.`);
      lines.push(`You have ${fmtMin(left)} left today; it would leave you ${fmtMin(left - cost)}.`);
      buttons.push({ label: 'Watch', primary: true, onClick: () => approve(id, true, title, duration) });
    } else {
      lines.push(`This video is ${fmtMin(duration)}, and you have ${fmtMin(left)} left today.`);
      buttons.push({ label: `Watch the first ${fmtMin(left)}`, primary: true, onClick: () => approve(id, true, title, duration) });
      buttons.push({
        label: 'Save for later',
        onClick: async () => {
          await send({ type: 'saveForLater', videoId: id, title, url: location.href, duration });
          leaveVideo();
        },
      });
    }
    buttons.push({ label: 'Not now', onClick: leaveVideo });
    showCover('video', { title: 'Watch this video?', subtitle: title, lines, buttons });
  }

  async function approve(id, tell, title, duration) {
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
      gateFor = id && !approved.has(id) ? id : null;
    }
    const v = ytVideo();
    if (gateFor && overlayKind !== 'state') maybeShowVideoGate(gateFor);
    if (overlayKind || gateFor) { pauseAllMedia(); if (v) lastTime = v.currentTime; return; }

    if (id && v && !v.paused && !ytAd()) {
      const t = v.currentTime;
      const delta = lastTime == null ? 0 : t - lastTime;
      // Count minutes of video played. A jump bigger than the playback speed
      // allows is a seek, which doesn't count.
      if (delta > 0 && delta <= Math.max(4.5, v.playbackRate * 1.6)) pendingVideoSeconds += delta;
      lastTime = t;
      const d = ytDuration(id);
      if (d && pendingVideoMeta) pendingVideoMeta.duration = d;
    } else if (id) {
      // On a video page, nothing counts while the video isn't playing.
      if (v) lastTime = v.currentTime;
    } else if (visibleAndFocused() && Date.now() - lastInput < IDLE_MS) {
      // Home page, search, channels: browsing time, at the group's browsing rate.
      pendingBrowseSeconds += 1;
    }
  }

  function youtubeSetup() {
    // Keep a gated or covered video from playing, however play was triggered.
    document.addEventListener('play', e => {
      if (overlayKind || (gateFor && gateFor === ytVideoId())) e.target.pause();
    }, true);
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

  function tick() {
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

  async function start() {
    const res = await send({ type: 'hello', url: location.href });
    if (!res || !res.limited) return;
    group = res.group;
    buildUi();
    if (group.type === 'youtube') youtubeSetup();
    applyStatus(res.status);
    setInterval(tick, 1000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') report(true); });
  }

  start();
})();
