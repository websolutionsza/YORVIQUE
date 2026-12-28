/* ============================================================================
 *  YORVIQUE — CLOUDFLARE PAGES WORKER (_worker.js) — image + D1 + expiration
 * ----------------------------------------------------------------------------
 *  This is the CLOUDFLARE PAGES WORKER (advanced mode). It is NOT the browser
 *  service worker (service-worker.js).
 *
 *  WHAT THIS WORKER DOES:
 *    1. Serves static assets (HTML/CSS/JS/images) via the ASSETS binding.
 *    2. Implements the YORVIQUE image upload/serve backend:
 *         - Cloudinary  -> stores the image bytes
 *         - Cloudflare D1 -> source of truth for image records, expiration
 *                            timestamps, and deletion lifecycle
 *         - Cloudflare KV -> (legacy) read fallback for pre-migration uploads
 *    3. Routes:
 *         GET  /                  -> index.html
 *         GET  /privacy|/terms    -> legal pages
 *         GET  /health            -> 200 "ok"
 *         POST /api/upload        -> validate image, upload to Cloudinary,
 *                                    write D1 row, return shareable id + expiry
 *         GET  /api/meta/:id      -> JSON metadata (incl. expiresAt, remaining)
 *         GET  /i/:id             -> PRIMARY share link. Serves the actual
 *                                    image inline, correct Content-Type,
 *                                    EXIF-stripped for JPG/PNG/WEBP. Returns
 *                                    410 Gone the moment it expires.
 *         GET  /d/:id             -> LEGACY alias of /i/:id (kept so any old
 *                                    links still resolve).
 *         POST /_api/cleanup      -> secret-protected. Called by the separate
 *                                    cleanup Worker's cron trigger. Finds
 *                                    expired-but-not-deleted rows, deletes
 *                                    them from Cloudinary, updates D1 status.
 *         *                       -> fall through to ASSETS (404 if missing)
 *
 *  REQUIRED BINDINGS (Cloudflare Pages -> Settings -> Functions):
 *    - ASSETS         (auto-injected by Pages advanced mode)
 *    - DB             (D1 database binding — see migrations/0001_init.sql)
 *    - YORVIQUE_META  (KV namespace — kept for legacy read fallback)
 *
 *  REQUIRED ENVIRONMENT VARIABLES (Pages -> Settings -> Environment variables):
 *    - CLOUDINARY_CLOUD_NAME   (Plain text)
 *    - CLOUDINARY_API_KEY      (Plain text)
 *    - CLOUDINARY_API_SECRET   (Secret — never expose)
 *    - CRON_SECRET             (Secret — shared with the cleanup Worker)
 *
 *  OPTIONAL ENVIRONMENT VARIABLES:
 *    - MAX_FILE_SIZE_MB         default 25    (images are small)
 *    - UPLOAD_RATE_LIMIT_PER_H  default 60
 *    - ALLOWED_ORIGIN           default *
 * ============================================================================
 */

const DEFAULT_MAX_FILE_SIZE_MB = 25;
const DEFAULT_RATE_LIMIT_PER_H = 60;
const ID_BYTES = 16; // 128 bits -> 22 url-safe base64 chars
const CLOUDINARY_PUBLIC_ID_PREFIX = 'yorvique_';

// The only content types this platform accepts and serves.
// NOTE: for WEBP the "RIFF" header is followed by a 4-byte size field, so the
// real "WEBP" marker sits at bytes 8-11. Those 4 size bytes are wildcards
// (null) so a genuine RIFF/WEBP file matches while forged headers do not.
const ALLOWED_IMAGE_TYPES = {
  'image/jpeg': { ext: 'jpg',  sniff: [0xFF, 0xD8, 0xFF] },
  'image/png':  { ext: 'png',  sniff: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] },
  'image/gif':  { ext: 'gif',  sniff: [0x47, 0x49, 0x46, 0x38] }, // "GIF8"
  'image/webp': { ext: 'webp', sniff: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50] } // "RIFF"...."WEBP"
};

