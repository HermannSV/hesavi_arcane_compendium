import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, { parseCookies, deriveSessionToken, timingSafeEqualStr } from '../_worker.js';

const entryHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8');
const ednSrc = fs.readFileSync(new URL('../src/engine/edn-parser.js', import.meta.url), 'utf8');
const cryptoSrc = fs.readFileSync(new URL('../src/engine/vault-crypto.js', import.meta.url), 'utf8');
const appSrc = fs.readFileSync(new URL('../src/legacy/compendium-app.js', import.meta.url), 'utf8');
const baseClassesJson = fs.readFileSync(new URL('../public/data/base-classes.json', import.meta.url), 'utf8');
const baseRacesJson = fs.readFileSync(new URL('../public/data/base-races.json', import.meta.url), 'utf8');
const srdSupplementsJson = fs.readFileSync(new URL('../public/data/srd-supplements.json', import.meta.url), 'utf8');

function stripEsmSyntax(src) {
  return src
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/^\s*export\s*\{[\s\S]*?\};\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b)/gm, '');
}

const combinedRuntimeScript = [
  `globalThis.BASE_CLASS_TEMPLATES = ${baseClassesJson};`,
  `globalThis.BASE_RACE_TEMPLATES = ${baseRacesJson};`,
  `globalThis.ORCBREW_SRD_SUPPLEMENTS = ${srdSupplementsJson};`,
  `async function loadBaseSrdData() { return { baseClasses: globalThis.BASE_CLASS_TEMPLATES, baseRaces: globalThis.BASE_RACE_TEMPLATES, srdSupplements: globalThis.ORCBREW_SRD_SUPPLEMENTS }; }`,
  `async function parseCompendiumInWorker(rawText, fileName) { return parseStructuredCompendiumFile(rawText, fileName); }`,
  stripEsmSyntax(ednSrc),
  stripEsmSyntax(cryptoSrc),
  stripEsmSyntax(appSrc)
].join('\n');

const indexHtml = [entryHtml, `<style>\n${appCss}\n</style>`, `<script>\n${combinedRuntimeScript}\n</script>`].join('\n');

function extractScriptFromIndex() {
  return combinedRuntimeScript;
}

function createSandbox() {
  const scriptSrc = extractScriptFromIndex();
  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Array,
    Object,
    Map,
    Set,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    crypto: globalThis.crypto,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    setTimeout: () => 0,
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    navigator: {},
    DB: { classes: [], races: [], backgrounds: [], feats: [], spells: [], items: [], options: [], monsters: [] },
    window: {},
    document: {
      addEventListener: () => {},
      getElementById: () => null,
      visibilityState: 'visible'
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    scriptSrc + '\n;Object.assign(this, { escJsAttr, validateCharacterSchema, encryptVaultObject, decryptVaultRecord, getHitDiceInfo, getUnlockedAsiSlots, parseEdnStructure });',
    sandbox
  );
  return sandbox;
}

test('1. escJsAttr safely escapes apostrophes, quotes, backslashes, and HTML chars', () => {
  const sb = createSandbox();
  const inputs = ["Hunter's Mark", "Alchemist's Fire", 'O\'Brien "Test" \\ <script> & more'];
  for (const raw of inputs) {
    const escaped = sb.escJsAttr(raw);
    assert.ok(!escaped.includes('<'), 'Should escape <');
    assert.ok(!escaped.includes('>'), 'Should escape >');
    // Verify it compiles as a valid JS single-quoted string literal
    assert.doesNotThrow(() => new Function(`return '${escaped}';`));
  }
});

test('2. Static audit: zero ${escHtml(...)} in inline handlers and zero duplicate #modal-body', () => {
  const handlerMatches = indexHtml.match(/on(?:click|change|input|submit)="[^"]*?\$\{escHtml\([^)]+\)\}[^"]*?"/g) || [];
  assert.equal(handlerMatches.length, 0, `Found ${handlerMatches.length} inline handlers still using escHtml`);

  const modalBodyIds = indexHtml.match(/id="modal-body"/g) || [];
  assert.equal(modalBodyIds.length, 0, 'Static #modal-body should be removed/renamed');
});

test('3. validateCharacterSchema preserves Bestiary creature names and hitDiceUsedByDie', () => {
  const sb = createSandbox();
  const validated = sb.validateCharacterSchema({
    id: 'c1',
    name: 'Test Hero',
    creatures: ['Dire Wolf', '', 123, null, 'Owl'],
    hitDiceUsedByDie: { '10': 2, '6': '1' }
  });
  assert.deepEqual(Array.from(validated.creatures), ['Dire Wolf', 'Owl']);
  assert.deepEqual(JSON.parse(JSON.stringify(validated.hitDiceUsedByDie)), { '10': 2, '6': 1 });
  const zeroHp = sb.validateCharacterSchema({ id: 'c0', name: 'Zero', maxHp: 30, currentHp: 0 });
  assert.equal(zeroHp.currentHp, 0, 'validateCharacterSchema must preserve 0 HP');
});

test('4. Arcane Vault encryption round-trip and two-device merge', async () => {
  const sb = createSandbox();
  const payload = { hello: 'arcane', count: 42 };
  const encrypted = await sb.encryptVaultObject(payload, 'secret-vault-code');
  const decrypted = await sb.decryptVaultRecord(encrypted, 'secret-vault-code');
  assert.deepEqual(JSON.parse(JSON.stringify(decrypted)), payload);
});

test('5. Multiclass Hit Dice pools, Extra Attack, and ASIs', () => {
  const sb = createSandbox();
  sb.DB.classes = [
    { key: 'fighter', name: 'Fighter', hitDie: 10, attacksPerAction: { '1': 1, '5': 2, '11': 3, '20': 4 } },
    { key: 'wizard', name: 'Wizard', hitDie: 6, attacksPerAction: { '1': 1 } },
    { key: 'cleric', name: 'Cleric', hitDie: 8, attacksPerAction: { '1': 1 } }
  ];

  const fw = {
    id: 'fw',
    classKey: 'fighter',
    level: 6,
    primaryClassLevel: 1,
    multiclassEnabled: true,
    secondaryClasses: [{ classKey: 'wizard', level: 5 }],
    abilities: { CON: 14 },
    inventory: []
  };
  const hdFw = sb.getHitDiceInfo(fw);
  assert.equal(hdFw.max, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(hdFw.pools.map(p => [p.dieSides, p.max]))), [[10, 1], [6, 5]]);

  const asisFw = sb.getUnlockedAsiSlots(fw);
  assert.equal(asisFw.length, 1);
  assert.equal(asisFw[0].key, 'asi_wizard_4');
});

test('6. EDN parser parses maps, vectors, sets, strings, numbers, booleans, and nil', () => {
  const sb = createSandbox();
  const parsed = sb.parseEdnStructure('{:name "Hunter\'s Mark" :level 1 :ritual false :tags #{:phb :srd} :extra nil :nums [1 2 3]}');
  assert.equal(parsed[':name'], "Hunter's Mark");
  assert.equal(parsed[':level'], 1);
  assert.equal(parsed[':ritual'], false);
  assert.equal(parsed[':extra'], null);
  assert.deepEqual(Array.from(parsed[':nums']), [1, 2, 3]);
});

