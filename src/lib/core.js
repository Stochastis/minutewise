// Pure rule logic shared by the background worker and the extension pages.
// Nothing in here touches chrome.* APIs, so it can be tested in plain Node.

export const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const weekdayHours = { open: '12:00', close: '22:30' };
const weekendHours = { open: '07:00', close: '22:30' };
const standardHours = () => [weekendHours, weekdayHours, weekdayHours, weekdayHours, weekdayHours, weekdayHours, weekendHours]
  .map(h => ({ ...h }));

export function defaultConfig() {
  return {
    version: 1,
    dayResetHour: 4,
    gateWaitSeconds: 5,
    settingsWaitMinutes: 5,
    nightMode: { enabled: true, start: '21:30', end: '06:00', waitMultiplier: 2 },
    groups: [
      {
        id: 'social',
        name: 'Social',
        type: 'session',
        sites: ['instagram.com', 'facebook.com', 'x.com', 'twitter.com'],
        budgets: [20, 15, 15, 15, 15, 15, 20], // minutes, Sunday first
        sessionChoices: [5, 10],
        hoursEnabled: true,
        hours: standardHours(),
      },
      {
        id: 'youtube',
        name: 'YouTube',
        type: 'youtube',
        sites: ['youtube.com', 'youtu.be'],
        budgets: [120, 60, 60, 60, 60, 60, 120],
        sessionChoices: [],
        hoursEnabled: true,
        hours: standardHours(),
        youtube: { browsingRate: 0.5, blockShorts: true, channels: [] },
      },
    ],
  };
}

// ---------- time helpers ----------

export function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
}

export function formatClock(hhmm) {
  const mins = toMinutes(hhmm);
  if (mins >= 1440) return 'midnight';
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h === 12 && m === 0) return 'noon';
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m ? `${h12}:${String(m).padStart(2, '0')} ${suffix}` : `${h12} ${suffix}`;
}

export function formatDuration(seconds) {
  seconds = Math.max(0, Math.round(seconds));
  const m = Math.floor(seconds / 60), s = seconds % 60;
  if (m >= 60) return `${Math.floor(m / 60)} h ${m % 60} min`;
  if (m >= 10) return `${m} min`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatMinutes(seconds) {
  const m = Math.max(0, Math.round(seconds / 60));
  if (m >= 60) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
  return `${m} min`;
}

// A "day" runs from the reset hour (4 AM by default) to the next one,
// so a 12:30 AM scroll still belongs to the previous day.
export function dayKeyFor(ms, resetHour) {
  const d = new Date(ms - resetHour * 3600 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function weekdayOfDayKey(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
}

export function nextResetMs(ms, resetHour) {
  const d = new Date(ms);
  const reset = new Date(d.getFullYear(), d.getMonth(), d.getDate(), resetHour, 0, 0, 0);
  if (reset.getTime() <= ms) reset.setDate(reset.getDate() + 1);
  return reset.getTime();
}

export function budgetSeconds(group, dayKey) {
  return (Number(group.budgets[weekdayOfDayKey(dayKey)]) || 0) * 60;
}

// Closed hours use the real clock. hours[weekday] = { open, close } is the
// window the group is allowed in on that calendar day.
export function closedStatus(group, ms) {
  if (!group.hoursEnabled) return { closed: false };
  const d = new Date(ms);
  const today = group.hours[d.getDay()];
  const nowMin = d.getHours() * 60 + d.getMinutes();
  const open = toMinutes(today.open), close = toMinutes(today.close);
  if (nowMin < open) return { closed: true, opensAt: today.open, opensDay: 'today' };
  if (nowMin >= close) {
    const tomorrow = group.hours[(d.getDay() + 1) % 7];
    return { closed: true, opensAt: tomorrow.open, opensDay: 'tomorrow' };
  }
  return { closed: false, closesAt: today.close };
}

// Night mode window, e.g. 21:30 to 06:00, may cross midnight.
export function nightModeActive(config, ms) {
  const n = config.nightMode;
  if (!n || !n.enabled) return false;
  const d = new Date(ms);
  const now = d.getHours() * 60 + d.getMinutes();
  const s = toMinutes(n.start), e = toMinutes(n.end);
  return s <= e ? now >= s && now < e : now >= s || now < e;
}

export function settingsWaitSeconds(config, ms) {
  const base = Number(config.settingsWaitMinutes) * 60;
  return nightModeActive(config, ms) ? base * (Number(config.nightMode.waitMultiplier) || 2) : base;
}

// ---------- sites ----------

export function normalizeDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z]+:\/\//, '').split('/')[0].split('?')[0].split('#')[0].split(':')[0];
  s = s.replace(/^www\./, '').replace(/^m\./, '');
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
}

export function hostMatches(host, domain) {
  host = String(host || '').toLowerCase();
  return host === domain || host.endsWith('.' + domain);
}

export function findGroupForUrl(config, url) {
  let host;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    host = u.hostname;
  } catch { return null; }
  return config.groups.find(g => g.sites.some(d => hostMatches(host, d))) || null;
}

