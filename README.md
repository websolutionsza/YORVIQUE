# YORVIQUE

> **Your images. Your links. Your way.**
> Temporary image sharing, made simple. Upload an image, generate a link, send it wherever it needs to go. No account needed.

YORVIQUE is a lightweight, account-free, temporary image-sharing Progressive
Web App. It exists for the quick share — a screenshot to a chat, a photo to a
friend, or an image to a compatible AI tool when a direct upload isn't an
option. Every image expires on a timer you choose, and expired assets are
actually deleted from storage on a schedule.

Built as an installable PWA on Cloudflare Pages, backed by Cloudinary (image
bytes), Cloudflare D1 (records + expiration), and a tiny cron-triggered
cleanup Worker that deletes expired assets.

---

## What is YORVIQUE?

A visitor picks an image (JPG, PNG, WEBP or GIF), chooses how long the link
should live (30 minutes, 1 hour, or 6 hours), and gets a `/i/<id>` link that
opens straight to the image. When the timer runs out, the link returns
**410 Gone** immediately, and within ~5 minutes a scheduled cleanup Worker
deletes the image from Cloudinary for real.

- **Account-free.** No sign-up, no login, no dashboard.
- **Image-only.** Validated by magic bytes, not the filename.
- **Temporary by default.** Links expire; expired images are deleted from storage.
- **Direct image links.** `/i/<id>` resolves to the actual image, not a preview page.
- **Native sharing, both ways.** Share out via the Web Share API; receive images in via the Web Share Target API (Android/Chrome OS).
- **AI-friendly.** A link an AI tool can fetch when it supports URL image retrieval.
- **EXIF-stripped.** JPG/PNG/WEBP are re-served as derived images with metadata removed.

> YORVIQUE links are **unlisted temporary links**, not confidential storage.
> Anyone with the link can view the image until it expires. Browser caches and
> copies already downloaded by recipients are outside YORVIQUE's control.

---

## Project structure

```
yorvique/
├── index.html              # Homepage (media-first)
├── privacy.html            # Privacy policy
├── terms.html              # Terms of service
├── 404.html                # Not-found page
├── _worker.js              # CLOUDFLARE PAGES worker (image upload/serve/cleanup)
├── service-worker.js       # Browser PWA service worker (+ Web Share Target)
├── server.mjs              # LOCAL DEV server (mirrors the worker contract)
├── manifest.json           # PWA manifest (+ share_target)
├── config/
│   └── brand-config.js     # Single source of truth: brand + storage limits
├── assets/
│   ├── css/styles.css      # Styles (cream/navy/lime design system)
│   └── js/app.js           # Frontend (vanilla JS, no framework)
├── migrations/
│   └── 0001_init.sql       # D1 schema (images table + indexes)
├── cleanup-worker/
│   ├── index.js            # Cron-triggered Worker (wakes the Pages cleanup)
│   └── wrangler.toml       # Cron schedule + base URL
├── documentation/
│   ├── deployment-guide.md # Full deploy walkthrough
│   └── wrangler.example.toml
├── tests/
│   ├── README.md
│   └── smoke-test.mjs      # 34 assertions against the dev server
└── (brand icons: favicon, maskable, apple-touch, logo)
```

---

## Run locally

```bash
# 1. From the project root:
node server.mjs              # http://localhost:3000  (PORT=3100 to change)

# 2. Run the smoke tests in another terminal:
node tests/smoke-test.mjs    # or BASE_URL=http://127.0.0.1:3100 node tests/smoke-test.mjs
```

The local dev server uses the filesystem (no Cloudinary, no D1 needed). It
mirrors the production contract exactly: image-only validation by magic bytes,
`expiresIn`, `/i/<id>` serving with 410 enforcement, and a dev-only
`/_api/cleanup` that deletes expired files from disk.

---

## How the upload system works

1. **Select an image** — drag-and-drop or click "Choose from device". The file
   input is restricted to `image/jpeg,image/png,image/webp,image/gif`.
2. **Pick an expiry** — 30 min (default), 1 hour, or 6 hours. "Never" is shown
   disabled with the note "Permanent storage isn't available currently."
3. **Upload** — the image is POSTed as `multipart/form-data` to `/api/upload`
   with `expiresIn`, via `XMLHttpRequest` for real progress events.
4. **Server validates** — the worker reads the first 16 bytes and matches
   against known magic bytes (FF D8 FF / 89 50 4E 47 / 47 49 46 38 / RIFF…WEBP).
   Non-images are rejected with **415**.
5. **Cloudinary upload** — a signed request uploads the image with a random
   `yorvique_<id>` public ID (128 bits of entropy).
6. **D1 record** — the worker writes the source-of-truth row:
   `{ id, public_id, content_type, size, uploaded_at, expires_at, deletion_status: 'pending' }`.
7. **Response** — `{ id, url: '/i/<id>', expiresAt, expiresIn, … }`.
8. **Share** — the client shows the `/i/<id>` link with Copy, Open, and a
   native **Share** button (Web Share API, copy-link fallback). The chosen
   expiry duration and approximate expiry time are displayed.
9. **Serve** — anyone visiting `/i/<id>` triggers the worker to read the D1
   row, check `expires_at`, and either return **410 Gone** (expired) or stream
   the image inline with the correct `Content-Type`. JPG/PNG/WEBP are served
   via a Cloudinary `q_auto` transformation that strips EXIF/IPTC/XMP; GIF is
   served as-is to preserve animation.
