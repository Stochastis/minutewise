import { DAYS, normalizeDomain, formatMinutes, parseChannelInput } from '../src/lib/core.js';

const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);

let config = null;      // the saved config
let unlocked = false;   // true after a completed wait, until the next save or page close

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'dataset') Object.assign(n.dataset, v);
    else if (k in n) n[k] = v;
    else n.setAttribute(k, v);
  }
  for (const c of children) if (c != null) n.append(c);
  return n;
}

// ---------- render ----------

function renderGroup(g) {
  const card = el('section', { className: 'panel group', dataset: { id: g.id, type: g.type } });
  card.append(el('div', { className: 'group-head' },
    el('input', { type: 'text', className: 'name', value: g.name, 'aria-label': 'Group name' }),
    el('span', { className: 'tag' }, g.type === 'youtube' ? 'Prompt before each video' : 'Sessions'),
    el('button', { className: 'danger remove', textContent: 'Remove group', onclick: () => { card.remove(); markDirty(); } }),
  ));

  const sites = el('label', {}, 'Sites, one per line (subdomains are included)',
    el('textarea', { className: 'sites', value: g.sites.join('\n') }));
  const right = el('div');
  if (g.type === 'session') {
    right.append(el('label', {}, 'Session lengths offered at the gate (minutes, comma separated)',
      el('span', {}, el('input', { type: 'text', className: 'choices', value: g.sessionChoices.join(', ') }))));
  } else {
    const rate = el('select', { className: 'rate' },
      ...[['1', 'Full rate'], ['0.5', 'Half rate'], ['0', 'Not counted']].map(([v, t]) => el('option', { value: v, textContent: t })));
    rate.value = String(g.youtube.browsingRate);
    right.append(
      el('label', {}, 'Browsing (home page, search, comments) counts at', el('span', {}, rate)),
      el('label', { className: 'check', style: 'margin-top: 12px' }, el('input', { type: 'checkbox', className: 'shorts', checked: !!g.youtube.blockShorts }), 'Block Shorts'),
    );
  }
  card.append(el('div', { className: 'grid2' }, sites, right));

  const table = el('table', { className: 'days' });
  table.append(el('tr', {}, el('th', {}, 'Day'), el('th', {}, 'Minutes'), el('th', {}, 'Opens'), el('th', {}, 'Closes')));
  DAYS.forEach((d, i) => table.append(el('tr', {},
    el('td', {}, d),
    el('td', {}, el('input', { type: 'number', min: 0, max: 1440, className: `budget b${i}`, value: g.budgets[i] })),
    el('td', {}, el('input', { type: 'time', className: `open o${i}`, value: g.hours[i].open })),
    el('td', {}, el('input', { type: 'time', className: `close c${i}`, value: g.hours[i].close })))));
  card.append(el('h3', {}, 'Daily budget and open hours'), el('div', { style: 'overflow-x: auto' }, table));
  card.append(el('label', { className: 'check', style: 'margin-top: 10px' },
    el('input', { type: 'checkbox', className: 'hoursEnabled', checked: !!g.hoursEnabled }), 'Close outside the open hours'));
  if (g.type === 'youtube') card.append(renderChannels(g.youtube.channels || []));
  return card;
}

// Special channels: cheap (half rate) or free, for videos newer than a set age.
function channelRow(c) {
  const mode = el('select', { className: 'chan-mode', 'aria-label': 'Counts as' },
    el('option', { value: 'cheap', textContent: 'Cheap (half rate)' }),
    el('option', { value: 'free', textContent: 'Free (not counted)' }));
  mode.value = c.mode;
  const row = el('tr', { className: 'chan-row', dataset: { key: c.key } },
    el('td', {}, el('input', { type: 'text', className: 'chan-name', value: c.name || '', placeholder: c.key, 'aria-label': 'Name' }),
      el('div', { className: 'muted small' }, c.key)),
    el('td', {}, mode),
    el('td', {}, el('input', { type: 'number', min: 1, className: 'chan-age', value: c.maxAgeDays ?? '', placeholder: 'any age', 'aria-label': 'Maximum video age in days' })),
    el('td', {}, el('button', { textContent: 'Remove', onclick: () => { row.remove(); markDirty(); } })));
  return row;
}

