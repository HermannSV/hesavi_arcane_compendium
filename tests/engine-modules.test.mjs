import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadBaseSrdData } from '../src/core/base-data.js';
import {
  cleanEdnKey,
  countNormalizedPackEntries,
  convertEdnBookCategoriesToPacks,
  normalizeSourcebookName,
  parseEdnStructure,
  parseStructuredCompendiumFile,
  safeJsonParse,
  validateCompendiumPackDataSchema,
  validateSourcebookPackSchema
} from '../src/engine/edn-parser.js';
import {
  computeVaultIdHash,
  decryptVaultRecord,
  encryptVaultObject
} from '../src/engine/vault-crypto.js';

const ROOT = new URL('..', import.meta.url).pathname;
const BASE_CLASSES = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/base-classes.json'), 'utf8'));
const BASE_RACES = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/base-races.json'), 'utf8'));
const SRD_SUPPLEMENTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/srd-supplements.json'), 'utf8'));

test('1. edn-parser pure ESM exports handle EDN, JSON packs, and proficiencies', () => {
  assert.equal(normalizeSourcebookName('PHB'), 'PHB');
  assert.equal(normalizeSourcebookName("Player's Handbook (SRD)"), "Player's Handbook");
  assert.equal(cleanEdnKey(':orcpub.dnd.e5/magic-items'), 'magic-items');
  assert.equal(safeJsonParse('{bad json', 'fallback'), 'fallback');

  const edn = parseEdnStructure('{:name "Shield" :level 1 :ritual false :tags #{:abj :phb} :meta nil :dice [1 4]}');
  assert.equal(edn[':name'], 'Shield');
  assert.equal(edn[':level'], 1);
  assert.equal(edn[':ritual'], false);
  assert.equal(edn[':meta'], null);
  assert.deepEqual(edn[':dice'], [1, 4]);

  const jsonPack = parseStructuredCompendiumFile(JSON.stringify({
    bookName: 'Homebrew Test',
    spells: [{ name: 'Arcane Ping', level: 0 }]
  }), 'hb.json', { baseClasses: BASE_CLASSES, srdSupplements: SRD_SUPPLEMENTS });
  assert.equal(jsonPack.length, 1);
  assert.equal(countNormalizedPackEntries(jsonPack[0].data), 1);

  assert.equal(validateCompendiumPackDataSchema(null).valid, false);
  assert.equal(validateSourcebookPackSchema({ bookName: 'Empty', data: {} }), null);

  const ednPacks = convertEdnBookCategoriesToPacks(
    'Custom Book',
    {
      ':orcpub.dnd.e5/weapons': {
        ':test-blade': { ':name': 'Test Blade', ':type': ':martial', ':melee?': true, ':damage-die-count': 1, ':damage-die': 8, ':damage-type': ':slashing' }
      }
    },
    'custom.orcbrew',
    { baseClasses: BASE_CLASSES, srdSupplements: SRD_SUPPLEMENTS }
  );
  assert.equal(ednPacks.length, 1);
  assert.equal(ednPacks[0].data.items[0].name, 'Test Blade');
});

test('2. vault-crypto pure ESM round-trip and wrong-key rejection', async () => {
  const hashA = await computeVaultIdHash('Party-Code');
  const hashB = await computeVaultIdHash('party-code');
  assert.equal(hashA, hashB);
  assert.match(hashA, /^[a-f0-9]{64}$/);

  const payload = { hero: 'Aelindra', hp: 42, spells: ['Fireball'] };
  const enc = await encryptVaultObject(payload, 'secret-pass-1');
  const dec = await decryptVaultRecord(enc, 'secret-pass-1');
  assert.deepEqual(dec, payload);

  await assert.rejects(() => decryptVaultRecord(enc, 'wrong-pass'));
});

test('3. base-data loader fetches JSON once and caches in idb', async () => {
  const saved = new Map();
  let fetchCount = 0;
  const mockIdb = {
    get: async (k) => saved.get(k) || null,
    set: async (k, v) => saved.set(k, v)
  };
  const mockFetch = async (url) => {
    fetchCount++;
    const map = {
      './data/base-classes.json': { fighter: { name: 'Fighter' } },
      './data/base-races.json': { human: { name: 'Human' } },
      './data/srd-supplements.json': { "Player's Handbook": {} }
    };
    return { ok: true, json: async () => map[url] };
  };

  delete globalThis.BASE_CLASS_TEMPLATES;
  delete globalThis.BASE_RACE_TEMPLATES;
  delete globalThis.ORCBREW_SRD_SUPPLEMENTS;

  const first = await loadBaseSrdData({ baseUrl: './data/', idb: mockIdb, fetchImpl: mockFetch });
  assert.equal(fetchCount, 3);
  assert.equal(first.baseClasses.fighter.name, 'Fighter');

  // Clear globals; second call should hit mockIdb cache with zero fetches
  delete globalThis.BASE_CLASS_TEMPLATES;
  delete globalThis.BASE_RACE_TEMPLATES;
  delete globalThis.ORCBREW_SRD_SUPPLEMENTS;
  await loadBaseSrdData({ baseUrl: './data/', idb: mockIdb, fetchImpl: mockFetch });
  assert.equal(fetchCount, 3, 'Cached SRD JSON should skip network fetch');

  // Restore real data on globals
  globalThis.BASE_CLASS_TEMPLATES = BASE_CLASSES;
  globalThis.BASE_RACE_TEMPLATES = BASE_RACES;
  globalThis.ORCBREW_SRD_SUPPLEMENTS = SRD_SUPPLEMENTS;
});