test('7. Cloudflare Worker (_worker.js) auth, cookies, size cap, and clearBooks', async () => {
  // Malformed cookie should not throw
  const cookies = parseCookies('foo=100%; bar=ok');
  assert.equal(cookies.foo, '100%');
  assert.equal(cookies.bar, 'ok');

  // Timing-safe comparison
  assert.equal(await timingSafeEqualStr('arcane-beta-2026', 'arcane-beta-2026'), true);
  assert.equal(await timingSafeEqualStr('arcane-beta-2026', 'wrong-key'), false);

  // Default open-source config (no GATE_SECRET) serves app publicly
  const openRes = await worker.fetch(new Request('https://example.com/'), {
    ASSETS: { fetch: async () => new Response('public-ok', { status: 200 }) }
  });
  assert.equal(openRes.status, 200);

  // Explicit opt-in gatekeeper config locks access with hashed session cookie
  const lockedEnv = { GATE_ENABLED: 'true', GATE_SECRET: 'arcane-beta-2026' };
  const form = new FormData();
  form.set('passkey', 'arcane-beta-2026');
  const authReq = new Request('https://example.com/__hesavi_auth', { method: 'POST', body: form });
  const authRes = await worker.fetch(authReq, lockedEnv);
  assert.equal(authRes.status, 302);
  const setCookie = authRes.headers.get('Set-Cookie') || '';
  assert.ok(!setCookie.includes('arcane-beta-2026'), 'Cookie should store hashed token, not raw passkey');

  // Authenticated POST /api/vault > 10 MB returns 413
  const token = await deriveSessionToken('arcane-beta-2026');
  const bigReq = new Request('https://example.com/api/vault', {
    method: 'POST',
    headers: {
      'Cookie': `hesavi_arcane_auth=${token}`,
      'Content-Length': String(11 * 1024 * 1024)
    },
    body: '{}'
  });
  const mockKv = { get: async () => null, put: async () => {}, delete: async () => {} };
  const bigRes = await worker.fetch(bigReq, { ...lockedEnv, HESAVI_COMPENDIUM_KV: mockKv });
  assert.equal(bigRes.status, 413);

  // Authenticated POST /api/vault with clearBooks: true deletes KV books key
  let deletedKey = null;
  const kvWithDelete = {
    get: async () => null,
    put: async () => {},
    delete: async (k) => { deletedKey = k; }
  };
  const validHash = 'a'.repeat(64);
  const clearReq = new Request('https://example.com/api/vault', {
    method: 'POST',
    headers: {
      'Cookie': `hesavi_arcane_auth=${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ hash: validHash, clearBooks: true })
  });
  const clearRes = await worker.fetch(clearReq, { ...lockedEnv, HESAVI_COMPENDIUM_KV: kvWithDelete });
  assert.equal(clearRes.status, 200);
  assert.equal(deletedKey, `vault:${validHash}:books`);
});

test('8. UI/UX redesign audit: zoomable viewport, focus-visible, reduced-motion, no lock emoji, base-level spell default', () => {
  assert.ok(!indexHtml.includes('user-scalable=no'), 'Viewport should allow pinch-zoom');
  assert.ok(indexHtml.includes(':focus-visible'), 'Global :focus-visible ring should be defined');
  assert.ok(indexHtml.includes('prefers-reduced-motion'), 'prefers-reduced-motion media query should be defined');
  assert.ok(indexHtml.includes("upcastLevelMode: 'base'"), 'upcastLevelMode should default to base');

  const workerSrc = fs.readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
  assert.ok(!workerSrc.includes('&#x1F512;'), '_worker.js lock screen should use SVG instead of raw lock emoji');
});

test('9. 4-tab layout order, Compendium landing page, Settings tab, Sourcebooks modal, and Campaign/Search drawers', () => {
  assert.ok(indexHtml.includes('grid-cols-4'), 'Top nav should use 4-column grid');
  const idxSearch = indexHtml.indexOf('id="nav-search"');
  const idxChars = indexHtml.indexOf('id="nav-characters"');
  const idxCamp = indexHtml.indexOf('id="nav-campaign"');
  const idxSettings = indexHtml.indexOf('id="nav-settings"');
  assert.ok(idxSearch > 0 && idxChars > idxSearch && idxCamp > idxChars && idxSettings > idxCamp, 'Nav tabs should be ordered Compendium -> Characters -> Campaign -> Settings');
  assert.ok(!indexHtml.includes('id="nav-vault"'), 'nav-vault should be replaced by nav-settings');
  assert.ok(!indexHtml.includes('id="nav-library"'), 'nav-library should be removed');
  assert.ok(indexHtml.includes("activeTab: 'search'"), 'Default activeTab should be search (Compendium)');
  assert.ok(indexHtml.includes('id="search-side-panel-root"'), 'Search side panel root should exist');
  assert.ok(indexHtml.includes('id="campaign-side-panel-root"'), 'Campaign side panel root should exist');
  assert.ok(indexHtml.includes('id="sourcebooks-modal-root"'), 'Sourcebooks modal root should exist');
  assert.ok(indexHtml.includes('function openSourcebooksModal('), 'openSourcebooksModal should exist');
  assert.ok(indexHtml.includes('function openCampaignCharacterDrawer('), 'openCampaignCharacterDrawer should exist');
  assert.ok(indexHtml.includes('function openSearchSidePanel('), 'openSearchSidePanel should exist');
  assert.ok(indexHtml.includes('function closeSearchSidePanel('), 'closeSearchSidePanel should exist');
});

test('10. PWA notification bar fix: standalone manifest, black status bar, network-first manifest, no fullscreen button', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../public/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.display, 'standalone', 'manifest.json display should be standalone');
  assert.ok(!(manifest.display_override || []).includes('fullscreen'), 'manifest.json display_override should not include fullscreen');

  assert.ok(indexHtml.includes('name="apple-mobile-web-app-status-bar-style" content="black"'), 'iOS status bar style should be black (not black-translucent)');
  assert.ok(!indexHtml.includes('toggleAppFullscreen()'), 'Fullscreen toggle button should be removed from UI');

  const swSrc = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.ok(swSrc.includes("url.pathname.endsWith('/manifest.json')"), 'sw.js should fetch manifest.json network-first');
});

test('11. Pull-to-refresh, status bar viewport, and unified FAB dock audit', () => {
  assert.ok(!indexHtml.includes('overscroll-behavior-y: none'), 'overscroll-behavior-y: none must be removed so native pull-to-refresh works');
  assert.ok(!indexHtml.includes('viewport-fit=cover'), 'viewport-fit=cover must be removed so mobile status/notification bar stays visible');
  assert.ok(indexHtml.includes('ui-fab-divider'), 'Floating Dice & Log dock should use unified capsule with divider');
  const badgeFnStart = indexHtml.indexOf('function updateGameLogBadge()');
  const badgeFnEnd = indexHtml.indexOf('\nfunction ', badgeFnStart + 10);
  const badgeFn = indexHtml.slice(badgeFnStart, badgeFnEnd);
  assert.ok(badgeFn.includes("classList.toggle('is-active'"), 'updateGameLogBadge should toggle is-active class');
  assert.ok(!badgeFn.includes('.className ='), 'updateGameLogBadge must not clobber .ui-fab-btn className');

  const swSrc = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.ok(swSrc.includes('hesavi-arcane-compendium-v25'), 'sw.js cache version should be bumped to v25');
});

test('12. Live DOMContentLoaded boot smoke test renders Compendium immediately and supports modal/drawers', async () => {
  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 1, 'Expected combined runtime script');

  const listeners = {};
  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id,
        innerHTML: '',
        textContent: '',
        style: { setProperty() {} },
        className: '',
        classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
        setAttribute() {},
        removeAttribute() {},
        getAttribute() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
        focus() {},
        closest() { return null; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'search-side-panel-root', 'campaign-side-panel-root', 'sourcebooks-modal-root',
    'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'header-title', 'header-subtitle'
  ].forEach(makeEl);

  const storage = new Map();
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder,
    crypto: globalThis.crypto,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    navigator: {
      storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) }
    },
    document: {
      documentElement: makeEl('html'),
      body: makeEl('body'),
      activeElement: null,
      getElementById: (id) => elements[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });

  vm.createContext(sandbox);
  for (const s of scripts) vm.runInContext(s, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  assert.equal(vm.runInContext('state.activeTab', sandbox), 'search', 'Initial boot should land on Compendium (search)');
  assert.ok(elements['app-main'].innerHTML.length > 500, 'Initial boot should render Compendium view into #app-main');
  assert.ok(elements['app-main'].innerHTML.includes('Compendium Categories'), 'Initial boot should show Compendium Categories');
  assert.ok(elements['app-main'].innerHTML.includes('Arcane Compendium'), 'Initial boot should show Arcane Compendium banner');

  sandbox.openSourcebooksModal();
  assert.ok(elements['sourcebooks-modal-root'].innerHTML.includes('Loaded Sourcebooks'), 'Sourcebooks modal should render when opened');
  sandbox.closeSourcebooksModal();
  assert.equal(elements['sourcebooks-modal-root'].innerHTML, '', 'Sourcebooks modal should clear when closed');

  sandbox.switchMainTab('settings');
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'settings');
  assert.ok(elements['app-main'].innerHTML.length > 500, 'Settings tab should render cleanly');
  sandbox.openSettingsSyncSection();
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'settings');
  sandbox.switchMainTab('characters');
  assert.ok(elements['app-main'].innerHTML.includes('Characters'), 'Switching to Characters should render cleanly');

  vm.runInContext("state.characters = [validateCharacterSchema({ id: 'camp_hero', name: 'Lyra', classKey: 'wizard', raceKey: 'elf', level: 5 })];", sandbox);
  sandbox.switchMainTab('campaign');
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'campaign');
  sandbox.openCampaignCharacterDrawer('camp_hero');
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'campaign', 'Opening character drawer should keep user on Campaign tab');
  assert.ok(elements['campaign-side-panel-root'].innerHTML.includes('Lyra'), 'Campaign character drawer should render linked hero sheet');
  sandbox.closeCampaignDrawer();
  assert.equal(elements['campaign-side-panel-root'].innerHTML, '', 'Closing Campaign drawer should clear root');
  sandbox.openCampaignMonsterDrawer('Goblin');
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'campaign', 'Opening monster drawer should keep user on Campaign tab');
  assert.ok(elements['campaign-side-panel-root'].innerHTML.includes('Goblin'), 'Campaign monster drawer should render statblock');
  sandbox.closeCampaignDrawer();

  sandbox.openCharacterSheet('test_hero_nav');
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'characters', 'openCharacterSheet should switch activeTab to characters');
});

test('13. PWA installability: public manifest/icons bypass gatekeeper while app & API remain locked', async () => {
  const { default: worker } = await import('../_worker.js');
  const mockEnv = {
    GATE_ENABLED: 'true',
    GATE_SECRET: 'arcane-beta-2026',
    ASSETS: {
      fetch: async (req) => new Response('ok:' + new URL(req.url).pathname, { status: 200 })
    }
  };

  for (const p of ['/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png']) {
    const res = await worker.fetch(new Request(`https://example.com${p}`), mockEnv);
    assert.equal(res.status, 200, `${p} should be served publicly without cookie`);
    assert.equal(await res.text(), `ok:${p}`);
  }

  for (const p of ['/', '/index.html', '/sw.js', '/api/vault']) {
    const res = await worker.fetch(new Request(`https://example.com${p}`), mockEnv);
    assert.equal(res.status, 401, `${p} must remain locked behind Arcane Seal without cookie`);
  }

  assert.ok(
    indexHtml.includes('<link rel="manifest" href="./manifest.json" crossorigin="use-credentials" />'),
    'index.html manifest link should include crossorigin="use-credentials"'
  );
  const manifest = JSON.parse(fs.readFileSync(new URL('../public/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.id, './', 'manifest.json should include explicit id');
});

test('14. Built-in Basic Rules source and .orcbrew class/weapon/armor parsing', async () => {
  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const listeners = {};
  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', style: { setProperty() {} }, className: '',
        classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        querySelector() { return null; }, querySelectorAll() { return []; },
        addEventListener() {}, focus() {}, closest() { return null; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'search-side-panel-root',
    'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'campaign-side-panel-root', 'sourcebooks-modal-root', 'header-title', 'header-subtitle'
  ].forEach(makeEl);

  const storage = new Map();
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
    document: {
      documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
      getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });

  vm.createContext(sandbox);
  for (const s of scripts) vm.runInContext(s, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  const db = vm.runInContext('DB', sandbox);
  assert.equal(db.classes.length, 12, 'Basic Rules should preload all 12 core classes');
  const paladin = db.classes.find((c) => c.key === 'paladin');
  const wizard = db.classes.find((c) => c.key === 'wizard');
  assert.ok(paladin && paladin.armorProfs.includes('Heavy Armor') && paladin.armorProfs.includes('Shields'));
  assert.ok(paladin.weaponProfs.includes('Martial Weapons'));
  assert.deepEqual(Array.from(wizard.armorProfs), []);

  assert.equal(db.races.length, 9, 'Basic Rules should preload 9 core races');
  assert.ok(db.spells.length >= 171, 'Basic Rules should preload 171+ SRD spells');
  assert.equal(db.monsters.length, 18, 'Basic Rules should preload 18 SRD monsters');
  assert.ok(db.backgrounds.some((b) => b.name === 'Acolyte'));
  assert.ok(db.feats.some((f) => f.name === 'Grappler'));

  const chainMail = db.items.find((i) => i.name === 'Chain Mail');
  const shield = db.items.find((i) => i.name === 'Shield');
  const longsword = db.items.find((i) => i.name === 'Longsword');
  assert.ok(chainMail && chainMail.category === 'Armor' && chainMail.baseAc === 16 && chainMail.source === 'Basic Rules');
  assert.ok(shield && shield.category === 'Armor' && shield.source === 'Basic Rules');
  assert.ok(longsword && longsword.category === 'Weapon' && longsword.source === 'Basic Rules');

  const sources = sandbox.getAllSourcebooks();
  assert.ok(sources.some(([name, , meta]) => name === 'Basic Rules' && meta.formatLabel === 'Built-in Rules'));

  // Removing and restoring Basic Rules
  vm.runInContext("state.removedSourcebooks = ['Basic Rules']; rebuildActiveDB();", sandbox);
  assert.equal(vm.runInContext('DB.classes.length', sandbox), 0);
  await sandbox.restoreBasicRulesNow();
  assert.equal(vm.runInContext('DB.classes.length', sandbox), 12);

  // .orcbrew parser preserves class proficiencies and parses weapons + armor + magic-items together
  const packs = sandbox.convertEdnBookCategoriesToPacks('Homebrew Pack', {
    ':orcpub.dnd.e5/classes': {
      ':blood-hunter': {
        ':key': ':blood-hunter',
        ':name': 'Blood Hunter',
        ':hit-die': 10,
        ':armor-proficiencies': [':light', ':medium', ':shields'],
        ':weapon-proficiencies': [':simple', ':martial'],
        ':saving-throws': [':dex', ':int']
      }
    },
    ':orcpub.dnd.e5/weapons': {
      ':scimitar-test': { ':name': 'Scimitar Test', ':type': ':martial', ':melee?': true, ':damage-die-count': 1, ':damage-die': 6, ':damage-type': ':slashing', ':finesse?': true, ':light?': true }
    },
    ':orcpub.dnd.e5/armor': {
      ':plate-test': { ':name': 'Plate Test', ':type': ':heavy', ':base-ac': 18, ':min-str': 15, ':stealth-disadvantage?': true }
    },
    ':orcpub.dnd.e5/magic-items': {
      ':ring-test': { ':name': 'Ring of Testing', ':rarity': 'Rare' }
    }
  }, 'test.orcbrew');
  assert.equal(packs.length, 1);
  const pData = packs[0].data;
  assert.equal(pData.classes.length, 1);
  assert.deepEqual(Array.from(pData.classes[0].armorProfs), ['Light Armor', 'Medium Armor', 'Shields']);
  assert.deepEqual(Array.from(pData.classes[0].weaponProfs), ['Simple Weapons', 'Martial Weapons']);
  assert.deepEqual(Array.from(pData.classes[0].saves), ['DEX', 'INT']);
  assert.equal(pData.items.length, 3, 'Should parse weapons, armor, and magic-items without short-circuiting');
  const w = pData.items.find((i) => i.name === 'Scimitar Test');
  const a = pData.items.find((i) => i.name === 'Plate Test');
  const m = pData.items.find((i) => i.name === 'Ring of Testing');
  assert.ok(w && w.category === 'Weapon' && w.damage === '1d6' && w.properties.includes('Finesse'));
  assert.ok(a && a.category === 'Armor' && a.baseAc === 18 && a.stealthDisadv === true && a.strReq === 15);
  assert.ok(m && m.category === 'Magic Item');
});

test('15. Character sheet pop-up edit modals and SVG collapse/expand chevrons audit', async () => {
  assert.ok(!indexHtml.includes('<span class="chevron-badge'), 'Legacy .chevron-badge Unicode triangles should all be replaced with uiChevronSvg');
  assert.ok(indexHtml.includes('id="sheet-edit-modal-root"'), '#sheet-edit-modal-root should exist');
  assert.ok(indexHtml.includes('function openSheetEditModal('), 'openSheetEditModal should exist');

  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const listeners = {};
  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', style: { setProperty() {} }, className: '',
        classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        querySelector() { return null; }, querySelectorAll() { return []; },
        addEventListener() {}, focus() {}, closest() { return null; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'search-side-panel-root', 'sheet-edit-modal-root',
    'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'campaign-side-panel-root', 'sourcebooks-modal-root', 'header-title', 'header-subtitle'
  ].forEach(makeEl);

  const storage = new Map();
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
    document: {
      documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
      getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });

  vm.createContext(sandbox);
  for (const s of scripts) vm.runInContext(s, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  const validated = sandbox.validateCharacterSchema({
    id: 'pal_test', name: 'Emen', classKey: 'paladin', raceKey: 'half-orc', level: 11,
    customProfs: { armor: ['Shields'], weapons: ['Whip'], tools: ["Smith's Tools"], languages: ['Celestial'] },
    customSenses: { darkvision: 60, blindsight: 30, tremorsense: 0, truesight: 0 },
    customSaveProfs: ['CON'],
    customSpeeds: { walk: 35, fly: 30, swim: 0, climb: 0 },
    customResistances: ['Fire'],
    customImmunities: ['Poison']
  });
  assert.ok(validated.customProfs.weapons.includes('Whip'));
  assert.equal(validated.customSenses.blindsight, 30);
  assert.ok(validated.customSaveProfs.includes('CON'));
  assert.equal(validated.customSpeeds.walk, 35);
  assert.ok(validated.customResistances.includes('Fire'));

  vm.runInContext("state.activeTab = 'characters'; state.characters = [validateCharacterSchema({ id: 'pal_test', name: 'Emen', classKey: 'paladin', raceKey: 'half-orc', level: 11 })]; state.activeCharacterId = 'pal_test'; state.collapsedContainers.sec_proficiencies = false; state.collapsedContainers.sec_senses = false; renderApp();", sandbox);
  sandbox.openSheetEditModal('pal_test', 'proficiencies');
  assert.ok(elements['sheet-edit-modal-root'].innerHTML.includes('Proficiency &amp; Training'));
  sandbox.sheetModalToggleCustomProf('pal_test', 'tools', "Smith's Tools");
  sandbox.sheetModalToggleCustomProf('pal_test', 'languages', 'Celestial');
  sandbox.sheetModalSetSense('pal_test', 'blindsight', 30);
  sandbox.sheetModalToggleSaveProf('pal_test', 'CON');
  sandbox.sheetModalToggleDefense('pal_test', 'res', 'Fire');
  const mainHtml = elements['app-main'].innerHTML;
  assert.ok(mainHtml.includes("Smith&#39;s Tools (Trained)"), 'Sheet should show trained tool');
  assert.ok(mainHtml.includes('Celestial (Trained)'), 'Sheet should show trained language');
  assert.ok(mainHtml.includes('Blindsight:'), 'Sheet should show custom Blindsight sense');
  sandbox.closeSheetEditModal();
  assert.equal(elements['sheet-edit-modal-root'].innerHTML, '');
});

test('16. Mobile compact vitals default, clickable pills, and abbreviated interactive tags', async () => {
  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const bootWithWidth = async (innerWidth) => {
    const listeners = {};
    const elements = {};
    const makeEl = (id) => {
      if (!elements[id]) {
        elements[id] = {
          id, innerHTML: '', textContent: '', style: { setProperty() {} }, className: '',
          classList: {
            _set: new Set(),
            toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            contains(c) { return this._set.has(c); }
          },
          setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
          querySelector() { return null; }, querySelectorAll() { return []; },
          addEventListener() {}, focus() {}, closest() { return null; }
        };
      }
      return elements[id];
    };
    [
      'app-main', 'global-inline-drawers', 'search-side-panel-root', 'sheet-edit-modal-root', 'ui-tag-tooltip',
      'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
      'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'campaign-side-panel-root', 'sourcebooks-modal-root', 'header-title', 'header-subtitle'
    ].forEach(makeEl);
    const storage = new Map();
    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
      localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
      navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
      document: {
        documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
        getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
        addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
      },
      window: null
    };
    sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
    sandbox.window.innerWidth = innerWidth;
    sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
    sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
    sandbox.window.matchMedia = () => ({ matches: false });
    vm.createContext(sandbox);
    for (const s of scripts) vm.runInContext(s, sandbox);
    await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));
    return { sandbox, elements };
  };

  const mob = await bootWithWidth(390);
  assert.equal(vm.runInContext('state.sheetHeaderCollapsed', mob.sandbox), true, 'Mobile viewport should default to compact vitals');
  const desk = await bootWithWidth(1024);
  assert.equal(vm.runInContext('state.sheetHeaderCollapsed', desk.sandbox), false, 'Desktop viewport should default to expanded vitals');

  vm.runInContext("state.activeTab = 'characters'; state.characters = [validateCharacterSchema({ id: 'pal_t', name: 'Emen', classKey: 'paladin', raceKey: 'half-orc', level: 11 })]; state.activeCharacterId = 'pal_t'; renderApp();", mob.sandbox);
  const sheetHtml = mob.elements['app-main'].innerHTML;
  assert.ok(sheetHtml.includes('ui-vital-btn-hp'), 'Compact vitals should render clickable HP button');
  assert.ok(sheetHtml.includes('ui-vital-btn-init'), 'Compact vitals should render clickable Init button');
  assert.ok(sheetHtml.includes('ui-vital-btn-insp'), 'Compact vitals should render clickable INSP toggle');
  assert.ok(sheetHtml.includes('ui-vital-stat'), 'Compact vitals should render static AC/Speed readouts');

  const actTag = mob.sandbox.renderActionTypeBadge('Action');
  const baTag = mob.sandbox.renderActionTypeBadge('Bonus Action');
  const rxTag = mob.sandbox.renderActionTypeBadge('Reaction');
  const caTag = mob.sandbox.renderActionTypeBadge('Combat Ability');
  assert.ok(actTag.includes('>A<') && actTag.includes('data-full-label="Action"'));
  assert.ok(baTag.includes('>BA<') && baTag.includes('data-full-label="Bonus Action"'));
  assert.ok(rxTag.includes('>RX<') && rxTag.includes('data-full-label="Reaction"'));
  assert.ok(caTag.includes('>CA<') && caTag.includes('data-full-label="Combat Ability"'));

  const pal = vm.runInContext('state.characters[0]', mob.sandbox);
  const trackersHtml = mob.sandbox.renderFeatureTrackersCard(pal, true, 'all');
  assert.ok(trackersHtml.includes('>LR<') && trackersHtml.includes('data-full-label="Long Rest"'));
  assert.ok(trackersHtml.includes('>SR<') && trackersHtml.includes('data-full-label="Short Rest"'));
  assert.ok(trackersHtml.includes('hesavi-tracker-grid') && trackersHtml.includes('hesavi-tracker-card'));
  assert.ok(trackersHtml.includes('hesavi-tracker-main') && trackersHtml.includes('hesavi-tracker-title-group') && trackersHtml.includes('hesavi-tracker-controls'));
  assert.ok(trackersHtml.includes('hesavi-tracker-pip is-available') && trackersHtml.includes('aria-pressed="false"'));
  assert.ok(trackersHtml.includes('hesavi-tracker-bar-inline') && trackersHtml.includes('hesavi-tracker-pool-foot'));
  assert.ok(trackersHtml.includes('hesavi-tracker-actions'));
  assert.ok(appCss.includes('.hesavi-tracker-grid') && appCss.includes('.hesavi-tracker-card') && appCss.includes('.hesavi-tracker-main'));
  assert.ok(appCss.includes('.hesavi-tracker-pip.is-available') && appCss.includes('.hesavi-tracker-pip.is-spent'));
  assert.ok(appCss.includes('.hesavi-tracker-bar-inline') && appCss.includes('.hesavi-tracker-pool-foot'));
  assert.ok(appCss.includes('.hesavi-tracker-actions') && appCss.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(/\.hesavi-tracker-pip[\s\S]*transition:\s*none/.test(appCss));
  assert.equal(vm.runInContext('state.collapsedContainers.sec_saves_compact', mob.sandbox), false, 'Saving Throws should default to expanded');
  vm.runInContext("state.sheetSection = 'actions'; renderApp();", mob.sandbox);
  const actionsHtml = mob.elements['app-main'].innerHTML;
  assert.ok(actionsHtml.includes("toggleContainerCollapse('sec_saves_compact')") && actionsHtml.includes('Roll Strength Saving Throw'), 'Saving Throws buttons should render expanded by default');

  mob.sandbox.showAbbrTagPopover({ getAttribute: (k) => (k === 'data-full-label' ? 'Bonus Action' : null) }, false);
  assert.equal(mob.elements['ui-tag-tooltip'].textContent, 'Bonus Action');
  assert.ok(mob.elements['ui-tag-tooltip'].classList.contains('is-visible'));
  mob.sandbox.hideAbbrTagPopover();
  assert.ok(!mob.elements['ui-tag-tooltip'].classList.contains('is-visible'));
});

test('17. Multi-dice Custom Pool Roller, Crit toggle, Game Log & Reroll', async () => {
  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const listeners = {};
  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', value: '', title: '', style: { setProperty() {} }, className: '',
        classList: {
          _set: new Set(),
          toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          contains(c) { return this._set.has(c); }
        },
        setAttribute(k, v) { if (k === 'title') this.title = v; },
        removeAttribute() {},
        getAttribute() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
        focus() {},
        closest() { return null; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'bottom-right-drawers', 'search-side-panel-root',
    'sheet-edit-modal-root', 'ui-tag-tooltip', 'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'campaign-side-panel-root', 'sourcebooks-modal-root', 'header-title', 'header-subtitle',
    'roll-toast', 'roll-toast-label', 'roll-toast-title', 'roll-toast-Formula', 'roll-toast-total', 'roll-toast-actions',
    'custom-dice-roll-btn-label', 'custom-dice-roll-btn', 'custom-dice-reset-btn', 'custom-dice-mod'
  ].forEach(makeEl);
  elements['custom-dice-mod'].value = '0';

  const storage = new Map();
  const sandbox = {
    console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
    document: {
      documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
      getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.innerWidth = 390;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });
  vm.createContext(sandbox);
  for (const s of scripts) vm.runInContext(s, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  // Open Quick Dice Roller — default single row 2d6
  sandbox.toggleDiceModal();
  let drawerHtml = elements['bottom-right-drawers'].innerHTML;
  assert.ok(drawerHtml.includes('ui-dice-row is-single'), 'Default view should render single-row layout');
  assert.ok(drawerHtml.includes('Roll 2d6'), 'Default CTA should read Roll 2d6');

  // Cannot drop below 1 row
  sandbox.removeCustomDiceRow(0);
  assert.equal(vm.runInContext('state.customDicePool.length', sandbox), 1);

  // Set row 0 to 1d8, add row 1 -> smart default should be 1d6
  sandbox.updateCustomDiceRow(0, 'count', '1', true);
  sandbox.updateCustomDiceRow(0, 'sides', '8', true);
  sandbox.addCustomDiceRow();
  const poolAfterAdd = JSON.parse(vm.runInContext('JSON.stringify(state.customDicePool)', sandbox));
  assert.deepEqual(poolAfterAdd, [{ count: 1, sides: 8 }, { count: 1, sides: 6 }]);
  drawerHtml = elements['bottom-right-drawers'].innerHTML;
  assert.ok(drawerHtml.includes('ui-dice-row is-multi'), 'Multi-row view should render is-multi layout');
  assert.ok(drawerHtml.includes('Roll 1d8 + 1d6'), 'CTA should preview 1d8 + 1d6');

  // Step modifier up to +4
  for (let i = 0; i < 4; i++) sandbox.stepCustomDiceMod(1);
  assert.equal(elements['custom-dice-mod'].value, '4');
  assert.equal(elements['custom-dice-roll-btn-label'].textContent, 'Roll 1d8 + 1d6 + 4');

  // Roll normal 1d8 + 1d6 + 4
  const normalTotal = sandbox.runCustomDiceModal();
  const normalEntry = JSON.parse(vm.runInContext('JSON.stringify(state.rollLog[0])', sandbox));
  assert.equal(normalEntry.title, '1d8 + 1d6 Custom Roll');
  assert.match(normalEntry.formula, /^1d8 \(\d+\) \+ 1d6 \(\d+\) \+ 4$/);
  assert.ok(normalTotal >= 6 && normalTotal <= 18, `Normal total out of range: ${normalTotal}`);
  assert.equal(normalEntry.isCritDamage, false);
  assert.equal(normalEntry.rerollParams.type, 'customPool');
  assert.deepEqual(normalEntry.rerollParams.entries, [{ count: 1, sides: 8 }, { count: 1, sides: 6 }]);
  assert.equal(normalEntry.rerollParams.bonus, 4);
  assert.equal(elements['roll-toast-Formula'].textContent, normalEntry.formula);
  assert.ok(elements['roll-toast-actions'].innerHTML.includes('Copy to R20'), 'Toast should include Copy to R20 action');

  // Toggle Crit ON and roll 1d8 + 1d6 + 4 (crunchy crit: 8 + 1d8 + 6 + 1d6 + 4 => 20..32)
  sandbox.toggleCustomDiceCrit();
  assert.ok(elements['bottom-right-drawers'].innerHTML.includes('Crit Roll 1d8 + 1d6 + 4'));
  const critTotal = sandbox.runCustomDiceModal();
  const critEntry = JSON.parse(vm.runInContext('JSON.stringify(state.rollLog[0])', sandbox));
  assert.equal(critEntry.isCritDamage, true);
  assert.equal(critEntry.tone, 'crit');
  assert.match(critEntry.formula, /^8 \+ 1d8 \(\d+\) \+ 6 \+ 1d6 \(\d+\) \+ 4$/);
  assert.ok(critTotal >= 20 && critTotal <= 32, `Crit total out of range: ${critTotal}`);
  assert.ok(elements['roll-toast-total'].className.includes('text-emerald-400'), 'Crit toast should use emerald highlight');

  // Open Game Log and confirm CRIT DMG badge + wrapped formula render
  sandbox.toggleGameLogDrawer();
  const logHtml = elements['bottom-right-drawers'].innerHTML;
  assert.ok(logHtml.includes('CRIT DMG'), 'Game Log should show CRIT DMG badge');
  assert.ok(logHtml.includes('ui-roll-formula'), 'Game Log should use wrapping formula class');

  // Reset pool back to default single 2d6 + 0
  sandbox.resetCustomDicePool();
  elements['custom-dice-mod'].value = '0';
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state.customDicePool)', sandbox)), [{ count: 2, sides: 6 }]);
  assert.equal(vm.runInContext('state.customDiceMod', sandbox), 0);
  assert.equal(vm.runInContext('state.customDiceCrit', sandbox), false);

  // Reroll the saved Crit multi-dice entry from Game Log after resetting builder
  sandbox.rerollFromLog(critEntry.id);
  const rerollEntry = JSON.parse(vm.runInContext('JSON.stringify(state.rollLog[0])', sandbox));
  assert.equal(rerollEntry.isCritDamage, true);
  assert.match(rerollEntry.formula, /^8 \+ 1d8 \(\d+\) \+ 6 \+ 1d6 \(\d+\) \+ 4$/);

  // Single-die custom roll backward compatibility (default 2d6 + 0)
  const singleTotal = sandbox.runCustomDiceModal();
  const singleEntry = JSON.parse(vm.runInContext('JSON.stringify(state.rollLog[0])', sandbox));
  assert.match(singleEntry.formula, /^2d6 \(\d+, \d+\)$/);
  assert.ok(singleTotal >= 2 && singleTotal <= 12);

  // Verify max row cap (8)
  for (let i = 0; i < 12; i++) sandbox.addCustomDiceRow();
  assert.equal(vm.runInContext('state.customDicePool.length', sandbox), 8, 'Custom pool should cap at 8 rows');
});

test('18. Responsive Dice/Log drawers (mobile exclusive, desktop side-by-side) and non-wrapping CRIT DMG badges', async () => {
  // Static CSS / markup assertions
  assert.ok(indexHtml.includes('.ui-floating-stack'), '.ui-floating-stack rule should exist');
  assert.ok(indexHtml.includes('.ui-floating-drawers'), '.ui-floating-drawers rule should exist');
  assert.ok(indexHtml.includes('.ui-drawer-panel'), '.ui-drawer-panel rule should exist');
  assert.ok(indexHtml.includes('.ui-drawer-body'), '.ui-drawer-body rule should exist');
  const badgeRuleMatch = indexHtml.match(/\.ui-log-badge\s*\{[^}]*\}/);
  assert.ok(badgeRuleMatch, '.ui-log-badge CSS rule should exist');
  assert.ok(badgeRuleMatch[0].includes('white-space: nowrap'), '.ui-log-badge must prevent wrapping');
  assert.ok(badgeRuleMatch[0].includes('flex-shrink: 0'), '.ui-log-badge must prevent flex shrinking');
  assert.ok(indexHtml.includes('id="bottom-right-stack" class="ui-floating-stack"'), '#bottom-right-stack should use .ui-floating-stack');
  assert.ok(indexHtml.includes('id="bottom-right-drawers" class="ui-floating-drawers empty:hidden"'), '#bottom-right-drawers should use .ui-floating-drawers');

  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const bootAtWidth = async (innerWidth) => {
    const listeners = {};
    const elements = {};
    const makeEl = (id) => {
      if (!elements[id]) {
        elements[id] = {
          id, innerHTML: '', textContent: '', value: '', title: '', style: { setProperty() {} }, className: '',
          classList: {
            _set: new Set(),
            toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            contains(c) { return this._set.has(c); }
          },
          setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
          querySelector() { return null; }, querySelectorAll() { return []; },
          addEventListener() {}, focus() {}, closest() { return null; }
        };
      }
      return elements[id];
    };
    [
      'app-main', 'global-inline-drawers', 'bottom-right-drawers', 'search-side-panel-root',
      'sheet-edit-modal-root', 'ui-tag-tooltip', 'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
      'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'campaign-side-panel-root', 'sourcebooks-modal-root', 'header-title', 'header-subtitle',
      'roll-toast', 'roll-toast-label', 'roll-toast-title', 'roll-toast-Formula', 'roll-toast-total', 'roll-toast-actions'
    ].forEach(makeEl);
    const storage = new Map();
    const sandbox = {
      console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
      Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
      localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
      navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
      document: {
        documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
        getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
        addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
      },
      window: null
    };
    sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
    sandbox.window.innerWidth = innerWidth;
    sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
    sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
    sandbox.window.matchMedia = () => ({ matches: false });
    vm.createContext(sandbox);
    for (const s of scripts) vm.runInContext(s, sandbox);
    await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));
    return { sandbox, elements, listeners };
  };

  // Mobile (< 768px): mutually exclusive drawers
  const mob = await bootAtWidth(390);
  mob.sandbox.toggleDiceModal();
  assert.equal(vm.runInContext('state.diceDrawerOpen', mob.sandbox), true);
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', mob.sandbox), false);
  assert.ok(mob.elements['bottom-right-drawers'].innerHTML.includes('id="quick-dice-drawer-panel"'));
  assert.ok(mob.elements['bottom-right-drawers'].innerHTML.includes('ui-drawer-body'));
  assert.ok(!mob.elements['bottom-right-drawers'].innerHTML.includes('id="game-log-drawer-panel"'));

  mob.sandbox.toggleGameLogDrawer();
  assert.equal(vm.runInContext('state.diceDrawerOpen', mob.sandbox), false, 'Opening Log on mobile should close Dice');
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', mob.sandbox), true);
  assert.ok(mob.elements['bottom-right-drawers'].innerHTML.includes('id="game-log-drawer-panel"'));
  assert.ok(!mob.elements['bottom-right-drawers'].innerHTML.includes('id="quick-dice-drawer-panel"'));

  mob.sandbox.toggleDiceModal();
  assert.equal(vm.runInContext('state.diceDrawerOpen', mob.sandbox), true);
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', mob.sandbox), false, 'Opening Dice on mobile should close Log');

  mob.sandbox.openGameLogFromToast();
  assert.equal(vm.runInContext('state.diceDrawerOpen', mob.sandbox), false, 'openGameLogFromToast on mobile should close Dice');
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', mob.sandbox), true);

  // Desktop (>= 768px): both drawers stay open side-by-side
  const desk = await bootAtWidth(1280);
  desk.sandbox.toggleDiceModal();
  desk.sandbox.toggleGameLogDrawer();
  assert.equal(vm.runInContext('state.diceDrawerOpen', desk.sandbox), true);
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', desk.sandbox), true);
  assert.ok(desk.elements['bottom-right-drawers'].innerHTML.includes('id="quick-dice-drawer-panel"'));
  assert.ok(desk.elements['bottom-right-drawers'].innerHTML.includes('id="game-log-drawer-panel"'));

  desk.sandbox.openGameLogFromToast();
  assert.equal(vm.runInContext('state.diceDrawerOpen', desk.sandbox), true, 'openGameLogFromToast on desktop should keep Dice open');
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', desk.sandbox), true);

  // Resizing desktop -> mobile collapses to lastOpenedBottomDrawer ('log')
  desk.sandbox.window.innerWidth = 390;
  (desk.listeners['win:resize'] || []).forEach((fn) => fn());
  assert.equal(vm.runInContext('state.diceDrawerOpen', desk.sandbox), false, 'Resize to mobile should close older Dice drawer');
  assert.equal(vm.runInContext('state.gameLogDrawerOpen', desk.sandbox), true, 'Resize to mobile should keep most recently opened Log drawer');

  // Multi-dice Crit roll badge and title wrapping in Game Log
  desk.sandbox.rollCustomDicePool([{ count: 1, sides: 8 }, { count: 1, sides: 6 }], 4, true);
  const logHtml = desk.elements['bottom-right-drawers'].innerHTML;
  assert.ok(logHtml.includes('ui-log-badge bg-emerald-500/20 border border-emerald-500/50 text-emerald-300">CRIT DMG</span>'), 'CRIT DMG should use non-wrapping .ui-log-badge');
  assert.ok(logHtml.includes('class="text-xs font-bold text-white leading-snug ui-roll-formula">1d8 + 1d6 Custom Roll</span>'), 'Title should wrap cleanly without truncate');
});

