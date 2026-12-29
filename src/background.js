import {
  defaultConfig, dayKeyFor, budgetSeconds, closedStatus, findGroupForUrl,
  loosenings, validateConfig, settingsWaitSeconds, nightModeActive, nextResetMs, formatClock, videoRate,
} from './lib/core.js';

// ---------- state ----------
// Everything lives in chrome.storage.local and is mirrored in S while the
// worker is awake. Keys: config, usage, opens, videos, sessions, saved, log.

const S = {};
const KEYS = ['config', 'usage', 'opens', 'videos', 'sessions', 'saved', 'log'];
const lastCounted = {}; // groupId -> ms, so two tabs never count the same second twice

const ready = (async () => {
  const got = await chrome.storage.local.get(KEYS);
  S.config = got.config || defaultConfig();
  S.usage = got.usage || {};
  S.opens = got.opens || {};
  S.videos = got.videos || {};
  S.sessions = got.sessions || {};
  S.saved = got.saved || [];
  S.log = got.log || [];
  if (!got.config) {
    // First run: save the starting rules and show the settings page.
    await save('config');
    chrome.tabs.create({ url: chrome.runtime.getURL('pages/options.html?welcome=1') });
  }
})();

function save(...keys) {
  const out = {};
  for (const k of keys) out[k] = S[k];
  return chrome.storage.local.set(out);
}

// ---------- diagnostics ----------
// One storage key per entry ('diag:<time>:...'); pages on YouTube write their
// own entries the same way. Settings → Diagnostics reads and copies them.

let diagSeq = 0;
function diag(ev, data = {}) {
  const t = Date.now();
  chrome.storage.local.set({ [`diag:${t}:bg:${diagSeq++}`]: { t, src: 'bg', ev, ...data } }).catch(() => {});
}

async function pruneDiag() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter(k => k.startsWith('diag:')).sort((a, b) => all[a].t - all[b].t);
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const drop = keys.filter((k, i) => all[k].t < cutoff || i < keys.length - 1500);
  if (drop.length) await chrome.storage.local.remove(drop);
}

const isYouTube = url => { try { return /(^|\.)youtube\.com$/.test(new URL(url).hostname); } catch { return false; } };
const pageRef = url => { try { const u = new URL(url); return u.pathname === '/watch' ? `watch?v=${u.searchParams.get('v')}` : u.pathname; } catch { return String(url).slice(0, 80); } };

// Watch YouTube tabs load, and note any that never check in.
const checkIns = {};     // tabId -> time of the last check-in
const loadingSince = {}; // tabId -> time the current load started
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  const url = info.url || tab.url || tab.pendingUrl || '';
  if (!isYouTube(url) || !info.status) return;
  diag(`tab ${info.status}`, { tab: tabId, page: pageRef(url), active: tab.active, discarded: tab.discarded, frozen: tab.frozen });
  if (info.status === 'loading') loadingSince[tabId] = Date.now();
  if (info.status === 'complete') {
    const since = loadingSince[tabId] || 0;
    setTimeout(() => {
      if (!(checkIns[tabId] >= since)) diag('NO CHECK-IN from this tab', { tab: tabId, page: pageRef(url) });
    }, 5000);
  }
});

function addLog(type, detail) {
  S.log.push({ at: Date.now(), type, detail });
  if (S.log.length > 500) S.log.splice(0, S.log.length - 500);
  save('log');
}

const today = (now = Date.now()) => dayKeyFor(now, S.config.dayResetHour);
const groupById = id => S.config.groups.find(g => g.id === id);
const usedSeconds = (gid, dk = today()) => (S.usage[dk] && S.usage[dk][gid]) || 0;
const leftSeconds = (g, now = Date.now()) => Math.max(0, budgetSeconds(g, today(now)) - usedSeconds(g.id, today(now)));
const opensToday = gid => (S.opens[today()] && S.opens[today()][gid]) || 0;

function sessionFor(gid, now = Date.now()) {
  const s = S.sessions[gid];
  return s && s.endsAt > now ? s : null;
}