// ---------- tightening vs loosening ----------

// ---------- special YouTube channels ----------
// An entry: { key: '@handle' or 'UC…' channel id, name, mode: 'cheap' | 'free',
// maxAgeDays: number, or null for any age }. Cheap videos count at half rate,
// free ones not at all, but only while the video is newer than maxAgeDays.

export const CHANNEL_RATES = { cheap: 0.5, free: 0 };

// Accepts a channel link (youtube.com/@name, youtube.com/channel/UC…), an
// @handle or a bare channel id. Returns the key, or null.
export function parseChannelInput(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  const m = s.match(/youtube\.com\/(@[\w.\-%]+|channel\/(UC[\w-]{22}))/i);
  if (m) s = m[2] || m[1];
  s = decodeURIComponent(s);
  if (/^UC[\w-]{22}$/.test(s)) return s;
  if (/^@[\w.\-\u00C0-\uFFFF]{1,100}$/.test(s)) return s.toLowerCase();
  if (/^[\w.\-]{3,100}$/.test(s)) return `@${s.toLowerCase()}`;
  return null;
}

export function channelMatches(entry, meta) {
  if (!entry || !meta) return false;
  if (entry.key.startsWith('UC')) return meta.channelId === entry.key;
  return !!meta.handle && `@${String(meta.handle).replace(/^@/, '')}`.toLowerCase() === entry.key;
}

// What a video costs per minute watched, given its channel and upload date.
export function videoRate(group, meta, nowMs = Date.now()) {
  const channels = (group.youtube && group.youtube.channels) || [];
  const entry = channels.find(c => channelMatches(c, meta));
  if (!entry) return { rate: 1 };
  const name = entry.name || ''; // the prompt falls back to the channel's name on YouTube, then the key
  if (entry.maxAgeDays) {
    const published = meta.publishDate ? Date.parse(meta.publishDate) : NaN;
    if (!isFinite(published)) return { rate: 1, channel: name, key: entry.key, mode: entry.mode, note: 'upload date unknown, so it counts normally' };
    const ageDays = (nowMs - published) / 86400000;
    if (ageDays > entry.maxAgeDays) {
      return { rate: 1, channel: name, key: entry.key, mode: entry.mode, note: `older than ${entry.maxAgeDays} days, so it counts normally` };
    }
  }
  return { rate: CHANNEL_RATES[entry.mode] ?? 1, channel: name, key: entry.key, mode: entry.mode };
}