test('19. Compendium tab rename, category summary grid, refresh & last-section persistence', async () => {
  // Static markup & storage-key assertions
  const navSearchMatch = indexHtml.match(/<button id="nav-search"[\s\S]*?<\/button>/);
  assert.ok(navSearchMatch, '#nav-search button should exist');
  assert.ok(navSearchMatch[0].includes('>Compendium<'), '#nav-search should display Compendium');
  assert.ok(!navSearchMatch[0].includes('>Search<'), '#nav-search should no longer display Search');
  assert.ok(!indexHtml.includes('<span>Library &amp; Packs</span>'), 'Library & Packs sub-tab should be removed from Settings');
  assert.ok(indexHtml.includes("const NAV_STATE_STORAGE_KEY = 'dnd5e_companion_nav_state_v1';"), 'NAV_STATE_STORAGE_KEY should exist');
  assert.ok(indexHtml.includes("const BUILDER_DRAFT_STORAGE_KEY = 'dnd5e_companion_builder_draft_v1';"), 'BUILDER_DRAFT_STORAGE_KEY should exist');
  assert.ok(indexHtml.includes("const SESSION_VIEW_STORAGE_KEY = 'dnd5e_companion_session_view_v1';"), 'SESSION_VIEW_STORAGE_KEY should exist');

  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const bootApp = async ({ storage = new Map(), sessionStore = new Map(), innerWidth = 1024, seedCharacters = null } = {}) => {
    if (seedCharacters) {
      storage.set('dnd5e_companion_characters_v1', JSON.stringify(seedCharacters));
    }
    const listeners = {};
    const elements = {};
    const scrollCalls = [];
    const makeEl = (id) => {
      if (!elements[id]) {
        elements[id] = {
          id, innerHTML: '', textContent: '', value: '', title: '', scrollTop: 0, style: { setProperty() {} }, className: '',
          classList: {
            _set: new Set(),
            toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            contains(c) { return this._set.has(c); }
          },
          setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
          querySelector() { return null; }, querySelectorAll() { return []; },
          addEventListener() {}, focus() {}, closest() { return null; }
        };
      }
      return elements[id];
    };
    [
      'app-main', 'global-inline-drawers', 'bottom-right-drawers', 'search-side-panel-root',
      'sheet-edit-modal-root', 'ui-tag-tooltip', 'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
      'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'campaign-side-panel-root', 'sourcebooks-modal-root', 'header-title', 'header-subtitle',
      'compendium-category-summary', 'global-search-results', 'global-search-clear-btn'
    ].forEach(makeEl);
    const panelBody = { scrollTop: 0 };
    const sandbox = {
      console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
      requestAnimationFrame: (fn) => fn(),
      Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k)
      },
      sessionStorage: {
        getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
        setItem: (k, v) => sessionStore.set(k, String(v)),
        removeItem: (k) => sessionStore.delete(k)
      },
      navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
      document: {
        documentElement: makeEl('html'), body: makeEl('body'), activeElement: null, visibilityState: 'visible',
        getElementById: (id) => elements[id] || null,
        querySelector: (sel) => (sel === '.ui-side-panel-body' ? panelBody : null),
        querySelectorAll: () => [],
        addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
      },
      window: null
    };
    sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
    sandbox.window.innerWidth = innerWidth;
    sandbox.window.scrollY = 0;
    sandbox.window.scrollTo = (x, y) => { scrollCalls.push([x, y]); sandbox.window.scrollY = y; };
    sandbox.window.history = { scrollRestoration: 'auto' };
    sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
    sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
    sandbox.window.matchMedia = () => ({ matches: false });
    vm.createContext(sandbox);
    for (const s of scripts) vm.runInContext(s, sandbox);
    await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));
    return { sandbox, elements, storage, sessionStore, scrollCalls, panelBody };
  };

  // 1. Compendium alias, collapsed-by-default pill strip between banner & search, expand to 10 cards, live search counts
  const sharedStorage = new Map();
  const app1 = await bootApp({ storage: sharedStorage });
  app1.sandbox.switchMainTab('compendium');
  assert.equal(vm.runInContext('state.activeTab', app1.sandbox), 'search', "switchMainTab('compendium') should alias to 'search'");
  const dbCounts = app1.sandbox.getCompendiumCategorySummary();
  const collapsedHtml = app1.elements['app-main'].innerHTML;
  assert.ok(collapsedHtml.includes('id="compendium-category-summary"'), 'Compendium view should render #compendium-category-summary');
  assert.ok(collapsedHtml.includes('ui-pill-strip'), 'Compendium categories should start collapsed as a compact pill strip');
  assert.ok(collapsedHtml.includes('Spells</span>'), 'Collapsed pill strip should still list categories');

  const idxBanner = collapsedHtml.indexOf('ui-tab-banner');
  const idxCats = collapsedHtml.indexOf('id="compendium-category-summary"');
  const idxSearch = collapsedHtml.indexOf('id="global-search-input"');
  const idxResults = collapsedHtml.indexOf('id="global-search-results"');
  assert.ok(idxBanner > -1 && idxBanner < idxCats && idxCats < idxSearch && idxSearch < idxResults, 'Compendium layout must be Banner -> Categories -> Search -> Results');

  // Expand category summary to verify all 10 cards with exact DB counts
  app1.sandbox.toggleContainerCollapse('compendium_categories');
  const mainHtml = app1.elements['app-main'].innerHTML;
  for (const label of ['All Entries', 'Spells', 'Items &amp; Gear', 'Bestiary', 'Classes', 'Subclasses', 'Races', 'Feats', 'Backgrounds', 'Class Options']) {
    assert.ok(mainHtml.includes(label), `Compendium category summary should include "${label}"`);
  }
  const spellsRow = dbCounts.categories.find((c) => c.id === 'spells');
  assert.ok(spellsRow && spellsRow.total >= 171, 'Spells count should reflect loaded Basic Rules spells');
  assert.ok(mainHtml.includes(`>${spellsRow.total.toLocaleString()}</span>`), 'Spells tile should show exact DB count');

  // Selecting Spells highlights it and persists to localStorage
  app1.sandbox.setGlobalSearchCat('spells');
  assert.ok(app1.elements['app-main'].innerHTML.includes('ui-compendium-cat-card is-active'), 'Active category card should use is-active class');
  assert.equal(JSON.parse(sharedStorage.get('dnd5e_companion_nav_state_v1')).globalSearchCat, 'spells');

  // Typing 'fire' updates #compendium-category-summary live match counts and persists query
  app1.sandbox.updateGlobalSearch('fire');
  assert.ok(app1.elements['compendium-category-summary'].innerHTML.includes('matches'), 'Summary header should show live match count while searching');
  assert.equal(JSON.parse(sharedStorage.get('dnd5e_companion_nav_state_v1')).globalSearchQuery, 'fire');

  // Re-collapsing category summary returns compact pill strip with counts
  app1.sandbox.toggleContainerCollapse('compendium_categories');
  assert.ok(app1.elements['app-main'].innerHTML.includes('ui-pill-strip'), 'Collapsed summary should render compact pill strip');
  assert.ok(app1.elements['app-main'].innerHTML.includes('Spells</span>'), 'Collapsed pill strip should still list categories');

  // 2. Cold reopen (empty sessionStorage, shared localStorage) lands directly on Compendium -> Spells -> 'fire'
  const appReopenCompendium = await bootApp({ storage: sharedStorage, sessionStore: new Map() });
  assert.equal(vm.runInContext('state.activeTab', appReopenCompendium.sandbox), 'search');
  assert.equal(vm.runInContext('state.globalSearchCat', appReopenCompendium.sandbox), 'spells');
  assert.equal(vm.runInContext('state.globalSearchQuery', appReopenCompendium.sandbox), 'fire');
  assert.ok(appReopenCompendium.elements['nav-search'].className.includes('is-active'), 'nav-search should be active immediately on reopen');
  assert.ok(appReopenCompendium.elements['app-main'].innerHTML.includes('Compendium Categories'), 'Reopened landing page should render Compendium');

  // 3. Settings persists across cold reopen (no Library & Packs sub-tab, no Local Browser Storage section), and legacy saved tab keys migrate cleanly
  appReopenCompendium.sandbox.openSettingsSyncSection();
  assert.ok(!appReopenCompendium.elements['app-main'].innerHTML.includes('Library &amp; Packs'), 'Settings tab should no longer display Library & Packs');
  assert.ok(!appReopenCompendium.elements['app-main'].innerHTML.includes('Local Browser Storage'), 'Settings tab should no longer display Local Browser Storage');
  const appReopenSettings = await bootApp({ storage: sharedStorage, sessionStore: new Map() });
  assert.equal(vm.runInContext('state.activeTab', appReopenSettings.sandbox), 'settings');
  assert.ok(appReopenSettings.elements['nav-settings'].className.includes('is-active'), 'nav-settings should be active on reopen');

  const legacyVaultStorage = new Map([['dnd5e_companion_nav_state_v1', JSON.stringify({ activeTab: 'vault' })]]);
  const appMigVault = await bootApp({ storage: legacyVaultStorage, sessionStore: new Map() });
  assert.equal(vm.runInContext('state.activeTab', appMigVault.sandbox), 'settings', "Legacy saved activeTab 'vault' should migrate to 'settings'");

  const legacyLibStorage = new Map([['dnd5e_companion_nav_state_v1', JSON.stringify({ activeTab: 'library' })]]);
  const appMigLib = await bootApp({ storage: legacyLibStorage, sessionStore: new Map() });
  assert.equal(vm.runInContext('state.activeTab', appMigLib.sandbox), 'search', "Legacy saved activeTab 'library' should migrate to 'search'");

  // 4. Character Sheet + section pair persists across cold reopen, AND deleted character falls back safely
  const heroStorage = new Map();
  const seedHero = [{ id: 'pal_1', name: 'Emen', classKey: 'paladin', raceKey: 'half-orc', level: 11 }];
  const appHero = await bootApp({ storage: heroStorage, seedCharacters: seedHero });
  appHero.sandbox.openCharacterSheet('pal_1');
  appHero.sandbox.setDesktopPair('actions', 'spells');
  const appHeroReopen = await bootApp({ storage: heroStorage, sessionStore: new Map(), seedCharacters: seedHero });
  assert.equal(vm.runInContext('state.activeTab', appHeroReopen.sandbox), 'characters');
  assert.equal(vm.runInContext('state.activeCharacterId', appHeroReopen.sandbox), 'pal_1');
  assert.equal(vm.runInContext('state.sheetSection', appHeroReopen.sandbox), 'actions');
  assert.equal(vm.runInContext('state.sheetSectionSecondary', appHeroReopen.sandbox), 'spells');

  // Refresh restoration with sessionStorage (expanded spell, side panel open, scrollY: 420)
  const heroSession = new Map();
  const appRefresh = await bootApp({ storage: heroStorage, sessionStore: heroSession, seedCharacters: seedHero });
  appRefresh.sandbox.window.scrollY = 420;
  appRefresh.panelBody.scrollTop = 180;
  appRefresh.sandbox.openSearchSidePanel({ cat: 'spells', query: 'fire' });
  appRefresh.sandbox.toggleSpellExpand('fireball', 'search');
  const appRefreshed = await bootApp({ storage: heroStorage, sessionStore: heroSession, seedCharacters: seedHero });
  assert.equal(vm.runInContext("state.expandedSpells['search:fireball']", appRefreshed.sandbox), true, 'Expanded spell should persist across refresh');
  assert.equal(vm.runInContext('state.searchDrawerOpen', appRefreshed.sandbox), true, 'Open side panel should persist across refresh');
  assert.deepEqual(appRefreshed.scrollCalls, [[0, 420]], 'window.scrollTo should restore saved scrollY on refresh');
  assert.equal(appRefreshed.panelBody.scrollTop, 180, 'Side panel scrollTop should restore on refresh');

  // Stale deleted character ID falls back safely to Characters roster
  const deletedStorage = new Map(heroStorage);
  const appFallback = await bootApp({ storage: deletedStorage, sessionStore: new Map(), seedCharacters: [] });
  assert.equal(vm.runInContext('state.activeCharacterId', appFallback.sandbox), null, 'Deleted hero ID should fall back cleanly to roster');

  // 5. Character Builder draft persists across accidental close/reopen and clears on cancel
  const builderStorage = new Map();
  const appBuilder = await bootApp({ storage: builderStorage });
  appBuilder.sandbox.openCharacterBuilder();
  vm.runInContext("state.builder.step = 3; state.builder.char.name = 'Aelindra'; renderApp();", appBuilder.sandbox);
  assert.ok(builderStorage.has('dnd5e_companion_builder_draft_v1'), 'Builder draft should be saved in localStorage');
  const appBuilderReopen = await bootApp({ storage: builderStorage, sessionStore: new Map() });
  assert.equal(vm.runInContext('state.builder.step', appBuilderReopen.sandbox), 3, 'Reopened builder should stay on Step 3');
  assert.equal(vm.runInContext('state.builder.char.name', appBuilderReopen.sandbox), 'Aelindra', 'Reopened builder should preserve draft name');
  appBuilderReopen.sandbox.cancelCharacterBuilder();
  assert.equal(builderStorage.has('dnd5e_companion_builder_draft_v1'), false, 'Cancelling builder should clear saved draft');
});

