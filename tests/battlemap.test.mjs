import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import { openCampaignDocs } from '../src/sync/crdt-store.js';
import { connectP2PRoom } from '../src/sync/p2p-transport.js';
import { putBlob, getBlob, sha256Bytes } from '../src/sync/blob-cache.js';
import {
  buildEncounterEntriesFromMapTokens,
  clearBattlemapDrawings,
  computeBatchSpawnPositions,
  computeGridDistanceFeet,
  computeGroupMoveTargets,
  computeRulerGeometry,
  computeTokenAuraGeometry,
  deleteBattlemap,
  deleteBattlemapDrawing,
  deleteBattlemapToken,
  deleteBattlemapTokensByInitId,
  inferMonsterGridSize,
  filterTokensForView,
  findLinkedTokenIdsByInitId,
  getActiveBattlemapId,
  getBattlemaps,
  getDrawingHandlePoint,
  getDrawingsForMap,
  getFogRevealedSet,
  getMapGridDimensions,
  getMonsterImage,
  getTokenImageHashes,
  setMonsterImage,
  getTokensForMap,
  getUnplacedEncounterCombatants,
  hideBattlemapToken,
  hitTestBattlemapDrawing,
  moveBattlemapDrawing,
  moveBattlemapToken,
  moveBattlemapTokensBatch,
  paintFogCells,
  relinkBattlemapTokensInitId,
  resolveTokenInitId,
  revealBattlemapToken,
  setActiveBattlemapId,
  setAllFog,
  snapToGrid,
  syncBattlemapTokenVitals,
  upsertBattlemap,
  upsertBattlemapDrawing,
  upsertBattlemapToken
} from '../src/features/battlemap/battlemap-model.js';
import {
  formatBytes,
  getBattlemapStorageSummary,
  isAnimatedWebpBytes,
  isVideoMapMime,
  MAX_ANIMATED_MAP_BYTES,
  WARN_ANIMATED_MAP_BYTES
} from '../src/features/battlemap/battlemap-assets.js';
import { exportCampaignSnapshotData, importCampaignSnapshotData } from '../src/features/campaign/campaign-model.js';

function createMockP2PNetwork() {
  const peers = new Map();
  const makeTransportFactory = (peerId) => () => {
    const entry = { actions: new Map(), joinHandlers: [], leaveHandlers: [], errHandlers: [] };
    peers.set(peerId, entry);
    return {
      makeAction(ns) {
        if (!entry.actions.has(ns)) entry.actions.set(ns, { handlers: [] });
        const slot = entry.actions.get(ns);
        return {
          send: async (data, opts = {}) => {
            const targets = opts && opts.target
              ? (Array.isArray(opts.target) ? opts.target : [opts.target])
              : Array.from(peers.keys()).filter((id) => id !== peerId);
            for (const tid of targets) {
              const dest = peers.get(tid);
              const destSlot = dest && dest.actions.get(ns);
              if (destSlot) {
                for (const h of destSlot.handlers) {
                  await h(data, { peerId, userId: peerId, metadata: opts && opts.metadata });
                }
              }
            }
          },
          onMessage: (fn) => {
            slot.handlers.push(fn);
            return () => { slot.handlers = slot.handlers.filter((x) => x !== fn); };
          }
        };
      },
      onPeerJoin: (fn) => { entry.joinHandlers.push(fn); return () => {}; },
      onPeerLeave: (fn) => { entry.leaveHandlers.push(fn); return () => {}; },
      onError: (fn) => { entry.errHandlers.push(fn); return () => {}; },
      leave: async () => { peers.delete(peerId); }
    };
  };
  const connectAll = () => {
    const ids = Array.from(peers.keys());
    for (const a of ids) {
      for (const b of ids) {
        if (a !== b) peers.get(a).joinHandlers.forEach((fn) => fn({ peerId: b, userId: b }));
      }
    }
  };
  return { makeTransportFactory, connectAll };
}

test('1. Battlemap CRUD, grid math, snapToGrid, and 5e distance calculation', () => {
  const { sharedDoc, dmOnlyDoc } = openCampaignDocs('bm-grid', { isDM: true, persist: false });

  const m1 = upsertBattlemap(sharedDoc, { id: 'map_1', name: 'Goblin Cave', width: 1400, height: 1050, gridSize: 70 });
  assert.equal(getActiveBattlemapId(sharedDoc), 'map_1');
  assert.deepEqual(getMapGridDimensions(m1), { cols: 20, rows: 15 });

  const snapped = snapToGrid(110, 120, m1, 1, true);
  assert.deepEqual(snapped, { x: 105, y: 105 });
  const largeSnap = snapToGrid(145, 145, m1, 2, true);
  assert.deepEqual(largeSnap, { x: 140, y: 140 });
  assert.deepEqual(snapToGrid(110, 120, m1, 1, false), { x: 110, y: 120 });

  // 5e Chebyshev distance: dx=3, dy=4 => 4 squares = 20 ft; Euclidean = 25 ft
  assert.deepEqual(computeGridDistanceFeet(0, 0, 3, 4, 5), { squares: 4, feet: 20, euclideanFeet: 25 });
  assert.deepEqual(computeGridDistanceFeet(1, 2, 4, 2, 10), { squares: 3, feet: 30, euclideanFeet: 30 });

  upsertBattlemap(sharedDoc, { id: 'map_2', name: 'Tavern', blobHash: 'a'.repeat(64) });
  setActiveBattlemapId(sharedDoc, 'map_2');
  const res = deleteBattlemap(sharedDoc, dmOnlyDoc, 'map_2');
  assert.equal(res.deletedMap.id, 'map_2');
  assert.equal(res.stillReferencedHash, false);
  assert.equal(getActiveBattlemapId(sharedDoc), 'map_1');
  assert.equal(getBattlemaps(sharedDoc).length, 1);
});

test('2. Dual-doc DM-only hidden token isolation emits 0 bytes on sharedDoc', () => {
  const { sharedDoc, dmOnlyDoc } = openCampaignDocs('bm-sec', { isDM: true, persist: false });
  const map = upsertBattlemap(sharedDoc, { id: 'map_sec', name: 'Ambush Pass' });

  let sharedEmits = 0;
  sharedDoc.on('update', () => { sharedEmits++; });

  const hidden = upsertBattlemapToken(sharedDoc, dmOnlyDoc, {
    id: 'tok_ambush', mapId: map.id, name: 'Assassin', x: 200, y: 300, type: 'npc', hp: 78, maxHp: 78
  }, { hidden: true });
  assert.equal(hidden.isHidden, true);
  moveBattlemapToken(sharedDoc, dmOnlyDoc, 'tok_ambush', 350, 420);
  assert.equal(sharedEmits, 0, 'Hidden token creation & moves must emit ZERO updates on sharedDoc');

  assert.equal(getTokensForMap(sharedDoc, dmOnlyDoc, map.id, false).length, 0, 'Players must not see hidden tokens');
  assert.equal(getTokensForMap(sharedDoc, dmOnlyDoc, map.id, true).length, 1, 'DM must see hidden tokens');

  // Reveal pushes to sharedDoc
  revealBattlemapToken(dmOnlyDoc, sharedDoc, 'tok_ambush');
  assert.ok(sharedEmits > 0, 'Revealing token must emit to sharedDoc');
  const playerVisible = getTokensForMap(sharedDoc, dmOnlyDoc, map.id, false);
  assert.equal(playerVisible.length, 1);
  assert.equal(playerVisible[0].isHidden, false);
  assert.equal(playerVisible[0].x, 350);

  // Hide removes from sharedDoc back to dmOnlyDoc
  hideBattlemapToken(dmOnlyDoc, sharedDoc, 'tok_ambush');
  assert.equal(getTokensForMap(sharedDoc, dmOnlyDoc, map.id, false).length, 0);
  assert.equal(getTokensForMap(sharedDoc, dmOnlyDoc, map.id, true).length, 1);

  deleteBattlemapToken(sharedDoc, dmOnlyDoc, 'tok_ambush');
  assert.equal(getTokensForMap(sharedDoc, dmOnlyDoc, map.id, true).length, 0);
});

