// ALFATECH MOBILES - Cloudflare Worker (static assets + hardened owner-portal API).
// Static files are served from ./public by the ASSETS binding (see wrangler.jsonc).
// Needs: KV binding STORE (in wrangler.jsonc) and secret OWNER_PASSWORD
// (Worker > Settings > Variables and Secrets). Without them the shop still works.
// Order and sign-up alerts: WhatsApp via CALLMEBOT_PHONE + CALLMEBOT_APIKEY, and/or Telegram via TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
// (comma-separate several recipients).

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains; preload',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https:",
    "connect-src 'self' https://api.postalpincode.in",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ')
};

const JSONH = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains; preload'
};

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...JSONH, ...extra } });

const enc = new TextEncoder();
const TOKEN_HOURS = 12;

// In-memory rate-limit fallback when KV is not bound
const memRL = new Map();

function withSecurityHeaders(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function getClientIp(req) {
  return (req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim().slice(0, 64);
}

function isSameOrigin(req, url) {
  const origin = req.headers.get('origin');
  if (origin) {
    try {
      return new URL(origin).origin === url.origin;
    } catch {
      return false;
    }
  }
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return true;
}

async function checkRateLimit(env, bucket, key, maxHits, windowSec) {
  const rlKey = `rl:${bucket}:${key}`;
  const now = Math.floor(Date.now() / 1000);

  if (env.STORE) {
    try {
      const raw = await env.STORE.get(rlKey);
      const count = raw ? parseInt(raw, 10) || 0 : 0;
      if (count >= maxHits) return { allowed: false, remaining: 0 };
      await env.STORE.put(rlKey, String(count + 1), { expirationTtl: Math.max(60, windowSec) });
      return { allowed: true, remaining: maxHits - count - 1 };
    } catch {
      // Fall through to isolate memory limiter
    }
  }

  const entry = memRL.get(rlKey);
  if (!entry || entry.resetAt <= now) {
    memRL.set(rlKey, { count: 1, resetAt: now + windowSec });
    if (memRL.size > 500) {
      for (const [k, v] of memRL) if (v.resetAt <= now) memRL.delete(k);
    }
    return { allowed: true, remaining: maxHits - 1 };
  }
  if (entry.count >= maxHits) return { allowed: false, remaining: 0 };
  entry.count += 1;
  return { allowed: true, remaining: maxHits - entry.count };
}

async function clearRateLimit(env, bucket, key) {
  const rlKey = `rl:${bucket}:${key}`;
  memRL.delete(rlKey);
  if (env.STORE) {
    try { await env.STORE.delete(rlKey); } catch {}
  }
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode('alfatech:' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function makeToken(env) {
  const exp = Date.now() + TOKEN_HOURS * 3600e3;
  const nonce = [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');
  const payload = `${exp}.${nonce}`;
  return `${payload}.${await hmac(env.OWNER_PASSWORD, payload)}`;
}

async function authed(req, env) {
  if (!env.OWNER_PASSWORD) return false;
  const t = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const parts = t.split('.');
  if (parts.length === 2) {
    const [exp, sig] = parts;
    if (!exp || !sig || +exp < Date.now()) return false;
    return safeEqual(sig, await hmac(env.OWNER_PASSWORD, exp));
  }
  if (parts.length === 3) {
    const [exp, nonce, sig] = parts;
    if (!exp || !nonce || !sig || +exp < Date.now()) return false;
    return safeEqual(sig, await hmac(env.OWNER_PASSWORD, `${exp}.${nonce}`));
  }
  return false;
}

function validImageMagic(buf, declaredType) {
  const b = new Uint8Array(buf);
  if (b.length < 12) return false;
  // JPEG: FF D8 FF
  if (declaredType === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (declaredType === 'image/png') {
    return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
           b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  }
  // WebP: RIFF....WEBP
  if (declaredType === 'image/webp') {
    return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
           b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
  }
  return false;
}

function safeExternalUrl(u) {
  if (!u) return true;
  if (typeof u !== 'string') return false;
  return /^https?:\/\//i.test(u.trim());
}

function validCatalog(c) {
  if (!c || typeof c !== 'object' || !Array.isArray(c.models)) return 'models list missing';
  for (const m of c.models) {
    if (!m || typeof m.id !== 'string' || !m.id || typeof m.name !== 'string') return 'every model needs an id and a name';
    if (!safeExternalUrl(m.src)) return `invalid link in ${m.id}`;
    if (!Array.isArray(m.variants)) return `model ${m.id} has no variants list`;
    for (const v of m.variants) if (!v || typeof v.id !== 'string' || !(+v.price >= 0)) return `bad variant in ${m.id}`;
  }
  return null;
}

/* ---------- order and signup alerts (WhatsApp / Telegram) ---------- */
const clip = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const rupees = n => '₹' + (+n || 0).toLocaleString('en-IN');
const okPhone = v => /^[6-9][0-9]{9}$/.test(String(v || ''));

async function alertShop(env, text) {
  let sent = false, any = false;
  // 1) WhatsApp through CallMeBot: CALLMEBOT_PHONE and CALLMEBOT_APIKEY (comma-separated lists, same order)
  const wp = String(env.CALLMEBOT_PHONE || '').split(',').map(x => x.trim()).filter(Boolean);
  const wk = String(env.CALLMEBOT_APIKEY || '').split(',').map(x => x.trim());
  for (let i = 0; i < wp.length; i++) {
    if (!wk[i]) continue;
    any = true;
    try {
      const r = await fetch(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(wp[i])}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(wk[i])}`);
      if (r.ok) sent = true;
    } catch {}
  }
  // 2) Telegram: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID
  const token = env.TELEGRAM_BOT_TOKEN;
  const ids = String(env.TELEGRAM_CHAT_ID || '').split(',').map(x => x.trim()).filter(Boolean);
  if (token) {
    for (const id of ids) {
      any = true;
      try {
        const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: id, text, disable_web_page_preview: true })
        });
        if (r.ok) sent = true;
      } catch {}
    }
  }
  return { sent, reason: sent ? '' : any ? 'send_failed' : 'alerts_not_set' };
}

async function readBody(req) {
  const t = await req.text();
  if (t.length > 30000) throw new Error('too_large');
  const b = JSON.parse(t);
  if (!b || typeof b !== 'object' || b.website) throw new Error('bad'); // "website" is a hidden trap field for bots
  return b;
}

async function shopEvents(req, env, p) {
  const ip = getClientIp(req);
  const rl = await checkRateLimit(env, 'shop', ip, 10, 600);
  if (!rl.allowed) return json({ error: 'Too many requests. Please try again in a few minutes.' }, 429, { 'retry-after': '600' });

  let b;
  try { b = await readBody(req); } catch { return json({ error: 'Bad request' }, 400); }
  const c = b.customer || {};
  const cname = clip(c.name, 80), cphone = clip(c.phone, 10);
  if (cname.length < 2 || !okPhone(cphone)) return json({ error: 'Name and a 10-digit mobile are needed' }, 400);
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

  if (p === '/api/signup') {
    if (env.STORE) await env.STORE.put('cust:' + cphone, JSON.stringify({ name: cname, phone: cphone, at: new Date().toISOString() }));
    const r = await alertShop(env, `NEW SIGN-UP\n${cname}\n${cphone}\n${when}`);
    return json({ ok: true, notified: r.sent });
  }

  const ref = clip(b.ref, 20).replace(/[^A-Za-z0-9]/g, '');
  if (!ref) return json({ error: 'Order reference missing' }, 400);

  if (p === '/api/paid') {
    const r = await alertShop(env, `PAYMENT CLAIMED  ${ref}\n${cname}, ${cphone}\nAmount: ${rupees(b.total)}\nThe customer says the UPI payment is done and is sending the screenshot on WhatsApp. Check your bank before handing over the phone.\n${when}`);
    return json({ ok: true, notified: r.sent });
  }

  // /api/order
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 10).map((i, k) =>
    `${k + 1}. ${clip(i.name, 80)}${i.variant ? ' (' + clip(i.variant, 40) + ')' : ''}${i.colour ? ', ' + clip(i.colour, 30) : ''} x ${Math.max(1, Math.min(9, +i.qty || 1))}: ${rupees(i.price)}`);
  if (!items.length) return json({ error: 'No items' }, 400);
  const d = b.delivery || {};
  const pay = clip(b.payment, 40);
  const note = /UPI/i.test(pay) ? 'Waiting for UPI payment. You get a second alert if the customer says it is paid.' : /EMI/i.test(pay) ? 'EMI: call or WhatsApp the customer.' : 'Cash on delivery: Shahjahanpur only.';
  const text = `NEW ORDER  ${ref}\n${when}\n\n${items.join('\n')}\nTotal: ${rupees(b.total)}\nPayment: ${pay}\n${note}\n\nCustomer: ${cname}, ${cphone}\nDeliver to: ${clip(d.name, 80)}, ${clip(d.phone, 10)}\n${clip(d.line1, 160)}${d.line2 ? ', ' + clip(d.line2, 80) : ''}, ${clip(d.city, 60)}${d.district ? ', ' + clip(d.district, 60) : ''} - ${clip(d.pincode, 6)}` + (b.note ? `\nNote: ${clip(b.note, 300)}` : '');
  if (env.STORE) await env.STORE.put('order:' + ref, JSON.stringify({ at: new Date().toISOString(), text }), { expirationTtl: 60 * 86400 });
  const r = await alertShop(env, text);
  return json({ ok: true, notified: r.sent });
}

async function api(req, env, url) {
  const p = url.pathname;
  const kv = env.STORE;

  // Enforce same-origin on all state-changing API requests (CSRF protection)
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOrigin(req, url)) {
    return json({ error: 'Forbidden origin' }, 403);
  }

  if (p === '/api/status') {
    const isOwner = await authed(req, env);
    if (isOwner) {
      return json({
        kv: !!kv,
        password: !!env.OWNER_PASSWORD,
        whatsapp: !!(env.CALLMEBOT_PHONE && env.CALLMEBOT_APIKEY),
        telegram: !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)
      });
    }
    return json({ kv: !!kv, password: !!env.OWNER_PASSWORD });
  }

  if (req.method === 'POST' && (p === '/api/signup' || p === '/api/order' || p === '/api/paid')) {
    return shopEvents(req, env, p);
  }

  if (p === '/api/catalog' && req.method === 'GET') {
    if (!kv) return json({ error: 'kv_not_bound' }, 404);
    const v = await kv.get('catalog');
    if (!v) return json({ error: 'no_saved_catalog' }, 404);
    return new Response(v, { headers: JSONH });
  }

  if (p === '/api/owner/login' && req.method === 'POST') {
    if (!env.OWNER_PASSWORD) return json({ error: 'Owner login is not configured' }, 503);
    const ip = getClientIp(req);
    const rl = await checkRateLimit(env, 'login', ip, 5, 900);
    if (!rl.allowed) return json({ error: 'Too many failed attempts. Try again in 15 minutes.' }, 429, { 'retry-after': '900' });

    let body = {};
    try { body = await req.json(); } catch {}
    const ok = safeEqual(String(body.password || ''), String(env.OWNER_PASSWORD));
    if (!ok) {
      await new Promise(r => setTimeout(r, 700));
      return json({ error: 'Wrong password' }, 401);
    }
    await clearRateLimit(env, 'login', ip);
    return json({ token: await makeToken(env), hours: TOKEN_HOURS });
  }

  if (p.startsWith('/api/owner/')) {
    if (!(await authed(req, env))) return json({ error: 'Please log in again' }, 401);
    if (!kv) return json({ error: 'KV binding STORE is not set in Cloudflare' }, 503);

    if (p === '/api/owner/catalog' && req.method === 'PUT') {
      const text = await req.text();
      if (text.length > 5e6) return json({ error: 'Catalogue too large' }, 413);
      let c;
      try { c = JSON.parse(text); } catch { return json({ error: 'Invalid JSON' }, 400); }
      const bad = validCatalog(c);
      if (bad) return json({ error: bad }, 400);
      c.updated = new Date().toISOString().slice(0, 10);
      const prev = await kv.get('catalog');
      if (prev) await kv.put('catalog:prev', prev);
      await kv.put('catalog', JSON.stringify(c));
      return json({ ok: true, updated: c.updated });
    }
    if (p === '/api/owner/catalog' && req.method === 'DELETE') {
      const prev = await kv.get('catalog');
      if (prev) await kv.put('catalog:prev', prev);
      await kv.delete('catalog');
      return json({ ok: true });
    }
    if (p === '/api/owner/undo' && req.method === 'POST') {
      const prev = await kv.get('catalog:prev');
      if (!prev) return json({ error: 'Nothing to undo' }, 404);
      await kv.put('catalog', prev);
      return json({ ok: true });
    }
    if (p === '/api/owner/upload' && req.method === 'POST') {
      const type = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!/^image\/(webp|jpeg|png)$/.test(type)) return json({ error: 'Only JPG, PNG or WebP images' }, 415);
      const buf = await req.arrayBuffer();
      if (buf.byteLength > 4 * 1024 * 1024) return json({ error: 'Image larger than 4 MB' }, 413);
      if (!validImageMagic(buf, type)) return json({ error: 'File content does not match a valid JPG, PNG or WebP image' }, 400);
      const id = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('');
      await kv.put('media:' + id, buf, { metadata: { type } });
      return json({ url: '/media/' + id });
    }
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p.startsWith('/api/')) return await api(req, env, url);
      if (p.startsWith('/media/')) {
        if (!env.STORE) return new Response('Not found', { status: 404 });
        const id = p.slice(7).replace(/[^a-f0-9]/g, '');
        if (!id || id.length !== 24) return new Response('Not found', { status: 404 });
        const r = await env.STORE.getWithMetadata('media:' + id, { type: 'arrayBuffer' });
        if (!r || !r.value) return new Response('Not found', { status: 404 });
        return new Response(r.value, {
          headers: {
            'content-type': (r.metadata && r.metadata.type) || 'image/webp',
            'cache-control': 'public, max-age=31536000, immutable',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'"
          }
        });
      }
      // /owner is served by Assets from owner.html (pretty URLs).
      const assetRes = await env.ASSETS.fetch(req);
      return withSecurityHeaders(assetRes);
    } catch {
      return json({ error: 'Server error' }, 500);
    }
  }
};
