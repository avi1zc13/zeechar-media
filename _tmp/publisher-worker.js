// ZeeChar publisher: Cloudflare Worker that publishes scheduled posts.
// Schedule: schedule.json in the public repo avi1zc13/zeechar-media (Claude adds entries after Avi approves a post).
// Cron runs every minute. Instagram + Facebook through Meta's own APIs, TikTok through Zernio.
// State and tokens live in KV (binding ZC). Secrets: IG_APP_SECRET, FB_APP_SECRET, GOOGLE_CLIENT_SECRET, ZERNIO_API_KEY,
// RESEND_API_KEY, DISCORD_WEBHOOK_URL, ADMIN_KEY. Vars: FB_APP_ID, META_CONFIG_ID, GOOGLE_CLIENT_ID, SCHEDULE_URL, ALERT_EMAIL.
// Instagram: Meta's unified login (Facebook Login for Business, never-expiring system-user token). Facebook Page posting
// (platform 'facebook') needs a Page token in KV fb:page; Reels normally reach Facebook through Instagram's auto-share.

const GV = 'v25.0';
const IG = 'https://graph.instagram.com';
const FB = 'https://graph.facebook.com';
const SELF = 'https://zeechar-publisher.zeechar13.workers.dev';
const RAW = 'https://raw.githubusercontent.com/avi1zc13/zeechar-media/main/';
// GitHub raw serves .mp4 as application/octet-stream; Instagram/TikTok get it through /m/ with the right type.
const pub = (u) => (u && u.startsWith(RAW) ? SELF + '/m/' + u.slice(RAW.length) : u);
const MAX_LATE_MIN = 360; // skip posts more than 6 h overdue (alert instead)

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch((e) => alert(env, `Publisher crashed: ${e.message}`)));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    const key = url.searchParams.get('key');
    const admin = env.ADMIN_KEY && key === env.ADMIN_KEY;
    try {
      if (url.pathname === '/') return text('ZeeChar publisher is running.');
      if (url.pathname.startsWith('/m/')) return await mediaProxy(url, req);
      if (url.pathname === '/calendar' && admin) return await calendar(env);
      if (url.pathname === '/connect/instagram' && admin) return await connectInstagram(url, env);
      if (url.pathname === '/connect/facebook' && admin) return await connectFacebook(url, env);
      if (url.pathname === '/connect/youtube' && admin) return await connectYouTube(url, env);
      if (url.pathname === '/callback/youtube') return await callbackYouTube(url, env);
      if (url.pathname === '/callback/instagram') return await callbackInstagram(url, env);
      if (url.pathname === '/callback/facebook') return await callbackFacebook(url, env);
      if (url.pathname === '/retry-instagram' && admin) return await retryInstagram(env);
      if (url.pathname === '/status' && admin) return json(await status(env));
      if (url.pathname === '/run' && admin) { const r = await tick(env); return json(r); }
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return text('Error: ' + e.message, 500);
    }
  },
};

// ---------------- scheduler ----------------
async function tick(env) {
  const now = Date.now();
  const lastRefresh = Number((await env.ZC.get('ig:refreshedAt')) || 0);
  if (now - lastRefresh > 6 * 86400e3) await refreshInstagram(env).catch((e) => alert(env, 'Instagram token refresh failed: ' + e.message));

  const sched = await loadSchedule(env);
  const out = [];
  for (const post of sched.posts || []) {
    if (!post.id || !post.at) continue;
    const at = Date.parse(post.at);
    if (isNaN(at) || at > now || now - at > 7 * 86400e3) continue;
    for (const platform of post.platforms || []) {
      const k = `post:${post.id}:${platform}`;
      const st = JSON.parse((await env.ZC.get(k)) || '{}');
      if (st.state === 'done' || st.state === 'failed' || st.state === 'skipped') continue;
      if (!st.state && now - at > MAX_LATE_MIN * 60e3) {
        await save(env, k, { state: 'skipped', reason: 'too late', at: iso() });
        await alert(env, `Skipped ${post.id} on ${platform}: more than 6 h past its time.`);
        continue;
      }
      try {
        const res = await step(env, post, platform, st);
        await save(env, k, { ...res, at: iso() });
        if (res.state === 'done') await notify(env, `Posted ${post.id} to ${platform}${res.url ? ': ' + res.url : ''}`);
        out.push({ id: post.id, platform, ...res });
      } catch (e) {
        const tries = (st.tries || 0) + 1;
        const failed = tries >= 5;
        await save(env, k, { ...st, tries, lastError: e.message, state: failed ? 'failed' : st.state || 'retry', at: iso() });
        if (failed) await alert(env, `FAILED ${post.id} on ${platform}: ${e.message}`);
        out.push({ id: post.id, platform, error: e.message, tries });
      }
    }
  }
  return { ran: iso(), results: out };
}