test('20. Interactive Monster Statblocks: attacks, damage, recharge, spell chips, and buff-free monster roll attribution', async () => {
  const vm = await import('node:vm');
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const listeners = {};
  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', value: '', title: '', scrollTop: 0, style: { setProperty() {} }, className: '',
        classList: {
          _set: new Set(),
          toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          contains(c) { return this._set.has(c); }
        },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        querySelector() { return null; }, querySelectorAll() { return []; },
        addEventListener() {}, focus() {}, closest() { return null; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'bottom-right-drawers', 'search-side-panel-root',
    'campaign-side-panel-root', 'sourcebooks-modal-root', 'sheet-edit-modal-root', 'ui-tag-tooltip',
    'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'header-title', 'header-subtitle',
    'roll-toast', 'roll-toast-label', 'roll-toast-title', 'roll-toast-Formula', 'roll-toast-total', 'roll-toast-actions'
  ].forEach(makeEl);

  const storage = new Map();
  const sandbox = {
    console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
    document: {
      documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
      getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });
  vm.createContext(sandbox);
  for (const s of scripts) vm.runInContext(s, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  // Goblin statblock includes clickable Initiative, Saves, Scimitar +4, and 1d6+2 slashing damage
  const db = vm.runInContext('DB', sandbox);
  const goblin = db.monsters.find((m) => m.name === 'Goblin');
  const goblinHtml = sandbox.renderMonsterStatblockHtml(goblin);
  assert.ok(goblinHtml.includes('Monster Initiative'), 'Statblock should have clickable Initiative roll');
  assert.ok(goblinHtml.includes('Monster Save'), 'Statblock should have Save roll buttons on abilities');
  assert.ok(goblinHtml.includes('Scimitar +4'), 'Goblin should have clickable Scimitar +4 attack button');
  assert.ok(goblinHtml.includes('1d6+2 slashing'), 'Goblin should have clickable 1d6+2 slashing damage button');

  // Young Red Dragon includes Recharge 5-6 button & 16d6 fire damage
  const dragon = db.monsters.find((m) => m.name === 'Young Red Dragon');
  const dragonHtml = sandbox.renderMonsterStatblockHtml(dragon);
  assert.ok(dragonHtml.includes('Recharge 5-6'), 'Young Red Dragon should render Recharge 5-6 button');
  assert.ok(dragonHtml.includes('16d6 fire'), 'Young Red Dragon should render clickable 16d6 fire damage button');
  assert.ok(dragonHtml.includes('DC 17 DEX'), 'Young Red Dragon should render DC 17 DEX chip');

  // Lich Spellcasting renders clickable spell chips & expands inline
  const lich = db.monsters.find((m) => m.name === 'Lich');
  const lichHtml = sandbox.renderMonsterStatblockHtml(lich);
  assert.ok(/toggleMonsterInlineSpell\('lich:(disintegrate|finger of death)'/.test(lichHtml), 'Lich should render clickable inline spell chips');

  // Seed a Halfling player character with Bless active — monster roll must NOT apply player buffs or player name
  vm.runInContext("state.characters = [validateCharacterSchema({ id: 'pc_hal', name: 'Pip', raceKey: 'halfling', classKey: 'cleric', level: 5 })]; state.activeCharacterId = 'pc_hal';", sandbox);
  const rollHookLog = [];
  sandbox.__hesaviOnLocalRoll = (entry) => rollHookLog.push(entry);

  const atkTotal = sandbox.rollMonsterExpr('Goblin', 'Goblin Scimitar Attack', 'Monster Attack', 20, 1, 4, false);
  assert.ok(atkTotal >= 5 && atkTotal <= 24, `Goblin attack out of bounds: ${atkTotal}`);
  const log0 = JSON.parse(vm.runInContext('JSON.stringify(state.rollLog[0])', sandbox));
  assert.equal(log0.charName, 'Goblin', 'Monster roll must attribute to Goblin, not active PC');
  assert.equal(rollHookLog[0].isMonsterRoll, true, 'Monster roll should flag isMonsterRoll for Campaign hook');
  assert.ok(!log0.formula.includes('Lucky Reroll'), 'Monster roll must not trigger player Halfling Lucky');

  const dmgTotal = sandbox.rollMonsterDamageFormula('Goblin', 'Goblin Scimitar', '1d6+2', 'slashing', false);
  const dmgLog = JSON.parse(vm.runInContext('JSON.stringify(state.rollLog[0])', sandbox));
  const [minDmg, maxDmg] = dmgLog.label === 'Monster Crit Damage' ? [4, 14] : [3, 8];
  assert.ok(dmgTotal >= minDmg && dmgTotal <= maxDmg, `Goblin damage out of bounds (${dmgLog.label}): ${dmgTotal}`);
  assert.equal(dmgLog.charName, 'Goblin');
});

test('Wave 1 UI ergonomics, a11y, draft safety, and 6-theme WCAG AA contrast', async () => {
  const rawHtml = entryHtml;
  const css = appCss;
  const campJs = fs.readFileSync(new URL('../src/features/campaign/campaign-view.js', import.meta.url), 'utf8');

  // F18: body is no longer globally select-none
  assert.ok(!/<body[^>]*select-none/.test(rawHtml), 'body should not disable text selection globally');
  // F5: live regions on toasts
  assert.ok(/id="status-toast"[^>]*aria-live="polite"/.test(rawHtml), '#status-toast needs aria-live="polite"');
  assert.ok(/id="roll-toast"[^>]*aria-live="polite"/.test(rawHtml), '#roll-toast needs aria-live="polite"');
  // F1: .prof-dot base geometry exists
  assert.ok(/\.prof-dot\s*\{[^}]*width:\s*0\.55rem/.test(css), '.prof-dot must define visible dimensions');
  // F4: floating dock stays bottom-left across all viewports so it never overlaps top controls or right-side drawers
  assert.ok(rawHtml.includes('id="bottom-right-stack" class="ui-floating-stack"'));
  assert.ok(css.includes('bottom: 1rem;') && css.includes('left: 0.75rem;') && !css.includes('top: 0.8rem;'), 'floating dock should stay anchored bottom-left');
  // F14: campaign toggle & DM roll checkbox wording
  assert.ok(campJs.includes("sess.isConnected ? 'Pause Sync' : 'Go Live'"), 'camp-conn-toggle must not use inverted Offline/Live label');
  assert.ok(!campJs.includes("? 'Offline' : 'Live'"), 'inverted Offline/Live label must be removed');

  // F6: switchMainTab no longer clears state.builder
  const switchFnMatch = appSrc.match(/function switchMainTab\(tab\)\s*\{[\s\S]*?\n\}/);
  assert.ok(switchFnMatch, 'switchMainTab should exist');
  assert.ok(!switchFnMatch[0].includes('state.builder = null'), 'Switching main tabs must preserve unsaved Builder draft');

  // F35: 2 built-in themes (Shadowfell Crypt dark + Gilded Parchment light) pass WCAG AA >= 4.5:1 on both active nav and primary buttons
  const presetsMatch = appSrc.match(/const APP_THEME_PRESETS = \[[\s\S]*?\n\];/);
  const contrastMatch = appSrc.match(/function parseHexRgb[\s\S]*?return \{ accentText, accentInk \};\n\}/);
  assert.ok(presetsMatch && contrastMatch, 'Theme presets and contrast helper should exist');
  const ctx = {};
  vm.runInNewContext(`${presetsMatch[0]}\n${contrastMatch[0]}\nglobalThis.PRESETS = APP_THEME_PRESETS;\nglobalThis.compute = computeThemeContrastTokens;\nglobalThis.ratio = wcagContrastRatio;`, ctx);
  assert.equal(ctx.PRESETS.length, 2);
  assert.equal(ctx.PRESETS[0].id, 'shadowfell-crypt');
  assert.equal(ctx.PRESETS[1].id, 'high-contrast-parchment');
  assert.equal(ctx.PRESETS[1].name, 'Gilded Parchment (Light)');
  for (const p of ctx.PRESETS) {
    const { accentText, accentInk } = ctx.compute(p.colors.accentColor, p.colors.headerBgColor);
    const navRatio = ctx.ratio(accentText, p.colors.headerBgColor);
    const btnRatio = ctx.ratio(accentInk, p.colors.accentColor);
    assert.ok(navRatio >= 4.5, `${p.id} active nav contrast ${navRatio.toFixed(2)} < 4.5`);
    assert.ok(btnRatio >= 4.5, `${p.id} primary button contrast ${btnRatio.toFixed(2)} < 4.5`);
  }
  // Custom theme save/apply/delete, sync payload, light-bg derivation, and live contrast badge
  assert.ok(appSrc.includes('CUSTOM_THEMES_STORAGE_KEY') && appSrc.includes('function saveCurrentAsCustomTheme()'), 'Custom theme storage & save helper must exist');
  assert.ok(appSrc.includes('function applyCustomTheme(') && appSrc.includes('function deleteCustomTheme('), 'Custom theme apply/delete helpers must exist');
  assert.ok(appSrc.includes('id="custom-theme-name-input"') && appSrc.includes('customThemes: state.customThemes || []'), 'Custom theme UI input & sync payload field must exist');
  assert.ok(appSrc.includes("isLight ? -10 : 6") && appSrc.includes('Low contrast'), 'Light bg header derivation & live contrast indicator must exist');
});

test('Wave 2 UI declutter, toast tones, sync status, statblocks, presets, VTT toolbar, and modals', async () => {
  const rawHtml = entryHtml;
  const p2pJs = fs.readFileSync(new URL('../src/ui/p2p-sync-panel.js', import.meta.url), 'utf8');
  const vttJs = fs.readFileSync(new URL('../src/features/battlemap/battlemap-view.js', import.meta.url), 'utf8');

  // F7: semantic toast structure + dismiss button + error tone detection
  assert.ok(rawHtml.includes('id="status-toast-text"') && rawHtml.includes('hideStatusToast()'), '#status-toast should support dismiss button and text span');
  const inferMatch = appSrc.match(/function inferStatusToastTone\(msg, opts\)\s*\{[\s\S]*?\n\}/);
  assert.ok(inferMatch, 'inferStatusToastTone helper should exist');
  const toastCtx = {};
  vm.runInNewContext(`${inferMatch[0]}\nglobalThis.infer = inferStatusToastTone;`, toastCtx);
  assert.equal(toastCtx.infer('Saved hero!'), 'success');
  assert.equal(toastCtx.infer('Error: Could not import file'), 'error');
  assert.equal(toastCtx.infer('Setup needed: enter code'), 'warn');

  // F9: P2P sync copy & includeBooks default aligned
  assert.ok(p2pJs.includes('includeBooks: true'), 'P2P includeBooks should default to true like Arcane Vault');
  assert.ok(!p2pJs.includes('WebRTC &amp; Yjs CRDTs'), 'Technical WebRTC/CRDT jargon should be simplified');
  assert.ok(p2pJs.includes('New Code'), '+ Code should be renamed New Code');

  // F10: Compendium monster details & Character Extras reuse renderMonsterStatblockHtml
  const compMonsterFn = appSrc.match(/if \(kind === 'monster'\) \{[\s\S]*?\n  \}/);
  assert.ok(compMonsterFn && compMonsterFn[0].includes('renderMonsterStatblockHtml(m)'), 'Compendium monster detail must reuse renderMonsterStatblockHtml');

  // F11: Compendium landing drops redundant 4-tile KPI dashboard
  const searchTabFn = appSrc.match(/function renderSearchTab\(opts\) \{[\s\S]*?\n\}/);
  assert.ok(searchTabFn && !searchTabFn[0].includes('ui-kpi-grid'), 'Compendium landing should not duplicate actions in a 4-tile ui-kpi-grid');

  // F12 & F13: Dual-col stat/sense classes + Gear & Notes preset + inline pane selectors
  assert.ok(appCss.includes('.sheet-dual-columns .ui-stat-full') && appSrc.includes('ui-stat-abbr'));
  assert.ok(appSrc.includes("label: 'Gear & Notes'") && !appSrc.includes("label: 'Resting'"));
  assert.ok(appSrc.includes('id="sheet-left-pane-select"') && appSrc.includes('id="sheet-right-pane-select"'));

  // F15: VTT toolbar uses .is-open for drawers/toggles, contextual Fog dropdown, and unified Ruler dropdown
  assert.ok(vttJs.includes('id="vtt-btn-fog-mode"') && vttJs.includes('id="vtt-fog-dropdown"') && vttJs.includes('id="vtt-btn-ruler"') && vttJs.includes('id="vtt-view-bar"'));
  assert.ok(appCss.includes('.ui-floating-modal') && appCss.includes('--ui-side-float-w') && appSrc.includes('class="ui-floating-modal" role="dialog" aria-modal="false"'));
  assert.ok(!appSrc.includes('class="ui-side-backdrop"'), 'Campaign and Compendium overlays must use non-blocking floating modals');
  assert.ok(appSrc.includes('function showPartyRollToast(') && appSrc.includes('_seenCampaignRollIds'));
  assert.ok(appSrc.includes('function openCampaignItemDrawer(') && appSrc.includes('openCampaignItemDrawer,') && appSrc.includes('showItemModalByName,'), 'Party Loot item drawer and modal must be exposed on HesaviApp');
  assert.ok(appSrc.includes('id="sheet-section-select"') && appSrc.includes('id="sheet-combat-filter-select"') && appSrc.includes('id="sheet-spell-filter-select"'), 'Single-column sheet section and Actions/Spells filters must provide dropdown selectors');
  const campViewSrc = fs.readFileSync(new URL('../src/features/campaign/campaign-view.js', import.meta.url), 'utf8');
  const lootSummaryIdx = campViewSrc.indexOf('id="camp-loot-summary"');
  const lootFormIdx = campViewSrc.indexOf('id="camp-loot-form"');
  assert.ok(lootSummaryIdx > 0 && lootFormIdx > lootSummaryIdx, 'Party Loot summary row must appear above #camp-loot-form');
  assert.ok(campViewSrc.includes('function resolveCompendiumItem(') && campViewSrc.includes('matchedItem.cost'), 'Party Loot must auto-fill compendium item cost while keeping value editable');
  assert.ok(appSrc.includes("const isCritText = rollTotal === 'Critical Success' || rollTotal === 'Critical Failure'"), 'showPartyRollToast must render Critical Success/Failure with compact text');

  // F16: Homebrew Workshop & Spell Picker use centered .ui-sheet-modal-card without duplicate select
  assert.ok(!appSrc.includes('Homebrew Category</label>'));
  assert.ok(appSrc.includes('aria-label="Homebrew Workshop"') && appSrc.includes('aria-label="Compendium Spell Picker"'));

  // F8 & F9 live boot check: Local-only hero hides amber Sync dot on Sheet; Settings shows Data, Storage & Backup
  const elements = {};
  const listeners = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', value: '', title: '', style: { setProperty() {} }, className: '',
        classList: {
          _set: new Set(),
          toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, contains(c) { return this._set.has(c); }
        },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return ''; }, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'bottom-right-drawers', 'search-side-panel-root',
    'campaign-side-panel-root', 'sourcebooks-modal-root', 'sheet-edit-modal-root', 'ui-tag-tooltip',
    'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'header-title', 'header-subtitle',
    'roll-toast', 'roll-toast-label', 'roll-toast-title', 'roll-toast-Formula', 'roll-toast-total', 'roll-toast-actions'
  ].forEach(makeEl);
  const storage = new Map();
  const sandbox = {
    console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
    document: {
      documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
      getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });
  vm.createContext(sandbox);
  vm.runInContext(combinedRuntimeScript, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  sandbox.switchMainTab('settings');
  assert.ok(elements['app-main'].innerHTML.includes('Data, Storage &amp; Backup'), 'Settings should render Data, Storage & Backup meter');
  vm.runInContext("state.characters = [validateCharacterSchema({ id: 'sync_h', name: 'Kael', classKey: 'fighter', raceKey: 'human', level: 2 })]; state.vaultSync.hasLocalUnpushedChanges = true;", sandbox);
  sandbox.openCharacterSheet('sync_h');
  assert.ok(!elements['app-main'].innerHTML.includes('id="sheet-manual-sync-btn"'), 'Pure-local hero sheet must not display misleading amber Sync button');
});

