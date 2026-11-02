/**
 * Hesavi's Arcane Compendium - Cloudflare Edge Gatekeeper
 * 
 * File name: _worker.js
 * Place this file in the root of your GitHub repository (HermannSV/hesavi_arcane_compendium).
 * 
 * When deployed, Cloudflare intercepts every request before serving your app.
 * Only users who visit with your secret link or enter the passkey can access the compendium.
 */

// ============================================================================
// CONFIGURATION (Adjust anytime in this file or via Cloudflare Dashboard)
// ============================================================================
const CONFIG = {
  // Set to true to lock the site; change to false to make the site completely public
  ENABLED: true,

  // Your secret passkey. Change this word anytime to INSTANTLY revoke access for all testers!
  SECRET_PASSKEY: "arcane-alpha-2024",

  // How many days a tester stays authorized on their device before having to unlock again
  SESSION_DAYS: 30,

  // Name of the secure authorization cookie
  COOKIE_NAME: "hesavi_arcane_auth"
};

export default {
  async fetch(request, env) {
    // Allows overriding via Cloudflare Dashboard -> Settings -> Variables and Secrets (optional)
    const isEnabled = env && env.GATE_ENABLED !== undefined
      ? String(env.GATE_ENABLED).toLowerCase() === 'true'
      : CONFIG.ENABLED;

    const secretKey = (env && env.GATE_SECRET) ? env.GATE_SECRET : CONFIG.SECRET_PASSKEY;
    const cookieName = CONFIG.COOKIE_NAME;
    const sessionSeconds = CONFIG.SESSION_DAYS * 86400;

    // 1. If gate is disabled, serve the app immediately
    if (!isEnabled) {
      return serveAssets(request, env);
    }

    const url = new URL(request.url);

    // 2. Check Magic Link (?access=SECRET or ?key=SECRET)
    const queryAccess = url.searchParams.get('access') || url.searchParams.get('key');
    if (queryAccess && queryAccess.trim() === secretKey) {
      // Valid secret link: strip the secret from the URL bar and save a secure session cookie
      url.searchParams.delete('access');
      url.searchParams.delete('key');
      const cleanPath = url.pathname + (url.search ? url.search : '') + url.hash;

      return new Response(null, {
        status: 302,
        headers: {
          'Location': cleanPath || '/',
          'Set-Cookie': `${cookieName}=${encodeURIComponent(secretKey)}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; Secure; SameSite=Lax`
        }
      });
    }

    // 3. Handle Passcode Form Submission from the Lock Screen
    if (request.method === 'POST' && url.pathname === '/__hesavi_auth') {
      try {
        const formData = await request.formData();
        const enteredKey = (formData.get('passkey') || '').trim();
        if (enteredKey === secretKey) {
          return new Response(null, {
            status: 302,
            headers: {
              'Location': '/',
              'Set-Cookie': `${cookieName}=${encodeURIComponent(secretKey)}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; Secure; SameSite=Lax`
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

    // 4. Check Existing Authorized Session Cookie
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookies = Object.fromEntries(
      cookieHeader.split(';').map(c => {
        const [k, ...v] = c.trim().split('=');
        return [k, decodeURIComponent(v.join('='))];
      })
    );

    if (cookies[cookieName] === secretKey) {
      // Tester is authorized — serve the compendium app and assets
      return serveAssets(request, env);
    }

    // 5. Unauthorized: Return the Arcane Lock Screen
    return new Response(renderLockScreenHtml(false), {
      status: 401,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, must-revalidate',
        'X-Robots-Tag': 'noindex, nofollow'
      }
    });
  }
};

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
    <div class="icon-badge">&#x1F512;</div>
    <h1 class="title">Arcane Seal</h1>
    <p class="desc">This realm is currently under private playtesting. Enter the secret passkey or use your invitation link.</p>
    
    ${hasError ? `<div class="error-box">The arcane seal rejected your passkey. Try again.</div>` : ''}

    <form method="POST" action="/__hesavi_auth">
      <input type="password" name="passkey" placeholder="Enter party passkey..." required autofocus />
      <button type="submit">Unlock Compendium</button>
    </form>

    <p class="footer-note">Contact your Dungeon Master for an access link.</p>
  </div>
</body>
</html>`;
}
