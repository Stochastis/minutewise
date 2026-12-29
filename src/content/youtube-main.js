// Runs inside YouTube's own page (not the extension's isolated world), so it
// can ask YouTube's player directly for the current video's id, title,
// length, channel and upload date. The player knows the length as soon as the video page loads, even
// before any video data has been fetched. The content script asks by firing a
// 'minutewise:ask' event and reads the answer from a data attribute.
document.addEventListener('minutewise:ask', () => {
  const out = {};
  try {
    const p = document.getElementById('movie_player');
    if (p && typeof p.getVideoData === 'function') {
      const d = p.getVideoData() || {};
      out.id = d.video_id || null;
      out.title = d.title || '';
      out.duration = typeof p.getDuration === 'function' ? Number(p.getDuration()) || 0 : 0;
      out.ad = p.classList.contains('ad-showing');
      out.author = d.author || '';
      // Channel and upload date, for special channels. Only trusted when the
      // player response is for this same video.
      const r = typeof p.getPlayerResponse === 'function' ? p.getPlayerResponse() : null;
      const vd = r && r.videoDetails;
      if (vd && vd.videoId === out.id) {
        out.channelId = vd.channelId || null;
        out.author = vd.author || out.author;
        const mf = (r.microformat && r.microformat.playerMicroformatRenderer) || {};
        const m = String(mf.ownerProfileUrl || '').match(/\/@([^/?#]+)/);
        out.handle = m ? decodeURIComponent(m[1]) : null;
        out.publishDate = mf.publishDate || mf.uploadDate || null;
      }
    }
  } catch (e) { /* player not ready */ }
  document.documentElement.dataset.minutewisePlayer = JSON.stringify(out);
});
