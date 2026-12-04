'use strict';
const crypto = require('crypto');
const A = require('./_auth.js');

/* ===================== Vercel Blob (since December 2026) =====================
   New pictures and videos go to the shared public Blob store "jrd-cms-media"
   (connected to this project, which added BLOB_READ_WRITE_TOKEN), one folder
   per site: <siteId>/<yyyy>/<mm>/<name>-<random>.<ext>. The client account on
   Cloudinary (dlgc3fj6w) had outgrown its free plan; everything already there
   stays as a backup and still shows in the media library's "Older" tab.

   POST {site, mode:'blob', name, type, size} -> a client token for ONE file.
   The server checks the caller and the site, then pins the path, the content
   type and the size into the token (15 minutes), so an account can only ever
   write into its own site's folder. The browser then PUTs the file straight
   to the Blob API: nothing large passes through a function. The token is the
   same scheme as @vercel/blob's generateClientTokenFromReadWriteToken (an
   HMAC-SHA256 of the base64 payload, keyed with the read-write token), written
   out on node crypto because this repo has no npm dependencies; a test in the
   session that wrote it compared the two byte for byte.
   GET ?list=1&src=blob&site=<id>[&cursor=n] -> that folder, newest first.
   GET ?media=1&site=<id> -> the site's data/media.json (Cloudinary URL -> its
   copy in the site's own repo) folded into an index, so the editor can show
   thumbnails of older CDN: values from the live site instead of Cloudinary. */