async function loadSchedule(env) {
  const r = await fetch(env.SCHEDULE_URL + '?t=' + Math.floor(Date.now() / 60000), { cf: { cacheTtl: 0 } });
  if (r.status === 404) return { posts: [] };
  if (!r.ok) throw new Error('schedule.json fetch ' + r.status);
  return r.json();
}

// One step per minute per post+platform; returns new state.
async function step(env, post, platform, st) {
  if (platform === 'instagram') return post.type === 'carousel' && !post.autoCarousel ? reminder(env, post) : instagram(env, post, st);
  if (platform === 'facebook') return facebookReel(env, post);
  if (platform === 'tiktok') return tiktok(env, post);
  if (platform === 'youtube') return youtube(env, post);
  if (platform === 'reminder') return reminder(env, post);
  throw new Error('unknown platform ' + platform);
}

// ---------------- Instagram (Instagram API with Instagram Login) ----------------
async function instagram(env, post, st) {
  const tok = JSON.parse((await env.ZC.get('ig:token')) || 'null');
  if (!tok) throw new Error('Instagram not connected (open /connect/instagram)');
  const G = tok.kind === 'fb' ? FB : IG;
  const base = `${G}/${GV}/${tok.userId}`;
  if (!st.container) {
    let container;
    if (post.type === 'carousel') {
      const kids = [];
      for (const m of post.media) {
        const isVid = /\.mp4($|\?)/i.test(m);
        const c = await api('POST', `${base}/media`, tok.token, isVid ? { media_type: 'VIDEO', video_url: pub(m), is_carousel_item: 'true' } : { image_url: pub(m), is_carousel_item: 'true' });
        kids.push(c.id);
      }
      container = (await api('POST', `${base}/media`, tok.token, { media_type: 'CAROUSEL', children: kids.join(','), caption: post.caption || '' })).id;
    } else if (post.type === 'story') {
      container = (await api('POST', `${base}/media`, tok.token, { media_type: 'STORIES', video_url: pub(post.media[0]) })).id;
    } else if (post.type === 'image') {
      container = (await api('POST', `${base}/media`, tok.token, { image_url: pub(post.media[0]), caption: post.caption || '' })).id;
    } else {
      const p = { media_type: 'REELS', video_url: pub(post.media[0]), caption: post.caption || '', share_to_feed: 'true' };
      if (post.cover) p.cover_url = pub(post.cover);
      container = (await api('POST', `${base}/media`, tok.token, p)).id;
    }
    return { state: 'processing', container };
  }
  const s = await api('GET', `${G}/${GV}/${st.container}?fields=status_code,status`, tok.token);
  if (s.status_code === 'IN_PROGRESS') return { ...st, state: 'processing' };
  if (s.status_code !== 'FINISHED') throw new Error(`Instagram container ${s.status_code}: ${s.status || ''}`);
  const published = await api('POST', `${base}/media_publish`, tok.token, { creation_id: st.container });
  const info = await api('GET', `${G}/${GV}/${published.id}?fields=permalink`, tok.token).catch(() => ({}));
  return { state: 'done', mediaId: published.id, url: info.permalink };
}

async function refreshInstagram(env) {
  const tok = JSON.parse((await env.ZC.get('ig:token')) || 'null');
  if (!tok || tok.kind === 'fb') return; // unified-login system-user tokens never expire
  const r = await api('GET', `${IG}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(tok.token)}`);
  await env.ZC.put('ig:token', JSON.stringify({ ...tok, token: r.access_token, expiresIn: r.expires_in, refreshed: iso() }));
  await env.ZC.put('ig:refreshedAt', String(Date.now()));
}

function connectInstagram(url, env) {
  const state = crypto.randomUUID();
  const u = new URL('https://www.instagram.com/oauth/authorize');
  u.searchParams.set('client_id', env.IG_APP_ID);
  u.searchParams.set('redirect_uri', `${url.origin}/callback/instagram`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'instagram_business_basic,instagram_business_content_publish');
  u.searchParams.set('state', state);
  return env.ZC.put('oauth:' + state, '1', { expirationTtl: 900 }).then(() => Response.redirect(u.toString(), 302));
}