// Returns plain-language reasons a new config is looser than the old one.
// An empty list means the change only tightens (or is neutral) and can be
// saved straight away.
export function loosenings(a, b) {
  const r = [];
  if (Number(b.dayResetHour) !== Number(a.dayResetHour)) r.push('Day reset time changed');
  if (Number(b.settingsWaitMinutes) < Number(a.settingsWaitMinutes)) r.push('Settings wait shortened');
  if (Number(b.gateWaitSeconds) < Number(a.gateWaitSeconds)) r.push('Gate wait shortened');
  if (nightLooser(a.nightMode, b.nightMode)) r.push('Night mode weakened');

  for (const oldG of a.groups) {
    const newG = b.groups.find(g => g.id === oldG.id);
    if (!newG) { r.push(`Removed group "${oldG.name}"`); continue; }
    const label = `"${newG.name}"`;
    if (newG.type !== oldG.type) r.push(`${label}: type changed`);
    const removed = oldG.sites.filter(s => !newG.sites.includes(s));
    if (removed.length) r.push(`${label}: removed ${removed.join(', ')}`);
    const raised = DAYS.filter((_, i) => Number(newG.budgets[i]) > Number(oldG.budgets[i]));
    if (raised.length) r.push(`${label}: budget raised (${dayList(raised)})`);
    if (oldG.type === 'session' && Math.max(0, ...newG.sessionChoices) > Math.max(0, ...oldG.sessionChoices)) {
      r.push(`${label}: longer session allowed`);
    }
    if (oldG.hoursEnabled && !newG.hoursEnabled) r.push(`${label}: closed hours turned off`);
    if (oldG.hoursEnabled && newG.hoursEnabled) {
      const widened = DAYS.filter((_, i) => {
        const h = oldG.hours[i], n = newG.hours[i];
        return toMinutes(n.open) < toMinutes(h.open) || toMinutes(n.close) > toMinutes(h.close);
      });
      if (widened.length) r.push(`${label}: open hours widened (${dayList(widened)})`);
    }
    if (oldG.youtube && newG.youtube) {
      if (Number(newG.youtube.browsingRate) < Number(oldG.youtube.browsingRate)) r.push(`${label}: browsing counts less`);
      if (oldG.youtube.blockShorts && !newG.youtube.blockShorts) r.push(`${label}: Shorts unblocked`);
      const oldCh = oldG.youtube.channels || [];
      for (const c of newG.youtube.channels || []) {
        const name = c.name || c.key;
        const o = oldCh.find(x => x.key === c.key);
        if (!o) { r.push(`${label}: special channel added (${name}, ${c.mode})`); continue; }
        if ((CHANNEL_RATES[c.mode] ?? 1) < (CHANNEL_RATES[o.mode] ?? 1)) r.push(`${label}: ${name} changed to ${c.mode}`);
        if (o.maxAgeDays && (!c.maxAgeDays || c.maxAgeDays > o.maxAgeDays)) r.push(`${label}: ${name} allows older videos`);
      }
    }
  }
  return r;
}

const dayList = days => (days.length === 7 ? 'every day' : days.join(', '));

function nightLooser(a, b) {
  if (!a || !a.enabled) return false;
  if (!b || !b.enabled) return true;
  if (Number(b.waitMultiplier) < Number(a.waitMultiplier)) return true;
  // Compare windows measured from noon so overnight windows are continuous.
  const off = t => (toMinutes(t) - 720 + 1440) % 1440;
  return off(b.start) > off(a.start) || off(b.end) < off(a.end);
}

// Basic shape checks so a bad form value can't break the worker.
export function validateConfig(c) {
  const errors = [];
  if (!Array.isArray(c.groups)) errors.push('No groups');
  const seen = new Set();
  for (const g of c.groups || []) {
    if (!g.name || !String(g.name).trim()) errors.push('A group has no name');
    if (!Array.isArray(g.budgets) || g.budgets.length !== 7 || g.budgets.some(v => !(Number(v) >= 0))) errors.push(`"${g.name}": budgets must be 7 numbers`);
    if (!g.sites.length) errors.push(`"${g.name}": add at least one site`);
    for (const s of g.sites) {
      if (seen.has(s)) errors.push(`${s} is in more than one group`);
      seen.add(s);
    }
    for (const c of (g.youtube && g.youtube.channels) || []) {
      if (!c.key || parseChannelInput(c.key) !== c.key) errors.push(`"${g.name}": "${c.key}" isn't a channel @handle or id`);
      if (!(c.mode in CHANNEL_RATES)) errors.push(`"${g.name}": ${c.key} must be cheap or free`);
      if (c.maxAgeDays !== null && !(Number(c.maxAgeDays) > 0)) errors.push(`"${g.name}": ${c.key} needs a maximum age above 0 days, or none`);
    }
    const keys = ((g.youtube && g.youtube.channels) || []).map(c => c.key);
    if (new Set(keys).size !== keys.length) errors.push(`"${g.name}": a channel is listed twice`);
    if (g.type === 'session' && !g.sessionChoices.length) errors.push(`"${g.name}": add at least one session length`);
    for (const h of g.hours || []) {
      if (!/^\d{2}:\d{2}$/.test(h.open) || !/^\d{2}:\d{2}$/.test(h.close)) errors.push(`"${g.name}": times must look like 07:00`);
      else if (toMinutes(h.open) >= toMinutes(h.close)) errors.push(`"${g.name}": opening time must be before closing time`);
    }
  }
  return errors;
}