// Expiration options the client may request (seconds). 0 = never (rejected).
const EXPIRY_OPTIONS = new Set([1800, 3600, 21600]); // 30m, 1h, 6h
const DEFAULT_EXPIRY = 1800;

// Cleanup tuning.
const CLEANUP_BATCH = 25;
const CLEANUP_MAX_ATTEMPTS = 5;

// ---------------------------------------------------------------------------
// Utility: random URL-safe base64 ID (128 bits of entropy)
// ---------------------------------------------------------------------------
function randomId() {
  const bytes = new Uint8Array(ID_BYTES);
  crypto.getRandomValues(bytes);
  let s = btoa(String.fromCharCode.apply(null, bytes));
  s = s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return s;
}

// ---------------------------------------------------------------------------
// Utility: sanitise a filename (strip path, control chars, cap length)
// ---------------------------------------------------------------------------
function sanitiseFilename(name) {
  if (!name) return '';
  let n = name;
  try { n = decodeURIComponent(n); } catch (e) {}
  n = n.replace(/\\/g, '/').split('/').pop() || '';
  n = n.replace(/[\x00-\x1f\x7f]/g, '');
  n = n.replace(/\.{2,}/g, '.');
  n = n.replace(/^[\s.]+/, '');
  if (n.length > 200) n = n.slice(0, 200);
  return n;
}

// ---------------------------------------------------------------------------
// Utility: JSON response with CORS
// ---------------------------------------------------------------------------
function jsonResponse(data, status, env) {
  const origin = (env && env.ALLOWED_ORIGIN) || '*';
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store'
    }
  });
}