async function callbackInstagram(url, env) {
  await checkState(url, env);
  const code = url.searchParams.get('code');
  const form = new URLSearchParams({ client_id: env.IG_APP_ID, client_secret: env.IG_APP_SECRET, grant_type: 'authorization_code', redirect_uri: `${url.origin}/callback/instagram`, code });
  const r = await fetch('https://api.instagram.com/oauth/access_token', { method: 'POST', body: form });
  const short = await r.json();
  if (!r.ok) throw new Error('Instagram code exchange: ' + JSON.stringify(short));
  const long = await api('GET', `${IG}/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(env.IG_APP_SECRET)}&access_token=${encodeURIComponent(short.access_token)}`);
  const me = await api('GET', `${IG}/${GV}/me?fields=user_id,username`, long.access_token);
  await env.ZC.put('ig:token', JSON.stringify({ token: long.access_token, userId: me.user_id, username: me.username, expiresIn: long.expires_in, connected: iso() }));
  await env.ZC.put('ig:refreshedAt', String(Date.now()));
  return text(`Instagram connected: @${me.username}. You can close this page.`);
}

// ---------------- Facebook Page ----------------
async function facebookReel(env, post) {
  const pg = JSON.parse((await env.ZC.get('fb:page')) || 'null');
  if (!pg) throw new Error('Facebook not connected (open /connect/facebook)');
  const start = await api('POST', `${FB}/${GV}/${pg.id}/video_reels`, pg.token, { upload_phase: 'start' });
  const up = await fetch(start.upload_url, { method: 'POST', headers: { Authorization: `OAuth ${pg.token}`, file_url: pub(post.media[0]) } });
  if (!up.ok) throw new Error('Facebook reel upload: ' + (await up.text()));
  await api('POST', `${FB}/${GV}/${pg.id}/video_reels`, pg.token, { upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', description: post.fbCaption || post.caption || '' });
  return { state: 'done', videoId: start.video_id, url: `https://www.facebook.com/reel/${start.video_id}` };
}

function connectFacebook(url, env) {
  // Facebook Login for Business with the "Instagram API (Unified Login)" configuration (META_CONFIG_ID)
  const state = crypto.randomUUID();
  const u = new URL(`https://www.facebook.com/${GV}/dialog/oauth`);
  u.searchParams.set('client_id', env.FB_APP_ID);
  u.searchParams.set('config_id', env.META_CONFIG_ID);
  u.searchParams.set('redirect_uri', `${url.origin}/callback/facebook`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('override_default_response_type', 'true');
  u.searchParams.set('state', state);
  return env.ZC.put('oauth:' + state, '1', { expirationTtl: 900 }).then(() => Response.redirect(u.toString(), 302));
}

async function callbackFacebook(url, env) {
  await checkState(url, env);
  const code = url.searchParams.get('code');
  const tok = await api('GET', `${FB}/${GV}/oauth/access_token?client_id=${env.FB_APP_ID}&client_secret=${encodeURIComponent(env.FB_APP_SECRET)}&redirect_uri=${encodeURIComponent(url.origin + '/callback/facebook')}&code=${encodeURIComponent(code)}`);
  const token = tok.access_token;
  // keep the token even if the Instagram lookup below fails, so it can be retried without signing in again
  await env.ZC.put('fb:lastToken', JSON.stringify({ token, at: iso() }), { expirationTtl: 86400 * 30 });
  const r = await findInstagram(env, token);
  const pg = await savePage(env, token, r.log);
  if (!r.ig) return text('Signed in, but no Instagram account was reachable with this login.\n\nDetails for Claude:\n' + r.log.join('\n'), 500);
  await env.ZC.put('ig:token', JSON.stringify({ kind: 'fb', token, userId: r.ig.id, username: r.ig.username, expires: tok.expires_in || 'never', connected: iso() }));
  return text(`Instagram connected: @${r.ig.username}.\nFacebook Page: ${pg ? pg.name + ' connected' : 'not connected (' + r.log.filter((l) => l.startsWith('page')).join('; ') + ')'}.\nYou can close this page.`);
}

// Find the Instagram professional account this token can publish to.
async function findInstagram(env, token) {
  const log = [];
  const ids = new Set();
  try {
    const dbg = await api('GET', `${FB}/${GV}/debug_token?input_token=${encodeURIComponent(token)}`, `${env.FB_APP_ID}|${env.FB_APP_SECRET}`);
    const d = dbg.data || {};
    log.push(`token type=${d.type} valid=${d.is_valid} scopes=${(d.scopes || []).join(',')}`);
    for (const g of d.granular_scopes || []) {
      log.push(`granular ${g.scope}: ${(g.target_ids || []).join(',') || '(all)'}`);
      if (/^instagram_/.test(g.scope)) for (const t of g.target_ids || []) ids.add(t);
    }
  } catch (e) { log.push('debug_token: ' + e.message); }
  try {
    const me = await api('GET', `${FB}/${GV}/me/accounts?fields=id,name,instagram_business_account{id,username}`, token);
    for (const p of me.data || []) { log.push(`page ${p.name} ig=${p.instagram_business_account?.id || '-'}`); if (p.instagram_business_account?.id) ids.add(p.instagram_business_account.id); }
  } catch (e) { log.push('me/accounts: ' + e.message); }
  ids.add(env.IG_USER_ID || IG_DEFAULT_ID);
  const found = [];
  for (const id of ids) {
    try { const a = await api('GET', `${FB}/${GV}/${id}?fields=id,username`, token); if (a.username) found.push(a); log.push(`ig ${id}: @${a.username}`); }
    catch (e) { log.push(`ig ${id}: ${e.message}`); }
  }
  return { ig: found.find((a) => /zeechar/i.test(a.username)) || found[0], log };
}
async function retryInstagram(env) {
  const last = JSON.parse((await env.ZC.get('fb:lastToken')) || 'null');
  if (!last) return text('No saved Meta login yet. Open /connect/facebook first.', 400);
  const r = await findInstagram(env, last.token);
  const pg = await savePage(env, last.token, r.log);
  if (!r.ig) return text('Still no Instagram account reachable.\n\nDetails for Claude:\n' + r.log.join('\n'), 500);
  await env.ZC.put('ig:token', JSON.stringify({ kind: 'fb', token: last.token, userId: r.ig.id, username: r.ig.username, expires: 'never', connected: iso() }));
  return text(`Instagram connected: @${r.ig.username}. You can close this page.`);
}
// Save the ZeeChar Facebook Page (and its Page token) if this login granted one.
async function savePage(env, token, log) {
  try {
    const me = await api('GET', `${FB}/${GV}/me/accounts?fields=id,name,access_token`, token);
    const pages = me.data || [];
    const pg = pages.find((p) => /zeechar/i.test(p.name)) || pages[0];
    log.push(`pages: ${pages.map((p) => p.name).join(', ') || 'none'}`);
    if (!pg || !pg.access_token) return null;
    await env.ZC.put('fb:page', JSON.stringify({ id: pg.id, name: pg.name, token: pg.access_token, connected: iso() }));
    return pg;
  } catch (e) { log.push('pages: ' + e.message); return null; }
}
const IG_DEFAULT_ID = '17841470449203711'; // @zeechargames

// ---------------- YouTube Shorts (YouTube Data API) ----------------
async function ytToken(env) {
  const t = JSON.parse((await env.ZC.get('yt:token')) || 'null');
  if (!t) throw new Error('YouTube not connected (open /connect/youtube)');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: t.refresh, grant_type: 'refresh_token' }) });
  const j = await r.json();
  if (!r.ok) throw new Error('YouTube token refresh: ' + JSON.stringify(j));
  return j.access_token;
}