const BLOB_API = 'https://vercel.com/api/blob';
const BLOB_API_VERSION = '13';
const BLOB_TYPES = {
  image: { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif' },
  video: { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' },
};
/* images arrive already shrunk to 2600px WebP by the editor, so 20MB is only
   a backstop; video is stored as uploaded, so the old 100MB guard rail stays */
const BLOB_MAX = { image: 20 * 1048576, video: 100 * 1048576 };
const TOKEN_MINUTES = 15;
const blobToken = () => String(process.env.BLOB_READ_WRITE_TOKEN || '').trim();
const storeIdOf = t => String(t).split('_')[3] || '';
function clientToken(rw, payload) {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64');
  const sig = crypto.createHmac('sha256', rw).update(b64).digest('hex');
  return 'vercel_blob_client_' + storeIdOf(rw) + '_' + Buffer.from(sig + '.' + b64).toString('base64');
}
function blobHeaders(rw) {
  const store = storeIdOf(rw);
  return {
    authorization: 'Bearer ' + rw,
    'x-api-version': BLOB_API_VERSION,
    'x-vercel-blob-store-id': store,
    'x-api-blob-request-id': store + ':' + Date.now() + ':' + Math.random().toString(16).slice(2),
    'x-api-blob-request-attempt': '0',
  };
}
/* a readable, URL-safe file name; the Blob API adds a random suffix */
const slugName = n => String(n || '').replace(/\.[^.]*$/, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'file';
const blobKind = p => /\.(mp4|webm|mov)$/i.test(p) ? 'video' : 'image';

/* The cloud and folder a managed site uploads to are declared in its own
   data/_schema.json ("cloudName", "mediaFolder"). The browser only names the
   SITE; the server checks the caller may use that site and reads the cloud and
   folder from its schema, so an account cannot sign uploads into another
   client's folder or another cloud. The cloud is still allow-listed so a bad
   schema can't send uploads somewhere odd. Falls back to CLOUDINARY_CLOUD_NAME,
   then to the legacy default. A site without mediaFolder uploads to the cloud
   root, as before. */
const ALLOWED = (process.env.CLOUDINARY_CLOUDS || 'dlgc3fj6w,dfmofrlt3')
  .split(',').map(s => s.trim()).filter(Boolean);
const DEFAULT_CLOUD = process.env.CLOUDINARY_CLOUD_NAME || ALLOWED[0];
const cleanFolder = f => String(f || '').trim().replace(/[^a-zA-Z0-9_\-/]/g, '');
/* the cloud a schema's uploads really go to (signing falls back the same way) */
const cloudOf = schema => { const c = String((schema && schema.cloudName) || '').trim(); return ALLOWED.includes(c) ? c : DEFAULT_CLOUD; };

/* A site with no mediaFolder may list its whole cloud only when the cloud is
   its own: no other registry site uploads there. The other sites' schemas are
   read side by side (free 304s on a warm instance). A schema that cannot be
   read counts as sharing, and so does an unreadable registry, so a GitHub
   hiccup can never expose another client's media. */
async function cloudIsOwn(site, cloud) {
  const { getSites } = require('./_lib.js');
  try {
    const others = (await getSites()).filter(s => s && s.id !== site.id);
    const clouds = await Promise.all(others.map(s => A.siteSchema(s).then(cloudOf, () => null)));
    return clouds.every(c => c !== null && c !== cloud);
  } catch (e) { return false; }
}

/* shared by both modes: auth, then the site (resolved in parallel), then access */
async function siteFor(req, res, siteId) {
  const { getSite } = require('./_lib.js');
  if (!A.hasCredentials(req)) { res.status(401).json({ error: 'unauthorized' }); return null; }
  const [auth, site] = await Promise.all([
    A.authed(req),
    siteId ? getSite(siteId).catch(() => null) : null,
  ]);
  if (!auth.me) { res.status(auth.code).json({ error: auth.error }); return null; }
  if (!siteId) { res.status(400).json({ error: 'Missing site. Reload the editor and try again.' }); return null; }
  if (!site) { res.status(400).json({ error: 'unknown site' }); return null; }
  if (!A.siteAllowed(auth.me, site.id)) { res.status(403).json({ error: 'no access to this site' }); return null; }
  return { me: auth.me, site };
}

module.exports = async (req, res) => {
  /* GET ?list=1&site=<id>[&src=blob][&cursor=..] -> media library, and
     GET ?media=1&site=<id> -> the site's local-copy index (both folded in here
     to stay under the 12-function cap - do NOT add new api files) */
  if (req.method === 'GET' && req.query.media) return mediaIndex(req, res);
  if (req.method === 'GET' && req.query.list) return req.query.src === 'blob' ? blobLibrary(req, res) : mediaLibrary(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const body = A.readBody(req);
  const ctx = await siteFor(req, res, String(body.site || ''));
  if (!ctx) return;
  if (!A.can(ctx.me, 'canUpload')) return res.status(403).json({ error: 'Uploads are not enabled for your account.' });
  if (body.mode === 'blob') return blobSign(res, ctx, body);

  /* POST { site, kind } is the old Cloudinary signing. New uploads go to
     Vercel Blob; an editor tab opened before the change still asks for this,
     so it is told to reload instead of quietly filling Cloudinary again.
     The signing code below stays for reference until the Cloudinary account
     is retired. */
  if (process.env.CLOUDINARY_UPLOADS !== '1')
    return res.status(409).json({ error: 'The editor was updated. Reload this page (Ctrl+F5) and upload again.' });

  const apiKey = process.env.CLOUDINARY_API_KEY, secret = process.env.CLOUDINARY_API_SECRET;
  if (!apiKey || !secret) return res.status(501).json({ error: 'Cloudinary env vars not configured' });

  let schema;
  try { schema = await A.siteSchema(ctx.site); }
  catch (e) { return res.status(502).json({ error: 'Could not read the site schema. Try again in a moment.' }); }
  const asked = String(schema.cloudName || '').trim();
  const cloudName = ALLOWED.includes(asked) ? asked : DEFAULT_CLOUD;
  /* An optional folder keeps each site's media tidy (e.g. "gcwindsor"). */
  const folder = cleanFolder(schema.mediaFolder);

  const timestamp = Math.floor(Date.now() / 1000);

  /* Incoming transformation: images are capped at 2600px on the long edge at
     UPLOAD time, so a 40MB phone photo is stored as a lean web-ready master.
     Delivery URLs add f_auto,q_auto on top, so what visitors download is
     optimized twice over. Videos are stored as-is (capping video re-encodes). */
  const kind = String(body.kind || 'image') === 'video' ? 'video' : 'image';
  const transformation = kind === 'image' ? 'c_limit,w_2600,h_2600' : '';

  /* Every signed param must be in the signature, sorted by key. */
  const params = { timestamp: String(timestamp) };
  if (folder) params.folder = folder;
  if (transformation) params.transformation = transformation;
  const toSign = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&');
  const signature = crypto.createHash('sha1').update(toSign + secret).digest('hex');

  res.status(200).json({ cloudName, apiKey, timestamp, signature, folder: folder || undefined, transformation: transformation || undefined });
};

/* Media library: list what's already uploaded to this site's Cloudinary
   folder so editors can reuse images instead of re-uploading. */
async function mediaLibrary(req, res) {
  const ctx = await siteFor(req, res, req.query.site ? String(req.query.site) : '');
  if (!ctx) return;

  let schema;
  try { schema = await A.siteSchema(ctx.site); } catch (e) { return res.status(502).json({ error: 'could not read the site schema' }); }
  const cloud = String(schema.cloudName || '').trim();
  const folder = cleanFolder(schema.mediaFolder);
  if (!cloud || !ALLOWED.includes(cloud)) return res.status(400).json({ error: 'this site has no media cloud configured' });
  /* no folder means no prefix, i.e. the WHOLE cloud. Fine when the cloud is
     this site's alone (the JRD Portfolio on dfmofrlt3); on a shared cloud it
     would show every other client's assets, so the library stays empty until
     a folder is set */
  if (!folder && !(await cloudIsOwn(ctx.site, cloud)))
    return res.status(200).json({ items: [], cursor: null, note: 'Set "mediaFolder" in this site\'s data/_schema.json to use the media library.' });

  const apiKey = process.env.CLOUDINARY_API_KEY, apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!apiKey || !apiSecret) return res.status(501).json({ error: 'Cloudinary env vars not configured' });

  const kind = req.query.kind === 'video' ? 'video' : 'image';
  const qs = new URLSearchParams({ max_results: '60' });
  if (folder) qs.set('prefix', folder + '/');
  if (req.query.cursor) qs.set('next_cursor', String(req.query.cursor));

  const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/resources/${kind}/upload?` + qs.toString(), {
    headers: { Authorization: 'Basic ' + Buffer.from(apiKey + ':' + apiSecret).toString('base64') },
  });
  const j = await r.json().catch(() => ({}));
  if (r.status !== 200) return res.status(502).json({ error: (j.error && j.error.message) || ('cloudinary list failed (' + r.status + ')') });

  const items = (j.resources || []).map(x => ({
    value: 'CDN:' + x.resource_type + '/upload/v' + x.version + '/' + x.public_id + (x.format ? '.' + x.format : ''),
    thumb: `https://res.cloudinary.com/${cloud}/${x.resource_type}/upload/` +
           (x.resource_type === 'video' ? 'so_0,' : '') + 'f_auto,q_auto,w_300,h_300,c_fill/' +
           `v${x.version}/${x.public_id}` + (x.resource_type === 'video' ? '.jpg' : (x.format ? '.' + x.format : '')),
    id: x.public_id, w: x.width, h: x.height, bytes: x.bytes, at: x.created_at,
  }));
  res.status(200).json({ items, cursor: j.next_cursor || null });
}

