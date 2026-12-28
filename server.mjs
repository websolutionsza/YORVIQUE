/**
 * ============================================================================
 *  YORVIQUE — LOCAL DEVELOPMENT SERVER (Node.js)
 * ----------------------------------------------------------------------------
 *  This server is for LOCAL DEVELOPMENT ONLY. It mirrors the same API
 *  contract as the Cloudflare _worker.js so you can run and test the entire
 *  upload-to-image-link flow on your own machine before deploying.
 *
 *  In production, this file is NOT used — Cloudflare Pages uses _worker.js.
 *
 *  USAGE:
 *      node server.mjs              # serves on http://localhost:3000
 *      PORT=4000 node server.mjs    # serves on http://localhost:4000
 *
 *  Uploaded images are stored under ./uploads/ (created automatically).
 *  Each upload is written as ./uploads/<id>.bin plus a ./uploads/<id>.meta
 *  JSON sidecar that holds the original filename, size, content type, and
 *  expiration timestamp.
 *
 *  NOTE: This is a minimal development server. It is not designed to be
 *  run as a public-facing production server. Use Cloudflare Pages with
 *  _worker.js for production.
 * ============================================================================
 */

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, stat, unlink, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const uploadsDir = path.join(root, 'uploads');

const MAX_FILE_SIZE_MB = parseInt(process.env.MAX_FILE_SIZE_MB || '25', 10);
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

// Make sure the uploads directory exists.
await mkdir(uploadsDir, { recursive: true });

const pageRoutes = new Map([
  ['/', 'index.html'],
  ['/privacy', 'privacy.html'],
  ['/privacy.html', 'privacy.html'],
  ['/terms', 'terms.html'],
  ['/terms.html', 'terms.html']
]);

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// The only image types this platform accepts. Validated by magic bytes.
// NOTE: for WEBP the "RIFF" header is followed by a 4-byte size field, so the
// real "WEBP" marker sits at bytes 8-11. Those 4 size bytes are wildcards
// (null) so a genuine RIFF/WEBP file matches while forged headers do not.
const ALLOWED_IMAGE_TYPES = {
  'image/jpeg': { ext: 'jpg',  sniff: [0xFF, 0xD8, 0xFF] },
  'image/png':  { ext: 'png',  sniff: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] },
  'image/gif':  { ext: 'gif',  sniff: [0x47, 0x49, 0x46, 0x38] },
  'image/webp': { ext: 'webp', sniff: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50] }
};

// Expiration options (seconds).
const EXPIRY_OPTIONS = new Set([1800, 3600, 21600]);
const DEFAULT_EXPIRY = 1800;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const relative = decoded.replace(/^\/+/, '');
  const candidate = path.normalize(path.join(root, relative));
  return candidate.startsWith(root) ? candidate : null;
}

function randomId() {
  return crypto.randomBytes(16).toString('base64url');
}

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

// Sniff the real image type from magic bytes (do not trust the declared type).
function sniffImageType(buf) {
  const head = buf.subarray(0, 16);
  for (const [mime, info] of Object.entries(ALLOWED_IMAGE_TYPES)) {
    let ok = true;
    for (let i = 0; i < info.sniff.length; i++) {
      if (info.sniff[i] === null) continue; // wildcard byte (WEBP RIFF size field)
      if (head[i] !== info.sniff[i]) { ok = false; break; }
    }
    if (ok) return { mime, ext: info.ext };
  }
  return null;
}

function jsonResponse(res, data, status, extraHeaders) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(status || 200, headers);
  res.end(JSON.stringify(data));
}

async function sendFile(res, filename, status) {
  const ext = path.extname(filename).toLowerCase();
  try {
    const body = await readFile(filename);
    res.writeHead(status || 200, {
      'Content-Type': mimeTypes[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    res.end(body);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('YORVIQUE local server error.');
  }
}

// ---------------------------------------------------------------------------
// Multipart parser (form-data). Returns { fields: {name: value}, file: {...} }
// so we can read both the `expiresIn` text field and the `file` part.
// ---------------------------------------------------------------------------
function parseMultipart(contentType, bodyBuffer) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!match) return { error: 'No boundary.' };
  const boundary = '--' + (match[1] || match[2]);
  const sep = Buffer.from(boundary);
  const parts = [];
  let start = 0;
  while (true) {
    const idx = bodyBuffer.indexOf(sep, start);
    if (idx === -1) break;
    const next = bodyBuffer.indexOf(sep, idx + sep.length);
    if (next === -1) break;
    parts.push(bodyBuffer.slice(idx + sep.length, next));
    start = next;
    if (bodyBuffer.slice(next, next + sep.length + 2).toString() === boundary + '--') break;
  }
  const fields = {};
  let file = null;
  for (const part of parts) {
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headerStr = part.slice(0, headerEnd).toString('utf8');
    const content = part.slice(headerEnd + 4, part.length - 2);
    const cdMatch = /Content-Disposition:\s*form-data;[^\r\n]*/i.exec(headerStr);
    if (!cdMatch) continue;
    const nameMatch = /name="([^"]+)"/.exec(cdMatch[0]);
    if (!nameMatch) continue;
    const fieldName = nameMatch[1];
    const fileMatch = /filename="([^"]*)"/.exec(cdMatch[0]);
    if (fileMatch) {
      const ctMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerStr);
      file = {
        field: fieldName,
        name: fileMatch[1],
        contentType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
        content: content
      };
    } else {
      fields[fieldName] = content.toString('utf8');
    }
  }
  if (!file) return { error: 'No file field.', fields: fields };
  return { fields: fields, file: file };
}