test('3. Two-peer P2P Battlemap sync: maps, token moves, Fog of War, blob transfer, and ephemeral pings', async () => {
  const net = createMockP2PNetwork();
  const dmDocs = openCampaignDocs('bm-p2p', { isDM: true, persist: false });
  const plDocs = openCampaignDocs('bm-p2p', { isDM: false, persist: false });

  const pingsReceived = [];
  const blobsReceived = [];
  const dmRoom = connectP2PRoom({
    roomId: 'camp-bm-p2p', secret: 'bm-p2p', doc: dmDocs.sharedDoc,
    transportFactory: net.makeTransportFactory('dm')
  });
  const plRoom = connectP2PRoom({
    roomId: 'camp-bm-p2p', secret: 'bm-p2p', doc: plDocs.sharedDoc,
    transportFactory: net.makeTransportFactory('pl'),
    onEphemeral: (msg) => pingsReceived.push(msg),
    onBlob: (info) => blobsReceived.push(info)
  });
  net.connectAll();
  await new Promise((r) => setTimeout(r, 25));

  const mapBytes = new TextEncoder().encode('fake-webp-map-bytes-123456');
  const mapHash = await putBlob(mapBytes, 'image/webp');
  const map = upsertBattlemap(dmDocs.sharedDoc, { id: 'm_p2p', name: 'Cragmaw', blobHash: mapHash, mime: 'image/webp', blobSize: mapBytes.byteLength, fogEnabled: true });
  paintFogCells(dmDocs.sharedDoc, map.id, ['0,0', '1,0', '1,1'], 'reveal');
  const tok = upsertBattlemapToken(dmDocs.sharedDoc, dmDocs.dmOnlyDoc, { id: 't_pc', mapId: map.id, name: 'Lyra', x: 105, y: 105, type: 'pc' });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(getBattlemaps(plDocs.sharedDoc).length, 1);
  assert.deepEqual(Array.from(getFogRevealedSet(plDocs.sharedDoc, map.id)).sort(), ['0,0', '1,0', '1,1']);
  assert.equal(getTokensForMap(plDocs.sharedDoc, null, map.id, false)[0].name, 'Lyra');

  // Move token & paint hide fog cell
  moveBattlemapToken(dmDocs.sharedDoc, dmDocs.dmOnlyDoc, tok.id, 245, 175);
  paintFogCells(dmDocs.sharedDoc, map.id, ['1,1'], 'hide');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(getTokensForMap(plDocs.sharedDoc, null, map.id, false)[0].x, 245);
  assert.equal(getFogRevealedSet(plDocs.sharedDoc, map.id).has('1,1'), false);

  // Set all fog reveal/cover
  setAllFog(dmDocs.sharedDoc, map.id, 3, 2, true);
  assert.equal(getFogRevealedSet(dmDocs.sharedDoc, map.id).size, 6);
  setAllFog(dmDocs.sharedDoc, map.id, 3, 2, false);
  assert.equal(getFogRevealedSet(dmDocs.sharedDoc, map.id).size, 0);

  // Player requests blob by hash & receives verified bytes
  await plRoom.requestBlob(mapHash);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(blobsReceived.length, 1);
  assert.equal(blobsReceived[0].hash, await sha256Bytes(mapBytes));
  assert.equal(new TextDecoder().decode((await getBlob(mapHash)).data), 'fake-webp-map-bytes-123456');

  // Ephemeral ping
  await dmRoom.sendEphemeral({ kind: 'vtt-ping', mapId: map.id, x: 300, y: 200, actor: 'DM' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pingsReceived.length, 1);
  assert.equal(pingsReceived[0].x, 300);

  await dmRoom.destroy();
  await plRoom.destroy();
  await dmDocs.destroy();
  await plDocs.destroy();
});

test('4. Live vitals sync, storage summary formatting, and snapshot export excludes hidden tokens', async () => {
  const tok = { id: 't1', charId: 'pc_1', initId: 'init_1', hp: 10, maxHp: 20, avatarDataUrl: '' };
  const hydrated = syncBattlemapTokenVitals(
    tok,
    new Map([['pc_1', { hp: 33, maxHp: 40, ac: 17, avatarDataUrl: 'data:image/webp;base64,ABC', conditions: ['Blessed'] }]]),
    new Map([['init_1', { hp: 5, maxHp: 20, ac: 12, controllerCharId: 'pc_ctrl' }]])
  );
  assert.equal(hydrated.hp, 33);
  assert.equal(hydrated.maxHp, 40);
  assert.equal(hydrated.ac, 17);
  assert.equal(hydrated.avatarDataUrl, 'data:image/webp;base64,ABC');
  assert.equal(hydrated.controllerCharId, 'pc_ctrl');
  assert.deepEqual(hydrated.conditions, ['Blessed']);

  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(1024 * 1024 * 1.5), '1.50 MB');
  const sum = await getBattlemapStorageSummary([]);
  assert.equal(typeof sum.vttBytes, 'number');
  assert.equal(typeof sum.vttCount, 'number');

  // Snapshot export includes shared battlemap data and omits dmOnlyDoc hidden tokens
  const dm = openCampaignDocs('bm-snap', { isDM: true, persist: false });
  const m = upsertBattlemap(dm.sharedDoc, { id: 'm_snap', name: 'Keep' });
  upsertBattlemapToken(dm.sharedDoc, dm.dmOnlyDoc, { id: 'pub_tok', mapId: m.id, name: 'Scout', x: 50, y: 50, controllerCharId: 'pc_1' });
  upsertBattlemapToken(dm.sharedDoc, dm.dmOnlyDoc, { id: 'sec_tok', mapId: m.id, name: 'Secret Mimic', x: 90, y: 90 }, { hidden: true });
  paintFogCells(dm.sharedDoc, m.id, ['0,0'], 'reveal');

  const snap = exportCampaignSnapshotData(dm.sharedDoc);
  assert.equal(snap.battlemap.maps.length, 1);
  assert.equal(snap.battlemap.tokens.length, 1);
  assert.equal(snap.battlemap.tokens[0].name, 'Scout');
  assert.equal(snap.battlemap.tokens[0].controllerCharId, 'pc_1');
  assert.ok(!JSON.stringify(snap).includes('Secret Mimic'));

  const target = new Y.Doc();
  importCampaignSnapshotData(target, snap);
  assert.equal(getBattlemaps(target)[0].name, 'Keep');
  assert.equal(getTokensForMap(target, null, m.id, false).length, 1);
  assert.equal(getFogRevealedSet(target, m.id).has('0,0'), true);
  await dm.destroy();
});

test('5. filterTokensForView hides DM-hidden and fogged tokens in Player POV mode', () => {
  const map = { id: 'm_pov', width: 700, height: 700, gridSize: 70, gridOffsetX: 0, gridOffsetY: 0, fogEnabled: true };
  const revealed = new Set(['0,0', '1,0']);
  const tokens = [
    { id: 'pc_lit', name: 'Hero', x: 35, y: 35, isHidden: false },         // cell 0,0 (revealed)
    { id: 'npc_fog', name: 'Fogged Orc', x: 245, y: 245, isHidden: false }, // cell 3,3 (fogged)
    { id: 'npc_hid', name: 'Hidden Rogue', x: 105, y: 35, isHidden: true }  // cell 1,0 (revealed but DM-hidden)
  ];

  // DM view sees all 3
  assert.equal(filterTokensForView(tokens, map, revealed, true).length, 3);

  // Player view / DM Player POV sees only Hero
  const povTokens = filterTokensForView(tokens, map, revealed, false);
  assert.deepEqual(povTokens.map((t) => t.id), ['pc_lit']);

  // With Fog disabled, Player POV sees unhidden tokens only (still never DM-hidden)
  const noFogTokens = filterTokensForView(tokens, Object.assign({}, map, { fogEnabled: false }), revealed, false);
  assert.deepEqual(noFogTokens.map((t) => t.id), ['pc_lit', 'npc_fog']);
});

