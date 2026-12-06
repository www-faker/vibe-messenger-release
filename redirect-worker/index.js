// Permanent link for Vibe Messenger.
// Your PC gets a new random *.trycloudflare.com address each time the tunnel starts.
// This tiny Cloudflare Worker has a fixed address and forwards visitors to the current one.
// Your PC tells it the new address on every start (POST /__link with the secret from .env).

// LINK_KEY (a Worker variable) lets a second Worker share the storage: the stage link uses "stage".
const keyOf = (env) => env.LINK_KEY || 'current';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/__link') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!env.LINK_SECRET || !(await sameSecret(request.headers.get('authorization') || '', `Bearer ${env.LINK_SECRET}`)))
        return new Response('Forbidden', { status: 403 });
      const body = await request.json().catch(() => ({}));
      if (body.url === null) {
        await env.LINKS.put(keyOf(env), JSON.stringify({ url: null, at: Date.now() }));
        return Response.json({ ok: true, url: null });
      }
      let target;
      try {
        target = new URL(String(body.url));
      } catch {
        return Response.json({ error: 'Bad url' }, { status: 400 });
      }
      if (target.protocol !== 'https:') return Response.json({ error: 'Only https links' }, { status: 400 });
      await env.LINKS.put(keyOf(env), JSON.stringify({ url: target.origin, at: Date.now() }));
      return Response.json({ ok: true, url: target.origin });
    }

    const saved = JSON.parse((await env.LINKS.get(keyOf(env), { cacheTtl: 30 })) || '{}');
    if (saved.url && (await isUp(saved.url))) {
      // Keep the path and ?query (e.g. /reset-password). The #part of a link is kept by the browser itself.
      return new Response(null, {
        status: 302,
        headers: { Location: saved.url + url.pathname + url.search, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
      });
    }
    return offlinePage();
  },
};

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

// Is the PC's server actually reachable right now?
async function isUp(origin) {
  try {
    const res = await fetch(origin + '/theme.js', { method: 'HEAD', signal: AbortSignal.timeout(4000), cf: { cacheTtl: 0 } });
    return res.status < 500;
  } catch {
    return false;
  }
}

function offlinePage() {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="20"><title>Vibe Messenger is offline</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#0b1730;color:#fff;text-align:center;padding:24px;box-sizing:border-box}
.card{max-width:380px}.logo{font-size:56px}h1{font-size:22px;margin:12px 0 8px}p{color:#b8c4dd;line-height:1.5}</style></head>
<body><div class="card"><div class="logo">💤</div><h1>Vibe Messenger is offline right now</h1>
<p>The server isn't running at the moment. This page checks again every 20 seconds and opens the app as soon as it's back.</p></div></body></html>`;
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '20' } });
}
