/**
 * Hesavi's Arcane Compendium - Cloudflare Edge Gatekeeper & Arcane Vault KV Sync API
 * 
 * File name: _worker.js
 * Place this file in the root of your GitHub repository (HermannSV/hesavi_arcane_compendium).
 * 
 * 1. Protects the app behind your secret link (?access=...) or passkey cookie.
 * 2. Provides End-to-End Encrypted Multi-Device & Party Sync via Cloudflare Workers KV
 *    at /api/vault (storing separate 'state' and 'books' encrypted blobs per Vault Hash).
 */

// ============================================================================
// CONFIGURATION (Adjust anytime in this file or via Cloudflare Dashboard)
// ============================================================================
const CONFIG = {
  // Default open for public/forkable deployments; set GATE_SECRET in Cloudflare Dashboard to lock access
  ENABLED: false,

  // Never hardcode secrets in public repos — configure GATE_SECRET in Cloudflare Dashboard Secrets
  SECRET_PASSKEY: "",

  // How many days a tester stays authorized on their device before having to unlock again
  SESSION_DAYS: 30,

  // Name of the secure authorization cookie
  COOKIE_NAME: "hesavi_arcane_auth"
};

const MAX_VAULT_POST_BYTES = 10 * 1024 * 1024; // 10 MB

const PUBLIC_PWA_ASSET_PATHS = new Set([
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png'
]);