/* POST {site, mode:'blob', name, type, size} (auth and canUpload already checked) */
function blobSign(res, ctx, body) {
  const rw = blobToken();
  if (!/^vercel_blob_rw_[A-Za-z0-9]+_/.test(rw)) return res.status(501).json({ error: 'The media store is not connected (BLOB_READ_WRITE_TOKEN is missing).' });
  const type = String(body.type || '').toLowerCase().split(';')[0].trim();
  const kind = BLOB_TYPES.video[type] ? 'video' : BLOB_TYPES.image[type] ? 'image' : '';
  if (!kind) return res.status(400).json({ error: 'That file type cannot be uploaded. Use JPG, PNG, WebP, GIF, SVG, AVIF, MP4, WebM or MOV.' });
  const size = Number(body.size) || 0;
  if (size > BLOB_MAX[kind]) return res.status(413).json({ error: (size / 1048576).toFixed(1) + 'MB, the limit is ' + (BLOB_MAX[kind] / 1048576) + 'MB for ' + (kind === 'video' ? 'video' : 'images') + '.' });
  const d = new Date();
  const pathname = ctx.site.id + '/' + d.getUTCFullYear() + '/' + String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + slugName(body.name) + '.' + BLOB_TYPES[kind][type];
  const validUntil = Date.now() + TOKEN_MINUTES * 60000;
  const token = clientToken(rw, {
    pathname,
    allowedContentTypes: [type],
    maximumSizeInBytes: BLOB_MAX[kind],
    addRandomSuffix: true,
    allowOverwrite: false,
    cacheControlMaxAge: 31536000,      /* every upload gets a new name, so it can be cached for a year */
    validUntil,
  });
  res.status(200).json({ mode: 'blob', token, pathname, contentType: type, apiVersion: BLOB_API_VERSION, validUntil });
}

/* GET ?list=1&src=blob&site=<id>[&cursor=<offset>] -> this site's uploads,
   newest first, 60 at a time. A site has hundreds at most, so the whole
   folder is listed (1000 per call) and paged here. */