function renderChannels(channels) {
  const box = el('div', { className: 'channels' });
  const table = el('table', { className: 'days chan-table' },
    el('tr', {}, el('th', {}, 'Channel'), el('th', {}, 'Counts as'), el('th', {}, 'Only videos newer than (days)'), el('th', {})));
  channels.forEach(c => table.append(channelRow(c)));
  const input = el('input', { type: 'text', className: 'chan-input', placeholder: 'Channel link or @handle', style: 'min-width: 260px' });
  const note = el('span', { className: 'muted small' });
  const add = () => {
    const key = parseChannelInput(input.value);
    if (!key) { note.textContent = 'Paste a link like youtube.com/@name or youtube.com/channel/UC…, or type @name.'; return; }
    if (table.querySelector(`.chan-row[data-key="${CSS.escape(key)}"]`)) { note.textContent = `${key} is already in the list.`; return; }
    table.append(channelRow({ key, name: '', mode: 'cheap', maxAgeDays: 30 }));
    input.value = '';
    note.textContent = '';
    markDirty();
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  box.append(
    el('h3', {}, 'Special channels'),
    el('p', { className: 'muted small' }, 'Videos from these channels count at half rate (cheap) or not at all (free), but only while they are newer than the age you set, so an old back catalogue still counts in full. Adding a channel, making one free or allowing older videos goes through the settings wait.'),
    el('div', { style: 'overflow-x: auto' }, table),
    el('div', { className: 'row', style: 'margin-top: 8px' }, input, el('button', { textContent: 'Add channel', onclick: add }), note));
  return box;
}

function render() {
  const groups = $('groups');
  groups.textContent = '';
  config.groups.forEach(g => groups.append(renderGroup(g)));
  $('gateWaitSeconds').value = config.gateWaitSeconds;
  $('settingsWaitMinutes').value = config.settingsWaitMinutes;
  $('dayResetHour').value = String(config.dayResetHour);
  $('nightEnabled').checked = !!config.nightMode.enabled;
  $('nightStart').value = config.nightMode.start;
  $('nightEnd').value = config.nightMode.end;
  $('nightMultiplier').value = config.nightMode.waitMultiplier;
}

function renderSaved(saved) {
  const ul = $('saved');
  ul.textContent = '';
  if (!saved.length) { ul.append(el('li', { className: 'muted' }, 'Nothing saved. Videos you save from the YouTube prompt show up here.')); return; }
  for (const s of saved) {
    ul.append(el('li', {},
      el('a', { href: s.url, target: '_blank', textContent: s.title || s.url }),
      el('span', { className: 'muted small' }, s.duration ? formatMinutes(s.duration) : ''),
      el('button', { textContent: 'Remove', onclick: async () => { await send({ type: 'removeSaved', videoId: s.videoId }); load(); } })));
  }
}

function renderLog(log) {
  const ul = $('log');
  ul.textContent = '';
  if (!log.length) { ul.append(el('li', { className: 'muted' }, 'No changes yet.')); return; }
  for (const e of log) {
    ul.append(el('li', {}, el('span', {}, e.detail), el('span', { className: 'muted' }, new Date(e.at).toLocaleString())));
  }
}

// ---------- diagnostics ----------

async function diagEntries() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith('diag:')).map(([, v]) => v).sort((a, b) => a.t - b.t);
}

