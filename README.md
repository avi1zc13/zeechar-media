# zeechar-media

Media and posting schedule for ZeeChar Games (@zeechargames).

- `schedule.json` — the posting schedule. The Cloudflare Worker `zeechar-publisher` reads it every minute and posts each due entry once per platform (Instagram, Facebook Page, YouTube Shorts, TikTok via Zernio).
- `reels/` — Reels/Shorts (1080×1920, music built in) and their `-cover.jpg`; `reels/tiktok/` — TikTok cuts.
- `carousels/<name>/` — carousel slides (1080×1350).

Rules: only post content Avi approved; default time 9 AM PT on all platforms; ids are unique and never reused; max 100 MB per file; commit as Avijeet <241011069+avi1zc13@users.noreply.github.com> with no co-author lines. Full process: the ZeeChar project doc `claude/HOW-TO-POST.md`. Metricool is retired.