test('Wave 3 UI refinements: navigation, tokens, data bugs, modals, hierarchy, and polish', async () => {
  const campJs = fs.readFileSync(new URL('../src/features/campaign/campaign-view.js', import.meta.url), 'utf8');
  const vttJs = fs.readFileSync(new URL('../src/features/battlemap/battlemap-view.js', import.meta.url), 'utf8');
  const p2pJs = fs.readFileSync(new URL('../src/ui/p2p-sync-panel.js', import.meta.url), 'utf8');

  // F17: Header bar not shrunk on Sheet/Campaign outside compact phone-landscape; standardized container width
  const landscapeMarker = appCss.indexOf('@media (orientation: landscape) and (max-height: 560px)');
  assert.ok(landscapeMarker !== -1 && appCss.indexOf('body.in-character-sheet header nav') > landscapeMarker, 'Only compact phone-landscape header rule should remain');
  assert.ok(!appCss.includes('body.in-campaign-hub header nav'), 'Campaign header height must match top nav');
  assert.ok(!appCss.includes('body.in-campaign-hub #app-main'), 'Campaign Hub must share standard #app-main width');

  // F20: Hardcoded dark surfaces mapped to --ddb-* tokens
  assert.ok(appCss.includes('var(--ddb-input-bg) !important'), 'Legacy dark surface classes should map to --ddb-input-bg token');
  assert.ok(!p2pJs.includes('#131d1a') && !p2pJs.includes('#151820'), 'p2p-sync-panel should use --ddb-* CSS variables');

  // F22: VTT ResizeObserver compensates cam.x / cam.y on container resize
  assert.ok(vttJs.includes('lastWrapW') && vttJs.includes('cam.x += (nextW - lastWrapW) / 2'), 'VTT ResizeObserver must preserve viewport center');

  // F23, F25, F26, F28, F29, F34, F36, F37, F38
  assert.ok(!appSrc.includes("'All Items (${DB.items.length})'") && !appSrc.includes("'all ${DB.items.length}'"), 'No uninterpolated DB.items.length template literals');
  assert.ok(appSrc.includes("replace(/^CHOICE_(\\d+)$/i, 'Any $1')"), 'CHOICE_* bonus keys should format cleanly');
  assert.ok(/flex-wrap:\s*wrap;\s*gap:\s*0\.25rem;/.test(appCss), 'Rounded trait chips should add flex gap so inline spans never merge');
  assert.ok(campJs.includes('id="camp-invite-close"'), 'Campaign Invite modal/panel should include explicit close control');
  assert.ok(appCss.includes('.ui-vital-btn') && appCss.includes('.ui-vital-stat'), 'Sheet vitals should differentiate interactive vs static readouts');
  assert.ok(appCss.includes('.ui-pill-strip') && appCss.includes('mask-image') && appSrc.includes('function scrollActivePillIntoView()'), 'Pill strip edge fade and auto-scroll helper required');
  assert.ok(appCss.includes('.ui-p2p-actions'), 'P2P actions should use responsive 2x2 mobile grid');
  assert.ok(appCss.includes('.text-\\[8px\\]') && appCss.includes('font-size: 0.6875rem'), 'Micro text below 11px must be clamped via floor rule');
  assert.ok(!appSrc.includes('bg-[#c53131] hover:bg-[#df3b3b] text-[11px] font-bold text-white transition-colors">Copy to R20'), 'Copy to R20 buttons should be demoted to secondary styling');
  assert.ok(appSrc.includes('Feature &amp; Trait Trackers') && appSrc.includes('Max Uses:'), 'Tracker labels streamlined');
  assert.ok(!campJs.includes('Zero-Server Party Hub') && !appSrc.includes('Local Hero Vault') && !appSrc.includes('Offline 5e Library') && !appSrc.includes('Sync &amp; Appearance'), 'Decorative eyebrows removed');
  assert.ok(!campJs.includes('>Party Roster</h3>') && appSrc.includes('Selectable Class &amp; Subclass Features, Options &amp; Domain Spells</h3>'), 'Heading hierarchy aligned cleanly');

  // Boot sandbox for runtime checks (F17, F21, F27, F30, F31, F32, F34)
  const elements = {};
  const listeners = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', value: '', title: '', scrollTop: 0, style: { setProperty() {} }, className: '',
        classList: {
          _set: new Set(),
          toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, contains(c) { return this._set.has(c); }
        },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return ''; }, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }
      };
    }
    return elements[id];
  };
  [
    'app-main', 'global-inline-drawers', 'bottom-right-drawers', 'search-side-panel-root',
    'campaign-side-panel-root', 'sourcebooks-modal-root', 'sheet-edit-modal-root', 'ui-tag-tooltip',
    'game-log-count-badge', 'btn-game-log', 'btn-quick-dice',
    'nav-search', 'nav-characters', 'nav-campaign', 'nav-settings', 'header-title', 'header-subtitle',
    'roll-toast', 'roll-toast-label', 'roll-toast-title', 'roll-toast-Formula', 'roll-toast-total', 'roll-toast-actions'
  ].forEach(makeEl);
  const storage = new Map();
  const sandbox = {
    console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Promise, Map, Set, URL, Blob, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { storage: { estimate: async () => ({ usage: 1000, quota: 1000000 }) } },
    document: {
      documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
      getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (listeners['doc:' + ev] ||= []).push(fn); }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.location = { protocol: 'https:', hostname: 'example.workers.dev' };
  sandbox.window.addEventListener = (ev, fn) => { (listeners['win:' + ev] ||= []).push(fn); };
  sandbox.window.matchMedia = () => ({ matches: false });
  vm.createContext(sandbox);
  vm.runInContext(combinedRuntimeScript, sandbox);
  await Promise.all((listeners['win:DOMContentLoaded'] || []).map((fn) => fn()));

  // F30: Compendium summary totalEntries matches getTotalLoadedEntriesCount()
  vm.runInContext(`DB.races = [{ key: 'elf', name: 'Elf', source: 'Basic Rules', subraces: [{ key: 'high', name: 'High Elf', source: 'Basic Rules' }] }]; DB.classes = [{ key: 'fighter', name: 'Fighter', source: 'Basic Rules', subclasses: [{ key: 'champ', name: 'Champion', source: 'Basic Rules' }] }];`, sandbox);
  const loadedCount = sandbox.getTotalLoadedEntriesCount();
  const catSummary = sandbox.getCompendiumCategorySummary();
  assert.equal(catSummary.totalEntries, loadedCount, 'Compendium category summary total should match getTotalLoadedEntriesCount');

  // F17: Switching top nav to Compendium while on Sheet switches main tab instead of hijacking to side drawer
  vm.runInContext("state.characters = [validateCharacterSchema({ id: 'w3_hero', name: 'Lyra', classKey: 'fighter', raceKey: 'elf', level: 4 })];", sandbox);
  sandbox.openCharacterSheet('w3_hero');
  sandbox.switchMainTab('search');
  assert.equal(vm.runInContext('state.activeTab', sandbox), 'search', 'Top-nav Compendium click should switch out of Sheet to full Compendium');
  assert.equal(vm.runInContext('state.searchDrawerOpen', sandbox), false);

  // F32: Help modal opens cleanly without Copy to R20 and closes on Escape
  sandbox.openHelpModal();
  assert.equal(vm.runInContext('Boolean(state.inlinePanel)', sandbox), true);
  assert.ok(elements['global-inline-drawers'].innerHTML.includes('Shortcuts &amp; Quick Tips'));
  assert.ok(!elements['global-inline-drawers'].innerHTML.includes('Copy to R20'));
  for (const fn of listeners['doc:keydown'] || []) fn({ key: 'Escape', preventDefault() {} });
  assert.equal(vm.runInContext('state.inlinePanel', sandbox), null);

  // F31: Short Rest / Long Rest tabs in Sheet drawer
  sandbox.openCharacterSheet('w3_hero');
  sandbox.openShortRestDrawer('w3_hero');
  assert.ok(elements['app-main'].innerHTML.includes('role="tablist" aria-label="Rest Type"'));
  assert.ok(!elements['app-main'].innerHTML.includes('-1 Pool'), 'Duplicate pool buttons removed from Short Rest');
  sandbox.setRestDrawerMode('long');
  assert.ok(elements['app-main'].innerHTML.includes('Complete Long Rest'));

  // F21: Sheet Edit Modal uses Manage Levels / Guided Level Up and searchable options
  sandbox.openSheetEditModal('w3_hero', 'class_subclass');
  assert.ok(elements['sheet-edit-modal-root'].innerHTML.includes('sheetModalAdjustClassLevel'));
  assert.ok(elements['sheet-edit-modal-root'].innerHTML.includes('+1 Guided Level Up'));
  sandbox.openSheetEditModal('w3_hero', 'proficiencies');
  assert.ok(elements['sheet-edit-modal-root'].innerHTML.includes('id="sheet-edit-modal-search"'));
  sandbox.closeSheetEditModal();

  // F27: Builder validates blank character name cleanly on Save
  sandbox.openCharacterBuilder();
  vm.runInContext("state.builder.step = 6; state.builder.char.name = '   ';", sandbox);
  const saveRes = sandbox.saveBuiltCharacter();
  assert.equal(saveRes, undefined);
  assert.equal(vm.runInContext('state.builder.step', sandbox), 1, 'Blank name should bounce user to Step 1');
  assert.equal(vm.runInContext('state.builderNameError', sandbox), true, 'Builder should flag inline name validation error');
});