function diagText(entries) {
  const time = t => { const d = new Date(t); return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`; };
  const lines = [
    `Minutewise ${chrome.runtime.getManifest().version} diagnostics, copied ${new Date().toString()}`,
    navigator.userAgent,
    `${entries.length} entries. page = a YouTube tab (each load has its own id); bg = the background worker. vis: v = tab showing, h = hidden.`,
    '',
  ];
  for (const e of entries) {
    const { t, src, ev, load, vis, page, ...rest } = e;
    const who = src === 'page' ? `page ${load} ${vis}` : `bg${load ? ` (from page ${load})` : ''}`;
    const extra = Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
    lines.push(`${time(t)}  ${who}  ${page ? `[${page}] ` : ''}${ev}${extra ? `  ${extra}` : ''}`);
  }
  return lines.join('\n');
}

async function copyDiagnostics() {
  const entries = await diagEntries();
  const text = diagText(entries);
  try {
    await navigator.clipboard.writeText(text);
    $('diag-msg').textContent = `Copied ${entries.length} entries.`;
  } catch {
    // Clipboard refused: show it in a box to copy by hand.
    const ta = el('textarea', { readOnly: true, rows: 12, style: 'width:100%;margin-top:8px;font:12px monospace' });
    ta.value = text;
    $('diag-msg').after(ta);
    ta.select();
    $('diag-msg').textContent = 'Select all and copy the text below.';
  }
}

async function clearDiagnostics() {
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all).filter(k => k.startsWith('diag:')));
  $('diag-msg').textContent = 'Cleared.';
}

// ---------- read the form back into a config ----------

function readForm() {
  const groups = [...document.querySelectorAll('.group')].map(card => {
    const old = config.groups.find(g => g.id === card.dataset.id);
    const type = card.dataset.type;
    const g = {
      id: card.dataset.id,
      name: card.querySelector('.name').value.trim(),
      type,
      sites: [...new Set(card.querySelector('.sites').value.split(/[\s,]+/).map(normalizeDomain).filter(Boolean))],
      budgets: DAYS.map((_, i) => Math.max(0, Math.round(Number(card.querySelector(`.b${i}`).value) || 0))),
      sessionChoices: type === 'session'
        ? [...new Set(card.querySelector('.choices').value.split(/[\s,]+/).map(Number).filter(n => n > 0).map(Math.round))].sort((a, b) => a - b)
        : [],
      hoursEnabled: card.querySelector('.hoursEnabled').checked,
      hours: DAYS.map((_, i) => ({ open: card.querySelector(`.o${i}`).value || '00:00', close: card.querySelector(`.c${i}`).value || '23:59' })),
    };
    if (type === 'youtube') {
      g.youtube = {
        ...(old && old.youtube),
        browsingRate: Number(card.querySelector('.rate').value),
        blockShorts: card.querySelector('.shorts').checked,
        channels: [...card.querySelectorAll('.chan-row')].map(r => {
          const age = r.querySelector('.chan-age').value.trim();
          return {
            key: r.dataset.key,
            name: r.querySelector('.chan-name').value.trim(),
            mode: r.querySelector('.chan-mode').value,
            maxAgeDays: age === '' ? null : Math.max(1, Math.round(Number(age)) || 1),
          };
        }),
      };
    }
    return g;
  });
  return {
    ...config,
    gateWaitSeconds: Math.max(0, Number($('gateWaitSeconds').value) || 0),
    settingsWaitMinutes: Math.max(1, Number($('settingsWaitMinutes').value) || 5),
    dayResetHour: Number($('dayResetHour').value),
    nightMode: {
      enabled: $('nightEnabled').checked,
      start: $('nightStart').value || '21:30',
      end: $('nightEnd').value || '06:00',
      waitMultiplier: Math.max(1, Number($('nightMultiplier').value) || 2),
    },
    groups,
  };
}

// ---------- saving ----------

function message(text, isError = false) {
  $('message').textContent = text;
  $('message').className = isError ? 'error' : 'muted';
}

function markDirty() { message('Unsaved changes.'); }

async function save() {
  const draft = readForm();
  const res = await send({ type: 'saveConfig', config: draft, unlocked });
  if (res.ok) {
    if (unlocked) setUnlocked(false);
    message('Saved.');
    await load();
    return;
  }
  if (res.errors) { message(res.errors.join(' · '), true); return; }
  if (res.needsWait) {
    const ul = $('reasons');
    ul.textContent = '';
    res.loosenings.forEach(r => ul.append(el('li', {}, r)));
    const info = await send({ type: 'overview' });
    const mins = Math.round(info.settingsWaitSeconds / 60);
    $('waitExplain').textContent = `To save them, stay on a ${mins}-minute wait screen${info.nightMode ? ' (doubled: night mode is on)' : ''}. Your edits stay in the form meanwhile.`;
    $('confirm').hidden = false;
  }
}

function setUnlocked(on) {
  unlocked = on;
  $('unlocked').hidden = !on;
  $('lockline').textContent = on
    ? 'Unlocked until you save or close this page.'
    : 'Tightening saves straight away. Loosening needs a wait first.';
}

// ---------- the wait ----------

const wait = { total: 0, left: 0, timer: null, nextCheck: 0, checkDeadline: 0 };

function fmt(s) { return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
const randomCheckDelay = () => 45 + Math.floor(Math.random() * 46); // 45–90 s

function resetWait(note) {
  wait.left = wait.total;
  wait.nextCheck = wait.total - randomCheckDelay();
  wait.checkDeadline = 0;
  $('still').hidden = true;
  $('waitNote').textContent = note || '';
  $('waitClock').textContent = fmt(wait.left);
}

async function startWait() {
  $('confirm').hidden = true;
  const info = await send({ type: 'overview' });
  wait.total = Math.round(info.settingsWaitSeconds);
  resetWait();
  $('wait').hidden = false;
  clearInterval(wait.timer);
  wait.timer = setInterval(waitTick, 1000);
}

function waitTick() {
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
  if (wait.checkDeadline) {
    if (Date.now() > wait.checkDeadline) { resetWait('You missed a "Still here" check, so the timer restarted.'); return; }
  }
  wait.left--;
  $('waitClock').textContent = fmt(Math.max(0, wait.left));
  if (!wait.checkDeadline && wait.left > 10 && wait.left <= wait.nextCheck) showStillHere();
  if (wait.left <= 0 && !wait.checkDeadline) finishWait();
}

function showStillHere() {
  const b = $('still');
  b.style.left = `${10 + Math.random() * 70}%`;
  b.style.top = `${10 + Math.random() * 75}%`;
  b.hidden = false;
  wait.checkDeadline = Date.now() + 10000;
}

$('still').addEventListener('click', () => {
  $('still').hidden = true;
  wait.checkDeadline = 0;
  wait.nextCheck = wait.left - randomCheckDelay();
});

async function finishWait() {
  clearInterval(wait.timer);
  $('wait').hidden = true;
  setUnlocked(true);
  await send({ type: 'logEvent', kind: 'wait', detail: `Completed the ${Math.round(wait.total / 60)}-minute settings wait` });
  message('Unlocked. Press Save to apply your changes.');
}

function cancelWait() {
  clearInterval(wait.timer);
  $('wait').hidden = true;
  message('Wait cancelled. Nothing was saved.');
}

document.addEventListener('visibilitychange', () => {
  if (!$('wait').hidden && document.visibilityState !== 'visible') resetWait('You left the tab, so the timer restarted.');
});
window.addEventListener('blur', () => {
  if (!$('wait').hidden) resetWait('You switched away, so the timer restarted.');
});

// ---------- setup ----------

async function load() {
  const data = await send({ type: 'getConfig' });
  config = data.config;
  render();
  renderSaved(data.saved);
  renderLog(data.log);
}

function addGroup() {
  const g = {
    id: `g${Date.now()}`,
    name: 'New group',
    type: 'session',
    sites: [],
    budgets: [15, 15, 15, 15, 15, 15, 15],
    sessionChoices: [5, 10],
    hoursEnabled: false,
    hours: DAYS.map(() => ({ open: '07:00', close: '22:30' })),
  };
  $('groups').append(renderGroup(g));
  markDirty();
}

for (let h = 0; h < 24; h++) {
  const label = h === 0 ? '12 AM (midnight)' : h < 12 ? `${h} AM` : h === 12 ? '12 PM (noon)' : `${h - 12} PM`;
  $('dayResetHour').append(el('option', { value: String(h), textContent: label }));
}

$('save').addEventListener('click', save);
$('addGroup').addEventListener('click', addGroup);
$('startWait').addEventListener('click', startWait);
$('cancelConfirm').addEventListener('click', async () => { $('confirm').hidden = true; await load(); message('Kept your rules. Unsaved edits were discarded.'); });
$('cancelWait').addEventListener('click', cancelWait);
$('diag-copy').addEventListener('click', copyDiagnostics);
$('diag-clear').addEventListener('click', clearDiagnostics);
document.addEventListener('input', e => { if (e.target.closest('.page')) markDirty(); });

chrome.extension.isAllowedIncognitoAccess().then(ok => { $('incognito').hidden = ok; });
if (new URLSearchParams(location.search).has('welcome')) $('welcome').hidden = false;
load();
