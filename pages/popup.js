import { formatMinutes, formatClock, formatDuration } from '../src/lib/core.js';

const $ = id => document.getElementById(id);

function describe(g) {
  if (g.state === 'closed') return `Closed until ${formatClock(g.opensAt)} ${g.opensDay}`;
  if (g.state === 'done') return 'Done for today';
  if (g.sessionLeftSeconds != null) return `Session: ${formatDuration(g.sessionLeftSeconds)} left${g.intent ? ` · ${g.intent}` : ''}`;
  if (g.type === 'session') return `${g.opensToday} open${g.opensToday === 1 ? '' : 's'} today`;
  return 'Asks before each video';
}

async function init() {
  const info = await chrome.runtime.sendMessage({ type: 'overview' });
  const box = $('groups');
  for (const g of info.groups) {
    const pct = g.budgetSeconds ? Math.max(0, Math.min(100, (g.leftSeconds / g.budgetSeconds) * 100)) : 0;
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<div class="top"><span></span><span></span></div><div class="small muted"></div><div class="bar"><div></div></div>`;
    row.querySelector('.top span:first-child').textContent = g.groupName;
    row.querySelector('.top span:last-child').textContent = `${formatMinutes(g.leftSeconds)} left`;
    row.querySelector('.small').textContent = describe(g);
    const fill = row.querySelector('.bar div');
    fill.style.width = `${pct}%`;
    if (g.leftSeconds <= 300) fill.className = 'low';
    box.append(row);
  }
  if (info.saved.length) $('saved').textContent = `${info.saved.length} video${info.saved.length === 1 ? '' : 's'} saved for later (see settings).`;
  if (info.nightMode) $('saved').textContent += ' Night mode is on.';
  $('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('incognito').hidden = await chrome.extension.isAllowedIncognitoAccess();
}

init();