export async function deriveSessionToken(secretKey) {
  const bytes = new TextEncoder().encode('hesavi-gate-session-v1:' + String(secretKey || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = a.length ^ b.length;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

export function safeDecodeCookieValue(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (!k) continue;
    out[k] = safeDecodeCookieValue(part.slice(idx + 1).trim());
  }
  return out;
}

export default {
  async fetch(request, env) {
    const secretKey = (env && typeof env.GATE_SECRET === 'string' && env.GATE_SECRET.trim())
      ? env.GATE_SECRET.trim()
      : CONFIG.SECRET_PASSKEY;
    const gateFlag = env && env.GATE_ENABLED !== undefined
      ? String(env.GATE_ENABLED).toLowerCase() === 'true'
      : (CONFIG.ENABLED || Boolean(secretKey));
    const isEnabled = gateFlag && Boolean(secretKey);
    const cookieName = CONFIG.COOKIE_NAME;
    const sessionSeconds = CONFIG.SESSION_DAYS * 86400;

    const url = new URL(request.url);

    // Allow CORS preflight for cross-origin BYO Sync Server calls (payloads are E2E encrypted in browser)
    if (request.method === 'OPTIONS' && url.pathname === '/api/vault') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // Allow public PWA manifest and launcher icons so browsers & Android WebAPK
    // can verify installability without credentials (app HTML, SW, and /api/* remain locked when gate is enabled)
    if ((request.method === 'GET' || request.method === 'HEAD') && PUBLIC_PWA_ASSET_PATHS.has(url.pathname)) {
      return serveAssets(request, env);
    }

    // 1. Check Magic Link (?access=SECRET or ?key=SECRET)
    if (isEnabled) {
      const sessionToken = await deriveSessionToken(secretKey);
      const queryAccess = url.searchParams.get('access') || url.searchParams.get('key');
      if (queryAccess && await timingSafeEqualStr(queryAccess.trim(), secretKey)) {
        url.searchParams.delete('access');
        url.searchParams.delete('key');
        const cleanPath = url.pathname + (url.search ? url.search : '') + url.hash;

        return new Response(null, {
          status: 302,
          headers: {
            'Location': cleanPath || '/',
            'Set-Cookie': `${cookieName}=${encodeURIComponent(sessionToken)}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; Secure; SameSite=Lax`
          }
        });
      }

      // 2. Handle Passcode Form Submission from the Lock Screen
      if (request.method === 'POST' && url.pathname === '/__hesavi_auth') {
        try {
          const formData = await request.formData();
          const enteredKey = String(formData.get('passkey') || '').trim();
          if (await timingSafeEqualStr(enteredKey, secretKey)) {
            return new Response(null, {
              status: 302,
              headers: {
                'Location': '/',
                'Set-Cookie': `${cookieName}=${encodeURIComponent(sessionToken)}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; Secure; SameSite=Lax`
              }
            });
          }
          return new Response(renderLockScreenHtml(true), {
            status: 401,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        } catch (_) {
          return new Response(renderLockScreenHtml(true), {
            status: 401,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
      }

      // 3. Verify Existing Authorized Session Cookie
      const cookies = parseCookies(request.headers.get('Cookie') || '');

      if (!await timingSafeEqualStr(cookies[cookieName] || '', sessionToken)) {
        if (url.pathname.startsWith('/api/')) {
          return jsonResponse({ ok: false, error: 'Unauthorized: Arcane Seal passkey required.' }, 401, request);
        }
        return new Response(renderLockScreenHtml(false), {
          status: 401,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, must-revalidate',
            'X-Robots-Tag': 'noindex, nofollow'
          }
        });
      }
    }

    // 4. Handle Arcane Vault KV Sync API (/api/vault)
    if (url.pathname === '/api/vault') {
      return handleVaultApi(request, env, url);
    }

    // 5. Authorized: Serve the Compendium App and Static Assets
    return serveAssets(request, env);
  }
};

/**
 * Handles End-to-End Encrypted Arcane Vault Sync via Cloudflare Workers KV.
 * Uses two isolated KV keys per Vault SHA-256 hash:
 *   - vault:<hash>:state (Characters, homebrew, theme, tombstones, and booksFingerprint)
 *   - vault:<hash>:books (Compressed & encrypted uploaded sourcebooks, fetched/written only when changed)
 */
async function handleVaultApi(request, env, url) {
  const reply = (obj, status = 200) => jsonResponse(obj, status, request);
  const kv = env && (env.HESAVI_COMPENDIUM_KV || env.ARCANE_VAULT_KV || env.KV);
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return reply({
      ok: false,
      needsKvBinding: true,
      error: 'Cloudflare KV namespace (HESAVI_COMPENDIUM_KV) is not bound yet. In Cloudflare Dashboard -> Workers & Pages -> hesavi-arcane-compendium -> Settings -> Bindings, add a KV Namespace binding named HESAVI_COMPENDIUM_KV.'
    }, 503);
  }

  const isValidHash = (h) => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h.trim());

  if (request.method === 'GET') {
    const hash = (url.searchParams.get('hash') || '').trim();
    if (!isValidHash(hash)) {
      return reply({ ok: false, error: 'Invalid vault hash.' }, 400);
    }
    const includeBooks = url.searchParams.get('includeBooks') === '1';
    const clientBooksFp = (url.searchParams.get('booksFp') || '').trim();

    try {
      const stateKey = `vault:${hash}:state`;
      const booksKey = `vault:${hash}:books`;

      const stateRecord = await kv.get(stateKey, 'json');
      if (!stateRecord) {
        return reply({ ok: true, exists: false, state: null, books: null });
      }

      let booksRecord = null;
      const remoteBooksFp = stateRecord.booksFingerprint || '';
      if (includeBooks && remoteBooksFp && remoteBooksFp !== 'empty' && remoteBooksFp !== clientBooksFp) {
        booksRecord = await kv.get(booksKey, 'json');
      }

      return reply({
        ok: true,
        exists: true,
        state: stateRecord,
        books: booksRecord
      });
    } catch (err) {
      return reply({ ok: false, error: 'KV read error: ' + (err && err.message ? err.message : String(err)) }, 500);
    }
  }

  if (request.method === 'POST') {
    try {
      const contentLen = Number(request.headers.get('Content-Length') || 0);
      if (contentLen > MAX_VAULT_POST_BYTES) {
        return reply({ ok: false, error: 'Payload Too Large (max 10 MB).' }, 413);
      }
      const rawText = await request.text();
      if (new TextEncoder().encode(rawText).byteLength > MAX_VAULT_POST_BYTES) {
        return reply({ ok: false, error: 'Payload Too Large (max 10 MB).' }, 413);
      }
      const body = JSON.parse(rawText);
      const hash = body && typeof body.hash === 'string' ? body.hash.trim() : '';
      if (!isValidHash(hash)) {
        return reply({ ok: false, error: 'Invalid vault hash.' }, 400);
      }

      const stateKey = `vault:${hash}:state`;
      const booksKey = `vault:${hash}:books`;
      const nowIso = new Date().toISOString();

      if (body.stateBlob && typeof body.stateBlob === 'object' && typeof body.stateBlob.cipherText === 'string') {
        const stateRecord = {
          cipherText: body.stateBlob.cipherText,
          iv: body.stateBlob.iv,
          salt: body.stateBlob.salt,
          compressed: Boolean(body.stateBlob.compressed),
          updatedAt: body.stateBlob.updatedAt || Date.now(),
          updatedAtIso: nowIso,
          updatedBy: String(body.stateBlob.updatedBy || 'Adventurer').slice(0, 50),
          booksFingerprint: String(body.stateBlob.booksFingerprint || 'empty').slice(0, 500)
        };
        await kv.put(stateKey, JSON.stringify(stateRecord));
      }

      if (body.clearBooks === true && typeof kv.delete === 'function') {
        await kv.delete(booksKey);
      } else if (body.booksBlob && typeof body.booksBlob === 'object' && typeof body.booksBlob.cipherText === 'string') {
        const booksRecord = {
          cipherText: body.booksBlob.cipherText,
          iv: body.booksBlob.iv,
          salt: body.booksBlob.salt,
          compressed: Boolean(body.booksBlob.compressed),
          updatedAt: body.booksBlob.updatedAt || Date.now(),
          updatedAtIso: nowIso,
          booksFingerprint: String(body.booksBlob.booksFingerprint || '').slice(0, 500)
        };
        await kv.put(booksKey, JSON.stringify(booksRecord));
      }

      return reply({ ok: true, updatedAt: Date.now(), updatedAtIso: nowIso });
    } catch (err) {
      return reply({ ok: false, error: 'KV write error: ' + (err && err.message ? err.message : String(err)) }, 500);
    }
  }

  return reply({ ok: false, error: 'Method not allowed.' }, 405);
}

function corsHeaders(request) {
  const origin = request && request.headers ? (request.headers.get('Origin') || '*') : '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Access-Control-Allow-Credentials': origin === '*' ? 'false' : 'true',
    'Vary': 'Origin'
  };
}

function jsonResponse(obj, status = 200, request = null) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, must-revalidate',
      ...corsHeaders(request)
    }
  });
}