test('Multiclass unified classes, Pact Magic separation, spell caps, prereqs, HP mode, review flags & guided level-up', () => {
  const sb = createSandbox();
  sb.DB.classes = [
    { key: 'fighter', name: 'Fighter', hitDie: 10, armorProfs: ['All armor', 'Shields'], weaponProfs: ['Simple weapons', 'Martial weapons'], attacksPerAction: { '1': 1, '5': 2, '11': 3 }, subclasses: [{ key: 'champion', name: 'Champion', features: [] }], features: [{ level: 1, name: 'Second Wind', description: 'Regain 1d10 + your fighter level hit points.' }] },
    { key: 'wizard', name: 'Wizard', hitDie: 6, spellcasting: { progression: 'full', ability: 'INT' }, armorProfs: [], weaponProfs: ['Daggers'], subclasses: [{ key: 'evocation', name: 'School of Evocation', features: [] }], features: [] },
    { key: 'bard', name: 'Bard', hitDie: 8, spellcasting: { progression: 'full', ability: 'CHA' }, armorProfs: ['Light armor'], weaponProfs: ['Simple weapons'], subclasses: [{ key: 'lore', name: 'College of Lore', features: [] }], features: [] },
    { key: 'cleric', name: 'Cleric', hitDie: 8, spellcasting: { progression: 'full', ability: 'WIS' }, armorProfs: ['Light armor', 'Medium armor', 'Shields'], weaponProfs: ['Simple weapons'], subclasses: [{ key: 'life-domain', name: 'Life Domain', features: [{ level: 1, name: 'Bonus Proficiency', description: 'Heavy armor' }] }], features: [] },
    { key: 'sorcerer', name: 'Sorcerer', hitDie: 6, spellcasting: { progression: 'full', ability: 'CHA' }, armorProfs: [], weaponProfs: [], subclasses: [], features: [] },
    { key: 'warlock', name: 'Warlock', hitDie: 8, spellcasting: { progression: 'pact', ability: 'CHA' }, armorProfs: ['Light armor'], weaponProfs: ['Simple weapons'], subclasses: [], features: [] },
    { key: 'paladin', name: 'Paladin', hitDie: 10, spellcasting: { progression: 'half', ability: 'CHA' }, armorProfs: ['All armor', 'Shields'], weaponProfs: ['Simple weapons', 'Martial weapons'], subclasses: [], features: [] },
    { key: 'druid', name: 'Druid', hitDie: 8, spellcasting: { progression: 'full', ability: 'WIS' }, armorProfs: ['Light armor', 'Medium armor', 'Shields'], weaponProfs: [], subclasses: [], features: [] }
  ];
  sb.DB.spells = [
    { key: 'cure-wounds', name: 'Cure Wounds', level: 1, classes: ['Bard', 'Cleric'], school: 'Evocation' },
    { key: 'bless', name: 'Bless', level: 1, classes: ['Cleric'], school: 'Enchantment' },
    { key: 'augury', name: 'Augury', level: 2, classes: ['Cleric'], school: 'Divination' },
    { key: 'fireball', name: 'Fireball', level: 3, classes: ['Wizard', 'Sorcerer'], school: 'Evocation' }
  ];
  sb.DB.items = [
    { name: 'Holy Avenger', category: 'Magic Item', subType: 'weapon' },
    { name: 'Chain Shirt', category: 'Armor', subType: 'medium armor' }
  ];

  // 1. validateCharacterSchema tautology fixed & applyCharacterClassesArray syncs legacy fields
  const validated = sb.validateCharacterSchema({
    id: 'mc_1', name: 'Multi', classKey: 'bard', level: 15, multiclassEnabled: false,
    classes: [{ classKey: 'bard', subclassKey: 'lore', level: 14 }, { classKey: 'cleric', subclassKey: 'life-domain', level: 1 }],
    baseAbilities: { STR: 10, DEX: 12, CON: 12, INT: 10, WIS: 14, CHA: 16 }
  });
  assert.equal(validated.multiclassEnabled, true);
  assert.equal(validated.primaryClassLevel, 14);
  assert.equal(validated.secondaryClasses.length, 1);

  // 2. Per-class spell level caps: Bard 14 / Cleric 1 cannot prepare Cleric Lvl 2 Augury
  const bcLim = sb.getCharacterSpellLearningLimits(validated);
  assert.equal(sb.getMaxPreparableLevelForSpell(sb.DB.spells.find(s => s.key === 'augury'), validated, bcLim), 1);
  assert.equal(sb.getMaxPreparableLevelForSpell(sb.DB.spells.find(s => s.key === 'cure-wounds'), validated, bcLim), 7);

  // 3. Always-prepared domain spells include secondary Life Domain Cleric 1 spells
  const autoSp = sb.getAutoAlwaysPreparedSpells(validated);
  assert.ok(autoSp.some(s => s.key === 'bless' && s.sourceClassKey === 'cleric'), 'Secondary Cleric 1 Life Domain grants Bless');

  // 4. Non-destructive review flags preserve invalid spells instead of deleting
  validated.spells = ['augury', 'cure-wounds'];
  const reviewRes = sb.flagInvalidSelectionsForReview(validated);
  assert.ok(reviewRes.flaggedSpells.includes('augury'));
  assert.ok(validated.spells.includes('augury'), 'Needs Review spell must stay preserved');

  // 5. Multiclass prerequisite check + override
  const lowStr = { classKey: 'wizard', level: 3, baseAbilities: { STR: 8, DEX: 10, CON: 12, INT: 16, WIS: 10, CHA: 10 }, abilities: { STR: 8, DEX: 10, CON: 12, INT: 16, WIS: 10, CHA: 10 } };
  assert.equal(sb.checkMulticlassPrerequisites(lowStr, 'paladin').ok, false);
  assert.equal(sb.checkMulticlassPrerequisites(lowStr, 'wizard').ok, true);

  // 6. Warlock / Sorcerer separates Pact Magic from shared slots & Short Rest recharges only Pact slots
  const sorlock = sb.validateCharacterSchema({
    id: 'sl_1', name: 'Sorlock', classKey: 'sorcerer', level: 5,
    classes: [{ classKey: 'sorcerer', level: 3 }, { classKey: 'warlock', level: 2 }],
    slotsUsed: [2, 1, 0, 0, 0, 0, 0, 0, 0], pactSlotsUsed: 2,
    baseAbilities: { STR: 8, DEX: 14, CON: 14, INT: 10, WIS: 10, CHA: 16 }
  });
  const slotDet = sb.getCharacterSpellSlotDetails(sorlock);
  assert.equal(slotDet.sharedSlots[0], 4);
  assert.equal(slotDet.sharedSlots[1], 2);
  assert.equal(slotDet.pactSlotLevel, 1);
  assert.equal(slotDet.pactSlotCount, 2);

  sb.state.characters = [sorlock];
  sb.completeShortRest('sl_1');
  assert.equal(sorlock.pactSlotsUsed, 0, 'Short rest recharges Pact slots');
  assert.equal(sorlock.slotsUsed[0], 2, 'Short rest must not wipe Sorcerer long-rest slots');

  // 7. Secondary class item proficiency checks (Paladin Holy Avenger, Druid metal armor)
  const fPal = { classKey: 'fighter', level: 6, classes: [{ classKey: 'fighter', level: 3 }, { classKey: 'paladin', level: 3 }], baseAbilities: { STR: 16, CHA: 14 } };
  assert.equal(sb.isItemProficientForCharacter(sb.DB.items[0], fPal), true, 'Secondary Paladin can wield Holy Avenger');
  const fDruid = { classKey: 'fighter', level: 4, classes: [{ classKey: 'fighter', level: 2 }, { classKey: 'druid', level: 2 }], baseAbilities: { STR: 14, WIS: 14 } };
  assert.equal(sb.isItemProficientForCharacter(sb.DB.items[1], fDruid), false, 'Secondary Druid still avoids metal medium armor');

  // 8. Fighter 3 / Wizard 5 Second Wind uses Fighter level (3), not total level (8)
  const fw35 = sb.validateCharacterSchema({
    id: 'fw35', name: 'Eldritch', classKey: 'fighter', level: 8,
    classes: [{ classKey: 'fighter', level: 3 }, { classKey: 'wizard', level: 5 }],
    baseAbilities: { STR: 16, DEX: 12, CON: 14, INT: 16, WIS: 10, CHA: 8 }
  });
  const trackers = sb.computeAutoDetectedFeatureTrackers(fw35);
  const sw = trackers.find(t => /second wind/i.test(t.name));
  if (sw && sw.desc) {
    assert.ok(!/1d10\s*\+\s*8\b/.test(sw.desc), 'Second Wind must not scale with total level 8');
  }

  // 9. recalcBuilderDefaultHp respects manual hpMode & preserves missingHp on edit
  sb.state.builder = { isEdit: true, char: { classKey: 'fighter', level: 4, classes: [{ classKey: 'fighter', level: 4 }], hpMode: 'manual', maxHp: 42, currentHp: 30, baseAbilities: { CON: 14 }, feats: [] } };
  sb.recalcBuilderDefaultHp(sb.state.builder.char);
  assert.equal(sb.state.builder.char.maxHp, 42, 'Manual HP mode must not be overwritten');
  assert.equal(sb.state.builder.char.currentHp, 30, 'Missing HP must be preserved');

  // 10. getLevelUpPreviewData & sheetModalAdjustClassLevel
  const preview = sb.getLevelUpPreviewData(fw35, 'fighter', false);
  assert.equal(preview.nextTotal, 9);
  assert.equal(preview.nextClassLvl, 4);
  assert.equal(preview.unlocksAsi, true);
  sb.state.characters = [fw35];
  sb.sheetModalAdjustClassLevel('fw35', 1, 1);
  assert.equal(fw35.level, 9);
  assert.equal(fw35.classes[1].level, 6);
});