// ---------------------------------------------------------------------------
// Upload handler
// ---------------------------------------------------------------------------
async function handleUpload(req, res) {
  if (req.method !== 'POST') {
    return jsonResponse(res, { error: 'Method not allowed.' }, 405);
  }
  const contentType = req.headers['content-type'] || '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    return jsonResponse(res, { error: 'Expected multipart/form-data.' }, 400);
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (body.length > MAX_FILE_SIZE_BYTES + 1024 * 64) {
    return jsonResponse(res, { error: 'That image is too large. The maximum is ' + MAX_FILE_SIZE_MB + ' MB.' }, 413);
  }
  const parsed = parseMultipart(contentType, body);
  if (parsed.error) {
    return jsonResponse(res, { error: parsed.error }, 400);
  }
  const file = {
    name: parsed.file.name,
    size: parsed.file.content.length,
    type: parsed.file.contentType,
    content: parsed.file.content
  };
  if (!file.name || !file.name.trim()) {
    return jsonResponse(res, { error: 'Image has no name.' }, 400);
  }
  if (file.size <= 0) {
    return jsonResponse(res, { error: 'The image is empty.' }, 400);
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return jsonResponse(res, { error: 'That image is too large. The maximum is ' + MAX_FILE_SIZE_MB + ' MB.' }, 413);
  }
  // Magic-byte sniff — reject anything that is not a supported image.
  const sniffed = sniffImageType(file.content);
  if (!sniffed) {
    return jsonResponse(res, {
      error: 'Unsupported file type. YORVIQUE only accepts JPG, PNG, WEBP and GIF images.'
    }, 415);
  }
  const safeName = sanitiseFilename(file.name);
  if (!safeName) {
    return jsonResponse(res, { error: 'Invalid filename.' }, 400);
  }
  // Expiration: read + validate the client's choice.
  let expiresIn = parseInt(parsed.fields.expiresIn || String(DEFAULT_EXPIRY), 10);
  if (!EXPIRY_OPTIONS.has(expiresIn)) expiresIn = DEFAULT_EXPIRY;

  const id = randomId();
  const binPath = path.join(uploadsDir, id + '.bin');
  const metaPath = path.join(uploadsDir, id + '.meta');
  await writeFile(binPath, file.content);
  const uploadedAt = Date.now();
  const expiresAt = uploadedAt + expiresIn * 1000;
  const meta = {
    originalFilename: safeName,
    contentType: sniffed.mime,
    format: sniffed.ext,
    fileSize: String(file.size),
    uploadedAt: String(uploadedAt),
    expiresAt: String(expiresAt),
    expiresIn: String(expiresIn)
  };
  await writeFile(metaPath, JSON.stringify(meta, null, 2));
  return jsonResponse(res, {
    id: id,
    url: '/i/' + id,
    filename: safeName,
    size: file.size,
    contentType: sniffed.mime,
    uploadedAt: uploadedAt,
    expiresAt: expiresAt,
    expiresIn: expiresIn
  }, 201);
}

// ---------------------------------------------------------------------------
// Image serving handler — serves /i/:id (primary) and /d/:id (legacy alias).
// Returns 410 Gone the moment expiresAt has passed.
// ---------------------------------------------------------------------------
async function handleImage(id, res) {
  // Parity with production _worker.js: every /i/ and /d/ response — success,
  // 404 or 410 — carries X-Robots-Tag so image links are never indexed.
  const NOIDX = { 'X-Robots-Tag': 'noindex, noarchive, noimageindex' };
  if (!id || !/^[A-Za-z0-9_-]{10,30}$/.test(id)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...NOIDX });
    res.end('Not found.');
    return;
  }
  const binPath = path.join(uploadsDir, id + '.bin');
  const metaPath = path.join(uploadsDir, id + '.meta');
  if (!existsSync(binPath) || !existsSync(metaPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...NOIDX });
    res.end('Image not found or expired.');
    return;
  }
  let meta;
  try {
    meta = JSON.parse(await readFile(metaPath, 'utf8'));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...NOIDX });
    res.end('Metadata corrupted.');
    return;
  }
  // Expiration enforcement — immediate, before serving.
  const expiresAt = Number(meta.expiresAt || 0);
  if (expiresAt && Date.now() >= expiresAt) {
    res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...NOIDX });
    res.end('This image link has expired.');
    return;
  }
  const stats = await stat(binPath);
  const filename = meta.originalFilename || 'image';
  const ct = (meta.contentType || 'application/octet-stream').toLowerCase();
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '').slice(0, 150) || 'image';
  const encoded = encodeURIComponent(filename);
  res.writeHead(200, {
    'Content-Type': ct,
    'Content-Length': String(stats.size),
    'Cache-Control': 'public, max-age=300, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    'Referrer-Policy': 'no-referrer',
    // Parity with production _worker.js: image links are never indexed.
    'X-Robots-Tag': 'noindex, noarchive, noimageindex',
    'Content-Disposition': 'inline; filename="' + safeAscii + '"; filename*=UTF-8\'\'' + encoded
  });
  createReadStream(binPath).pipe(res);
}

