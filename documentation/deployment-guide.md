# YORVIQUE — Deployment Guide (Cloudflare Pages + Cloudinary + D1 + KV)

This guide walks you through deploying YORVIQUE — a temporary, account-free
image-sharing PWA — using **completely free services that do NOT require a
credit card**:

- **Cloudflare Pages** — hosts the static site and runs the worker (free, no card)
- **Cloudflare D1** — the source of truth for image records, expiration timestamps, and deletion lifecycle (free, no card)
- **Cloudflare KV** — kept as a legacy read fallback for any pre-migration uploads (free, no card)
- **Cloudflare Workers** — a separate tiny cleanup Worker with a cron trigger that deletes expired images from Cloudinary (free, no card)
- **Cloudinary** — stores the actual image bytes; expired assets are deleted on schedule (free 25 GB storage + 25 GB bandwidth/month, no card)

Total cost: **$0**. No card on file anywhere.

> The **interactive, step-by-step** version of this setup is delivered in the
> chat with your assistant — one action at a time, with confirmation between
> external steps. This document is the reference manual.

---

## Architecture at a glance

```
Browser ──POST /api/upload──> Pages Worker (_worker.js)
                                │  validates image (magic bytes)
                                │  uploads to Cloudinary (signed)
                                │  writes D1 row (id, expires_at, …)
                                └─ returns /i/<id> link

Visitor ──GET /i/<id>──> Pages Worker
                                │  reads D1 row
                                │  if expired → 410 Gone (immediate)
                                │  else streams EXIF-stripped image from Cloudinary

Cleanup Worker (cron, every 5 min)
        └──POST /_api/cleanup──> Pages Worker (secret-protected)
                                    │  SELECTs expired-pending rows from D1
                                    │  calls Cloudinary destroy for each
                                    │  UPDATEs D1 status → deleted
```

---

## Prerequisites

- A Cloudflare account (free).
- A Cloudinary account (free).
- A GitHub repository containing this project.

---

## Step 1 — Cloudinary credentials

1. Sign up at https://cloudinary.com/users/register_free.
2. On the dashboard, copy the three values at the top:

   ```
   Cloud name:        dwxyz1234
   API key:           123456789012345
   API secret:        ••••••••••••
   ```

Keep these handy for Step 5. **Never put the API secret in any source file.**

---

## Step 2 — Create the D1 database + run the migration

```bash
npx wrangler d1 create yorvique
```

Copy the `database_id` it prints. Then run the schema migration:

```bash
npx wrangler d1 execute yorvique --remote --file=migrations/0001_init.sql
```

(Use `--local` instead of `--remote` if you want a local dev database.)

This creates the `images` table (id, public_id, filename, content_type, size,
uploaded_at, expires_at, deletion_status, deleted_at, deletion_attempts,
last_deletion_error) plus the cleanup index.

---

## Step 3 — Connect the repo to Cloudflare Pages

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
2. Select your YORVIQUE repo.
3. Build settings:
   - Framework preset: **None**
   - Build command: *(leave empty)*
   - Build output directory: `/`
4. **Save and Deploy**. The site will load, but uploads will fail until the
   bindings and env vars are set (next steps).

---

## Step 4 — Bind D1 + KV to the Pages project

In your Pages project → **Settings** → **Functions** (or **Bindings**):

1. **D1 database bindings** → **Add binding**:
   - Variable name: `DB`
   - D1 database: `yorvique`
2. **KV namespace bindings** → **Add binding** (for legacy fallback):
   - Variable name: `YORVIQUE_META`
   - KV namespace: select your existing one (or create `YORVIQUE_META`).

Apply to both **Production** and **Preview**.

---

## Step 5 — Environment variables and secrets

In **Settings** → **Environment variables**, add:

| Type | Name | Value |
|---|---|---|
| Plain text | `CLOUDINARY_CLOUD_NAME` | your cloud name |
| Plain text | `CLOUDINARY_API_KEY` | your API key |
| **Secret** | `CLOUDINARY_API_SECRET` | your API secret (encrypted) |
| **Secret** | `CRON_SECRET` | any long random string (e.g. `openssl rand -hex 32`) — **write this down**, the cleanup Worker needs the same value |
| Plain text | `MAX_FILE_SIZE_MB` | `25` |
| Plain text | `UPLOAD_RATE_LIMIT_PER_H` | `60` |
| Plain text | `ALLOWED_ORIGIN` | `*` |

Apply to both Production and Preview. **Save.**

---

## Step 6 — Redeploy Pages

Bindings and env vars only take effect on a new deployment:
**Deployments** → latest → **⋯** → **Retry deployment**.

---

## Step 7 — Deploy the cleanup Worker

```bash
cd cleanup-worker
npx wrangler deploy
```

Then set its two values:

```bash
npx wrangler secret put CRON_SECRET
# paste the SAME value you used for the Pages project

# Set the Pages URL (use your real Pages domain):
npx wrangler deploy --var YORVIQUE_BASE_URL:https://yorvique.pages.dev
```

The cron trigger (`*/5 * * * *`) is configured in `cleanup-worker/wrangler.toml`
and wakes the Pages worker every 5 minutes.

---

## Step 8 — Verify

Open your site and check:

- [ ] Homepage shows "Your images. Your links. Your way."
- [ ] The expiry picker offers 30 min (default), 1 hour, 6 hours, and a disabled "Never".
- [ ] Uploading a JPG/PNG/WEBP/GIF produces a `/i/<id>` link.
- [ ] Uploading a text file or a non-image is rejected with a friendly message.
- [ ] Opening the `/i/<id>` link shows the image directly (inline).
- [ ] The share button opens the native share sheet where supported; otherwise copies the link.
- [ ] After the chosen duration, the `/i/<id>` link returns 410 Gone.
- [ ] Within ~5 minutes of expiry, the cleanup Worker deletes the image from Cloudinary (verify in Cloudinary → Media Library that the asset is gone; or check D1: `SELECT id, deletion_status, deleted_at FROM images`).
- [ ] Installing the PWA and using "Share to YORVIQUE" from another app works on Android/Chrome OS (iOS Safari does not support incoming Web Share Target — the file picker is the fallback there).

---

## Manual cleanup trigger (testing)

To run a cleanup pass on demand without waiting for the cron:

```bash
curl -X POST https://yorvique.pages.dev/_api/cleanup \
  -H "X-Cron-Secret: YOUR_CRON_SECRET"
```

Returns JSON like `{"ok":true,"processed":3,"deleted":3,"failed":0}`.

---

## Troubleshooting

**Upload returns 503 "D1 binding missing".**
Add the `DB` D1 binding (Step 4) and redeploy (Step 6).

**Upload returns 503 "Cloudinary".**
The three `CLOUDINARY_*` env vars are missing (Step 5). Redeploy after adding.

**Upload returns 415 "Unsupported file type".**
You uploaded a non-image or a disguised file. Only JPG, PNG, WEBP, GIF are
accepted, validated by magic bytes (not the filename).

**Expired images are not being deleted from Cloudinary.**
Check the cleanup Worker: `npx wrangler tail yorvique-cleanup`. Verify
`CRON_SECRET` matches on both the Pages project and the cleanup Worker, and
that `YORVIQUE_BASE_URL` points at your real Pages domain. The cleanup Worker
logs are in **Workers & Pages → yorvique-cleanup → Logs**.

**Direct image link returns 410 immediately after upload.**
Check the D1 row's `expires_at` — if the server clock is off it may already be
in the past. `npx wrangler d1 execute yorvique --command "SELECT id, expires_at FROM images ORDER BY uploaded_at DESC LIMIT 5"`.

**No console errors but uploads silently fail.**
Open browser DevTools → Network. The `/api/upload` response body will say exactly what's wrong.