// The one decision everything else follows: may this group be used right now?
function groupState(g, now = Date.now()) {
  const closed = closedStatus(g, now);
  if (closed.closed) return { state: 'closed', opensAt: closed.opensAt, opensDay: closed.opensDay };
  if (leftSeconds(g, now) <= 0) return { state: 'done' };
  if (g.type === 'session' && !sessionFor(g.id, now)) return { state: 'gate' };
  return { state: 'open' };
}

function statusFor(g, now = Date.now()) {
  const st = groupState(g, now);
  const s = sessionFor(g.id, now);
  return {
    ...st,
    groupId: g.id,
    groupName: g.name,
    type: g.type,
    leftSeconds: leftSeconds(g, now),
    usedSeconds: usedSeconds(g.id, today(now)),
    budgetSeconds: budgetSeconds(g, today(now)),
    sessionLeftSeconds: s ? Math.max(0, (s.endsAt - now) / 1000) : null,
    intent: s ? s.intent : '',
    resetAt: formatClock(`${String(S.config.dayResetHour).padStart(2, '0')}:00`),
  };
}

// ---------- redirect rules ----------
// Gated or blocked sites are redirected before they load, using
// declarativeNetRequest. The original URL rides along after the '#'.

let lastRulesSig = '';

async function syncRules() {
  await ready;
  const now = Date.now();
  const rules = [];
  let id = 1;
  for (const g of S.config.groups) {
    const st = groupState(g, now).state;
    if (st === 'open' || !g.sites.length) { id += 2; continue; }
    const page = st === 'gate' ? 'pages/gate.html' : `pages/done.html?g=${encodeURIComponent(g.id)}`;
    rules.push({
      id: id++,
      priority: 1,
      action: { type: 'redirect', redirect: { regexSubstitution: `${chrome.runtime.getURL(page)}#\\0` } },
      condition: { regexFilter: '^.+$', requestDomains: g.sites, resourceTypes: ['main_frame'] },
    });
    id++;
  }
  // Shorts stay blocked even while YouTube itself is open.
  for (const g of S.config.groups) {
    if (g.type === 'youtube' && g.youtube && g.youtube.blockShorts) {
      rules.push({
        id: 1000 + rules.length,
        priority: 2,
        action: { type: 'redirect', redirect: { regexSubstitution: `${chrome.runtime.getURL(`pages/done.html?g=${encodeURIComponent(g.id)}&why=shorts`)}#\\0` } },
        condition: { regexFilter: '^https?://([^/]*\\.)?youtube\\.com/shorts/.*$', resourceTypes: ['main_frame'] },
      });
    }
  }
  const sig = JSON.stringify(rules);
  if (sig === lastRulesSig) return;
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.map(r => r.id),
    addRules: rules,
  });
  lastRulesSig = sig;
}

// ---------- time counting ----------

function addUsage(gid, seconds, now) {
  const dk = today(now);
  S.usage[dk] = S.usage[dk] || {};
  const before = S.usage[dk][gid] || 0;
  S.usage[dk][gid] = before + seconds;
  return before;
}

// Clamp reported seconds to real elapsed time for this group, so two tabs
// on the same group never count double.
function clampToWall(gid, seconds, now) {
  if (!(seconds > 0)) return 0;
  const last = lastCounted[gid] || 0;
  const allowed = Math.min(seconds, Math.max(0, (now - last) / 1000));
  if (allowed > 0) lastCounted[gid] = now;
  return allowed;
}

async function onUsage(msg) {
  const g = groupById(msg.groupId);
  if (!g) return null;
  const now = Date.now();
  const stateBefore = groupState(g, now).state;
  if (stateBefore === 'open') {
    let add = 0;
    if (g.type === 'youtube') {
      const rate = g.youtube ? Number(g.youtube.browsingRate) : 1;
      add += clampToWall(g.id + ':browse', msg.browseSeconds, now) * rate;
      if (msg.video && msg.video.id && msg.video.seconds > 0) {
        const dk = today(now);
        S.videos[dk] = S.videos[dk] || {};
        const v = S.videos[dk][msg.video.id] || (S.videos[dk][msg.video.id] = { charged: 0, approved: true });
        if (msg.video.duration > 0) v.duration = msg.video.duration;
        // Video minutes, capped at the runtime: rewatching or 2x speed
        // never changes what a video costs. 'charged' is minutes of video
        // watched; the budget pays them at the channel's rate (special
        // channels count at half rate or not at all).
        const room = v.duration > 0 ? Math.max(0, v.duration - v.charged) : Infinity;
        const watched = Math.min(msg.video.seconds, room);
        const { rate } = videoRate(g, msg.video, now);
        v.charged += watched;
        add += watched * rate;
        save('videos');
      }
    } else {
      add = clampToWall(g.id, msg.seconds, now);
    }
    if (add > 0) {
      addUsage(g.id, add, now);
      await save('usage');
    }
  }
  const status = statusFor(g, now);
  if (status.state !== stateBefore) await syncRules();
  return status;
}