test('6. VTT .hidden cascade fix, BG3 Initiative banner, Encounter split, mobile dropdown, editable tokens, and left dock', () => {
  const root = process.cwd();
  const css = fs.readFileSync(path.join(root, 'src/styles/app.css'), 'utf8');
  const viewSrc = fs.readFileSync(path.join(root, 'src/features/battlemap/battlemap-view.js'), 'utf8');
  const campSrc = fs.readFileSync(path.join(root, 'src/features/campaign/campaign-view.js'), 'utf8');

  const povBannerIdx = css.indexOf('.hesavi-vtt-pov-banner {');
  const hiddenRuleIdx = css.indexOf('.hesavi-vtt-init-banner.hidden');
  assert.ok(povBannerIdx > 0, '.hesavi-vtt-pov-banner rule must exist');
  assert.ok(hiddenRuleIdx > povBannerIdx, 'VTT .hidden override must appear after .hesavi-vtt-pov-banner');

  const hiddenRuleBlock = css.slice(hiddenRuleIdx, css.indexOf('}', hiddenRuleIdx) + 1);
  assert.ok(hiddenRuleBlock.includes('.hesavi-vtt-pov-banner.hidden'), 'POV banner .hidden override must be present');
  assert.ok(hiddenRuleBlock.includes('.hesavi-vtt-overlay-badge.hidden'), 'Overlay badge .hidden override must be present');
  assert.ok(hiddenRuleBlock.includes('.hesavi-vtt-init-toggle-pill.hidden'), 'Init toggle pill .hidden override must be present');
  assert.ok(hiddenRuleBlock.includes('.hesavi-vtt-token-popover.hidden'), 'Token popover .hidden override must be present');
  assert.ok(/display\s*:\s*none/.test(hiddenRuleBlock), 'VTT .hidden override must set display: none');

  assert.ok(css.includes('.hesavi-vtt-init-banner'), 'BG3 Initiative banner CSS must exist');
  assert.ok(css.includes('.hesavi-vtt-init-toggle-pill'), 'Init toggle pill CSS must exist');
  assert.ok(css.includes('.hesavi-vtt-token-popover'), 'Floating token inspector popover CSS must exist');
  assert.ok(!css.includes('.hesavi-vtt-mobile-dropdown'), 'Obsolete mobile Tools dropdown CSS must be removed');
  assert.ok(css.includes('.hesavi-vtt-badge-tr'), 'Top-right zoom badge CSS must exist');
  assert.ok(css.includes('.hesavi-camp-subtabs'), 'Campaign sub-tabs CSS must exist');
  assert.ok(css.includes('bottom: 1rem;') && css.includes('left: 0.75rem;') && !css.includes('top: 0.8rem;'), 'Global floating dock must stay bottom-left on all viewports');
  assert.ok(!css.includes('.hesavi-vtt-mobile-tabs'), 'Legacy mobile 2-way switcher CSS must be removed');
  assert.ok(!css.includes('is-mobile-panel-open'), 'Canvas-hiding panel-open rules must be removed');
  assert.ok(css.includes('.hesavi-roster-mosaic'), 'Campaign roster mosaic CSS must exist');
  assert.ok(css.includes('.hesavi-overview-panels'), 'Overview 3-column panels CSS must exist');
  assert.ok(css.includes('.hesavi-camp-bar'), 'Compact Campaign bar CSS must exist');
  assert.ok(css.includes('.hesavi-overview-tabs'), 'Mobile overview tabs CSS must exist');
  assert.ok(!css.includes('body.in-campaign-hub #app-main'), 'Campaign Hub must use standard #app-main container width');
  assert.ok(!css.includes('1920px'), 'One-off 1920px Campaign Hub override must be removed');

  const wrapIdx = viewSrc.indexOf('id="vtt-canvas-wrap"');
  const bannerIdx = viewSrc.indexOf('id="vtt-init-banner"');
  const pillIdx = viewSrc.indexOf('id="vtt-init-toggle-pill"');
  const tokBarIdx = viewSrc.indexOf('id="vtt-token-bar"');
  assert.ok(wrapIdx > 0 && bannerIdx > wrapIdx && pillIdx > bannerIdx && tokBarIdx > pillIdx, '#vtt-init-banner, #vtt-init-toggle-pill, and #vtt-token-bar must live inside #vtt-canvas-wrap');
  assert.ok(viewSrc.includes('id="vtt-btn-encounter"'), 'Encounter Designer header button must exist');
  assert.ok(!viewSrc.includes('id="vtt-btn-snap"'), 'Snap toggle button must be removed (snap always enabled by default)');
  assert.ok(!viewSrc.includes('id="vtt-btn-mobile-menu"'), 'Mobile Tools wrapper dropdown must be removed');
  assert.ok(!viewSrc.includes('id="vtt-map-select"'), 'Map/asset filename picker must be removed from VTT header');
  assert.ok(viewSrc.includes('id="vtt-tok-hp-input"'), 'Direct numeric token HP input must exist');
  assert.ok(viewSrc.includes('id="vtt-tok-name-input"'), 'Direct token name input must exist');
  assert.ok(viewSrc.includes('id="vtt-tok-controller"'), 'DM controller grant dropdown must exist');
  assert.ok(viewSrc.includes('canViewStat'), 'Monster statblock access must be gated by canViewStat');
  assert.ok(!viewSrc.includes('id="vtt-init-form"'), 'Custom encounter form row must be removed');
  assert.ok(!viewSrc.includes('id="vtt-init-fab"'), 'Legacy #vtt-init-fab must be removed');
  assert.ok(!viewSrc.includes('vtt-mobile-tabs'), 'Legacy #vtt-mobile-tabs must be removed');
  assert.ok(!viewSrc.includes('data-vtt-tok-hp-delta'), 'Quick -5/-1/+1/+5 token HP delta buttons must be removed');
  assert.ok(viewSrc.includes('id="vtt-btn-dm-mobile"'), 'Mobile DM Tools button should exist');
  assert.ok(!viewSrc.includes('vtt-dice-panel'), 'Redundant #vtt-dice-panel must be removed');
  assert.ok(!viewSrc.includes('vtt-mobile-tab-dice'), 'Redundant #vtt-mobile-tab-dice must be removed');
  assert.ok(css.includes('--tok-h: 2.25rem;') && css.includes('--tok-font: 1rem;'), 'Option B token popover CSS variables must be defined');
  const tokBarFnStart = viewSrc.indexOf('function renderTokenActionBar');
  const tokBarFnEnd = viewSrc.indexOf('const applyConditions =', tokBarFnStart);
  const tokBarMarkup = viewSrc.slice(tokBarFnStart, tokBarFnEnd);
  assert.ok(tokBarMarkup.includes('inputmode="numeric"'), 'HP inputs must use inputmode="numeric"');
  assert.ok(tokBarMarkup.includes('hesavi-vtt-tok-input') && tokBarMarkup.includes('hesavi-vtt-tok-btn') && tokBarMarkup.includes('hesavi-vtt-tok-select-grid'), 'Token popover must use standardized Option B classes');
  assert.ok(!tokBarMarkup.includes('max-width:5.5rem'), 'Controller select must not have inline max-width:5.5rem');
  assert.ok(css.includes('@media (max-width: 767px), (orientation: landscape) and (max-height: 560px)'), 'DM Tools collapse rule must cover mobile portrait and mobile landscape');
  assert.ok(css.includes('.hesavi-vtt-dm-grid') && viewSrc.includes('class="hesavi-vtt-dm-grid"'), 'DM Battlemap Tools drawer must use responsive .hesavi-vtt-dm-grid');
  const sharedMqStart = css.indexOf('@media (max-width: 767px), (orientation: landscape) and (max-height: 560px)');
  const sharedMqBlock = css.slice(sharedMqStart, css.indexOf('    @media (orientation: landscape) and (max-height: 560px)', sharedMqStart));
  assert.ok(sharedMqBlock.includes('.hesavi-vtt-dm-rail') && sharedMqBlock.includes('.hesavi-vtt-mobile-only') && !sharedMqBlock.includes('.hesavi-init-card'), 'Shared portrait/landscape rule must collapse DM rail without collapsing init banner cards');
  const lsStart = css.indexOf('    @media (orientation: landscape) and (max-height: 560px)', sharedMqStart);
  const lsBlock = css.slice(lsStart, css.indexOf('    @media (max-width: 767px) {', lsStart));
  assert.ok(lsBlock.includes('.hesavi-vtt-fullscreen') && lsBlock.includes('repeat(4, minmax(0, 1fr))'), 'Landscape rule must tighten fullscreen padding and use 4-col DM grid');
  assert.ok(!/text-\[(?:9|10)px\]/.test(tokBarMarkup), 'Token popover must not use text-[9px] or text-[10px]');

  assert.ok(!/\btop-2\b/.test(viewSrc), 'battlemap-view.js must not use uncompiled top-2');
  assert.ok(!/\bbottom-2\b/.test(viewSrc), 'battlemap-view.js must not use uncompiled bottom-2');
  assert.ok(!/(?<![\w.-])(?:w-2\.5|h-2\.5|h-3)(?![\w.-])/.test(viewSrc), 'battlemap-view.js must not use uncompiled w-2.5, h-2.5, or h-3');
  assert.ok(!viewSrc.includes('bg-[#0e0e11]'), 'battlemap-view.js must not use uncompiled bg-[#0e0e11]');
  assert.ok(!campSrc.includes('bg-[#0e0e11]'), 'campaign-view.js must not use uncompiled bg-[#0e0e11]');
  assert.ok(!/\bon(?:click|change|input|submit|keydown|keyup)=/.test(viewSrc), 'battlemap-view.js must have zero inline event handlers');
  assert.ok(!/\bon(?:click|change|input|submit|keydown|keyup)=/.test(campSrc), 'campaign-view.js must have zero inline event handlers');
});