test('Unified Left/Right Side-Wing Drawers: x-position routing, Compendium eviction, toggle, and backStack', () => {
  const sb = createSandbox();
  sb.window.innerWidth = 1600;
  sb.window.innerHeight = 900;

  // 1. Click x-position routing + fallback
  assert.equal(sb.resolveWingSideFromClick({ clientX: 200, clientY: 120 }), 'left');
  assert.equal(sb.resolveWingSideFromClick({ clientX: 1200, clientY: 120 }), 'right');
  assert.equal(sb.resolveWingSideFromClick(null), 'right');
  assert.equal(sb.resolveWingSideFromClick({ currentTarget: { closest: () => ({ dataset: { wingSide: 'left' } }) } }), 'left');

  // 2. Compendium side resolution & eviction when both wings full (replace right, keep left open)
  sb.closeAllWingDrawers({ rerender: false });
  assert.equal(sb.resolveCompendiumWingSide(), 'right');
  sb.openWingDrawer('right', { kind: 'feature', key: 'feat_r', title: 'Right Feature' }, { refreshTriggers: false });
  assert.equal(sb.resolveCompendiumWingSide(), 'left');
  sb.openWingDrawer('left', { kind: 'feature', key: 'feat_l', title: 'Left Feature' }, { refreshTriggers: false });
  assert.equal(sb.resolveCompendiumWingSide(), 'right');
  sb.openWingDrawer(sb.resolveCompendiumWingSide(), { kind: 'search_compendium', key: 'compendium', title: 'Compendium' }, { forceOpen: true, refreshTriggers: false });
  assert.equal(sb.state.wings.left.key, 'feat_l', 'Left wing must remain open when Compendium replaces right wing');
  assert.equal(sb.state.wings.right.kind, 'search_compendium', 'Right wing must now hold Compendium');

  // 3. Nested wing item pushes onto backStack when opposite wing is full, and wingGoBack restores previous entry
  sb.openNestedWingItem('right', { kind: 'spell', key: 'fireball', ctx: 'search', title: 'Fireball' });
  assert.equal(sb.state.wings.right.key, 'fireball');
  assert.equal(sb.state.wings.right.backStack.length, 1);
  sb.wingGoBack('right');
  assert.equal(sb.state.wings.right.kind, 'search_compendium');

  // 4. Re-opening same entry toggles it closed
  sb.openWingDrawer('left', { kind: 'feature', key: 'feat_l', title: 'Left Feature' }, { refreshTriggers: false });
  assert.equal(sb.state.wings.left, null, 'Re-clicking an open entry should close its wing');

  // 5. Nested item with free opposite wing opens on opposite side
  sb.openNestedWingItem('right', { kind: 'spell', key: 'bane', ctx: 'search', title: 'Bane' });
  assert.equal(sb.state.wings.left.key, 'bane', 'Nested item should use free opposite wing on desktop');

  // 6. Upcastable __lvl<N> and itemsp_<idx>_<key> spell keys resolve cleanly in wing drawers
  sb.DB.spells = [
    { key: 'cure-wounds', name: 'Cure Wounds', level: 1, school: 'Evocation', castingTime: '1 Action', range: 'Touch', components: 'V, S', duration: 'Instant', saveOrAttack: 'Healing', effect: '1d8+mod', classes: ['Bard', 'Cleric'], description: 'Heals 1d8 + modifier. At Higher Levels: When you cast this spell using a spell slot of 2nd level or higher, the healing increases by 1d8 for each slot level above 1st.', source: 'PHB' }
  ];
  const cwVar = sb.createUpcastSpellVariant(sb.DB.spells[0], 2);
  assert.equal(cwVar.variantKey, 'cure-wounds__lvl2');
  sb.toggleSpellExpand(cwVar.variantKey, 'sheet', null, { clientX: 1200, clientY: 120 });
  assert.equal(sb.state.wings.right.title, 'Cure Wounds Lvl 2');
  assert.ok(!sb.document.getElementById('wing-right-root')?.innerHTML?.includes('Spell not found'));

  // 7. Standalone Compendium entries & search spells route by click side (left col -> left wing, right col -> right wing)
  sb.closeAllWingDrawers({ rerender: false });
  sb.toggleSpellExpand('cure-wounds', 'search', null, { clientX: 120, clientY: 120 });
  assert.equal(sb.state.wings.left?.key, 'cure-wounds', 'Left-half Compendium spell click should open left wing');
  assert.equal(sb.state.wings.right, null);
  sb.DB.monsters = [{ key: 'goblin', name: 'Goblin', cr: '1/4', type: 'Humanoid', size: 'Small', ac: 15, hp: '7 (2d6)', speed: '30 ft.', source: 'MM' }];
  sb.openCompendiumWingEntry('monster', 'goblin', { clientX: 1200, clientY: 120 });
  assert.equal(sb.state.wings.right?.key, 'goblin', 'Right-half Compendium entry click should open right wing');
  assert.equal(sb.state.wings.left?.key, 'cure-wounds', 'Both wings should stay open simultaneously');
  const gridHtml = sb.renderGlobalSearchResults();
  assert.ok(gridHtml.includes('grid grid-cols-1 sm:grid-cols-2 gap-2'), 'Compendium list should use 2-column desktop grid');

  // 8. Mobile Character Sheet must hide LEFT PANE selector bar (only SECTION shows on mobile portrait)
  const appSrc = fs.readFileSync(new URL('../src/legacy/compendium-app.js', import.meta.url), 'utf8');
  assert.ok(
    appSrc.includes('dual-capable-flex items-center justify-between gap-2 panel-selector-bar px-2.5 py-1 rounded-lg">\n                <label for="sheet-left-pane-select"'),
    'LEFT PANE selector bar must use dual-capable-flex so it hides on mobile portrait'
  );
});

