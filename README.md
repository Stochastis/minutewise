# Minutewise

A Brave (Chromium) extension for opening time-wasting sites on purpose instead of on autopilot.

- **Groups** of sites share a daily budget that can differ by weekday, plus open hours.
- **The gate:** a limited site shows a short pause, then lets you open it for a 5 or 10 minute session. A corner timer runs, and a "Session over" screen covers the site at the end.
- **YouTube:** no site-level gate; instead a prompt before each new video shows its length against what you have left. Time counts as minutes of video played (2x speed saves nothing), capped at the video's length. Paused time is free, browsing (home page, search, channels) counts at half rate, the subscriptions feed, Watch Later and other playlists, history and the video prompt itself are free, and Shorts are blocked.
- **Special channels:** in Settings, add YouTube channels (link or @handle) as cheap (half rate) or free. The discount applies only to videos newer than a set age (30 days by default), so a back catalogue still counts in full. Adding a channel, making one free or allowing older videos goes through the settings wait; removing or tightening is instant.
- **Settings wait:** tightening saves instantly. Loosening needs a 5-minute wait (10 minutes during night mode, 9:30 PM to 6 AM). The timer restarts if you leave the tab, and a "Still here" button must be clicked every 45 to 90 seconds.
- The day resets at 4 AM, and all data stays in the browser.

## Starting rules

| Group | Sites | Mon–Fri | Sat–Sun | Gate | Open hours |
| --- | --- | --- | --- | --- | --- |
| Social | instagram.com, facebook.com, x.com, twitter.com | 15 min | 20 min | 5 or 10 min sessions | Weekdays noon–10:30 PM, weekends 7 AM–10:30 PM |
| YouTube | youtube.com, youtu.be | 60 min | 120 min | Prompt before each video | Same |

## Install in Brave (Windows)

1. Copy this `minutewise` folder somewhere it will stay, e.g. `C:\Users\<you>\Minutewise`.
2. Open `brave://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `minutewise` folder (the one with `manifest.json`).
4. Click **Details** on Minutewise and turn on **Allow in Private**. Without this, private windows skip every limit.
5. Pin it from the puzzle-piece menu to see time left at a glance.

After changing files, press the reload arrow on Minutewise's card in `brave://extensions`.

## Files

- `manifest.json`: extension setup (Manifest V3).
- `src/background.js`: the background worker that counts time, applies budgets and hours, and redirects gated sites.
- `src/lib/core.js`: rule logic shared by everything (schedules, budgets, what counts as loosening).
- `src/content/content.js`: runs on limited sites (timer, cover screens, YouTube per-video prompt).
- `pages/`: the gate, the done-for-today page, settings and the toolbar popup.

## Known limits

- Tested in Chromium against stand-in Instagram and YouTube pages, not yet against the real sites or in Brave itself. YouTube changes its page structure often, so the per-video prompt is the part most likely to need adjusting.
- Removing or disabling the extension, or using another browser, gets around it. The planned "hard mode" (Windows policies) is for that.