test('7. Token initId relink/resolve, 5ft-snapped multi-shape Ruler geometry, and click-vs-drag wiring', () => {
  const dm = openCampaignDocs('bm-sync-ruler', { isDM: true, persist: false });
  const m = upsertBattlemap(dm.sharedDoc, { id: 'm_r', name: 'Arena', width: 1400, height: 1050, gridSize: 70, feetPerSquare: 5 });
  upsertBattlemapToken(dm.sharedDoc, dm.dmOnlyDoc, { id: 't_hid', mapId: m.id, name: 'Zombie', initId: 'hid_z1', x: 35, y: 35 }, { hidden: true });
  assert.equal(relinkBattlemapTokensInitId(dm.sharedDoc, dm.dmOnlyDoc, 'hid_z1', 'npc_hid_z1'), 1);
  assert.equal(getTokensForMap(dm.sharedDoc, dm.dmOnlyDoc, m.id, true)[0].initId, 'npc_hid_z1');

  assert.equal(resolveTokenInitId({ initId: 'hid_z1' }, [{ id: 'npc_hid_z1', name: 'Zombie' }]), 'npc_hid_z1');
  assert.equal(resolveTokenInitId({ charId: 'pc_1' }, [{ id: 'pc_pc_1', charId: 'pc_1' }]), 'pc_pc_1');
  assert.equal(resolveTokenInitId({ initId: 'missing' }, [{ id: 'npc_other' }]), '');

  // All 4 ruler shapes snap strictly to 5ft integer grid squares
  const line = computeRulerGeometry({ shape: 'line', x1: 10, y1: 10, x2: 240, y2: 295 }, m);
  assert.equal(line.squares, 4);
  assert.equal(line.feet, 20);
  assert.equal(line.label, '20 ft (4 sq)');

  const circle = computeRulerGeometry({ shape: 'circle', x1: 35, y1: 35, x2: 175, y2: 35 }, m);
  assert.equal(circle.radiusSquares, 2);
  assert.equal(circle.feet, 10);
  assert.equal(circle.label, '10 ft radius');
  assert.ok(circle.cells.length > 0);

  const cone = computeRulerGeometry({ shape: 'cone', x1: 35, y1: 35, x2: 245, y2: 35 }, m);
  assert.equal(cone.lengthSquares, 3);
  assert.equal(cone.feet, 15);
  assert.equal(cone.label, '15 ft cone');
  assert.ok(cone.cells.length > 0);

  const cube = computeRulerGeometry({ shape: 'square', x1: 35, y1: 35, x2: 175, y2: 105 }, m);
  assert.equal(cube.sideSquares, 3);
  assert.equal(cube.feet, 15);
  assert.equal(cube.label, '15\u00d715 ft cube');
  assert.equal(cube.cells.length, 9);

  const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/battlemap/battlemap-view.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/app.css'), 'utf8');
  assert.ok(viewSrc.includes('renameInitiativeEntry('), 'Token rename must use renameInitiativeEntry');
  assert.ok(viewSrc.includes('id="vtt-btn-ruler"') && viewSrc.includes('id="vtt-ruler-dropdown"'), 'Desktop Ruler tool must use anchored dropdown');
  assert.ok(cssSrc.includes('.hesavi-vtt-ruler-dropdown'), 'Ruler dropdown CSS must exist');
  assert.ok(viewSrc.includes('hesavi-vtt-dm-rail') && viewSrc.includes('hesavi-vtt-dm-tag'), 'Desktop/tablet toolbar must visually separate DM tools');
  assert.ok(cssSrc.includes('.hesavi-vtt-dm-rail') && cssSrc.includes('.hesavi-vtt-dm-tag'), 'DM rail CSS must exist');
  ['vtt-m-encounter', 'vtt-m-assets', 'vtt-m-tokens', 'vtt-m-grid', 'vtt-m-fit', 'vtt-m-snap', 'vtt-m-pov'].forEach((id) => {
    assert.ok(!viewSrc.includes(id), `Mobile dropdown must not include DM tool ${id}`);
  });
  assert.ok(viewSrc.includes('data-vtt-ruler-shape'), 'Toolbar/dropdown must expose ruler shapes');
  assert.ok(viewSrc.includes('dragTokenMoved') && viewSrc.includes('pendingTokenClickId'), 'Token popover must open only on single click without drag');
  assert.ok(viewSrc.includes('wasSelectedTokenId'), 'Token popover must toggle closed on repeat single-click');
  assert.ok(!viewSrc.includes('data-vtt-tool="move"'), 'Move button must be removed (implicit default)');
  assert.ok(viewSrc.includes("kind: 'vtt-ruler'") && viewSrc.includes('remoteRulers'), 'Live ruler must broadcast ephemerally');
  assert.ok(viewSrc.includes('id="vtt-btn-draw"') && viewSrc.includes('id="vtt-draw-dropdown"'), 'DM Draw AoE tool must exist');
  assert.ok(viewSrc.indexOf('hesavi-vtt-dm-rail') < viewSrc.indexOf('aria-label="Player tools"'), 'DM rail must precede right-aligned Player tools');

  // Persistent AoE drawings CRUD, snapshot round-trip, and deleteBattlemap cleanup
  const d1 = upsertBattlemapDrawing(dm.sharedDoc, { id: 'drv_1', mapId: m.id, shape: 'circle', x1: 70, y1: 70, x2: 210, y2: 70, color: '#ef4444', opacity: 0.4 });
  assert.equal(d1.opacity, 0.4);
  upsertBattlemapDrawing(dm.sharedDoc, { id: 'drv_2', mapId: m.id, shape: 'cone', x1: 0, y1: 0, x2: 140, y2: 0, opacity: 2 });
  assert.equal(getDrawingsForMap(dm.sharedDoc, m.id).length, 2);
  assert.equal(getDrawingsForMap(dm.sharedDoc, m.id)[1].opacity, 0.85, 'Drawing opacity must clamp to 0.85');
  deleteBattlemapDrawing(dm.sharedDoc, 'drv_2');
  assert.equal(getDrawingsForMap(dm.sharedDoc, m.id).length, 1);
  const snap = exportCampaignSnapshotData(dm.sharedDoc);
  assert.equal(snap.battlemap.drawings.length, 1);
  const target = new Y.Doc();
  importCampaignSnapshotData(target, snap);
  assert.equal(getDrawingsForMap(target, m.id).length, 1);
  assert.equal(clearBattlemapDrawings(dm.sharedDoc, m.id), 1);
  assert.equal(getDrawingsForMap(dm.sharedDoc, m.id).length, 0);
  upsertBattlemapDrawing(dm.sharedDoc, { id: 'drv_3', mapId: m.id, shape: 'square', x1: 0, y1: 0, x2: 70, y2: 70 });
  deleteBattlemap(dm.sharedDoc, dm.dmOnlyDoc, m.id);
  assert.equal(getDrawingsForMap(dm.sharedDoc, m.id).length, 0, 'Deleting a map must remove its drawings');

  // Condition hydration priority: roster -> initiative -> token
  assert.deepEqual(
    syncBattlemapTokenVitals({ id: 't1', initId: 'npc_1', conditions: ['Prone'] }, new Map(), new Map([['npc_1', { conditions: ['Stunned'] }]])).conditions,
    ['Stunned']
  );
  assert.deepEqual(
    syncBattlemapTokenVitals({ id: 't2', conditions: ['Poisoned'] }, new Map(), new Map()).conditions,
    ['Poisoned']
  );
});