async function youtube(env, post) {
  const yt = post.youtube || {};
  const media = yt.media || post.media[0];
  const tok = await ytToken(env);
  const vid = await fetch(media);
  if (!vid.ok) throw new Error('media fetch ' + vid.status);
  const buf = await vid.arrayBuffer();
  const meta = { snippet: { title: (yt.title || post.title || '').slice(0, 100), description: yt.description || post.caption || '', categoryId: yt.categoryId || '20', tags: yt.tags || [] }, status: { privacyStatus: yt.privacy || 'public', selfDeclaredMadeForKids: false } };
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'X-Upload-Content-Length': String(buf.byteLength), 'X-Upload-Content-Type': 'video/mp4' }, body: JSON.stringify(meta) });
  if (!init.ok) throw new Error('YouTube start: ' + (await init.text()).slice(0, 300));
  const up = await fetch(init.headers.get('Location'), { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: buf });
  const j = await up.json().catch(() => ({}));
  if (!up.ok) throw new Error('YouTube upload: ' + JSON.stringify(j).slice(0, 300));
  if (yt.thumbnail) {
    const im = await fetch(yt.thumbnail);
    if (im.ok) await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${j.id}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': im.headers.get('content-type') || 'image/jpeg' }, body: await im.arrayBuffer() }).catch(() => {});
  }
  return { state: 'done', videoId: j.id, url: `https://youtube.com/shorts/${j.id}` };
}