test('4. Every inline on*="fn(...)" handler in index.html & src/ exists on globalThis after legacy module init', () => {
  const scanFiles = [path.join(ROOT, 'index.html')];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) scanFiles.push(full);
    }
  };
  walk(path.join(ROOT, 'src'));

  const ignore = new Set([
    'if', 'return', 'event', 'String', 'Number', 'Boolean', 'Math', 'Array', 'Object', 'JSON',
    'parseInt', 'parseFloat', 'setTimeout', 'clearTimeout', 'confirm', 'alert', 'encodeURIComponent',
    'decodeURIComponent', 'closest', 'querySelector', 'getElementById', 'trim', 'toLowerCase',
    'toUpperCase', 'includes', 'find', 'filter', 'map', 'join', 'split', 'replace', 'slice',
    'push', 'pop', 'stopPropagation', 'preventDefault', 'focus', 'blur', 'click', 'ceil', 'floor',
    'round', 'max', 'min', 'isNaN', 'isFinite', 'getAttribute', 'setAttribute', 'add', 'remove',
    'toggle', 'contains', 'toString', 'toLocaleString', 'indexOf', 'some', 'every'
  ]);

  const handlers = new Set();
  const attrRe = /on(?:click|change|input|submit|keydown|keyup)="([^"]+)"/g;
  const callRe = /(^|[^.\w$])([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g;
  for (const file of scanFiles) {
    if (file.endsWith('p2p-sync-panel.js')) continue; // uses addEventListener
    const content = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = attrRe.exec(content)) !== null) {
      let c;
      while ((c = callRe.exec(m[1])) !== null) {
        const fn = c[2];
        if (!ignore.has(fn)) handlers.add(fn);
      }
    }
  }

  const appSrc = fs.readFileSync(path.join(ROOT, 'src/legacy/compendium-app.js'), 'utf8');
  const globalsBlockMatch = appSrc.match(/const __HESAVI_GLOBALS = \{([\s\S]*?)\};/);
  assert.ok(globalsBlockMatch, '__HESAVI_GLOBALS bridge should exist in compendium-app.js');
  const exposed = new Set(Array.from(globalsBlockMatch[1].matchAll(/^\s*([A-Za-z0-9_$]+),/gm), (x) => x[1]));

  const missing = Array.from(handlers).filter((fn) => !exposed.has(fn)).sort();
  assert.deepEqual(missing, [], `Inline handlers missing from __HESAVI_GLOBALS: ${missing.join(', ')}`);
  assert.ok(handlers.size >= 100, `Expected 100+ inline handlers scanned, got ${handlers.size}`);
});