10. **Expire + delete** — the moment `expires_at` passes, `/i/<id>` returns
    410. A separate cleanup Worker (cron every 5 min) calls
    `POST /_api/cleanup` on the Pages worker, which finds expired-pending rows,
    calls Cloudinary's signed `destroy` for each, and updates D1 to
    `deletion_status: 'deleted'`. Failed deletes are retried up to 5 times.

---

## Backend services required

| Service | Purpose | Free tier |
|---|---|---|
| **Cloudflare Pages** | Hosts the site + runs `_worker.js` | Yes, no card |
| **Cloudflare D1** | Source of truth: image records, expiration, deletion status | Yes, no card |
| **Cloudflare KV** (`YORVIQUE_META`) | Legacy read fallback for pre-migration uploads | Yes, no card |
| **Cloudflare Workers** (`yorvique-cleanup`) | Cron trigger that wakes the cleanup endpoint | Yes, no card |
| **Cloudinary** | Image storage + signed upload/destroy | 25 GB + 25 GB/mo, no card |

No R2. No S3. No Neon. The existing infrastructure handles everything.

> For local development, **none of the above is needed** — `server.mjs` uses
> the local filesystem. You only need Cloudinary + D1 + the cleanup Worker when
> deploying to production.

---

## Environment variables + bindings

**Bindings** (Pages → Settings → Functions):

| Binding | Type | Purpose |
|---|---|---|
| `ASSETS` | auto (Pages) | Static asset serving |
| `DB` | D1 | Source of truth for image records |
| `YORVIQUE_META` | KV | Legacy read fallback |

**Environment variables** (Pages → Settings → Environment variables):

| Type | Name | Default | Purpose |
|---|---|---|---|
| Plain | `CLOUDINARY_CLOUD_NAME` | — | Cloudinary cloud |
| Plain | `CLOUDINARY_API_KEY` | — | Cloudinary API key |
| **Secret** | `CLOUDINARY_API_SECRET` | — | Signs upload/destroy requests — never exposed |
| **Secret** | `CRON_SECRET` | — | Shared with the cleanup Worker (authenticates `/_api/cleanup`) |
| Plain | `MAX_FILE_SIZE_MB` | `25` | Max image size |
| Plain | `UPLOAD_RATE_LIMIT_PER_H` | `60` | Per-IP uploads/hour |
| Plain | `ALLOWED_ORIGIN` | `*` | CORS origin |

---

## Deploy

The full interactive walkthrough is in
[`documentation/deployment-guide.md`](documentation/deployment-guide.md). The
short version:

1. Create the D1 database + run the migration (`migrations/0001_init.sql`).
2. Connect the repo to Cloudflare Pages.
3. Bind `DB` (D1) and `YORVIQUE_META` (KV).
4. Add the env vars + secrets above.
5. Redeploy Pages.
6. Deploy the cleanup Worker (`cd cleanup-worker && npx wrangler deploy`),
   set its `CRON_SECRET` secret + `YORVIQUE_BASE_URL` var.

---

## Security notes

- **Image-only, magic-byte validated** — the declared MIME type and filename
  are ignored; the first bytes are sniffed. Forged `image/png` headers on HTML
  payloads are rejected.
- **Unpredictable IDs** — every upload gets a 128-bit random ID. Not enumerable.
- **Expiration enforced at serve time** — `/i/<id>` returns 410 the moment
  `expires_at` passes, *before* the cleanup Worker has run.
- **Real deletion** — expired assets are deleted from Cloudinary via signed
  `destroy` requests; D1 status tracks `pending → deleted → failed` with retry.
- **EXIF stripping** — JPG/PNG/WEBP served via `q_auto` transformation
  (metadata removed by default on derived images). GIF served original.
- **No exposed credentials** — the Cloudinary API secret and `CRON_SECRET` are
  server-side secrets, never sent to the browser.
- **Rate limiting** — per-IP upload limit via the Cloudflare Cache API.
- **Safe headers** — `nosniff`, `SAMEORIGIN` framing (so AI tools can embed),
  strict CSP, `no-referrer`.

---

## Troubleshooting

**Upload returns 415 "Unsupported file type".**
You uploaded a non-image or a disguised file. Only JPG, PNG, WEBP, GIF are
accepted, validated by magic bytes.

**Upload returns 503 "D1 binding missing".**
Add the `DB` D1 binding (Settings → Functions → D1) and redeploy.

**Upload returns 503 "Cloudinary".**
The three `CLOUDINARY_*` env vars are missing. Add them and redeploy.

**Image link returns 410 immediately.**
Check the D1 row's `expires_at` — if the server clock is off it may already be
past. `npx wrangler d1 execute yorvique --command "SELECT id, expires_at, deletion_status FROM images ORDER BY uploaded_at DESC LIMIT 5"`.

**Expired images aren't deleted from Cloudinary.**
Check the cleanup Worker logs: `npx wrangler tail yorvique-cleanup`. Verify
`CRON_SECRET` matches on both the Pages project and the cleanup Worker, and
that `YORVIQUE_BASE_URL` points at your real Pages domain.

**Incoming share (Web Share Target) doesn't work on iPhone.**
iOS Safari does not implement Web Share Target. The normal file picker is the
fallback there and always works.

---

© 2026 YORVIQUE. All rights reserved. | developed by [WebSolutionsSA](https://websolutionssa.pages.dev/)