function connectYouTube(url, env) {
  const state = crypto.randomUUID();
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  u.searchParams.set('redirect_uri', `${url.origin}/callback/youtube`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'https://www.googleapis.com/auth/youtube.upload');
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('state', state);
  return env.ZC.put('oauth:' + state, '1', { expirationTtl: 900 }).then(() => Response.redirect(u.toString(), 302));
}

async function callbackYouTube(url, env) {
  await checkState(url, env);
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ code: url.searchParams.get('code'), client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${url.origin}/callback/youtube`, grant_type: 'authorization_code' }) });
  const j = await r.json();
  if (!r.ok || !j.refresh_token) throw new Error('YouTube sign-in: ' + JSON.stringify(j));
  await env.ZC.put('yt:token', JSON.stringify({ refresh: j.refresh_token, connected: iso() }));
  return text('YouTube connected. You can close this page.');
}

// ---------------- TikTok via Zernio ----------------
async function tiktok(env, post) {
  if (!env.ZERNIO_API_KEY) throw new Error('Zernio key missing');
  let acct = await env.ZC.get('zernio:tiktok');
  if (!acct) {
    const r = await fetch('https://zernio.com/api/v1/accounts', { headers: { Authorization: `Bearer ${env.ZERNIO_API_KEY}` } });
    const j = await r.json();
    const list = j.accounts || j.data || j;
    const t = (Array.isArray(list) ? list : []).find((a) => (a.platform || '').toLowerCase() === 'tiktok');
    if (!t) throw new Error('No TikTok account connected in Zernio');
    acct = t._id || t.id;
    await env.ZC.put('zernio:tiktok', acct);
  }
  const tt = post.tiktok || {};
  const body = {
    content: tt.caption || post.caption || '',
    mediaItems: [{ type: 'video', url: pub(tt.media || post.media[0]) }],
    platforms: [{ platform: 'tiktok', accountId: acct }],
    tiktokSettings: { privacy_level: 'PUBLIC_TO_EVERYONE', allow_comment: true, allow_duet: true, allow_stitch: true, content_preview_confirmed: true, express_consent_given: true, ...(tt.title ? { title: tt.title } : {}) },
    publishNow: true,
  };
  const r = await fetch('https://zernio.com/api/v1/posts', { method: 'POST', headers: { Authorization: `Bearer ${env.ZERNIO_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Zernio: ' + JSON.stringify(j).slice(0, 300));
  return { state: 'done', zernioPostId: j.post?._id || j._id };
}

// ---------------- reminders + alerts ----------------
async function reminder(env, post) {
  const lines = [`Time to post: ${post.title || post.id}`, '', post.caption || '', '', 'Files:', ...(post.media || [])];
  if (post.zip) lines.push('', 'All slides: ' + post.zip);
  await notify(env, lines.join('\n'), `ZeeChar: post now - ${post.title || post.id}`);
  return { state: 'done', reminder: true };
}

async function notify(env, msg, subject) {
  await Promise.allSettled([discord(env, msg), email(env, subject || 'ZeeChar publisher', msg)]);
}
async function alert(env, msg) {
  const k = 'alert:' + msg.slice(0, 120);
  if (await env.ZC.get(k)) return; // same alert at most once an hour
  await env.ZC.put(k, '1', { expirationTtl: 3600 });
  await Promise.allSettled([discord(env, ':warning: ' + msg), email(env, 'ZeeChar publisher problem', msg)]);
}
async function discord(env, msg) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  await fetch(env.DISCORD_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: msg.slice(0, 1900) }) });
}
async function email(env, subject, msg) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'ZeeChar Publisher <hello@zeechar.com>', to: [env.ALERT_EMAIL], subject, text: msg }) });
}

