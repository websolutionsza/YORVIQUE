/* ============================================================================
 *  YORVIQUE — CLEANUP WORKER  (separate scheduled Worker, cron trigger)
 * ----------------------------------------------------------------------------
 *  Cloudflare Pages cannot run scheduled (cron) tasks. Per the product spec,
 *  expired images must be ACTUALLY deleted from Cloudinary, not just hidden.
 *  This tiny Worker exists only to wake the main Pages worker on a schedule
 *  and ask it to run its cleanup pass.
 *
 *  WHY A SEPARATE WORKER:
 *    The deletion logic (Cloudinary signed destroy + D1 status updates) lives
 *    in the main _worker.js at POST /_api/cleanup, protected by CRON_SECRET.
 *    This avoids duplicating Cloudinary credentials or D1 bindings across two
 *    deployments — only the Pages worker holds those. This Worker holds just
 *    two values: the Pages URL and the shared secret.
 *
 *  TRIGGERS:
 *    - Cron: every 5 minutes (configured in wrangler.toml).
 *    - HTTP: GET / or POST /run — lets you trigger a cleanup pass manually
 *      (useful for testing) using the same secret.
 *
 *  REQUIRED CONFIG (set via `wrangler secret put` / dashboard):
 *    - CRON_SECRET         (Secret — same value as the Pages worker's CRON_SECRET)
 *    - YORVIQUE_BASE_URL   (Plain text — e.g. https://yorvique.pages.dev)
 * ============================================================================
 */

const DEFAULT_TIMEOUT_MS = 25000;

async function triggerCleanup(env) {
  const base = (env.YORVIQUE_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    return { ok: false, error: 'YORVIQUE_BASE_URL is not set.' };
  }
  if (!env.CRON_SECRET) {
    return { ok: false, error: 'CRON_SECRET is not set.' };
  }
  try {
    const resp = await fetch(base + '/_api/cleanup', {
      method: 'POST',
      headers: {
        'X-Cron-Secret': env.CRON_SECRET,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    let body = null;
    try { body = await resp.json(); } catch (e) { body = null; }
    return { ok: resp.ok, status: resp.status, body: body };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

export default {
  // Cron trigger — fires every 5 minutes per wrangler.toml.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const result = await triggerCleanup(env);
      // Logs are visible in Cloudflare -> Workers & Pages -> Logs.
      // No secrets are ever logged.
      if (result.ok) {
        console.log('cleanup ok', JSON.stringify(result.body || {}));
      } else {
        console.log('cleanup failed', JSON.stringify(result));
      }
    })());
  },

  // HTTP handler — manual trigger for testing. Protected by the same secret.
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'X-Cron-Secret'
        }
      });
    }
    const provided = request.headers.get('X-Cron-Secret') || '';
    if (!env.CRON_SECRET || provided !== env.CRON_SECRET) {
      return new Response(JSON.stringify({ error: 'Unauthorized.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const result = await triggerCleanup(env);
    return new Response(JSON.stringify(result, null, 2), {
      status: result.ok ? 200 : 502,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};