// ---------------------------------------------------------------------------
// Utility: best-effort per-IP rate limit using the Cloudflare Cache API
// ---------------------------------------------------------------------------
async function checkRateLimit(request, env) {
  const limit = parseInt(env && env.UPLOAD_RATE_LIMIT_PER_H || String(DEFAULT_RATE_LIMIT_PER_H), 10);
  if (!limit || limit <= 0) return true;
  const ip = request.headers.get('CF-Connecting-IP') ||
             request.headers.get('X-Forwarded-For') ||
             'anonymous';
  if (typeof caches === 'undefined' || !caches.default) return true;
  const key = new Request('https://yorvique.invalid/ratelimit/' + encodeURIComponent(ip) + '/' + Math.floor(Date.now() / 3600000));
  try {
    const cached = await caches.default.get(key);
    let count = 0;
    if (cached) {
      const text = await cached.text();
      count = parseInt(text, 10) || 0;
    }
    count += 1;
    const resp = new Response(String(count), { headers: { 'Content-Type': 'text/plain' } });
    resp.headers.set('Cache-Control', 'public, max-age=3600');
    await caches.default.put(key, resp.clone());
    return count <= limit;
  } catch (e) {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Image validation: sniff the file's magic bytes to determine its REAL type.
// We do NOT trust the client-supplied MIME type or filename extension.
// Returns { ok, contentType, format } or { ok:false, status, error }.
// ---------------------------------------------------------------------------
async function validateImage(file, env) {
  if (!file) return { ok: false, status: 400, error: 'No image provided.' };
  if (!file.name || !file.name.trim()) return { ok: false, status: 400, error: 'Image has no name.' };
  const maxMb = parseInt(env && env.MAX_FILE_SIZE_MB || String(DEFAULT_MAX_FILE_SIZE_MB), 10);
  const maxBytes = maxMb * 1024 * 1024;
  if (file.size <= 0) return { ok: false, status: 400, error: 'The image is empty.' };
  if (file.size > maxBytes) {
    return { ok: false, status: 413, error: 'That image is too large. The maximum is ' + maxMb + ' MB.' };
  }
  // Read the first 16 bytes and match against known magic bytes.
  let head;
  try {
    const buf = await file.slice(0, 16).arrayBuffer();
    head = new Uint8Array(buf);
  } catch (e) {
    return { ok: false, status: 400, error: 'Could not read the image.' };
  }
  let matched = null;
  for (const [mime, info] of Object.entries(ALLOWED_IMAGE_TYPES)) {
    let ok = true;
    for (let i = 0; i < info.sniff.length; i++) {
      if (info.sniff[i] === null) continue; // wildcard byte (WEBP RIFF size field)
      if (head[i] !== info.sniff[i]) { ok = false; break; }
    }
    if (ok) { matched = { mime, ext: info.ext }; break; }
  }
  if (!matched) {
    return {
      ok: false, status: 415,
      error: 'Unsupported file type. YORVIQUE only accepts JPG, PNG, WEBP and GIF images.'
    };
  }
  return { ok: true, contentType: matched.mime, format: matched.ext, maxBytes: maxBytes };
}

// ---------------------------------------------------------------------------
// Cloudinary: SHA-1 signature (params sorted, joined key=value, + api_secret)
// ---------------------------------------------------------------------------
async function signCloudinary(params, apiSecret) {
  const sorted = Object.keys(params).sort().map(function (k) {
    return k + '=' + params[k];
  }).join('&');
  const toSign = sorted + apiSecret;
  const encoder = new TextEncoder();
  const hashBuf = await crypto.subtle.digest('SHA-1', encoder.encode(toSign));
  const bytes = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

// ---------------------------------------------------------------------------
// Cloudinary: upload an image (signed request)
// ---------------------------------------------------------------------------
async function uploadToCloudinary(file, publicId, env) {
  const timestamp = Math.floor(Date.now() / 1000);
  const params = { public_id: publicId, timestamp: String(timestamp) };
  const signature = await signCloudinary(params, env.CLOUDINARY_API_SECRET);

  const formData = new FormData();
  formData.append('file', file, file.name);
  formData.append('public_id', publicId);
  formData.append('timestamp', String(timestamp));
  formData.append('api_key', env.CLOUDINARY_API_KEY);
  formData.append('signature', signature);

  const url = 'https://api.cloudinary.com/v1_1/' + env.CLOUDINARY_CLOUD_NAME + '/image/upload';
  const response = await fetch(url, { method: 'POST', body: formData });

  if (!response.ok) {
    let errBody = '';
    try { errBody = await response.text(); } catch (e) {}
    throw new Error('Cloudinary upload failed: HTTP ' + response.status + ' ' + errBody.slice(0, 300));
  }
  return await response.json();
}

// ---------------------------------------------------------------------------
// Cloudinary: signed DELETE (destroy) an asset.
// Returns { ok: true, result } where result is 'ok' or 'not found'.
// On HTTP failure, returns { ok: false, error }.
// ---------------------------------------------------------------------------
async function deleteFromCloudinary(publicId, env) {
  const timestamp = Math.floor(Date.now() / 1000);
  const params = { public_id: publicId, timestamp: String(timestamp) };
  const signature = await signCloudinary(params, env.CLOUDINARY_API_SECRET);

  const formData = new FormData();
  formData.append('public_id', publicId);
  formData.append('timestamp', String(timestamp));
  formData.append('api_key', env.CLOUDINARY_API_KEY);
  formData.append('signature', signature);

  const url = 'https://api.cloudinary.com/v1_1/' + env.CLOUDINARY_CLOUD_NAME + '/image/destroy';
  let response;
  try {
    response = await fetch(url, { method: 'POST', body: formData });
  } catch (e) {
    return { ok: false, error: 'network: ' + (e && e.message) };
  }
  if (!response.ok) {
    let body = '';
    try { body = await response.text(); } catch (e) {}
    return { ok: false, error: 'HTTP ' + response.status + ' ' + body.slice(0, 200) };
  }
  let json;
  try { json = await response.json(); } catch (e) {
    return { ok: false, error: 'bad-json' };
  }
  // result is 'ok' (deleted) or 'not found' (already gone — treat as success).
  return { ok: true, result: json.result || 'ok' };
}

// ---------------------------------------------------------------------------
// Cloudinary: build the URL we serve to visitors.
//   - JPG/PNG/WEBP: a derived image via the `q_auto` transformation. Cloudinary
//     strips EXIF/IPTC/XMP metadata from derived images by default, so the
//     served bytes carry no embedded GPS or camera metadata.
//   - GIF: the original asset (no transformation) so animation is preserved.
// ---------------------------------------------------------------------------
function cloudinaryServeUrl(meta, env) {
  const base = 'https://res.cloudinary.com/' + env.CLOUDINARY_CLOUD_NAME + '/image/upload/';
  if (meta.format === 'gif') {
    return base + meta.public_id + '.gif';
  }
  return base + 'q_auto/' + meta.public_id + '.' + (meta.format || 'jpg');
}

// ---------------------------------------------------------------------------
// D1: insert a new image record.
// ---------------------------------------------------------------------------
async function d1Insert(env, row) {
  await env.DB.prepare(
    'INSERT INTO images (id, public_id, filename, content_type, size, uploaded_at, expires_at, resource_type, format, deletion_status) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
    row.id, row.public_id, row.filename, row.content_type, row.size,
    row.uploaded_at, row.expires_at, row.resource_type, row.format, 'pending'
  ).run();
}

// ---------------------------------------------------------------------------
// D1: fetch one image record by id. Returns null if not found.
// ---------------------------------------------------------------------------
async function d1Get(env, id) {
  const stmt = env.DB.prepare('SELECT * FROM images WHERE id = ? LIMIT 1');
  const res = await stmt.bind(id).first();
  return res || null;
}

// ---------------------------------------------------------------------------
// Handler: POST /api/upload
// Body: multipart/form-data
//   - file        : the image (validated by magic bytes)
//   - expiresIn   : 1800 | 3600 | 21600 (seconds). Defaults to 1800.
// Response: { id, url, filename, size, contentType, uploadedAt, expiresAt, expiresIn }
// ---------------------------------------------------------------------------
async function handleUpload(request, env) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405, env);
  }
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    return jsonResponse({ error: 'Server is not configured for uploads (Cloudinary).' }, 503, env);
  }
  if (!env.DB) {
    return jsonResponse({ error: 'Server is not configured for uploads (D1 binding missing).' }, 503, env);
  }

  const allowed = await checkRateLimit(request, env);
  if (!allowed) {
    return jsonResponse({ error: 'Too many uploads. Please try again later.' }, 429, env);
  }

  let formData;
  try {
    formData = await request.formData();
  } catch (e) {
    return jsonResponse({ error: 'Invalid request body.' }, 400, env);
  }
  const file = formData.get('file');

  // Expiration: read + validate the client's choice.
  let expiresIn = parseInt(formData.get('expiresIn') || String(DEFAULT_EXPIRY), 10);
  if (!EXPIRY_OPTIONS.has(expiresIn)) expiresIn = DEFAULT_EXPIRY;

  const v = await validateImage(file, env);
  if (!v.ok) {
    return jsonResponse({ error: v.error }, v.status || 400, env);
  }
  const safeName = sanitiseFilename(file.name);
  if (!safeName) {
    return jsonResponse({ error: 'Invalid filename.' }, 400, env);
  }

  const id = randomId();
  const cloudinaryPublicId = CLOUDINARY_PUBLIC_ID_PREFIX + id;

  let cloudinaryResponse;
  try {
    cloudinaryResponse = await uploadToCloudinary(file, cloudinaryPublicId, env);
  } catch (e) {
    return jsonResponse({ error: 'Upload failed. The storage backend rejected the image.' }, 502, env);
  }

  const uploadedAt = Date.now();
  const expiresAt = uploadedAt + (expiresIn * 1000);

  const row = {
    id: id,
    public_id: cloudinaryResponse.public_id,
    filename: safeName,
    content_type: v.contentType,
    size: Number(cloudinaryResponse.bytes || file.size),
    uploaded_at: uploadedAt,
    expires_at: expiresAt,
    resource_type: cloudinaryResponse.resource_type || 'image',
    format: cloudinaryResponse.format || v.format
  };

  // D1 is the source of truth.
  try {
    await d1Insert(env, row);
  } catch (e) {
    // We've uploaded to Cloudinary but can't record it. Best-effort: try to
    // delete the orphaned asset, then return an error.
    try { await deleteFromCloudinary(cloudinaryPublicId, env); } catch (ee) {}
    return jsonResponse({ error: 'Upload succeeded but the record could not be stored.' }, 503, env);
  }

  return jsonResponse({
    id: id,
    url: '/i/' + id,
    filename: safeName,
    size: row.size,
    contentType: v.contentType,
    uploadedAt: uploadedAt,
    expiresAt: expiresAt,
    expiresIn: expiresIn
  }, 201, env);
}