test('5. Production dist/ build outputs, SW precache manifest, and lazy chunk isolation', () => {
  const distDir = path.join(ROOT, 'dist');
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'dist/index.html must exist');
  assert.ok(fs.existsSync(path.join(distDir, 'manifest.json')), 'dist/manifest.json must exist');
  assert.ok(fs.existsSync(path.join(distDir, 'data/base-classes.json')), 'dist/data/base-classes.json must exist');
  assert.ok(fs.existsSync(path.join(distDir, 'data/base-races.json')), 'dist/data/base-races.json must exist');
  assert.ok(fs.existsSync(path.join(distDir, 'data/srd-supplements.json')), 'dist/data/srd-supplements.json must exist');

  const sw = fs.readFileSync(path.join(distDir, 'sw.js'), 'utf8');
  assert.ok(!sw.includes('__CACHE_VERSION__'), 'dist/sw.js must replace __CACHE_VERSION__');
  assert.ok(!sw.includes('/*__PRECACHE_MANIFEST__*/'), 'dist/sw.js must inject precache manifest');
  assert.ok(sw.includes('./data/srd-supplements.json'), 'dist/sw.js must precache SRD supplements JSON');

  const distHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const entryJsMatch = distHtml.match(/src="\.\/(assets\/index-[^"]+\.js)"/);
  const entryCssMatch = distHtml.match(/href="\.\/(assets\/index-[^"]+\.css)"/);
  assert.ok(entryJsMatch && entryCssMatch, 'dist/index.html must reference relative hashed entry JS & CSS');

  const entryJsRaw = fs.readFileSync(path.join(distDir, entryJsMatch[1]), 'utf8');
  const entryCssBuf = fs.readFileSync(path.join(distDir, entryCssMatch[1]));
  const entryJsGz = zlib.gzipSync(Buffer.from(entryJsRaw)).byteLength;
  const entryCssGz = zlib.gzipSync(entryCssBuf).byteLength;

  // Verify heavy Phase 2/3 libraries & embedded SRD data are NOT inside initial entry JS chunk
  assert.ok(!entryJsRaw.includes('y-indexeddb'), 'y-indexeddb must be lazy-loaded, not in entry JS');
  assert.ok(!entryJsRaw.includes('trystero'), 'trystero must be lazy-loaded, not in entry JS');
  assert.ok(!entryJsRaw.includes('jsQR'), 'jsQR must be lazy-loaded, not in entry JS');
  assert.ok(!entryJsRaw.includes('DM Screen') && !entryJsRaw.includes('campaign-model'), 'Campaign Hub must be lazy-loaded, not in entry JS');
  assert.ok(!entryJsRaw.includes('battlemap-model') && !entryJsRaw.includes('Battlemap Library') && !entryJsRaw.includes('Fog Brush'), 'Battlemap VTT must be lazy-loaded, not in entry JS');
  assert.ok(!entryJsRaw.includes('Mindless Rage') && !entryJsRaw.includes('starting when you choose this path at 3rd level') && !entryJsRaw.includes('you can cause each creature in a 10-foot cube originating from you'), 'SRD supplements JSON must not be embedded in entry JS');

  // Verify initial transfer dropped well below the old 401 KB gzipped monolith
  const totalEntryGz = entryJsGz + entryCssGz;
  assert.ok(totalEntryGz < 300 * 1024, `Initial JS+CSS gzip (${totalEntryGz} B) should be well below old 401 KB monolith`);

  const assets = fs.readdirSync(path.join(distDir, 'assets'));
  assert.ok(assets.some((f) => f.startsWith('p2p-sync-panel-')), 'p2p-sync-panel must be split into a lazy chunk');
  assert.ok(assets.some((f) => f.startsWith('campaign-view-')), 'campaign-view must be split into a lazy chunk');
  assert.ok(assets.some((f) => f.startsWith('battlemap-view-')), 'battlemap-view must be split into a lazy chunk');
  assert.ok(assets.some((f) => f.startsWith('compendium.worker-')), 'compendium worker must be emitted');
  assert.ok(assets.some((f) => f.startsWith('jsQR-')), 'jsQR fallback scanner must be split into its own lazy chunk');
});

test('6. Regression: __hesaviMountP2PPanel runs in renderApp settings branch and not openSearchSidePanel', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/legacy/compendium-app.js'), 'utf8');

  const searchStart = appSrc.indexOf('function openSearchSidePanel(');
  const searchEnd = appSrc.indexOf('\nfunction ', searchStart + 10);
  assert.ok(searchStart > 0 && searchEnd > searchStart, 'openSearchSidePanel function must exist');
  const searchFn = appSrc.slice(searchStart, searchEnd);
  assert.ok(!searchFn.includes('__hesaviMountP2PPanel'), 'openSearchSidePanel must NOT call __hesaviMountP2PPanel');

  const renderStart = appSrc.indexOf('function renderApp(');
  const settingsBranch = appSrc.slice(renderStart, renderStart + 1500);
  assert.ok(settingsBranch.includes("state.activeTab === 'settings'"), 'renderApp should check settings activeTab');
  assert.ok(!settingsBranch.includes("state.vaultSubTab === 'settings'"), 'renderApp should not depend on removed vaultSubTab');
  assert.ok(settingsBranch.includes('globalThis.__hesaviMountP2PPanel()'), 'renderApp settings branch must call __hesaviMountP2PPanel()');
});

test('7. Obsolete full-app JSON sync UI is removed and p2p-sync-panel stays out of entry bundle', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/legacy/compendium-app.js'), 'utf8');
  assert.ok(!appSrc.includes('Offline JSON Backup &amp; File Transfer'), 'Old JSON backup section should be removed');
  assert.ok(!appSrc.includes('settings_sync_manual_json'), 'settings_sync_manual_json should be removed');
  assert.ok(!appSrc.includes('sync-json-textarea'), 'sync-json-textarea should be removed');
  assert.ok(appSrc.includes('function onLocalDataChanged('), 'Local data-change pub/sub should exist');

  const distDir = path.join(ROOT, 'dist');
  const distHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const entryJsMatch = distHtml.match(/src="\.\/(assets\/index-[^"]+\.js)"/);
  assert.ok(entryJsMatch, 'Entry JS chunk must exist');
  const entryJsRaw = fs.readFileSync(path.join(distDir, entryJsMatch[1]), 'utf8');
  assert.ok(!entryJsRaw.includes('Device-to-Device Sync (No Account Needed)'), 'p2p-sync-panel must stay lazy-loaded');
  assert.ok(!entryJsRaw.includes('Offline Local Wi-Fi / QR Handshake'), 'p2p-sync-panel UI must not bloat entry JS');
});