async function status(env) {
  const list = await env.ZC.list({ prefix: 'post:' });
  const posts = {};
  for (const k of list.keys) posts[k.name] = JSON.parse((await env.ZC.get(k.name)) || '{}');
  const ig = JSON.parse((await env.ZC.get('ig:token')) || 'null');
  const fb = JSON.parse((await env.ZC.get('fb:page')) || 'null');
  const yt = await env.ZC.get('yt:token');
  return { youtube: !!yt, instagram: ig ? { username: ig.username, refreshed: ig.refreshed || ig.connected } : null, facebook: fb ? { page: fb.name } : null, tiktok: !!env.ZERNIO_API_KEY, posts };
}

// ---------------- media proxy + calendar ----------------
const TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
async function mediaProxy(url, req) {
  const path = url.pathname.slice(3);
  if (!path || path.includes('..')) return new Response('Not found', { status: 404 });
  const h = {};
  if (req.headers.get('range')) h.range = req.headers.get('range');
  const r = await fetch(RAW + path, { headers: h, method: req.method === 'HEAD' ? 'HEAD' : 'GET' });
  const out = new Headers();
  for (const k of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) if (r.headers.get(k)) out.set(k, r.headers.get(k));
  out.set('content-type', TYPES[(path.split('.').pop() || '').toLowerCase()] || r.headers.get('content-type') || 'application/octet-stream');
  out.set('cache-control', 'public, max-age=3600');
  return new Response(req.method === 'HEAD' ? null : r.body, { status: r.status, headers: out });
}

async function calendar(env) {
  const sched = await loadSchedule(env);
  const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const cut = Date.now() - 7 * 86400e3;
  const posts = (sched.posts || []).filter((p) => Date.parse(p.at) > cut).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let rows = '';
  for (const p of posts) {
    const cells = [];
    for (const pl of p.platforms || []) {
      const st = JSON.parse((await env.ZC.get(`post:${p.id}:${pl}`)) || '{}');
      const s = st.state || (Date.parse(p.at) > Date.now() ? 'scheduled' : 'due');
      const link = st.url ? ` <a href="${esc(st.url)}">open</a>` : '';
      const err = st.lastError ? `<div class=e>${esc(st.lastError.slice(0, 160))}</div>` : '';
      cells.push(`<span class="s ${esc(s)}">${esc(pl)}: ${esc(s)}</span>${link}${err}`);
    }
    const title = (p.youtube && p.youtube.title) || (p.tiktok && p.tiktok.title) || (p.caption || '').split('\n')[0];
    rows += `<tr><td>${esc(fmt.format(new Date(p.at)))}</td><td>${esc(title)}<div class=id>${esc(p.id)} · ${esc(p.type || 'reel')}</div></td><td>${cells.join('<br>')}</td></tr>`;
  }
  const html = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>ZeeChar posting calendar</title>
<style>body{font:15px system-ui;margin:16px;background:#111;color:#eee}table{border-collapse:collapse;width:100%}td{border-bottom:1px solid #333;padding:8px;vertical-align:top}.id{color:#888;font-size:12px}.s{display:inline-block;padding:1px 6px;border-radius:6px;background:#333;margin:2px 0}.done{background:#1d5c2e}.failed,.skipped{background:#7a1f1f}.retry,.processing,.due{background:#6b5a12}.e{color:#f99;font-size:12px}a{color:#8cf}</style>
<h2>ZeeChar posting calendar</h2><p class=id>Pacific time · last 7 days and upcoming · source: schedule.json</p><table>${rows || '<tr><td>Nothing scheduled</td></tr>'}</table>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

// ---------------- helpers ----------------
async function api(method, url, token, params) {
  const u = new URL(url);
  let body;
  if (method === 'GET') { if (token) u.searchParams.set('access_token', token); }
  else { body = new URLSearchParams(params || {}); if (token) body.set('access_token', token); }
  const r = await fetch(u.toString(), { method, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`${method} ${u.pathname}: ${JSON.stringify(j.error || j).slice(0, 300)}`);
  return j;
}
async function checkState(url, env) {
  const s = url.searchParams.get('state');
  if (!s || !(await env.ZC.get('oauth:' + s))) throw new Error('Sign-in link expired; start again from the connect link.');
  await env.ZC.delete('oauth:' + s);
  if (url.searchParams.get('error')) throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
}
const save = (env, k, v) => env.ZC.put(k, JSON.stringify(v));
const iso = () => new Date().toISOString();
const text = (s, status = 200) => new Response(s, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
const json = (o) => new Response(JSON.stringify(o, null, 2), { headers: { 'content-type': 'application/json' } });