// ---------------------------------------------------------------------------
// Meta handler
// ---------------------------------------------------------------------------
async function handleMeta(id, res) {
  if (!id || !/^[A-Za-z0-9_-]{10,30}$/.test(id)) {
    return jsonResponse(res, { error: 'Invalid id.' }, 400);
  }
  const metaPath = path.join(uploadsDir, id + '.meta');
  const binPath = path.join(uploadsDir, id + '.bin');
  if (!existsSync(metaPath) || !existsSync(binPath)) {
    return jsonResponse(res, { error: 'Image not found or expired.' }, 404);
  }
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  const stats = await stat(binPath);
  const expiresAt = Number(meta.expiresAt || 0);
  return jsonResponse(res, {
    id: id,
    filename: meta.originalFilename || 'image',
    size: Number(meta.fileSize || stats.size || 0),
    contentType: meta.contentType || 'application/octet-stream',
    uploadedAt: Number(meta.uploadedAt || 0),
    expiresAt: expiresAt,
    expired: expiresAt ? (Date.now() >= expiresAt) : false
  }, 200);
}

// ---------------------------------------------------------------------------
// Dev-only cleanup — deletes expired .bin/.meta pairs so local testing can
// verify the expiration + deletion flow without Cloudinary/D1.
// ---------------------------------------------------------------------------
async function handleCleanupDev(res) {
  let deleted = 0, failed = 0;
  let files = [];
  try { files = await readdir(uploadsDir); } catch (e) {}
  const metas = files.filter(f => f.endsWith('.meta'));
  for (const m of metas) {
    try {
      const meta = JSON.parse(await readFile(path.join(uploadsDir, m), 'utf8'));
      const expiresAt = Number(meta.expiresAt || 0);
      if (expiresAt && Date.now() >= expiresAt) {
        const id = m.replace(/\.meta$/, '');
        await unlink(path.join(uploadsDir, id + '.bin'));
        await unlink(path.join(uploadsDir, id + '.meta'));
        deleted++;
      }
    } catch (e) { failed++; }
  }
  return jsonResponse(res, { ok: true, deleted: deleted, failed: failed }, 200);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Cron-Secret',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }

  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  if (pathname === '/api/upload') return handleUpload(req, res);
  if (pathname.startsWith('/api/meta/')) return handleMeta(pathname.slice('/api/meta/'.length), res);
  if (pathname.startsWith('/api/delete/')) {
    return jsonResponse(res, { error: 'Deletion is not enabled.' }, 501);
  }
  // Primary image link
  if (pathname.startsWith('/i/')) return handleImage(pathname.slice(3), res);
  // Legacy alias
  if (pathname.startsWith('/d/')) return handleImage(pathname.slice(3), res);
  // Dev-only cleanup (mirrors the production /_api/cleanup but filesystem-based)
  if (pathname === '/_api/cleanup' && req.method === 'POST') return handleCleanupDev(res);

  // Pretty routes for legal pages
  const mapped = pageRoutes.get(pathname);
  if (mapped) {
    return sendFile(res, path.join(root, mapped));
  }

  // Pretty-URL parity with Cloudflare Pages asset serving: production serves
  // foo.html at /foo and 308-redirects /foo.html -> /foo. The dev server
  // mirrors the "serve foo.html at /foo" half so local tests exercise the
  // same URLs the crawlers will fetch.
  const cleanPath = pathname.replace(/\/+$/, '') || '/';
  if (cleanPath !== '/' && !path.extname(cleanPath)) {
    const candidate = path.join(root, cleanPath) + '.html';
    if (candidate.startsWith(root + path.sep) && existsSync(candidate)) {
      return sendFile(res, candidate);
    }
  }

  // Static file
  const filename = safePath(pathname);
  if (filename) {
    try {
      const stats = await stat(filename);
      if (stats.isFile()) return sendFile(res, filename);
    } catch (e) {
      // fall through to 404
    }
  }

  // 404 page
  return sendFile(res, path.join(root, '404.html'), 404);
});

server.listen(port, '0.0.0.0', () => {
  console.log('YORVIQUE local dev server listening on http://0.0.0.0:' + port);
  console.log('Uploads are stored in: ' + uploadsDir);
  console.log('Max image size: ' + MAX_FILE_SIZE_MB + ' MB · image-only (jpg/png/webp/gif)');
  console.log('Press Ctrl+C to stop.');
});