test('Token images: imageHash validated, monster art library is case-insensitive, removable, and kept by blob cleanup', () => {
  const shared = new Y.Doc();
  const dmOnly = new Y.Doc();
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);

  const bad = upsertBattlemapToken(shared, dmOnly, { name: 'Bad', imageHash: 'javascript:alert(1)' });
  assert.equal(bad.imageHash, '');
  const good = upsertBattlemapToken(shared, dmOnly, { name: 'Goblin', monsterName: 'Goblin', imageHash: h1 });
  assert.equal(good.imageHash, h1);
  const hid = upsertBattlemapToken(shared, dmOnly, { name: 'Ogre', imageHash: h2 }, { hidden: true });
  assert.equal(hid.imageHash, h2);

  setMonsterImage(dmOnly, ' Goblin ', h1);
  assert.equal(getMonsterImage(dmOnly, 'goblin'), h1);
  assert.equal(getMonsterImage(dmOnly, 'Orc'), '');
  assert.deepEqual([...getTokenImageHashes(shared, dmOnly)].sort(), [h1, h2]);

  setMonsterImage(dmOnly, 'GOBLIN', '');
  assert.equal(getMonsterImage(dmOnly, 'Goblin'), '');
  assert.equal(upsertBattlemapToken(shared, dmOnly, { id: good.id, imageHash: '' }).imageHash, '');
});

test('8. Encounter from map tokens, monster grid sizing, DM toolbar order, Fog dropdown, and compact popover', () => {
  assert.equal(inferMonsterGridSize('Medium'), 1);
  assert.equal(inferMonsterGridSize('Large'), 2);
  assert.equal(inferMonsterGridSize('Huge'), 3);
  assert.equal(inferMonsterGridSize('Gargantuan'), 4);

  const tokens = [
    { id: 't_pc', type: 'pc', charId: 'c1', name: 'Lyra', hp: 30, maxHp: 35, isHidden: false },
    { id: 't_pc_dup', type: 'pc', charId: 'c_dup', name: 'AlreadyIn', hp: 10, maxHp: 10, isHidden: false },
    { id: 't_gob', type: 'npc', name: 'Goblin 1', monsterName: 'Goblin', isHidden: false },
    { id: 't_hid', type: 'npc', name: 'Assassin', monsterName: 'Assassin', hp: 78, maxHp: 78, isHidden: true },
    { id: 't_prop', type: 'prop', name: 'Campfire', isHidden: false }
  ];
  const res = buildEncounterEntriesFromMapTokens(tokens, {
    existingEntries: [{ id: 'pc_c_dup', charId: 'c_dup', name: 'AlreadyIn' }],
    existingHidden: [],
    roster: [{ id: 'c1', name: 'Lyra', ac: 16, hp: 30, maxHp: 35 }],
    bestiary: [{ name: 'Goblin', key: 'goblin', cr: '1/4', ac: '15', hp: '7', dex: 14 }],
    stageHidden: false
  });
  assert.equal(res.publicEntries.length, 2, 'PC and visible NPC should import publicly');
  assert.equal(res.publicEntries[0].id, 'pc_c1');
  assert.equal(res.publicEntries[1].monsterName, 'Goblin');
  assert.equal(res.publicEntries[1].hp, 7);
  assert.equal(res.publicEntries[1].initMod, 2);
  assert.equal(res.hiddenEntries.length, 1, 'Hidden NPC token must stay in hiddenEntries');
  assert.equal(res.hiddenEntries[0].name, 'Assassin');
  assert.equal(res.tokenLinks.length, 3, 'All imported tokens must return initId link mappings');

  const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/battlemap/battlemap-view.js'), 'utf8');
  const dmRailStart = viewSrc.indexOf('aria-label="DM tools"');
  const dmRailEnd = viewSrc.indexOf('aria-label="Player tools"');
  const dmRail = viewSrc.slice(dmRailStart, dmRailEnd);
  const orderIds = ['vtt-btn-assets', 'vtt-btn-fit', 'vtt-btn-fog-mode', 'vtt-btn-encounter', 'vtt-btn-tokens', 'vtt-btn-init-menu', 'vtt-btn-draw', 'vtt-btn-pov'];
  const indices = orderIds.map((id) => dmRail.indexOf(`id="${id}"`));
  indices.forEach((idx, i) => assert.ok(idx > 0, `DM rail must contain #${orderIds[i]}`));
  for (let i = 1; i < indices.length; i++) {
    assert.ok(indices[i] > indices[i - 1], `#${orderIds[i]} must appear after #${orderIds[i - 1]} in DM rail`);
  }
  assert.ok(dmRail.includes('Map Library &middot;'), '#vtt-btn-assets must be labeled Map Library');
  assert.ok(!viewSrc.includes('id="vtt-btn-grid"'), 'Standalone Grid button must be removed (moved into Assets)');
  assert.ok(viewSrc.includes('id="vtt-fog-dropdown"'), 'Fog sub-options must use dropdown');
  assert.ok(viewSrc.includes('id="vtt-init-from-map"'), 'Encounter Designer must offer + From Map import');
  assert.ok(viewSrc.includes('id="vtt-tok-mon-search"'), 'Token drawer must offer Bestiary monster search');
  assert.ok(viewSrc.includes('hesavi-vtt-tok-icon-btn'), 'Token popover must use compact icon buttons');
  assert.ok(viewSrc.includes('id="vtt-wing-left"') && viewSrc.includes('id="vtt-wing-right"'), 'VTT workspace must include left and right wing containers');
  const dockStart = viewSrc.indexOf('id="vtt-left-dock"');
  const dockEnd = viewSrc.indexOf('id="vtt-badge-tl"');
  const dockHtml = viewSrc.slice(dockStart, dockEnd);
  assert.ok(dockHtml.includes('id="vtt-dock-dice"') && dockHtml.includes('id="vtt-dock-log"') && dockHtml.includes('id="vtt-dock-compendium"'), 'VTT top-left dock must include Dice, Log, and Compendium icons');
  assert.ok(!dockHtml.includes('sheet') && !dockHtml.includes('statblock'), 'VTT top-left dock must not add extra sheet or statblock buttons');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/app.css'), 'utf8');
  assert.ok(cssSrc.includes('.hesavi-vtt-wing-left') && cssSrc.includes('.hesavi-vtt-wing-right') && cssSrc.includes('body.in-vtt-maps'), 'VTT wing and body.in-vtt-maps CSS rules must exist');
  assert.ok(cssSrc.includes('.hesavi-init-card .hesavi-hp-bar') && cssSrc.includes('.hesavi-init-status-text'), 'Mobile initiative banner must hide health bar and status word');
  assert.ok(cssSrc.includes('.hesavi-vtt-init-banner:not(.hidden) ~ .hesavi-vtt-left-dock,\n      .hesavi-vtt-init-banner:not(.hidden) ~ .hesavi-vtt-pov-banner'), 'Mobile left dock must offset below initiative banner');
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/legacy/compendium-app.js'), 'utf8');
  assert.ok(!appSrc.includes('monster-drawer-cond-add'), 'Monster statblock wing drawer must not include condition dropdown');
  const drawerIdx = viewSrc.indexOf('id="vtt-drawer"');
  const tokBarIdx = viewSrc.indexOf('id="vtt-token-bar"');
  const wingRightIdx = viewSrc.indexOf('id="vtt-wing-right"');
  assert.ok(drawerIdx > tokBarIdx && drawerIdx < wingRightIdx, '#vtt-drawer must be overlaid inside #vtt-canvas-wrap after #vtt-token-bar');
  assert.ok(viewSrc.includes('class="hesavi-vtt-drawer-overlay empty:hidden"') && cssSrc.includes('.hesavi-vtt-drawer-overlay'), 'DM drawer overlay class and CSS rule must exist');
});