/**
 * Serves static assets across Cloudflare Pages and Cloudflare Workers with Static Assets.
 */
async function serveAssets(request, env) {
  if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
    return env.ASSETS.fetch(request);
  }
  return fetch(request);
}

/**
 * Renders the Arcane Seal lock screen matching the Shadowfell Crypt theme.
 */
function renderLockScreenHtml(hasError) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Arcane Seal - Hesavi's Compendium</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@700;900&family=Inter:wght@400;600;700&display=swap" rel="stylesheet" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background-color: #09090b;
      color: #f4f4f5;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
      padding: 1.5rem;
    }
    .card {
      width: 100%;
      max-width: 24rem;
      background: #18181b;
      border: 1px solid #32323a;
      border-radius: 1rem;
      padding: 2.25rem 1.75rem;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.6);
      text-align: center;
    }
    .icon-badge {
      width: 4rem;
      height: 4rem;
      margin: 0 auto 1.25rem;
      border-radius: 1rem;
      background: #232329;
      border: 1px solid #e11d48;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #e11d48;
      font-size: 1.75rem;
      box-shadow: 0 0 20px rgba(225, 29, 72, 0.2);
    }
    .title {
      font-family: 'Cinzel', serif;
      font-size: 1.35rem;
      font-weight: 900;
      letter-spacing: 0.05em;
      color: #eab308;
      margin-bottom: 0.5rem;
    }
    .desc {
      font-size: 0.8rem;
      color: #a1a1aa;
      line-height: 1.45;
      margin-bottom: 1.5rem;
    }
    .error-box {
      background: rgba(76, 5, 25, 0.85);
      border: 1px solid #f43f5e;
      color: #fecdd3;
      padding: 0.6rem;
      border-radius: 0.5rem;
      font-size: 0.75rem;
      margin-bottom: 1rem;
      font-weight: 600;
    }
    input {
      width: 100%;
      padding: 0.8rem 1rem;
      border-radius: 0.5rem;
      background: #0e0e11;
      border: 1px solid #32323a;
      color: #fff;
      font-size: 0.875rem;
      margin-bottom: 0.75rem;
      outline: none;
      text-align: center;
      letter-spacing: 0.05em;
      transition: border-color 0.15s;
    }
    input:focus { border-color: #e11d48; }
    :is(input, button):focus-visible { outline: 2px solid #eab308; outline-offset: 2px; }
    button {
      width: 100%;
      padding: 0.8rem;
      border-radius: 0.5rem;
      background: #e11d48;
      color: #fff;
      font-weight: 700;
      font-size: 0.875rem;
      border: none;
      cursor: pointer;
      transition: background 0.15s;
    }
    button:hover { background: #f43f5e; }
    .footer-note {
      font-size: 0.7rem;
      color: #71717a;
      margin-top: 1.25rem;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon-badge"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div>
    <h1 class="title">Arcane Seal</h1>
    <p class="desc">This realm is currently under private playtesting. Enter the secret passkey or use your invitation link.</p>
    
    ${hasError ? `<div class="error-box">The arcane seal rejected your passkey. Try again.</div>` : ''}

    <form method="POST" action="/__hesavi_auth">
      <input type="text" name="passkey" autocomplete="off" placeholder="Enter party passkey..." required autofocus />
      <button type="submit">Unlock Compendium</button>
    </form>

    <p class="footer-note">Contact your Dungeon Master for an access link.</p>
  </div>
</body>
</html>`;
}