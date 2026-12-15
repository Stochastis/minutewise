import { formatMinutes, formatClock } from '../src/lib/core.js';

const params = new URLSearchParams(location.search);
const groupId = params.get('g');
const why = params.get('why');
const target = location.hash.slice(1);
const $ = id => document.getElementById(id);

$('close').addEventListener('click', () => {
  if (history.length > 1) history.back();
  else chrome.runtime.sendMessage({ type: 'closeTab' });
});
$('close').textContent = history.length > 1 ? 'Go back' : 'Close this tab';
$('retry').addEventListener('click', () => location.replace(target));

async function init() {
  if (why === 'shorts') {
    document.title = 'Shorts are blocked';
    $('title').textContent = 'Shorts are blocked';
    $('line1').textContent = 'YouTube Shorts are turned off in your settings.';
    return;
  }
  const st = await chrome.runtime.sendMessage({ type: 'doneInfo', groupId });
  if (!st) return;
  if (st.state === 'closed') {
    document.title = `${st.groupName} is closed`;
    $('title').textContent = `${st.groupName} is closed`;
    $('line1').textContent = `It opens again at ${formatClock(st.opensAt)} ${st.opensDay}.`;
    $('line2').textContent = `${formatMinutes(st.leftSeconds)} of today's ${formatMinutes(st.budgetSeconds)} left.`;
  } else if (st.state === 'done') {
    document.title = 'Done for today';
    $('title').textContent = 'Done for today';
    $('line1').textContent = `You've used all ${formatMinutes(st.budgetSeconds)} of ${st.groupName} today.`;
    $('line2').textContent = `It resets at ${st.resetAt}.`;
  } else if (target) {
    // Things changed since this page was shown (e.g. the hours opened).
    $('title').textContent = `${st.groupName} is available`;
    $('line1').textContent = '';
    $('retry').hidden = false;
  }
}

init();