test('9. Token-aligned auras (normalization, geometry) and deleteBattlemapTokensByInitId + view wiring', () => {
  const shared = new Y.Doc();
  const dmOnly = new Y.Doc();
  const m = upsertBattlemap(shared, { id: 'm_aura', name: 'Sanctum', width: 1400, height: 1050, gridSize: 70, feetPerSquare: 5 });

  // Aura normalization: clamps radius/opacity, defaults invalid shape/color, caps at 6
  const manyAuras = Array.from({ length: 8 }, (_, i) => ({
    id: `a${i}`,
    radiusFeet: i === 0 ? 10 : (i === 1 ? 500 : 15),
    shape: i === 0 ? 'square' : 'hexagon',
    color: i === 0 ? '#10b981' : 'not-a-color',
    opacity: i === 0 ? 0.25 : 5
  }));
  const pal = upsertBattlemapToken(shared, dmOnly, { id: 't_pal', mapId: m.id, name: 'Paladin', type: 'pc', charId: 'c_pal', initId: 'pc_c_pal', size: 1, x: 210, y: 210, auras: manyAuras });
  assert.equal(pal.auras.length, 6, 'Auras must be capped at 6 per token');
  assert.deepEqual(pal.auras[0], { id: 'a0', radiusFeet: 10, shape: 'square', color: '#10b981', opacity: 0.25 });
  assert.equal(pal.auras[1].radiusFeet, 120, 'Radius must clamp to 120 ft');
  assert.equal(pal.auras[1].shape, 'circle', 'Invalid shape must fall back to circle');
  assert.equal(pal.auras[1].color, '#eab308', 'Invalid color must fall back to gold');
  assert.equal(pal.auras[1].opacity, 0.65, 'Opacity must clamp to 0.65');

  // 5e emanation geometry from token edge: Medium (1x1) & Large (2x2)
  const medCircle = computeTokenAuraGeometry(pal, { radiusFeet: 10, shape: 'circle' }, m);
  assert.equal(medCircle.auraSquares, 2);
  assert.equal(medCircle.radiusPx, 35 + 140, 'Medium 10ft aura = halfSpan(35) + 2*70');
  const medSquare = computeTokenAuraGeometry(pal, { radiusFeet: 10, shape: 'square' }, m, { x: 300, y: 400 });
  assert.equal(medSquare.cx, 300);
  assert.equal(medSquare.cy, 400);
  assert.equal(medSquare.boxSize, 5 * 70, 'Medium 10ft square aura = (1 + 2*2)*70');
  assert.equal(medSquare.boxX, 300 - 175);
  assert.equal(medSquare.boxY, 400 - 175);

  const largeTok = { size: 2, x: 280, y: 280 };
  const largeCircle = computeTokenAuraGeometry(largeTok, { radiusFeet: 10, shape: 'circle' }, m);
  assert.equal(largeCircle.radiusPx, 70 + 140, 'Large 10ft aura = halfSpan(70) + 2*70');
  const largeSquare = computeTokenAuraGeometry(largeTok, { radiusFeet: 15, shape: 'square' }, m);
  assert.equal(largeSquare.boxSize, (2 + 2 * 3) * 70, 'Large 15ft square aura = (2 + 2*3)*70');

  // deleteBattlemapTokensByInitId: public alias, hidden monster, PC charId, preserves unrelated
  upsertBattlemapToken(shared, dmOnly, { id: 't_gob', mapId: m.id, name: 'Goblin', type: 'npc', initId: 'gob_1' });
  upsertBattlemapToken(shared, dmOnly, { id: 't_hid', mapId: m.id, name: 'Assassin', type: 'npc', initId: 'hid_9' }, { hidden: true });
  upsertBattlemapToken(shared, dmOnly, { id: 't_prop', mapId: m.id, name: 'Torch', type: 'prop' });
  upsertBattlemapToken(shared, dmOnly, { id: 't_pc_unlinked', mapId: m.id, name: 'Paladin 2', type: 'pc', charId: 'c_pal' });

  const rmNpc = deleteBattlemapTokensByInitId(shared, dmOnly, 'npc_gob_1');
  assert.deepEqual(rmNpc, ['t_gob'], 'npc_ alias must match raw gob_1 initId');
  const rmHid = deleteBattlemapTokensByInitId(shared, dmOnly, 'hid_9');
  assert.deepEqual(rmHid, ['t_hid'], 'Hidden token must be removed from dmOnlyDoc');
  const rmPc = deleteBattlemapTokensByInitId(shared, dmOnly, 'pc_c_pal', { charId: 'c_pal' });
  assert.deepEqual(rmPc.sort(), ['t_pal', 't_pc_unlinked'], 'PC removal must match initId or charId');
  assert.deepEqual(getTokensForMap(shared, dmOnly, m.id, true).map((t) => t.id), ['t_prop'], 'Unrelated prop token must remain');

  // Static view + CSS wiring checks
  const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/battlemap/battlemap-view.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/app.css'), 'utf8');
  assert.ok(viewSrc.includes('id="vtt-tok-aura-toggle"') && viewSrc.includes('id="vtt-tok-aura-radius"') && viewSrc.includes('id="vtt-tok-aura-confirm"'), 'Token popover must include Aura dropdown controls');
  assert.ok(viewSrc.includes('function syncManualTokenToEncounter(') && viewSrc.includes('deleteBattlemapTokensByInitId('), 'battlemap-view.js must wire encounter add/remove sync');
  assert.ok(viewSrc.includes('data-banner-roll=') && cssSrc.includes('.hesavi-init-score-roll'), 'Unrolled banner cards must offer clickable initiative roll button');
  assert.ok(viewSrc.includes('id="vtt-tok-cond-add" aria-label="Add condition" class="hesavi-vtt-tok-select"') && viewSrc.includes('id="vtt-tok-aura-toggle" class="hesavi-vtt-tok-dropdown'), '+ Cond and + Aura must share standardized Option B controls');
  assert.ok(cssSrc.includes('.hesavi-vtt-token-popover select,') && cssSrc.includes('min-height: var(--tok-h);'), 'Token popover must enforce standardized --tok-h min-height');
  const delStart = viewSrc.indexOf("querySelector('#vtt-tok-del')");
  const delBlock = viewSrc.slice(delStart, viewSrc.indexOf('function renderChrome', delStart));
  assert.ok(delBlock.includes('removeInitiativeEntry(') && delBlock.includes('removeHiddenMonster('), '#vtt-tok-del must remove unreferenced public/hidden encounter entries');
  const tokBarStart = viewSrc.indexOf('function renderTokenActionBar(');
  const tokBarSrc = viewSrc.slice(tokBarStart, viewSrc.indexOf('function renderChrome', tokBarStart));
  const resolveInitIdx = tokBarSrc.indexOf('const resolveLiveInitId =');
  const resolveHidIdx = tokBarSrc.indexOf('const resolveHiddenMonId =');
  const canEditHandlerIdx = tokBarSrc.indexOf('if (canEdit) {', tokBarSrc.indexOf('positionTokenPopover(activeMap);'));
  assert.ok(resolveInitIdx > 0 && resolveInitIdx < canEditHandlerIdx, 'resolveLiveInitId must be declared outside if (canEdit) so #vtt-tok-del can call it');
  assert.ok(resolveHidIdx > 0 && resolveHidIdx < canEditHandlerIdx, 'resolveHiddenMonId must be declared outside if (canEdit) so #vtt-tok-del can call it');
  assert.ok(delBlock.includes('confirmDeleteTokenId') && !delBlock.includes('dataset.confirmArmed'), '#vtt-tok-del must use closure-backed confirmDeleteTokenId instead of DOM dataset');
  assert.ok(viewSrc.includes('id="vtt-btn-init-menu"') && viewSrc.includes('id="vtt-init-dropdown"') && viewSrc.includes('id="vtt-init-menu-start"') && viewSrc.includes('id="vtt-init-menu-end"') && viewSrc.includes('id="vtt-init-menu-sort"'), 'DM header Init dropdown must include Start, End, and Sort controls');
  assert.ok(!viewSrc.includes('id="vtt-banner-start"') && !viewSrc.includes('id="vtt-banner-end"') && !viewSrc.includes('id="vtt-banner-sort"'), 'Start, End, and Sort controls must be removed from initiative banner');
  assert.ok(cssSrc.includes('.hesavi-vtt-init-cap-stack') && cssSrc.includes('.hesavi-init-score:not(.hesavi-init-score-roll)'), 'Banner cap stack and mobile initiative score hide rule must exist');
  assert.ok(cssSrc.includes('.hesavi-vtt-aura-chip') && cssSrc.includes('.hesavi-vtt-aura-panel'), 'Aura chip and panel CSS must exist');
});