async function blobLibrary(req, res) {
  const ctx = await siteFor(req, res, req.query.site ? String(req.query.site) : '');
  if (!ctx) return;
  const rw = blobToken();
  if (!rw) return res.status(501).json({ error: 'The media store is not connected.' });
  const all = [];
  let cursor = null;
  for (let i = 0; i < 10; i++) {
    const qs = new URLSearchParams({ prefix: ctx.site.id + '/', limit: '1000' });
    if (cursor) qs.set('cursor', cursor);
    let r, j;
    try { r = await fetch(BLOB_API + '?' + qs.toString(), { headers: blobHeaders(rw) }); j = await r.json().catch(() => ({})); }
    catch (e) { return res.status(502).json({ error: 'Could not reach the media store.' }); }
    if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || ('media list failed (' + r.status + ')') });
    (j.blobs || []).forEach(b => all.push(b));
    if (!j.hasMore || !j.cursor) break;
    cursor = j.cursor;
  }
  all.sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  const PER = 60, from = Math.max(0, parseInt(req.query.cursor, 10) || 0);
  const items = all.slice(from, from + PER).map(b => {
    const kind = blobKind(b.pathname), svg = /\.svg$/i.test(b.pathname);
    return {
      value: b.url,
      kind,
      thumb: kind === 'video' ? null : svg ? b.url : '/_vercel/image?url=' + encodeURIComponent(b.url) + '&w=320&q=75',
      id: String(b.pathname).slice(ctx.site.id.length + 1),
      bytes: b.size, at: b.uploadedAt,
    };
  });
  res.status(200).json({ items, cursor: from + PER < all.length ? String(from + PER) : null, total: all.length });
}

/* GET ?media=1&site=<id> -> { index: { "<cloud>/<image|video>/<public id>": [[transforms, width, path], ...] } }
   built from the site's data/media.json, the map its build uses to swap each
   Cloudinary URL for the copy in its own repo (written by npm run media).
   No media.json (a site that never used Cloudinary) is an empty index. */
async function mediaIndex(req, res) {
  const ctx = await siteFor(req, res, req.query.site ? String(req.query.site) : '');
  if (!ctx) return;
  const { gh } = require('./_lib.js');
  const ref = ctx.site.branch ? '?ref=' + encodeURIComponent(ctx.site.branch) : '';
  let r;
  try { r = await gh(`/repos/${ctx.site.repo}/contents/data/media.json${ref}`, { headers: { Accept: 'application/vnd.github.raw+json' } }); }
  catch (e) { return res.status(502).json({ error: 'could not read data/media.json' }); }
  if (r.status === 404) return res.status(200).json({ index: {} });
  if (r.status !== 200 || !r.json || typeof r.json !== 'object') return res.status(502).json({ error: 'could not read data/media.json (' + r.status + ')' });
  let cloud = 'dlgc3fj6w';
  try { cloud = cloudOf(await A.siteSchema(ctx.site)); } catch (e) { /* the client cloud */ }
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.status(200).json({ index: foldMedia(r.json, cloud) });
}
const TX_SEG = /^[a-z]{1,3}_[^/]*$/;
const BLOB_BASE = /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/$/;
/* Two shapes: the small sites' flat map (Cloudinary URL -> /assets/media/...
   path on the site), and Emmanuel's ({ base: his Blob store, files: {
   "<image|video>/<transforms>/<public id>": path under base } }), whose
   copies are full https URLs. */
function foldMedia(map, cloud) {
  const out = {};
  if (map && map.files && typeof map.files === 'object' && BLOB_BASE.test(String(map.base || ''))) {
    const flat = {};
    Object.keys(map.files).forEach(k => {
      const m = k.match(/^(image|video)\/(.+)$/);
      if (m && typeof map.files[k] === 'string') flat['https://res.cloudinary.com/' + (cloud || 'dlgc3fj6w') + '/' + m[1] + '/upload/' + m[2]] = map.base + map.files[k];
    });
    map = flat;
  }
  Object.keys(map).forEach(u => {
    const p = map[u];
    const m = String(u).match(/^https:\/\/res\.cloudinary\.com\/([^/]+)\/(image|video)\/upload\/(.+)$/);
    if (!m || typeof p !== 'string' || !(/^\/[\w./-]+$/.test(p) || /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/[\w./@-]+$/.test(p))) return;
    const segs = m[3].split('/'), tx = [];
    while (segs.length > 1 && segs[0].split(',').every(c => TX_SEG.test(c))) tx.push(segs.shift());
    if (/^v\d+$/.test(segs[0])) segs.shift();
    const id = segs.join('/').replace(/\.[a-z0-9]{2,4}$/i, '');
    /* the delivery width is the last w_ (a stored crop in front has its own) */
    const w = (tx.join(',').split(',').filter(c => /^w_\d+$/.test(c)).pop() || '').slice(2);
    const key = m[1] + '/' + m[2] + '/' + id;
    (out[key] = out[key] || []).push([tx.join('/'), +w || 0, p]);
  });
  return out;
}

module.exports._test = { clientToken, storeIdOf, slugName, foldMedia, blobHeaders };

