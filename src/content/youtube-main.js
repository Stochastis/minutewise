// Runs inside YouTube's own page (not the extension's isolated world), so it
// can ask YouTube's player directly for the current video's id, title and
// length. The player knows the length as soon as the video page loads, even
// before any video data has been fetched. The content script asks by firing a
// 'threshold:ask' event and reads the answer from a data attribute.
document.addEventListener('threshold:ask', () => {
  const out = {};
  try {
    const p = document.getElementById('movie_player');
    if (p && typeof p.getVideoData === 'function') {
      const d = p.getVideoData() || {};
      out.id = d.video_id || null;
      out.title = d.title || '';
      out.duration = typeof p.getDuration === 'function' ? Number(p.getDuration()) || 0 : 0;
      out.ad = p.classList.contains('ad-showing');
    }
  } catch (e) { /* player not ready */ }
  document.documentElement.dataset.thresholdPlayer = JSON.stringify(out);
});