test('10. Movable drawn AoE shapes, hitTestBattlemapDrawing, universal token assignment, and active roster', () => {
  const shared = new Y.Doc();
  const m = upsertBattlemap(shared, { id: 'm_drv', name: 'Glade', width: 1400, height: 1050, gridSize: 70, feetPerSquare: 5 });
  const circ = upsertBattlemapDrawing(shared, { id: 'd_moon', mapId: m.id, shape: 'circle', x1: 245, y1: 245, x2: 385, y2: 245, color: '#38bdf8', opacity: 0.35 });
  const sq = upsertBattlemapDrawing(shared, { id: 'd_web', mapId: m.id, shape: 'square', x1: 700, y1: 350, x2: 840, y2: 490, color: '#eab308', opacity: 0.3 });
  const cone = upsertBattlemapDrawing(shared, { id: 'd_cone', mapId: m.id, shape: 'cone', x1: 105, y1: 735, x2: 315, y2: 735, color: '#f43f5e', opacity: 0.3 });
  const line = upsertBattlemapDrawing(shared, { id: 'd_line', mapId: m.id, shape: 'line', x1: 525, y1: 105, x2: 805, y2: 105, color: '#10b981', opacity: 0.4 });
  const drawings = getDrawingsForMap(shared, m.id);

  assert.equal(hitTestBattlemapDrawing(245, 245, drawings, m)?.id, 'd_moon', 'Should hit circle center');
  assert.equal(hitTestBattlemapDrawing(770, 420, drawings, m)?.id, 'd_web', 'Should hit square interior');
  assert.equal(hitTestBattlemapDrawing(210, 735, drawings, m)?.id, 'd_cone', 'Should hit cone interior');
  assert.equal(hitTestBattlemapDrawing(665, 108, drawings, m)?.id, 'd_line', 'Should hit line midpoint');
  assert.equal(hitTestBattlemapDrawing(1350, 1000, drawings, m), null, 'Should miss empty corner');

  const moved = moveBattlemapDrawing(shared, circ.id, 140, -70);
  assert.equal(moved.x1, 385);
  assert.equal(moved.y1, 175);
  assert.equal(moved.x2, 525);
  assert.equal(moved.y2, 175);
  const handle = getDrawingHandlePoint(moved, m);
  assert.ok(Math.abs(handle.x - 385) < 40 && Math.abs(handle.y - 175) < 40);
  assert.equal(sq.shape, 'square');
  assert.equal(cone.shape, 'cone');
  assert.equal(line.shape, 'line');

  const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/battlemap/battlemap-view.js'), 'utf8');
  assert.ok(viewSrc.includes('id="vtt-draw-move"') && viewSrc.includes('moveBattlemapDrawing(') && viewSrc.includes('hitTestBattlemapDrawing('), 'Draw dropdown must offer Move mode');
  assert.ok(!viewSrc.includes("tok.type === 'npc' ? `\n              <select id=\"vtt-tok-controller\""), 'Controller dropdown must render for all tokens including PCs');
  assert.ok(viewSrc.includes("tok.controllerCharId === '__dm__'") && viewSrc.includes('getActivePartyRoster(sess.sharedDoc)'), 'VTT must support DM PC lock and filter disabled PCs');
  const dmMarkupStart = viewSrc.indexOf('${effDM ? `', viewSrc.indexOf('AC ${tok.ac}'));
  const dmMarkupEnd = viewSrc.indexOf('` : \'\'}', dmMarkupStart);
  assert.ok(viewSrc.slice(dmMarkupStart, dmMarkupEnd).includes('id="vtt-tok-size"'), '#vtt-tok-size button must render inside effDM block');
  assert.ok(!viewSrc.includes('${canEdit ? `<button type="button" id="vtt-tok-size"'), '#vtt-tok-size button must not be gated on canEdit');
  const effDmHandlerStart = viewSrc.indexOf('if (effDM) {', viewSrc.indexOf("querySelector('#vtt-tok-maxhp-input')"));
  const sizeHandlerIdx = viewSrc.indexOf("querySelector('#vtt-tok-size')", effDmHandlerStart);
  assert.ok(effDmHandlerStart > 0 && sizeHandlerIdx > effDmHandlerStart, '#vtt-tok-size click handler must live inside if (effDM)');
  const sheetBtnIdx = viewSrc.indexOf('id="vtt-tok-open-sheet"');
  const monBtnIdx = viewSrc.indexOf('id="vtt-tok-open-mon"');
  const closeBtnIdx = viewSrc.indexOf('id="vtt-tok-close"');
  assert.ok(sheetBtnIdx > 0 && sheetBtnIdx < closeBtnIdx, '#vtt-tok-open-sheet must sit left of #vtt-tok-close in the top row');
  assert.ok(monBtnIdx > 0 && monBtnIdx < closeBtnIdx, '#vtt-tok-open-mon must sit left of #vtt-tok-close in the top row');
  assert.ok(!viewSrc.slice(dmMarkupStart, dmMarkupEnd).includes('id="vtt-tok-open-mon"'), '#vtt-tok-open-mon must not stay inside the DM controls row');
  const condAddIdx = viewSrc.indexOf('id="vtt-tok-cond-add"');
  const auraToggleIdx = viewSrc.indexOf('id="vtt-tok-aura-toggle"');
  const condChipIdx = viewSrc.indexOf('data-vtt-tok-cond-del=');
  const auraChipIdx = viewSrc.indexOf('data-vtt-tok-aura-del=');
  assert.ok(condAddIdx > 0 && auraToggleIdx > 0 && condAddIdx < condChipIdx && auraToggleIdx < condChipIdx && auraToggleIdx < auraChipIdx, '+ Cond and + Aura dropdowns must render before active chips');
  const rightGroupIdx = viewSrc.indexOf('hesavi-vtt-toolbar-right');
  const exitPovIdx = viewSrc.indexOf('hesavi-vtt-pov-exit-center');
  assert.ok(exitPovIdx > 0 && exitPovIdx < rightGroupIdx, 'Centered Exit POV button must live outside .hesavi-vtt-toolbar-right');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/app.css'), 'utf8');
  assert.ok(cssSrc.includes('.hesavi-vtt-pov-exit-center'), 'app.css must define .hesavi-vtt-pov-exit-center');
});