// ---------------------------------------------------------------------------
// Handler: GET /api/meta/:id -> JSON metadata (does NOT stream the image)
// ---------------------------------------------------------------------------
async function handleMeta(id, request, env) {
  if (!id || !/^[A-Za-z0-9_-]{10,30}$/.test(id)) {
    return jsonResponse({ error: 'Invalid id.' }, 400, env);
  }
  const row = await d1Get(env, id);
  const now = Date.now();
  if (row) {
    return jsonResponse({
      id: id,
      filename: row.filename || 'image',
      size: Number(row.size || 0),
      contentType: row.content_type || 'application/octet-stream',
      uploadedAt: Number(row.uploaded_at || 0),
      expiresAt: Number(row.expires_at || 0),
      expired: now >= Number(row.expires_at || 0)
    }, 200, env);
  }
  // Legacy fallback: a pre-migration KV entry with no expiration.
  if (env.YORVIQUE_META) {
    try {
      const metaRaw = await env.YORVIQUE_META.get('yorvique:' + id);
      if (metaRaw) {
        const meta = JSON.parse(metaRaw);
        return jsonResponse({
          id: id,
          filename: meta.filename || 'image',
          size: Number(meta.size || 0),
          contentType: meta.contentType || 'application/octet-stream',
          uploadedAt: Number(meta.uploaded_at || 0),
          expiresAt: 0,
          expired: false
        }, 200, env);
      }
    } catch (e) {}
  }
  return jsonResponse({ error: 'Image not found or expired.' }, 404, env);
}

