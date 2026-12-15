import { formatMinutes } from '../src/lib/core.js';

const target = location.hash.slice(1);
const $ = id => document.getElementById(id);
const ordinal = n => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : (n % 10 < 4 ? n % 10 : 0)] || 'th'}`;

let waitLeft = 0;
let waitTotal = 0;
let timer = null;

function host(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

async function neverMind() {
  // Going back returns to wherever you came from; with nowhere to go, close the tab.
  if (history.length > 1) history.back();
  else chrome.runtime.sendMessage({ type: 'closeTab' });
}

function setButtonsEnabled(on) {
  document.querySelectorAll('#choices button').forEach(b => { b.disabled = !on; });
}

function renderCountdown() {
  $('countdown').textContent = waitLeft > 0 ? `Take a breath… ${waitLeft}` : '';
  setButtonsEnabled(waitLeft <= 0);
}

function restartWait() {
  waitLeft = waitTotal;
  renderCountdown();
}

function startWait() {
  clearInterval(timer);
  restartWait();
  timer = setInterval(() => {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (waitLeft > 0) { waitLeft--; renderCountdown(); }
  }, 1000);
}

// Switching tabs or windows restarts the wait.
document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') restartWait(); });
window.addEventListener('blur', restartWait);

async function init() {
  $('nevermind').addEventListener('click', neverMind);
  $('site').textContent = host(target);
  const info = await chrome.runtime.sendMessage({ type: 'gateInfo', url: target });
  if (!info || !info.limited) { location.replace(target); return; }
  const st = info.status;
  if (st.state === 'open') { location.replace(target); return; }
  if (st.state === 'closed' || st.state === 'done') {
    location.replace(`${chrome.runtime.getURL('pages/done.html')}?g=${encodeURIComponent(st.groupId)}#${target}`);
    return;
  }

  document.title = `${st.groupName}: open on purpose?`;
  $('title').textContent = `Open ${st.groupName}?`;
  $('left').textContent = `${formatMinutes(st.leftSeconds)} of ${formatMinutes(st.budgetSeconds)} left today`;
  $('opens').textContent = `This would be your ${ordinal(info.opensToday + 1)} open today.`;

  // Session buttons; one longer than what's left shrinks to fit.
  const leftMin = Math.max(1, Math.floor(st.leftSeconds / 60));
  const choices = [...new Set(info.sessionChoices.map(m => Math.min(Number(m), leftMin)))].sort((a, b) => a - b);
  for (const m of choices) {
    const b = document.createElement('button');
    const label = `Open for ${m} minute${m === 1 ? '' : 's'}`;
    b.textContent = m === leftMin && info.sessionChoices.some(c => Number(c) > leftMin) ? `${label} (all that's left)` : label;
    b.addEventListener('click', async () => {
      setButtonsEnabled(false);
      const res = await chrome.runtime.sendMessage({ type: 'startSession', url: target, minutes: m, intent: $('intent').value.trim() });
      if (!res || !res.ok) location.reload();
    });
    $('choices').append(b);
  }
  waitTotal = Number(info.gateWaitSeconds) || 0;
  startWait();
}

init();