test('11. Batch encounter spawn, multiselect group move, Init banner toggle, grid, and ambush sync', () => {
  const shared = new Y.Doc();
  const dmOnly = new Y.Doc();
  const m = upsertBattlemap(shared, { id: 'm_grp', name: 'Vault', width: 1400, height: 1050, gridSize: 70, feetPerSquare: 5, gridEnabled: true });

  // Unplaced encounter combatants skips PC by charId, NPC by npc_ alias, and hidden by exact initId
  const initEntries = [
    { id: 'pc_lyra', charId: 'c_lyra', name: 'Lyra', type: 'pc' },
    { id: 'pc_emen', charId: 'c_emen', name: 'Emen', type: 'pc' },
    { id: 'npc_gob1', name: 'Goblin 1', type: 'npc' },
    { id: 'npc_ogre', name: 'Ogre', type: 'npc' }
  ];
  const hiddenMons = [
    { id: 'hid_placed', name: 'Scout', hp: 16, maxHp: 16 },
    { id: 'hid_ambush', name: 'Assassin', hp: 78, maxHp: 78 }
  ];
  const tLyra = upsertBattlemapToken(shared, dmOnly, { id: 't_lyra', mapId: m.id, type: 'pc', charId: 'c_lyra', name: 'Lyra', x: 385, y: 385, size: 1 });
  const tGob = upsertBattlemapToken(shared, dmOnly, { id: 't_gob', mapId: m.id, type: 'npc', initId: 'gob1', name: 'Goblin 1', x: 455, y: 385, size: 1 });
  const tScout = upsertBattlemapToken(shared, dmOnly, { id: 't_scout', mapId: m.id, type: 'npc', initId: 'hid_placed', name: 'Scout', x: 525, y: 385, size: 1 }, { hidden: true });

  const unplaced = getUnplacedEncounterCombatants(initEntries, hiddenMons, getTokensForMap(shared, dmOnly, m.id, true));
  assert.deepEqual(unplaced.publicEntries.map((e) => e.id), ['pc_emen', 'npc_ogre']);
  assert.deepEqual(unplaced.hiddenEntries.map((h) => h.id), ['hid_ambush']);

  // Batch spawn positions avoid occupied cells and respect 2x2 Large footprints
  const slots = computeBatchSpawnPositions(385, 385, [{ size: 1 }, { size: 2 }, { size: 1 }], [tLyra, tGob, tScout], m, true);
  assert.equal(slots.length, 3);
  const occupiedCheck = new Set([`${tLyra.x},${tLyra.y}`, `${tGob.x},${tGob.y}`, `${tScout.x},${tScout.y}`]);
  slots.forEach((p, idx) => {
    assert.ok(!occupiedCheck.has(`${p.x},${p.y}`), `Spawn slot ${idx} must not collide with occupied token`);
    occupiedCheck.add(`${p.x},${p.y}`);
  });
  // Large 2x2 sits on grid intersections
  assert.equal(slots[1].x % 70, 0, '2x2 Large token must snap to grid intersection X');
  assert.equal(slots[1].y % 70, 0, '2x2 Large token must snap to grid intersection Y');

  // findLinkedTokenIdsByInitId matches npc_ alias across public & hidden maps
  assert.deepEqual(findLinkedTokenIdsByInitId(shared, dmOnly, 'npc_gob1', { includePublic: true, includeHidden: false }), ['t_gob']);
  assert.deepEqual(findLinkedTokenIdsByInitId(shared, dmOnly, 'hid_placed', { includePublic: false, includeHidden: true }), ['t_scout']);

  // moveBattlemapTokensBatch moves public + hidden tokens atomically preserving unrelated fields
  const movedBatch = moveBattlemapTokensBatch(shared, dmOnly, [
    { id: 't_lyra', x: 105, y: 175 },
    { id: 't_scout', x: 245, y: 175 }
  ]);
  assert.equal(movedBatch.length, 2);
  assert.equal(shared.getMap('battlemapTokens').get('t_lyra').x, 105);
  assert.equal(shared.getMap('battlemapTokens').get('t_lyra').name, 'Lyra');
  assert.equal(dmOnly.getMap('dmHiddenTokens').get('t_scout').x, 245);

  // computeGroupMoveTargets snaps anchor and preserves mixed-size formation
  const groupTargets = computeGroupMoveTargets([
    { id: 'pc1', x: 35, y: 35, size: 1 },
    { id: 'ogre1', x: 140, y: 140, size: 2 }
  ], 'pc1', 65, 130, m, true);
  // Anchor snaps from (100,165) -> (105,175), delta (+70, +140)
  assert.deepEqual(groupTargets[0], { id: 'pc1', x: 105, y: 175 });
  assert.deepEqual(groupTargets[1], { id: 'ogre1', x: 210, y: 280 });

  // Static view & CSS wiring checks
  const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/battlemap/battlemap-view.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/app.css'), 'utf8');
  assert.ok(viewSrc.includes('initStageHidden: true'), 'Encounter Designer must default to Stage Hidden');
  assert.ok(viewSrc.includes('id="vtt-init-menu-banner"') && !viewSrc.includes('id="vtt-enc-banner-toggle"'), 'Initiative banner toggle must move from Encounter Designer into Init dropdown');
  assert.ok(viewSrc.includes('id="vtt-init-to-map"') && viewSrc.includes('id="vtt-btn-select"'), 'Encounter Designer must offer + All to Map and toolbar must include Select toggle');
  assert.ok(viewSrc.includes('hesavi-vtt-enc-grid') && cssSrc.includes('.hesavi-vtt-enc-grid'), 'Encounter Designer must use .hesavi-vtt-enc-grid');
  assert.ok(viewSrc.includes('data-banner-reveal-hid=') && cssSrc.includes('.hesavi-init-card.is-hidden-mon'), 'Initiative banner must show DM-only hidden monster cards with inline Reveal');
  assert.ok(viewSrc.includes('function syncHideTokenAndInit(') && viewSrc.includes('function syncRevealTokenAndInit(') && viewSrc.includes('function syncHideInitAndTokens(') && viewSrc.includes('function syncRevealInitAndTokens('), 'Bidirectional map-initiative hide/reveal helpers must exist');
  assert.ok(viewSrc.includes('dragTokenPreviews') && viewSrc.includes('moveBattlemapTokensBatch('), 'Group drag must use dragTokenPreviews and moveBattlemapTokensBatch');
  assert.ok(viewSrc.includes("ui.tool === 'ping' || (ui.tool === 'move' && e.shiftKey)"), 'Shift+click Ping shortcut must stay preserved');
  assert.ok(viewSrc.includes('function logEncounterRoll('), 'Encounter Designer rolls must gate on bannerActive');

  // Fog color & opacity normalization + defaults
  const fogMap = upsertBattlemap(shared, { id: 'm_fog_cfg', name: 'Mist', width: 1000, height: 1000, fogEnabled: true, fogColor: 'not-hex', fogOpacity: 0.05 });
  assert.equal(fogMap.fogColor, '#06080c', 'Invalid fogColor must fall back to default dark fog');
  assert.equal(fogMap.fogOpacity, 0.25, 'fogOpacity must clamp to minimum 0.25');
  const fogCustom = upsertBattlemap(shared, { id: 'm_fog_cfg2', name: 'Crimson Mist', width: 1000, height: 1000, fogEnabled: true, fogColor: '#1e293b', fogOpacity: 0.72 });
  assert.equal(fogCustom.fogColor, '#1e293b');
  assert.equal(fogCustom.fogOpacity, 0.72);
  assert.equal(m.fogColor, '#06080c');
  assert.equal(m.fogOpacity, 0.96);

  assert.ok(!viewSrc.includes('id="vtt-init-sort"') && !viewSrc.includes('id="vtt-init-roll-npcs"'), 'Sort and Roll NPCs buttons must be removed from Encounter Designer');
  assert.ok(viewSrc.includes('Add Tokens to Map ('), '#vtt-init-to-map must read Add Tokens to Map');
  assert.ok(!viewSrc.includes('id="vtt-custom-token-form"') && !viewSrc.includes('TOKEN_COLORS'), 'Custom token form and TOKEN_COLORS must be removed from + Token drawer');
  assert.ok(viewSrc.includes('id="vtt-fog-color"') && viewSrc.includes('id="vtt-fog-op"') && viewSrc.includes('map.fogColor') && viewSrc.includes('map.fogOpacity'), 'Fog color and opacity controls and canvas rendering must exist');
  assert.ok(viewSrc.includes("initState.combatStarted ? 'is-combat-active' : ''") && cssSrc.includes('.hesavi-vtt-tool-btn.is-combat-active'), 'Init button must highlight green when combat is active');
});

test('Animated battlemap media helpers, limits, and VTT media layer wiring', () => {
  assert.equal(WARN_ANIMATED_MAP_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_ANIMATED_MAP_BYTES, 10 * 1024 * 1024);

  assert.equal(isVideoMapMime('video/webm'), true);
  assert.equal(isVideoMapMime('VIDEO/MP4'), true);
  assert.equal(isVideoMapMime('image/gif'), false);
  assert.equal(isVideoMapMime('image/webp'), false);

  const webpWithChunk = (fourcc, payload) => {
    const out = new Uint8Array(12 + 8 + payload.length);
    out.set(new TextEncoder().encode('RIFF'), 0);
    out.set(new TextEncoder().encode('WEBP'), 8);
    out.set(new TextEncoder().encode(fourcc), 12);
    out[16] = payload.length & 0xff;
    out[17] = (payload.length >> 8) & 0xff;
    out[18] = (payload.length >> 16) & 0xff;
    out[19] = (payload.length >> 24) & 0xff;
    out.set(payload, 20);
    return out;
  };
  assert.equal(isAnimatedWebpBytes(webpWithChunk('VP8 ', new Uint8Array(10))), false);
  assert.equal(isAnimatedWebpBytes(webpWithChunk('VP8X', new Uint8Array([0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0]))), false);
  assert.equal(isAnimatedWebpBytes(webpWithChunk('VP8X', new Uint8Array([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]))), true);
  assert.equal(isAnimatedWebpBytes(webpWithChunk('ANIM', new Uint8Array(6))), true);
  assert.equal(isAnimatedWebpBytes(new Uint8Array([1, 2, 3])), false);

  const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/battlemap/battlemap-view.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/styles/app.css'), 'utf8');
  assert.ok(viewSrc.includes('id="vtt-media-layer"'), 'VTT must render a behind-canvas media layer');
  assert.ok(viewSrc.includes('accept="image/*,video/webm,video/mp4"'), 'VTT upload input must accept GIF/images, WebM, and MP4');
  assert.ok(viewSrc.includes('Animated GIF, WebP, WebM &amp; MP4 up to 10 MB'), 'Assets drawer must state supported animated formats and size limit');
  assert.ok(viewSrc.includes('storeBattlemapMedia(file)'), 'Map upload must route through storeBattlemapMedia');
  assert.ok(cssSrc.includes('.hesavi-vtt-media-layer'), 'CSS must style .hesavi-vtt-media-layer');
});