// ---------------------------------------------------------------------------
// Handler: GET /i/:id  (PRIMARY share link) and GET /d/:id (LEGACY alias)
// Serves the actual image inline with the correct Content-Type.
// EXIF-stripped for JPG/PNG/WEBP; GIF served as-is to preserve animation.
// Returns 410 Gone the moment expires_at has passed — BEFORE the cleanup
// worker has run — so expired images stop being accessible immediately.
// ---------------------------------------------------------------------------
async function handleImage(id, request, env) {
  if (!id || !/^[A-Za-z0-9_-]{10,30}$/.test(id)) {
    return new Response('Not found.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (!env.CLOUDINARY_CLOUD_NAME) {
    return new Response('Storage backend unavailable.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const row = await d1Get(env, id);
  const now = Date.now();

  if (row) {
    // Expiration enforcement — immediate, before any Cloudinary fetch.
    if (now >= Number(row.expires_at || 0)) {
      return new Response('This image link has expired.', {
        status: 410,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }
    // If already deleted from Cloudinary, treat as gone.
    if (row.deletion_status === 'deleted') {
      return new Response('This image link has expired.', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return serveCloudinaryImage(row, request, env);
  }

  // Legacy KV fallback (pre-migration uploads with no expiration).
  if (env.YORVIQUE_META) {
    try {
      const metaRaw = await env.YORVIQUE_META.get('yorvique:' + id);
      if (metaRaw) {
        const meta = JSON.parse(metaRaw);
        return serveCloudinaryImage({
          public_id: meta.public_id,
          format: meta.format,
          content_type: meta.contentType,
          filename: meta.filename,
          deletion_status: 'pending'
        }, request, env);
      }
    } catch (e) {}
  }

  return new Response('Image not found or expired.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

// ---------------------------------------------------------------------------
// Fetch the (derived, EXIF-stripped) image from Cloudinary and stream it back
// inline with safe headers.
// ---------------------------------------------------------------------------
async function serveCloudinaryImage(meta, request, env) {
  const cloudinaryUrl = cloudinaryServeUrl(meta, env);
  const upstreamReq = new Request(cloudinaryUrl, {
    method: 'GET',
    headers: { 'Range': request.headers.get('Range') || '' }
  });
  let upstream;
  try {
    upstream = await fetch(upstreamReq);
  } catch (e) {
    return new Response('Storage backend unavailable.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (upstream.status === 404) {
    return new Response('Image not found or expired.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (!upstream.ok && upstream.status !== 206) {
    return new Response('Storage backend error.', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const headers = new Headers();
  const contentType = (meta.content_type || 'application/octet-stream').toLowerCase();
  headers.set('Content-Type', contentType);
  if (upstream.headers.has('Content-Length')) {
    headers.set('Content-Length', upstream.headers.get('Content-Length'));
  }
  if (upstream.headers.has('Content-Range')) {
    headers.set('Content-Range', upstream.headers.get('Content-Range'));
  }
  // Images are served INLINE so a direct link resolves to the actual image.
  // max-age is kept SHORT (60s) on purpose: the 410 returned at expiry is
  // no-store, but a browser/edge cache that fetched the image just before
  // expiry could otherwise serve a stale copy for up to max-age after expiry.
  // 60s bounds that residual window without removing caching entirely.
  headers.set('Cache-Control', 'public, max-age=60, must-revalidate');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'SAMEORIGIN'); // allow embedding in AI tool iframes
  headers.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  headers.set('Referrer-Policy', 'no-referrer');

  const filename = meta.filename || 'image';
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '').slice(0, 150) || 'image';
  const encoded = encodeURIComponent(filename);
  headers.set('Content-Disposition', 'inline; filename="' + safeAscii + '"; filename*=UTF-8\'\'' + encoded);

  return new Response(upstream.body, { status: upstream.status, headers: headers });
}

// ---------------------------------------------------------------------------
// Handler: POST /_api/cleanup  (secret-protected, called by the cron Worker)
// Finds expired-but-not-deleted rows, deletes them from Cloudinary, updates
// D1 status. Safe to run repeatedly. Returns a JSON summary.
// ---------------------------------------------------------------------------
async function handleCleanup(request, env) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405, env);
  }
  const provided = request.headers.get('X-Cron-Secret') || '';
  const expected = env.CRON_SECRET || '';
  if (!expected || provided !== expected) {
    return jsonResponse({ error: 'Unauthorized.' }, 401, env);
  }
  if (!env.DB || !env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    return jsonResponse({ error: 'Cleanup not configured.' }, 503, env);
  }

  const now = Date.now();
  const res = await env.DB.prepare(
    'SELECT id, public_id, deletion_attempts FROM images ' +
    'WHERE deletion_status = ? AND expires_at < ? AND deletion_attempts < ? ' +
    'ORDER BY expires_at ASC LIMIT ?'
  ).bind('pending', now, CLEANUP_MAX_ATTEMPTS, CLEANUP_BATCH).all();

  const rows = (res && res.results) || [];
  let deleted = 0, failed = 0;

  for (const row of rows) {
    const del = await deleteFromCloudinary(row.public_id, env);
    if (del.ok && (del.result === 'ok' || del.result === 'not found')) {
      await env.DB.prepare(
        'UPDATE images SET deletion_status = ?, deleted_at = ?, deletion_attempts = deletion_attempts + 1 WHERE id = ?'
      ).bind('deleted', Date.now(), row.id).run();
      if (env.YORVIQUE_META) {
        try { await env.YORVIQUE_META.delete('yorvique:' + row.id); } catch (e) {}
      }
      deleted++;
    } else {
      await env.DB.prepare(
        'UPDATE images SET deletion_attempts = deletion_attempts + 1, last_deletion_error = ? WHERE id = ?'
      ).bind(String(del.error || 'unknown').slice(0, 300), row.id).run();
      if ((Number(row.deletion_attempts) + 1) >= CLEANUP_MAX_ATTEMPTS) {
        await env.DB.prepare('UPDATE images SET deletion_status = ? WHERE id = ?')
          .bind('failed', row.id).run();
      }
      failed++;
    }
  }

  return jsonResponse({ ok: true, processed: rows.length, deleted: deleted, failed: failed, at: now }, 200, env);
}

// ---------------------------------------------------------------------------
// Additive SEO guard: responses from the image endpoints (/i/, /d/) must
// never be indexed by search engines. Individual image URLs are private,
// unguessable and never listed anywhere on the site; this header tells any
// crawler that does encounter a link (e.g. shared on a public page) not to
// index it. It does not affect legitimate link access in any way.
// ---------------------------------------------------------------------------
async function withNoImageIndex(responsePromise) {
  let resp;
  try {
    resp = await responsePromise;
  } catch (e) {
    throw e;
  }
  try {
    resp.headers.set('X-Robots-Tag', 'noindex, noarchive, noimageindex');
    return resp;
  } catch (e) {
    // Immutable headers (defensive fallback): rebuild the response with the
    // header added. The body stream is passed through untouched.
    const h = new Headers(resp.headers);
    h.set('X-Robots-Tag', 'noindex, noarchive, noimageindex');
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
  }
}

// ---------------------------------------------------------------------------
// Top-level fetch handler
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight
    if (request.method === 'OPTIONS') {
      const origin = (env && env.ALLOWED_ORIGIN) || '*';
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Cron-Secret',
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    // Health check
    if (path === '/health') {
      return new Response('ok', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    // API routes
    if (path === '/api/upload') {
      return handleUpload(request, env);
    }
    if (path.startsWith('/api/meta/')) {
      return handleMeta(path.slice('/api/meta/'.length), request, env);
    }
    // Primary image link — wrapped so every response (200/206, 410, 404, 503)
    // carries an X-Robots-Tag noindex header (see withNoImageIndex above).
    if (path.startsWith('/i/')) {
      return withNoImageIndex(handleImage(path.slice(3), request, env));
    }
    // Legacy download alias (same handler, same noindex guarantee)
    if (path.startsWith('/d/')) {
      return withNoImageIndex(handleImage(path.slice(3), request, env));
    }
    // Secret-protected cleanup endpoint for the cron Worker
    if (path === '/_api/cleanup') {
      return handleCleanup(request, env);
    }

    // Static asset fallback (Cloudflare Pages auto-injects env.ASSETS).
    if (env && env.ASSETS) {
      let assetResp;
      try {
        assetResp = await env.ASSETS.fetch(request);
      } catch (e) {
        assetResp = new Response('Asset fetch failed.', { status: 500 });
      }
      if (assetResp.status === 404 && path !== '/' && !/\.[a-zA-Z0-9]+$/.test(path)) {
        try {
          const htmlUrl = new URL(path + '.html', url);
          const htmlReq = new Request(htmlUrl, { method: request.method, headers: request.headers });
          assetResp = await env.ASSETS.fetch(htmlReq);
        } catch (e) { /* keep 404 */ }
      }
      if (assetResp.status !== 404) return assetResp;
      try {
        const notFoundReq = new Request(new URL('/404.html', url), { method: 'GET', headers: request.headers });
        const notFoundResp = await env.ASSETS.fetch(notFoundReq);
        if (notFoundResp && notFoundResp.status !== 404) {
          return new Response(notFoundResp.body, { status: 404, headers: notFoundResp.headers });
        }
      } catch (e) {}
      return new Response('Not found.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    return new Response('YORVIQUE worker is running, but no ASSETS binding was found.', {
      status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
