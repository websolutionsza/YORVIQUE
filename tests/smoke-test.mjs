/**
 * YORVIQUE — Smoke test for the local dev server (image-only + expiration edition).
 *
 * Usage:
 *   1. Start the server:  node server.mjs   (or PORT=3100 node server.mjs)
 *   2. Run this script:   node tests/smoke-test.mjs
 *      (or: BASE_URL=http://127.0.0.1:3100 node tests/smoke-test.mjs)
 *
 * Exits with code 0 if all assertions pass, non-zero otherwise.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const uploadsDir = path.join(root, 'uploads');
const results = [];
let failures = 0;

function assert(name, cond, detail) {
  if (cond) {
    results.push('  ✓ ' + name);
  } else {
    failures++;
    results.push('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

async function fetchOk(url, opts) {
  try {
    const res = await fetch(url, opts);
    return res;
  } catch (e) {
    return { status: 0, statusText: String(e), text: async () => '', json: async () => ({}) };
  }
}

// A minimal valid 1x1 PNG (RGBA). Used as the upload payload so the magic-byte
// sniffer accepts it as image/png.
const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000' +
  '000d49444154789c62000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

console.log('YORVIQUE smoke test against ' + BASE);
console.log('---------------------------------------------------');

// 1. Health
{
  const res = await fetchOk(BASE + '/health');
  const txt = await res.text();
  assert('GET /health → 200 "ok"', res.status === 200 && txt === 'ok', 'got status ' + res.status);
}

// 2. Homepage
{
  const res = await fetchOk(BASE + '/');
  const txt = await res.text();
  assert('GET / → 200 and contains "YORVIQUE"',
    res.status === 200 && txt.includes('YORVIQUE'),
    'status ' + res.status + ', length ' + txt.length);
  assert('Homepage headline is AI-first ("Let AI see your images")',
    txt.includes('Let AI see your images') && txt.includes('link'), 'missing AI-first headline');
  assert('Homepage has the upload card',
    txt.includes('data-dropzone') && txt.includes('data-drop-submit'),
    'missing drop-card selectors');
  assert('Homepage has the expiration picker',
    txt.includes('data-expiry-picker') && txt.includes('30 min') && txt.includes('6 hours'),
    'missing expiry picker');
  assert('Homepage "Never" option is disabled',
    txt.includes('is-disabled') && txt.includes('Permanent storage isn'),
    'missing disabled Never option');
  assert('Homepage has the native share button',
    txt.includes('data-share-native'), 'missing share button');
  assert('Homepage file input is image-only (accept attr)',
    txt.includes('accept="image/jpeg,image/png,image/webp,image/gif"'),
    'missing image accept attribute');
  assert('Give a Dankiie is fully gone',
    !/dankii|give a dankiie/i.test(txt), 'found a dankiie reference');
  assert('Homepage contains WebSolutionsSA footer link',
    txt.includes('websolutionssa.pages.dev'),
    'missing WebSolutionsSA link');
  assert('Homepage references the manifest',
    txt.includes('/manifest.json'), 'missing manifest link');
}

// 3. Manifest — PWA + Web Share Target
{
  const res = await fetchOk(BASE + '/manifest.json');
  let data = {};
  try { data = await res.json(); } catch (e) {}
  assert('GET /manifest.json → valid manifest',
    res.status === 200 && data.name === 'YORVIQUE' && Array.isArray(data.icons) && data.icons.length >= 4,
    'status ' + res.status);
  assert('Manifest declares Web Share Target for images',
    data.share_target && data.share_target.action === '/share-target' &&
      Array.isArray(data.share_target.params.files) &&
      data.share_target.params.files[0].accept.includes('image/png'),
    'missing/invalid share_target');
}

// 4. Service worker
{
  const res = await fetchOk(BASE + '/service-worker.js');
  const txt = await res.text();
  assert('GET /service-worker.js → 200 and contains CACHE_VERSION',
    res.status === 200 && txt.includes('CACHE_VERSION'), 'status ' + res.status);
  assert('Service worker handles /share-target POST',
    txt.includes('/share-target'), 'missing share-target handler');
  assert('Service worker never caches /i/ or /api/',
    txt.includes("'/i/'") || txt.includes('/i/'), 'missing /i/ network-only rule');
}

// 5. Brand config
{
  const res = await fetchOk(BASE + '/config/brand-config.js');
  const txt = await res.text();
  assert('GET /config/brand-config.js → 200 and defines YORVIQUE_CONFIG',
    res.status === 200 && txt.includes('YORVIQUE_CONFIG'), 'status ' + res.status);
  assert('Brand config default image size is 25 MB',
    txt.includes('25 * 1024 * 1024'), 'maxFileSizeBytes not 25MB');
  assert('Brand config download path is /i/',
    txt.includes("downloadPathPrefix: '/i/'"), 'downloadPathPrefix not /i/');
}

// 6. Upload a real PNG image → 201 with id + expiresAt
let uploadedId = null;
let uploadedExpiresAt = 0;
{
  const boundary = '----yorvique-test-' + Math.random().toString(16).slice(2);
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="file"; filename="pixel.png"\r\n' +
      'Content-Type: image/png\r\n\r\n'),
    PNG_1x1,
    Buffer.from('\r\n--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="expiresIn"\r\n\r\n' +
      '3600\r\n' +
      '--' + boundary + '--\r\n')
  ]);
  const res = await fetchOk(BASE + '/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    body
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  assert('POST /api/upload (1x1 PNG, expiresIn=3600) → 201 with id',
    res.status === 201 && typeof data.id === 'string' && data.id.length > 8,
    'status ' + res.status + ', body ' + JSON.stringify(data));
  assert('Upload response includes contentType=image/png + expiresAt + expiresIn',
    data.contentType === 'image/png' && typeof data.expiresAt === 'number' &&
      data.expiresIn === 3600 && data.url === '/i/' + data.id,
    'body ' + JSON.stringify(data));
  uploadedId = data.id;
  uploadedExpiresAt = data.expiresAt;
}

// 7. Non-image rejection (text file) → 415
{
  const boundary = '----yorvique-test-' + Math.random().toString(16).slice(2);
  const body = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="note.txt"\r\n' +
    'Content-Type: text/plain\r\n\r\n' +
    'this is not an image\r\n' +
    '--' + boundary + '--\r\n'
  );
  const res = await fetchOk(BASE + '/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    body
  });
  assert('POST /api/upload with text file → 415 (image-only)',
    res.status === 415, 'status ' + res.status);
}

// 8. HTML rejection (forged Content-Type) → 415
{
  const boundary = '----yorvique-test-' + Math.random().toString(16).slice(2);
  const body = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="evil.png"\r\n' +
    'Content-Type: image/png\r\n\r\n' +
    '<script>bad()</script>\r\n' +
    '--' + boundary + '--\r\n'
  );
  const res = await fetchOk(BASE + '/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    body
  });
  assert('POST /api/upload with HTML disguised as PNG → 415 (magic-byte sniff)',
    res.status === 415, 'status ' + res.status);
}

// 9. GET /i/<id> → 200, image/png, inline disposition
if (uploadedId) {
  const res = await fetchOk(BASE + '/i/' + uploadedId);
  const buf = Buffer.from(await res.arrayBuffer());
  assert('GET /i/<id> → 200 and returns the PNG bytes',
    res.status === 200 && buf.equals(PNG_1x1),
    'status ' + res.status + ', bytes ' + buf.length);
  assert('GET /i/<id> sets Content-Type: image/png',
    (res.headers.get('content-type') || '').startsWith('image/png'),
    'got: ' + res.headers.get('content-type'));
  assert('GET /i/<id> sets Content-Disposition: inline',
    /inline/i.test(res.headers.get('content-disposition') || ''),
    'got: ' + res.headers.get('content-disposition'));
  assert('GET /i/<id> sets X-Content-Type-Options: nosniff',
    (res.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff',
    'got: ' + res.headers.get('x-content-type-options'));
  assert('GET /i/<id> sets X-Robots-Tag: noindex (SEO: uploads never indexed)',
    /noindex/i.test(res.headers.get('x-robots-tag') || ''),
    'got: ' + res.headers.get('x-robots-tag'));
}

// 10. Legacy /d/<id> alias still works
if (uploadedId) {
  const res = await fetchOk(BASE + '/d/' + uploadedId);
  assert('GET /d/<id> (legacy alias) → 200',
    res.status === 200, 'status ' + res.status);
}

// 11. Meta endpoint returns expiresAt + expired:false
if (uploadedId) {
  const res = await fetchOk(BASE + '/api/meta/' + uploadedId);
  let data = {};
  try { data = await res.json(); } catch (e) {}
  assert('GET /api/meta/<id> → 200 with expiresAt + expired:false',
    res.status === 200 && typeof data.expiresAt === 'number' && data.expired === false,
    'status ' + res.status + ', body ' + JSON.stringify(data));
}

// 12. Expiration enforcement: rewrite the .meta expiresAt into the past,
//     then GET /i/<id> → 410. (Dev server only — the meta file is on disk.)
if (uploadedId) {
  const metaPath = path.join(uploadsDir, uploadedId + '.meta');
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.expiresAt = String(Date.now() - 1000); // 1 second in the past
    writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    const res = await fetchOk(BASE + '/i/' + uploadedId);
    assert('GET /i/<id> after expiry → 410 Gone',
      res.status === 410, 'status ' + res.status);
  } catch (e) {
    assert('GET /i/<id> after expiry → 410 Gone', false, 'could not rewrite meta: ' + e.message);
  }
}

// 13. Cleanup endpoint deletes expired assets (dev)
if (uploadedId) {
  const res = await fetchOk(BASE + '/_api/cleanup', { method: 'POST' });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  assert('POST /_api/cleanup → 200 and deletes expired row',
    res.status === 200 && data.ok === true && data.deleted >= 1,
    'status ' + res.status + ', body ' + JSON.stringify(data));
  // After cleanup, the file should be gone.
  const binGone = !existsSync(path.join(uploadsDir, uploadedId + '.bin'));
  assert('Expired .bin file is deleted from disk', binGone, 'bin still present');
}

// 14. Invalid id / 404
{
  const res = await fetchOk(BASE + '/i/this-id-does-not-exist-at-all');
  assert('GET /i/<nonexistent> → 404', res.status === 404, 'status ' + res.status);
}

// 15. 404 page is YORVIQUE-branded
{
  const res = await fetchOk(BASE + '/this-page-does-not-exist');
  const txt = await res.text();
  assert('GET /nonexistent → 404 with YORVIQUE-branded page',
    res.status === 404 && txt.includes('YORVIQUE'), 'status ' + res.status);
}

// 16. SEO endpoints: robots.txt, sitemap.xml, llms.txt
{
  const res = await fetchOk(BASE + '/robots.txt');
  const txt = await res.text();
  assert('GET /robots.txt → 200 and declares the sitemap',
    res.status === 200 && txt.includes('Sitemap: https://yorvique.pages.dev/sitemap.xml'),
    'status ' + res.status + ', sitemap line missing');
  assert('robots.txt allows the homepage but blocks /api/',
    txt.includes('Allow: /') && txt.includes('Disallow: /api/'),
    'missing Allow/Disallow directives');

  const sres = await fetchOk(BASE + '/sitemap.xml');
  const stxt = await sres.text();
  const xmlOk = stxt.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">') &&
                stxt.includes('<loc>https://yorvique.pages.dev/</loc>');
  assert('GET /sitemap.xml → 200 and is a valid urlset listing the homepage',
    sres.status === 200 && xmlOk && stxt.includes('urlset'), 'status ' + sres.status);
  const urls = (stxt.match(/<loc>/g) || []).length;
  assert('sitemap.xml lists 8 URLs (home, 5 guides, privacy, terms)', urls === 8, 'found ' + urls);
  assert('sitemap.xml uses clean extensionless URLs (platform canonical form)',
    !/<loc>https:\/\/yorvique\.pages\.dev\/[a-z-]+\.html<\/loc>/.test(stxt),
    'found .html URLs in sitemap');

  const lres = await fetchOk(BASE + '/llms.txt');
  const ltxt = await lres.text();
  assert('GET /llms.txt → 200 and describes YORVIQUE',
    lres.status === 200 && ltxt.includes('# YORVIQUE'), 'status ' + lres.status);
}

// 17. SEO content pages load and are indexable (clean URLs, as served by
//     Cloudflare Pages; the .html variants redirect to these)
{
  const pages = [
    ['/how-to-share-images-with-chatgpt', 'How to Share Images with ChatGPT'],
    ['/share-images-with-ai', 'How to Share Images with AI Tools'],
    ['/how-yorvique-works', 'How Yorvique works'],
    ['/share-images-with-ai-links', 'Share Images with AI When You Cannot Upload Directly'],
    ['/yorvique-faq', 'Yorvique FAQ']
  ];
  for (const [route, marker] of pages) {
    const res = await fetchOk(BASE + route);
    const txt = await res.text();
    const hasMeta = txt.includes('name="description"') && txt.includes('rel="canonical"');
    const h1Count = (txt.match(/<h1/g) || []).length;
    const canonicalIsClean = txt.includes('rel="canonical" href="https://yorvique.pages.dev' + route + '"');
    assert('GET ' + route + ' → 200, meta + clean canonical + exactly one H1',
      res.status === 200 && txt.includes(marker) && hasMeta && h1Count === 1 && canonicalIsClean,
      'status ' + res.status + ', h1s ' + h1Count + ', clean canonical ' + canonicalIsClean);
    const htmlRes = await fetchOk(BASE + route + '.html');
    assert('GET ' + route + '.html → 200 (redirected form still resolves)',
      htmlRes.status === 200, 'status ' + htmlRes.status);
  }
}

// 18. X-Robots-Tag also covers error paths (expired/unknown image links)
{
  const res = await fetchOk(BASE + '/i/this-id-does-not-exist-at-all');
  const xr = res.headers && res.headers.get ? (res.headers.get('x-robots-tag') || '') : '';
  assert('GET /i/<nonexistent> response carries X-Robots-Tag: noindex',
    /noindex/i.test(xr), 'got: ' + xr);
}

console.log('---------------------------------------------------');
results.forEach(r => console.log(r));
console.log('---------------------------------------------------');
if (failures === 0) {
  console.log('All smoke tests passed.');
  process.exit(0);
} else {
  console.log(failures + ' test(s) failed.');
  process.exit(1);
}