// ---------- sessions ----------

async function startSession(msg, tabId) {
  const g = findGroupForUrl(S.config, msg.url);
  if (!g || g.type !== 'session') return { ok: false };
  const now = Date.now();
  const st = groupState(g, now).state;
  if (st === 'closed' || st === 'done') return { ok: false, state: st };
  const minutes = Math.max(1, Math.min(Number(msg.minutes) || 5, Math.ceil(leftSeconds(g, now) / 60)));
  S.sessions[g.id] = { startedAt: now, endsAt: now + minutes * 60000, intent: String(msg.intent || '').slice(0, 120) };
  const dk = today(now);
  S.opens[dk] = S.opens[dk] || {};
  S.opens[dk][g.id] = (S.opens[dk][g.id] || 0) + 1;
  await save('sessions', 'opens');
  chrome.alarms.create(`session-end:${g.id}`, { when: S.sessions[g.id].endsAt + 500 });
  await syncRules();
  if (tabId != null) await chrome.tabs.update(tabId, { url: msg.url });
  return { ok: true };
}

async function endSession(gid) {
  if (!S.sessions[gid]) return;
  delete S.sessions[gid];
  await save('sessions');
  await syncRules();
}

// A session also ends once no tab of its group is open, so every new visit
// goes back through the gate.
async function endSessionsWithNoTabs() {
  const active = Object.keys(S.sessions).filter(gid => sessionFor(gid));
  if (!active.length) return;
  const tabs = await chrome.tabs.query({});
  for (const gid of active) {
    const g = groupById(gid);
    const open = g && tabs.some(t => [t.url, t.pendingUrl].some(u => u && findGroupForUrl(S.config, u) === g));
    if (!open) await endSession(gid);
  }
}

// ---------- housekeeping ----------

function prune() {
  const keep = (obj, days) => {
    const cutoff = dayKeyFor(Date.now() - days * 86400000, S.config.dayResetHour);
    for (const k of Object.keys(obj)) if (k < cutoff) delete obj[k];
  };
  keep(S.usage, 90);
  keep(S.opens, 90);
  keep(S.videos, 7);
  for (const [gid, s] of Object.entries(S.sessions)) if (s.endsAt <= Date.now()) delete S.sessions[gid];
  save('usage', 'opens', 'videos', 'sessions');
}

chrome.runtime.onInstalled.addListener(async details => {
  await ready;
  diag('extension installed or updated', { reason: details.reason, version: chrome.runtime.getManifest().version });
  await syncRules();
});

chrome.runtime.onStartup.addListener(async () => {
  await ready;
  diag('browser started');
  prune();
  await syncRules();
});

chrome.alarms.create('tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async alarm => {
  await ready;
  if (alarm.name.startsWith('session-end:')) {
    const gid = alarm.name.slice('session-end:'.length);
    if (S.sessions[gid] && S.sessions[gid].endsAt <= Date.now()) await endSession(gid);
    return;
  }
  if (alarm.name === 'tick') {
    pruneDiag();
    for (const [gid, s] of Object.entries(S.sessions)) if (s.endsAt <= Date.now()) await endSession(gid);
    await endSessionsWithNoTabs();
    await syncRules();
  }
});

chrome.tabs.onRemoved.addListener(() => { ready.then(endSessionsWithNoTabs); });

// ---------- messages ----------

const handlers = {
  // Content script on any page: is this site limited?
  async hello(msg, sender) {
    const g = findGroupForUrl(S.config, msg.url);
    if (sender.tab && isYouTube(msg.url)) {
      checkIns[sender.tab.id] = Date.now();
      diag('check-in received', { tab: sender.tab.id, load: msg.load, page: pageRef(msg.url), limited: !!g });
    }
    if (!g) return { limited: false };
    return { limited: true, group: { id: g.id, name: g.name, type: g.type, youtube: g.youtube || null }, status: statusFor(g) };
  },
  usage: msg => onUsage(msg),
  async status(msg) {
    const g = groupById(msg.groupId);
    return g ? statusFor(g) : null;
  },
  async gateInfo(msg) {
    const g = findGroupForUrl(S.config, msg.url);
    if (!g) return { limited: false };
    return {
      limited: true,
      status: statusFor(g),
      opensToday: opensToday(g.id),
      sessionChoices: g.sessionChoices,
      gateWaitSeconds: S.config.gateWaitSeconds,
    };
  },
  startSession: (msg, sender) => startSession(msg, sender.tab && sender.tab.id),
  async doneInfo(msg) {
    const g = groupById(msg.groupId);
    return g ? statusFor(g) : null;
  },
  async closeTab(msg, sender) {
    if (sender.tab) await chrome.tabs.remove(sender.tab.id);
    return { ok: true };
  },

  // YouTube per-video gate
  async videoInfo(msg, sender) {
    diag('video info asked', { tab: sender.tab && sender.tab.id, video: msg.videoId });
    const g = groupById(msg.groupId);
    if (!g) return null;
    const v = (S.videos[today()] || {})[msg.videoId];
    const cost = videoRate(g, msg.channel || {});
    diag('video rate', { tab: sender.tab && sender.tab.id, video: msg.videoId, channel: msg.channel, ...cost });
    return { cost, approved: !!(v && v.approved), charged: v ? v.charged : 0, status: statusFor(g) };
  },
  async approveVideo(msg, sender) {
    diag('video approved', { tab: sender.tab && sender.tab.id, video: msg.videoId });
    const dk = today();
    S.videos[dk] = S.videos[dk] || {};
    const v = S.videos[dk][msg.videoId] || (S.videos[dk][msg.videoId] = { charged: 0 });
    Object.assign(v, { approved: true, title: msg.title || v.title || '', duration: msg.duration || v.duration || 0 });
    await save('videos');
    return { ok: true };
  },
  async saveForLater(msg) {
    if (!S.saved.some(s => s.videoId === msg.videoId)) {
      S.saved.unshift({ videoId: msg.videoId, title: msg.title || '', url: msg.url, duration: msg.duration || 0, savedAt: Date.now() });
      await save('saved');
    }
    return { ok: true };
  },
  async removeSaved(msg) {
    S.saved = S.saved.filter(s => s.videoId !== msg.videoId);
    await save('saved');
    return { ok: true };
  },

  // Popup and settings
  async overview() {
    const now = Date.now();
    return {
      groups: S.config.groups.map(g => ({ ...statusFor(g, now), opensToday: opensToday(g.id) })),
      saved: S.saved,
      nightMode: nightModeActive(S.config, now),
      settingsWaitSeconds: settingsWaitSeconds(S.config, now),
      nextReset: nextResetMs(now, S.config.dayResetHour),
    };
  },
  async getConfig() {
    return { config: S.config, log: S.log.slice(-100).reverse(), saved: S.saved, settingsWaitSeconds: settingsWaitSeconds(S.config, Date.now()) };
  },
  async checkConfig(msg) {
    return { errors: validateConfig(msg.config), loosenings: loosenings(S.config, msg.config) };
  },
  async saveConfig(msg) {
    const errors = validateConfig(msg.config);
    if (errors.length) return { ok: false, errors };
    const reasons = loosenings(S.config, msg.config);
    if (reasons.length && !msg.unlocked) return { ok: false, needsWait: true, loosenings: reasons };
    S.config = msg.config;
    await save('config');
    addLog('settings', reasons.length ? `Loosened after the wait: ${reasons.join('; ')}` : 'Saved (tightened or unchanged)');
    lastRulesSig = '';
    await syncRules();
    return { ok: true };
  },
  async logEvent(msg) {
    addLog(msg.kind, msg.detail);
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = handlers[msg && msg.type];
  if (!h) return false;
  ready.then(() => h(msg, sender)).then(sendResponse, err => {
    console.error('Minutewise:', msg.type, err);
    sendResponse(null);
  });
  return true;
});

ready.then(syncRules);
