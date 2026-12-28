import { deleteBlob, getBlob } from '../../sync/blob-cache.js';
import {
  advanceInitiativeTurn,
  clearInitiative,
  computeEncounterDifficulty,
  computeMonsterInitBonus,
  endCombat,
  getActivePartyRoster,
  getCombatantHealthStatus,
  getHiddenMonsters,
  getInitiativeState,
  getPartyRoster,
  hidePublicInitiativeEntry,
  moveInitiativeEntry,
  nextInitiativeMonsterLabel,
  pushSharedDiceRoll,
  removeHiddenMonster,
  removeInitiativeEntry,
  renameInitiativeEntry,
  revealHiddenMonster,
  rollHiddenMonstersInitiative,
  rollInitiativeEntries,
  setHiddenMonsterInit,
  setInitiativeBannerActive,
  setInitiativeController,
  setInitiativeValue,
  sortInitiativeByRoll,
  startCombat,
  updateHiddenMonsterFields,
  upsertHiddenMonster,
  upsertInitiativeEntry
} from '../campaign/campaign-model.js';
import {
  pushCampaignBlob,
  requestCampaignBlob,
  sendCampaignEphemeral,
  setCombatantConditions,
  setCombatantHp,
  subscribeBlobs,
  subscribeEphemeral
} from '../campaign/campaign-session.js';
import { compressBattlemapImage, formatBytes, getBattlemapStorageSummary, isVideoMapMime, storeBattlemapMedia } from './battlemap-assets.js';
import {
  buildEncounterEntriesFromMapTokens,
  clearBattlemapDrawings,
  computeBatchSpawnPositions,
  computeGroupMoveTargets,
  computeRulerGeometry,
  computeTokenAuraGeometry,
  deleteBattlemap,
  deleteBattlemapDrawing,
  deleteBattlemapToken,
  deleteBattlemapTokensByInitId,
  filterTokensForView,
  findLinkedTokenIdsByInitId,
  getActiveBattlemapId,
  getBattlemapById,
  getBattlemaps,
  getDrawingHandlePoint,
  getDrawingsForMap,
  getFogRevealedSet,
  getMapGridDimensions,
  getMonsterImage,
  getTokenImageHashes,
  getTokensForMap,
  getUnplacedEncounterCombatants,
  hideBattlemapToken,
  hitTestBattlemapDrawing,
  inferMonsterGridSize,
  moveBattlemapDrawing,
  moveBattlemapToken,
  moveBattlemapTokensBatch,
  paintFogCells,
  relinkBattlemapTokensInitId,
  resolveTokenInitId,
  revealBattlemapToken,
  setActiveBattlemapId,
  setMonsterImage,
  setAllFog,
  snapToGrid,
  syncBattlemapTokenVitals,
  upsertBattlemap,
  upsertBattlemapDrawing,
  upsertBattlemapToken
} from './battlemap-model.js';

const DRAW_COLORS = ['#ef4444', '#f59e0b', '#eab308', '#10b981', '#38bdf8', '#a855f7', '#f472b6'];
const VTT_CONDITIONS = [
  'Blinded', 'Charmed', 'Deafened', 'Frightened', 'Grappled',
  'Incapacitated', 'Invisible', 'Paralyzed', 'Petrified',
  'Poisoned', 'Prone', 'Restrained', 'Stunned', 'Unconscious',
  'Exhaustion 1+', 'Exhaustion 3+', 'In Sunlight'
];
const RULER_SHAPES = [
  {
    id: 'line',
    label: 'Line',
    hint: 'Distance',
    icon: '<svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" viewBox="0 0 24 24"><line x1="5" y1="19" x2="19" y2="5" stroke-dasharray="3 3"/><circle cx="5" cy="19" r="2" fill="currentColor" stroke="none"/><circle cx="19" cy="5" r="2" fill="currentColor" stroke="none"/></svg>'
  },
  {
    id: 'circle',
    label: 'Radius',
    hint: 'Sphere / AoE',
    icon: '<svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><line x1="12" y1="12" x2="19" y2="12" stroke-dasharray="2.5 2"/></svg>'
  },
  {
    id: 'cone',
    label: 'Cone',
    hint: '53\u00b0 AoE',
    icon: '<svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M4 12 L19 5 A16 16 0 0 1 19 19 Z"/></svg>'
  },
  {
    id: 'square',
    label: 'Square',
    hint: 'Cube AoE',
    icon: '<svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="1"/></svg>'
  }
];
const PING_DURATION_MS = 1800;
const REMOTE_RULER_STALE_MS = 10000;

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeImgSrc(url) {
  const s = String(url || '').trim();
  return /^(data:image\/(png|jpeg|jpg|webp|gif);base64,|blob:)/i.test(s) ? s : '';
}

function parseHpNumber(raw, fallback = 10) {
  const m = String(raw || '').match(/\d+/);
  return m ? Math.max(1, parseInt(m[0], 10) || fallback) : fallback;
}

export function mountBattlemapView(container, initialSess, app) {
  let sess = initialSess;
  const isDM = Boolean(sess && sess.record && sess.record.role === 'dm');
  const initialMaps = getBattlemaps(sess.sharedDoc);

  const ui = {
    tool: 'move', // 'move' (default implicit) | 'ruler' | 'ping' | 'draw' | 'fog-reveal' | 'fog-hide'
    rulerShape: 'line', // 'line' | 'circle' | 'cone' | 'square'
    rulerMenuOpen: false,
    drawShape: 'circle', // 'line' | 'circle' | 'cone' | 'square'
    drawColor: '#ef4444',
    drawOpacity: 0.35,
    drawMenuOpen: false,
    fogMenuOpen: false,
    initMenuOpen: false,
    snap: true,
    showLocalGrid: true,
    fullscreen: false,
    drawer: (isDM && initialMaps.length === 0) ? 'assets' : null, // 'encounter' | 'assets' | 'tokens' | null
    initBannerCollapsed: false,
    playerViewPreview: false,
    initMonsterQuery: '',
    tokenMonsterQuery: '',
    initStageHidden: true,
    confirmClearInit: false,
    selectedTokenId: null,
    auraMenuOpen: false,
    auraRadius: 10,
    auraShape: 'circle',
    auraColor: '#eab308',
    spawnHidden: false,
    uploading: false,
    storageSummary: null
  };

  let clearInitTimer = null;
  let confirmDeleteTokenId = null;
  let confirmDeleteTokenTimer = null;
  const cam = { x: 0, y: 0, zoom: 1, initializedForMapId: '' };
  const imgCache = new Map();
  const avatarImgCache = new Map();
  const pendingRequests = new Map();
  let lastPeerCount = Number(sess.peerCount || 0);
  let pings = [];
  const localRulerPeerId = `r_${Math.random().toString(36).slice(2, 10)}`;
  const remoteRulers = new Map();
  let lastRulerBroadcastAt = 0;
  let pingRaf = null;
  let drawPending = false;
  let destroyed = false;

  const activePointers = new Map();
  const selectedTokenIds = new Set();
  const dragTokenPreviews = new Map();
  let dragMode = null;
  let dragTokenId = null;
  let dragTokenMoved = false;
  let dragTokenStartScreen = { x: 0, y: 0 };
  let dragGroupStart = null;
  let dragAnchorStart = null;
  let selectBox = null;
  let selectAdditive = false;
  let pendingTokenClickId = null;
  let wasSelectedTokenId = null;
  let dragStartScreen = { x: 0, y: 0 };
  let dragStartCam = { x: 0, y: 0, zoom: 1 };
  let dragTokenOffset = { x: 0, y: 0 };
  let lastSyncMoveAt = 0;
  let ruler = null;
  let drawPreview = null;
  let dragDrawingState = null;
  let fogBrushSet = new Set();
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let pinchWorldCenter = { x: 0, y: 0 };

  container.innerHTML = `
    <div id="vtt-shell" class="hesavi-vtt-shell">
      <div id="vtt-toolbar" class="hesavi-vtt-toolbar"></div>
      <div id="vtt-view-bar" class="empty:hidden"></div>
      <div id="vtt-workspace" class="hesavi-vtt-workspace">
        <div id="vtt-wing-left" class="hesavi-vtt-wing hesavi-vtt-wing-left empty:hidden" aria-label="VTT left drawer"></div>
        <div id="vtt-canvas-wrap" class="hesavi-vtt-canvas-wrap flex-1">
          <div id="vtt-media-layer" class="hesavi-vtt-media-layer hidden" aria-hidden="true"></div>
          <canvas id="vtt-canvas" class="hesavi-vtt-canvas"></canvas>
          <div id="vtt-init-banner" class="hesavi-vtt-init-banner hidden" role="region" aria-label="Initiative Tracker"></div>
          <button type="button" id="vtt-init-toggle-pill" class="hesavi-vtt-init-toggle-pill hidden" aria-expanded="false" aria-controls="vtt-init-banner"></button>
          <button type="button" id="vtt-pov-banner" class="hesavi-vtt-pov-banner hidden">Viewing as Player &middot; Exit POV</button>
          <div id="vtt-left-dock" class="hesavi-vtt-left-dock" role="group" aria-label="Quick panels">
            <button type="button" id="vtt-dock-dice" class="hesavi-vtt-left-dock-btn" aria-label="Dice Roller" aria-pressed="false" title="Dice Roller">
              <svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>
            </button>
            <button type="button" id="vtt-dock-log" class="hesavi-vtt-left-dock-btn" aria-label="Dice Log" aria-pressed="false" title="Live Dice Log">
              <svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/></svg>
              <span id="vtt-dock-log-badge" class="ui-num text-[10px] font-extrabold leading-none">0</span>
            </button>
            <button type="button" id="vtt-dock-compendium" class="hesavi-vtt-left-dock-btn" aria-label="Compendium" aria-pressed="false" title="Compendium">
              <svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
            </button>
          </div>
          <div id="vtt-badge-tl" class="hesavi-vtt-overlay-badge hesavi-vtt-badge-tl hidden"></div>
          <div id="vtt-badge-br" class="hesavi-vtt-overlay-badge hesavi-vtt-badge-tr ui-num">100%</div>
          <div id="vtt-token-bar" class="hesavi-vtt-token-popover hidden" role="dialog" aria-label="Token inspector"></div>
          <div id="vtt-drawer" class="hesavi-vtt-drawer-overlay empty:hidden"></div>
        </div>
        <div id="vtt-wing-right" class="hesavi-vtt-wing hesavi-vtt-wing-right empty:hidden" aria-label="VTT right drawer"></div>
      </div>
    </div>
  `;

  const shellEl = container.querySelector('#vtt-shell');
  const toolbarEl = container.querySelector('#vtt-toolbar');
  const drawerEl = container.querySelector('#vtt-drawer');
  const tokenBarEl = container.querySelector('#vtt-token-bar');
  const initBannerEl = container.querySelector('#vtt-init-banner');
  const initTogglePillEl = container.querySelector('#vtt-init-toggle-pill');
  const wrapEl = container.querySelector('#vtt-canvas-wrap');
  const mediaLayerEl = container.querySelector('#vtt-media-layer');
  const canvasEl = container.querySelector('#vtt-canvas');
  const povBannerEl = container.querySelector('#vtt-pov-banner');
  const badgeTlEl = container.querySelector('#vtt-badge-tl');
  const badgeBrEl = container.querySelector('#vtt-badge-br');
  const ctx = canvasEl ? canvasEl.getContext('2d') : null;

  function effectiveDM() {
    return isDM && !ui.playerViewPreview;
  }

  function toast(msg) {
    if (app && typeof app.showStatusToast === 'function') app.showStatusToast(msg);
  }

  function openMonsterStat(name, context = null) {
    if (!name) return;
    if (app && typeof app.openCampaignMonsterDrawer === 'function') app.openCampaignMonsterDrawer(name, context);
    else if (app && typeof app.showMonsterModal === 'function') app.showMonsterModal(name);
  }

  function getActiveMap() {
    const id = getActiveBattlemapId(sess.sharedDoc);
    const found = id ? getBattlemapById(sess.sharedDoc, id) : null;
    if (found) return found;
    return getBattlemaps(sess.sharedDoc)[0] || null;
  }

  function getHydratedTokens(map) {
    if (!map) return [];
    const rosterById = new Map(getPartyRoster(sess.sharedDoc).map((c) => [c.id, c]));
    const initState = getInitiativeState(sess.sharedDoc);
    const initById = new Map(initState.entries.map((e) => [e.id, e]));
    const activeTurnEntry = initState.combatStarted ? (initState.entries[initState.activeIndex] || null) : null;
    const raw = getTokensForMap(sess.sharedDoc, sess.dmOnlyDoc, map.id, effectiveDM()).map((t) => {
      const h = syncBattlemapTokenVitals(t, rosterById, initById);
      h.isActiveTurn = Boolean(activeTurnEntry && ((t.initId && t.initId === activeTurnEntry.id) || (t.charId && t.charId === activeTurnEntry.charId)));
      return h;
    });
    const revealed = map.fogEnabled ? getFogRevealedSet(sess.sharedDoc, map.id) : null;
    return filterTokensForView(raw, map, revealed, effectiveDM());
  }

  function screenToWorld(sx, sy) {
    return { x: (sx - cam.x) / cam.zoom, y: (sy - cam.y) / cam.zoom };
  }

  function worldToScreen(wx, wy) {
    return { x: wx * cam.zoom + cam.x, y: wy * cam.zoom + cam.y };
  }

  function positionTokenPopover(map) {
    if (!tokenBarEl || !wrapEl) return;
    if (!map || !ui.selectedTokenId || dragMode === 'token' || tokenBarEl.classList.contains('hidden')) {
      if (dragMode === 'token') tokenBarEl.style.visibility = 'hidden';
      return;
    }
    tokenBarEl.style.visibility = '';
    const vw = wrapEl.clientWidth || 0;
    const vh = wrapEl.clientHeight || 0;
    const tok = getHydratedTokens(map).find((t) => t.id === ui.selectedTokenId);
    if (!tok) return;
    const gs = Math.max(16, Number(map.gridSize) || 70);
    const radiusPx = ((Number(tok.size) || 1) * gs * 0.44) * cam.zoom;
    const pt = worldToScreen(tok.x, tok.y);
    const popW = tokenBarEl.offsetWidth || 268;
    const popH = tokenBarEl.offsetHeight || 76;
    const margin = 8;
    const topSafe = (initBannerEl && !initBannerEl.classList.contains('hidden'))
      ? (initBannerEl.offsetTop + initBannerEl.offsetHeight + 8)
      : margin;
    const left = Math.max(margin, Math.min(vw - popW - margin, pt.x - popW / 2));
    let top = pt.y - radiusPx - popH - 12;
    if (top < topSafe) top = pt.y + radiusPx + 14;
    top = Math.max(margin, Math.min(vh - popH - margin, top));
    tokenBarEl.style.left = `${Math.round(left)}px`;
    tokenBarEl.style.top = `${Math.round(top)}px`;
  }

  function fitCameraToMap(map) {
    if (!wrapEl || wrapEl.clientWidth < 20 || wrapEl.clientHeight < 20) return;
    const vw = Math.max(100, wrapEl.clientWidth || 640);
    const vh = Math.max(100, wrapEl.clientHeight || 420);
    const mw = map ? map.width : 1400;
    const mh = map ? map.height : 1050;
    const zoom = Math.max(0.15, Math.min(2.5, Math.min((vw - 24) / mw, (vh - 24) / mh)));
    cam.zoom = zoom;
    cam.x = (vw - mw * zoom) / 2;
    cam.y = (vh - mh * zoom) / 2;
    cam.initializedForMapId = map ? map.id : '';
    scheduleDraw();
  }

  function syncManualTokenToEncounter(tok) {
    if (!isDM || !tok || tok.type === 'prop' || tok.initId) return;
    const existingEntries = getInitiativeState(sess.sharedDoc).entries;
    if (tok.type === 'pc' && tok.charId) {
      const existingPc = existingEntries.find((e) => e && e.charId === tok.charId);
      if (existingPc) {
        upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, initId: existingPc.id }, { hidden: Boolean(tok.isHidden) });
        return;
      }
    }
    const dbMons = (app && app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
    const built = buildEncounterEntriesFromMapTokens([tok], {
      existingEntries,
      existingHidden: getHiddenMonsters(sess.dmOnlyDoc),
      roster: getPartyRoster(sess.sharedDoc),
      bestiary: dbMons,
      stageHidden: Boolean(tok.isHidden)
    });
    built.publicEntries.forEach((entry) => upsertInitiativeEntry(sess.sharedDoc, entry));
    built.hiddenEntries.forEach((entry) => upsertHiddenMonster(sess.dmOnlyDoc, entry));
    built.tokenLinks.forEach((lnk) => {
      upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: lnk.tokenId, initId: lnk.initId }, { hidden: lnk.isHidden });
    });
  }

  function spawnTokenAtCenter(raw, hidden = false) {
    const map = getActiveMap();
    if (!map) { toast('Load or create a map first in Map Library.'); return null; }
    const hasVisibleCanvas = Boolean(wrapEl && wrapEl.clientWidth >= 20 && wrapEl.clientHeight >= 20);
    const w = hasVisibleCanvas
      ? screenToWorld(wrapEl.clientWidth / 2, wrapEl.clientHeight / 2)
      : { x: map.width / 2, y: map.height / 2 };
    const p = snapToGrid(w.x, w.y, map, raw.size || 1, ui.snap && map.gridEnabled);
    if (!raw.imageHash && raw.monsterName && isDM) raw = Object.assign({}, raw, { imageHash: getMonsterImage(sess.dmOnlyDoc, raw.monsterName) });
    const tok = upsertBattlemapToken(
      sess.sharedDoc,
      sess.dmOnlyDoc,
      Object.assign({ mapId: map.id, x: p.x, y: p.y, size: 1 }, raw),
      { hidden: Boolean(hidden && isDM) }
    );
    if (!raw.initId) syncManualTokenToEncounter(tok);
    ui.selectedTokenId = tok.id;
    ui.auraMenuOpen = false;
    toast(`Added ${tok.name} to map${hidden ? ' (hidden)' : ''}.`);
    renderChrome();
    scheduleDraw();
    return tok;
  }

  function logRollToFeed(actor, title, label, formula, total, tone = 'normal') {
    if (isDM && sess.record.dmPrivateRolls) return;
    pushSharedDiceRoll(sess.sharedDoc, {
      actor,
      title,
      label,
      formula,
      total,
      tone,
      ts: Date.now()
    });
  }

  function logEncounterRoll(actor, title, label, formula, total, tone = 'normal') {
    if (!getInitiativeState(sess.sharedDoc).bannerActive) return;
    logRollToFeed(actor, title, label, formula, total, tone);
  }

  function canControlToken(tok) {
    if (!tok) return false;
    if (effectiveDM()) return true;
    const linkedCharId = String((sess && sess.record && sess.record.linkedCharId) || '');
    const localCharIds = new Set(((app && app.state && app.state.characters) || []).filter((c) => c && !c._campaignRemote).map((c) => c.id));
    const isLockedToDm = tok.type === 'pc' && tok.controllerCharId === '__dm__';
    const isOwner = !isLockedToDm && Boolean(tok.charId && (tok.charId === linkedCharId || localCharIds.has(tok.charId)));
    const isGranted = Boolean(tok.controllerCharId && tok.controllerCharId !== '__dm__' && linkedCharId && tok.controllerCharId === linkedCharId);
    return isOwner || isGranted;
  }

  function syncHideTokenAndInit(tok) {
    if (!tok) return;
    const resolvedInitId = tok.type === 'npc' ? resolveTokenInitId(tok, getInitiativeState(sess.sharedDoc).entries) : '';
    hideBattlemapToken(sess.dmOnlyDoc, sess.sharedDoc, tok.id);
    if (!resolvedInitId) return;
    const stillVisible = findLinkedTokenIdsByInitId(sess.sharedDoc, sess.dmOnlyDoc, resolvedInitId, { includePublic: true, includeHidden: false });
    if (stillVisible.length > 0) return;
    const hidden = hidePublicInitiativeEntry(sess.dmOnlyDoc, sess.sharedDoc, resolvedInitId);
    if (hidden) relinkBattlemapTokensInitId(sess.sharedDoc, sess.dmOnlyDoc, resolvedInitId, hidden.id);
  }

  function syncRevealTokenAndInit(tok) {
    if (!tok) return;
    revealBattlemapToken(sess.dmOnlyDoc, sess.sharedDoc, tok.id);
    if (!tok.initId || !sess.dmOnlyDoc) return;
    const hidMap = sess.dmOnlyDoc.getMap('hiddenMonsters');
    const stripped = String(tok.initId).replace(/^npc_/, '');
    const hidId = hidMap.has(tok.initId) ? tok.initId : (hidMap.has(stripped) ? stripped : '');
    if (!hidId) return;
    const pub = revealHiddenMonster(sess.dmOnlyDoc, sess.sharedDoc, hidId);
    if (pub) relinkBattlemapTokensInitId(sess.sharedDoc, sess.dmOnlyDoc, hidId, pub.id);
  }

  function syncHideInitAndTokens(initId) {
    const hidden = hidePublicInitiativeEntry(sess.dmOnlyDoc, sess.sharedDoc, initId);
    if (!hidden) return null;
    relinkBattlemapTokensInitId(sess.sharedDoc, sess.dmOnlyDoc, initId, hidden.id);
    findLinkedTokenIdsByInitId(sess.sharedDoc, sess.dmOnlyDoc, hidden.id, { includePublic: true, includeHidden: false })
      .forEach((tid) => hideBattlemapToken(sess.dmOnlyDoc, sess.sharedDoc, tid));
    return hidden;
  }

  function syncRevealInitAndTokens(hidId) {
    const pub = revealHiddenMonster(sess.dmOnlyDoc, sess.sharedDoc, hidId);
    if (!pub) return null;
    relinkBattlemapTokensInitId(sess.sharedDoc, sess.dmOnlyDoc, hidId, pub.id);
    findLinkedTokenIdsByInitId(sess.sharedDoc, sess.dmOnlyDoc, pub.id, { includePublic: false, includeHidden: true })
      .forEach((tid) => revealBattlemapToken(sess.dmOnlyDoc, sess.sharedDoc, tid));
    return pub;
  }

  function toggleInitiativeBanner() {
    const next = !getInitiativeState(sess.sharedDoc).bannerActive;
    setInitiativeBannerActive(sess.sharedDoc, next);
    if (next) {
      ui.initBannerCollapsed = false;
      let revealedCount = 0;
      let stayedHidden = 0;
      getHiddenMonsters(sess.dmOnlyDoc).forEach((hm) => {
        const hasHiddenTok = findLinkedTokenIdsByInitId(sess.sharedDoc, sess.dmOnlyDoc, hm.id, { includePublic: false, includeHidden: true }).length > 0;
        if (hasHiddenTok) {
          stayedHidden += 1;
          return;
        }
        const pub = revealHiddenMonster(sess.dmOnlyDoc, sess.sharedDoc, hm.id);
        if (pub) {
          relinkBattlemapTokensInitId(sess.sharedDoc, sess.dmOnlyDoc, hm.id, pub.id);
          revealedCount += 1;
        }
      });
      const extra = [];
      if (revealedCount > 0) extra.push(`${revealedCount} revealed`);
      if (stayedHidden > 0) extra.push(`${stayedHidden} kept hidden`);
      toast(`Initiative Banner ON${extra.length ? ` (${extra.join(', ')})` : ''}.`);
    } else {
      toast('Initiative Banner hidden.');
    }
  }

  async function refreshStorage() {
    ui.storageSummary = await getBattlemapStorageSummary(getBattlemaps(sess.sharedDoc));
    if (!destroyed) renderChrome();
  }

  function ensureMapBlob(map, forceRequest = false) {
    if (map && map.blobHash) ensureBlobImg(map.blobHash, map.mime, forceRequest);
  }

  function disposeCacheEntry(entry) {
    if (!entry) return;
    if (entry.kind === 'video' && entry.el) {
      try { entry.el.pause(); } catch (_) {}
      entry.el.removeAttribute('src');
      try { entry.el.load(); } catch (_) {}
    }
    if (entry.el && mediaLayerEl && entry.el.parentNode === mediaLayerEl) {
      mediaLayerEl.removeChild(entry.el);
    }
    if (entry.url) URL.revokeObjectURL(entry.url);
  }

  // Shared by map backgrounds (img/video DOM layer) and token images (canvas img).
  function ensureBlobImg(hash, mime, forceRequest = false) {
    if (!hash) return;
    const cached = imgCache.get(hash);
    if (cached && cached.ready && !forceRequest) return;
    if (cached && cached.loading && !forceRequest) return;

    const entry = cached || { img: null, el: null, kind: 'img', url: '', loading: true, failed: false, ready: false };
    entry.loading = true;
    imgCache.set(hash, entry);

    getBlob(hash).then((rec) => {
      if (destroyed) return;
      if (rec && rec.data) {
        const resolvedMime = rec.mime || mime || 'image/webp';
        const blob = new Blob([rec.data], { type: resolvedMime });
        const url = URL.createObjectURL(blob);
        if (isVideoMapMime(resolvedMime)) {
          const video = document.createElement('video');
          video.muted = true;
          video.defaultMuted = true;
          video.loop = true;
          video.autoplay = true;
          video.playsInline = true;
          video.disablePictureInPicture = true;
          video.preload = 'auto';
          video.onloadeddata = () => {
            if (destroyed) { URL.revokeObjectURL(url); return; }
            if (entry.el && entry.el !== video) disposeCacheEntry(entry);
            else if (entry.url && entry.url !== url) URL.revokeObjectURL(entry.url);
            entry.img = null;
            entry.el = video;
            entry.kind = 'video';
            entry.url = url;
            entry.loading = false;
            entry.failed = false;
            entry.ready = true;
            updateTopBadge(getActiveMap());
            scheduleDraw();
          };
          video.onerror = () => {
            video.removeAttribute('src');
            URL.revokeObjectURL(url);
            entry.loading = false;
            entry.failed = true;
            entry.ready = false;
            updateTopBadge(getActiveMap());
          };
          video.src = url;
          return;
        }
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (destroyed) { URL.revokeObjectURL(url); return; }
          if (entry.el && entry.el !== img) disposeCacheEntry(entry);
          else if (entry.url && entry.url !== url) URL.revokeObjectURL(entry.url);
          entry.img = img;
          entry.el = img;
          entry.kind = 'img';
          entry.url = url;
          entry.loading = false;
          entry.failed = false;
          entry.ready = true;
          updateTopBadge(getActiveMap());
          scheduleDraw();
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          entry.loading = false;
          entry.failed = true;
          entry.ready = false;
          updateTopBadge(getActiveMap());
        };
        img.src = url;
      } else {
        entry.loading = false;
        const lastReq = pendingRequests.get(hash) || 0;
        if (forceRequest || Date.now() - lastReq > 4000) {
          pendingRequests.set(hash, Date.now());
          requestCampaignBlob(hash);
        }
        updateTopBadge(getActiveMap());
      }
    }).catch(() => { entry.loading = false; });
  }

  function getAvatarImg(url) {
    const safe = safeImgSrc(url);
    if (!safe) return null;
    const existing = avatarImgCache.get(safe);
    if (existing) return existing.complete && existing.naturalWidth > 0 ? existing : null;
    const img = new Image();
    img.onload = () => scheduleDraw();
    img.src = safe;
    avatarImgCache.set(safe, img);
    return null;
  }

  function updateTopBadge(map) {
    if (povBannerEl) povBannerEl.classList.toggle('hidden', !ui.playerViewPreview);
    if (!badgeTlEl) return;
    if (!map) {
      badgeTlEl.classList.add('hidden');
      return;
    }
    if (map.blobHash) {
      const entry = imgCache.get(map.blobHash);
      if (!entry || !entry.ready) {
        badgeTlEl.textContent = entry && entry.failed ? 'Map decode failed' : 'Receiving map from DM...';
        badgeTlEl.classList.remove('hidden');
        return;
      }
    }
    if (map.fogEnabled && effectiveDM() && (ui.tool === 'fog-reveal' || ui.tool === 'fog-hide')) {
      badgeTlEl.textContent = ui.tool === 'fog-reveal' ? 'Fog Brush: Reveal' : 'Fog Brush: Hide';
      badgeTlEl.classList.remove('hidden');
      return;
    }
    if (ui.tool === 'ruler') {
      badgeTlEl.textContent = 'Drag to measure distance';
      badgeTlEl.classList.remove('hidden');
      return;
    }
    if (ui.tool === 'ping') {
      badgeTlEl.textContent = 'Tap anywhere to ping party';
      badgeTlEl.classList.remove('hidden');
      return;
    }
    badgeTlEl.classList.add('hidden');
  }

  function syncCanvasSize() {
    if (!wrapEl || !canvasEl) return { w: 0, h: 0 };
    const w = Math.max(1, wrapEl.clientWidth);
    const h = Math.max(1, wrapEl.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }
    return { w, h, dpr };
  }

  function scheduleDraw() {
    if (drawPending || destroyed) return;
    drawPending = true;
    requestAnimationFrame(() => {
      drawPending = false;
      draw();
    });
  }

  function syncMediaLayer(map) {
    if (!mediaLayerEl) return false;
    const entry = map && map.blobHash ? imgCache.get(map.blobHash) : null;
    if (!entry || !entry.ready || !entry.el) {
      const prev = mediaLayerEl.firstElementChild;
      if (prev) {
        if (prev.tagName === 'VIDEO') { try { prev.pause(); } catch (_) {} }
        mediaLayerEl.removeChild(prev);
      }
      mediaLayerEl.classList.add('hidden');
      return false;
    }
    const prev = mediaLayerEl.firstElementChild;
    if (prev !== entry.el) {
      if (prev) {
        if (prev.tagName === 'VIDEO') { try { prev.pause(); } catch (_) {} }
        mediaLayerEl.removeChild(prev);
      }
      mediaLayerEl.appendChild(entry.el);
      if (entry.kind === 'video') {
        entry.el.play().catch(() => {});
      }
    }
    mediaLayerEl.style.width = `${map.width}px`;
    mediaLayerEl.style.height = `${map.height}px`;
    mediaLayerEl.style.transform = `translate3d(${cam.x}px, ${cam.y}px, 0) scale(${cam.zoom})`;
    mediaLayerEl.classList.remove('hidden');
    return true;
  }

  function draw() {
    if (!ctx || destroyed) return;
    const { w, h, dpr } = syncCanvasSize();
    if (w <= 0 || h <= 0) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const map = getActiveMap();
    const effDM = effectiveDM();
    if (badgeBrEl) badgeBrEl.textContent = `${Math.round(cam.zoom * 100)}%`;

    if (!map) {
      syncMediaLayer(null);
      ctx.fillStyle = '#64748b';
      ctx.font = '700 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(isDM ? 'Upload a map or create a Blank Grid in Map Library above.' : 'Waiting for the DM to share a battlemap...', w / 2, h / 2);
      return;
    }

    if (cam.initializedForMapId !== map.id) fitCameraToMap(map);
    const hasMediaLayer = syncMediaLayer(map);

    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.zoom, cam.zoom);

    if (!hasMediaLayer) {
      ctx.fillStyle = '#12151e';
      ctx.fillRect(0, 0, map.width, map.height);
      if (map.blobHash) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
        ctx.lineWidth = 2 / cam.zoom;
        ctx.strokeRect(0, 0, map.width, map.height);
      }
    }

    if (map.gridEnabled && ui.showLocalGrid) {
      const gs = Math.max(16, map.gridSize);
      const ox = ((map.gridOffsetX % gs) + gs) % gs;
      const oy = ((map.gridOffsetY % gs) + gs) % gs;
      ctx.save();
      ctx.strokeStyle = map.gridColor || '#ffffff';
      ctx.globalAlpha = Math.max(0.05, Math.min(0.9, map.gridOpacity || 0.28));
      ctx.lineWidth = Math.max(0.8, 1 / cam.zoom);
      ctx.beginPath();
      for (let x = ox; x <= map.width; x += gs) { ctx.moveTo(x, 0); ctx.lineTo(x, map.height); }
      for (let y = oy; y <= map.height; y += gs) { ctx.moveTo(0, y); ctx.lineTo(map.width, y); }
      ctx.stroke();
      ctx.restore();
    }

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 1.5 / cam.zoom;
    ctx.strokeRect(0, 0, map.width, map.height);

    const gs = Math.max(16, map.gridSize);
    const drawShapeOverlay = (geo, { color = '#eab308', opacity = 0.2, showLabel = true, labelText = null, dashedLine = false } = {}) => {
      ctx.save();
      if (geo.cells.length > 0) {
        ctx.save();
        ctx.globalAlpha = Math.max(0.08, Math.min(0.85, opacity));
        ctx.fillStyle = color;
        for (const cell of geo.cells) {
          ctx.fillRect(cell.x, cell.y, cell.size, cell.size);
        }
        ctx.restore();
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.4 / cam.zoom;
      let lx = geo.end.x;
      let ly = geo.end.y;
      if (geo.shape === 'line') {
        if (dashedLine) ctx.setLineDash([8 / cam.zoom, 5 / cam.zoom]);
        ctx.beginPath();
        ctx.moveTo(geo.start.x, geo.start.y);
        ctx.lineTo(geo.end.x, geo.end.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(geo.start.x, geo.start.y, 4 / cam.zoom, 0, Math.PI * 2);
        ctx.arc(geo.end.x, geo.end.y, 4 / cam.zoom, 0, Math.PI * 2);
        ctx.fill();
        lx = (geo.start.x + geo.end.x) / 2;
        ly = (geo.start.y + geo.end.y) / 2;
      } else if (geo.shape === 'circle') {
        ctx.beginPath();
        ctx.arc(geo.start.x, geo.start.y, geo.radiusPx, 0, Math.PI * 2);
        ctx.stroke();
        if (dashedLine) {
          ctx.setLineDash([6 / cam.zoom, 4 / cam.zoom]);
          ctx.beginPath();
          ctx.moveTo(geo.start.x, geo.start.y);
          ctx.lineTo(geo.end.x, geo.end.y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        lx = geo.start.x;
        ly = geo.start.y - geo.radiusPx;
      } else if (geo.shape === 'cone') {
        ctx.save();
        ctx.globalAlpha = Math.max(0.08, Math.min(0.65, opacity * 0.75));
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(geo.start.x, geo.start.y);
        ctx.arc(geo.start.x, geo.start.y, geo.lengthPx, geo.angle - geo.halfAngle, geo.angle + geo.halfAngle);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        ctx.beginPath();
        ctx.moveTo(geo.start.x, geo.start.y);
        ctx.arc(geo.start.x, geo.start.y, geo.lengthPx, geo.angle - geo.halfAngle, geo.angle + geo.halfAngle);
        ctx.closePath();
        ctx.stroke();
        lx = geo.start.x + Math.cos(geo.angle) * (geo.lengthPx * 0.55);
        ly = geo.start.y + Math.sin(geo.angle) * (geo.lengthPx * 0.55);
      } else if (geo.shape === 'square') {
        ctx.strokeRect(geo.boxX, geo.boxY, geo.boxSize, geo.boxSize);
        lx = geo.boxX + geo.boxSize / 2;
        ly = geo.boxY;
      }
      if (showLabel) {
        const text = labelText || geo.label;
        const fs = Math.max(11, 13 / cam.zoom);
        ctx.font = `800 ${fs}px Inter, sans-serif`;
        const tw = ctx.measureText(text).width + 14 / cam.zoom;
        const th = fs + 8 / cam.zoom;
        ctx.fillStyle = 'rgba(9, 11, 16, 0.92)';
        ctx.fillRect(lx - tw / 2, ly - th - 6 / cam.zoom, tw, th);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2 / cam.zoom;
        ctx.strokeRect(lx - tw / 2, ly - th - 6 / cam.zoom, tw, th);
        ctx.fillStyle = '#fef9c3';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, lx, ly - th / 2 - 6 / cam.zoom);
      }
      ctx.restore();
    };

    // Persistent DM-drawn AoE shapes (under tokens and Fog of War)
    const savedDrawings = getDrawingsForMap(sess.sharedDoc, map.id);
    for (const drv of savedDrawings) {
      const shifted = (dragDrawingState && dragDrawingState.id === drv.id)
        ? Object.assign({}, drv, {
            x1: drv.x1 + dragDrawingState.dx,
            y1: drv.y1 + dragDrawingState.dy,
            x2: drv.x2 + dragDrawingState.dx,
            y2: drv.y2 + dragDrawingState.dy
          })
        : drv;
      drawShapeOverlay(computeRulerGeometry(shifted, map), { color: shifted.color, opacity: shifted.opacity, showLabel: false, dashedLine: Boolean(dragDrawingState && dragDrawingState.id === drv.id) });
      if (effDM && ui.tool === 'draw-move') {
        const hp = getDrawingHandlePoint(shifted, map);
        ctx.save();
        ctx.beginPath();
        ctx.arc(hp.x, hp.y, 9 / cam.zoom, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(15, 18, 24, 0.88)';
        ctx.fill();
        ctx.strokeStyle = shifted.color || '#eab308';
        ctx.lineWidth = 2 / cam.zoom;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(hp.x - 4 / cam.zoom, hp.y);
        ctx.lineTo(hp.x + 4 / cam.zoom, hp.y);
        ctx.moveTo(hp.x, hp.y - 4 / cam.zoom);
        ctx.lineTo(hp.x, hp.y + 4 / cam.zoom);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.6 / cam.zoom;
        ctx.stroke();
        ctx.restore();
      }
    }

    const tokens = getHydratedTokens(map);
    const revealed = map.fogEnabled ? getFogRevealedSet(sess.sharedDoc, map.id) : null;
    // Token-aligned auras (under all tokens and Fog of War; follow live drag preview)
    for (const tok of tokens) {
      if (!Array.isArray(tok.auras) || tok.auras.length === 0) continue;
      const pos = dragTokenPreviews.get(tok.id) || { x: tok.x, y: tok.y };
      for (const aura of tok.auras) {
        const geo = computeTokenAuraGeometry(tok, aura, map, pos);
        if (!geo) continue;
        const fillAlpha = (tok.isHidden ? 0.58 : 1) * (Number(aura.opacity) || 0.2);
        const strokeAlpha = tok.isHidden ? 0.58 : 0.9;
        ctx.save();
        ctx.fillStyle = aura.color || '#eab308';
        ctx.strokeStyle = aura.color || '#eab308';
        ctx.lineWidth = 2 / cam.zoom;
        ctx.beginPath();
        if (geo.shape === 'square') {
          ctx.rect(geo.boxX, geo.boxY, geo.boxSize, geo.boxSize);
        } else {
          ctx.arc(geo.cx, geo.cy, geo.radiusPx, 0, Math.PI * 2);
        }
        ctx.globalAlpha = fillAlpha;
        ctx.fill();
        ctx.globalAlpha = strokeAlpha;
        if (tok.isHidden) ctx.setLineDash([6 / cam.zoom, 4 / cam.zoom]);
        ctx.stroke();
        ctx.restore();
      }
    }
    for (const tok of tokens) {
      const pos = dragTokenPreviews.get(tok.id) || { x: tok.x, y: tok.y };

      const radius = (tok.size * gs) * 0.44;
      ctx.save();
      if (tok.isHidden) ctx.globalAlpha = 0.58;

      if (tok.isActiveTurn) {
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius + 5 / cam.zoom, 0, Math.PI * 2);
        ctx.strokeStyle = '#eab308';
        ctx.lineWidth = 3.5 / cam.zoom;
        ctx.stroke();
      }
      if (ui.selectedTokenId === tok.id) {
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius + 3 / cam.zoom, 0, Math.PI * 2);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2 / cam.zoom;
        ctx.stroke();
      } else if (selectedTokenIds.has(tok.id)) {
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius + 3 / cam.zoom, 0, Math.PI * 2);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.2 / cam.zoom;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = '#0f1318';
      ctx.fill();

      let blobImg = null;
      if (tok.imageHash) {
        const ent = imgCache.get(tok.imageHash);
        if (ent && ent.img) blobImg = ent.img;
        else if (!ent || (!ent.loading && !ent.failed && Date.now() - (pendingRequests.get(tok.imageHash) || 0) > 4000)) ensureBlobImg(tok.imageHash, 'image/webp');
      }
      const avatar = blobImg || (tok.avatarDataUrl ? getAvatarImg(tok.avatarDataUrl) : null);
      if (avatar) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, radius - 1.5, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(avatar, pos.x - radius, pos.y - radius, radius * 2, radius * 2);
        ctx.restore();
      } else {
        ctx.fillStyle = tok.color || '#38bdf8';
        ctx.font = `800 ${Math.max(10, Math.round(radius * 0.72))}px Inter, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(tok.label || '?').slice(0, 3), pos.x, pos.y + 1);
      }

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      if (tok.isHidden) ctx.setLineDash([5, 4]);
      ctx.strokeStyle = tok.color || '#38bdf8';
      ctx.lineWidth = Math.max(2, radius * 0.14);
      ctx.stroke();
      ctx.setLineDash([]);

      if (tok.hp !== null && tok.maxHp) {
        const bw = radius * 1.7;
        const bh = Math.max(4, radius * 0.18);
        const bx = pos.x - bw / 2;
        const by = pos.y - radius - bh - 3;
        const pct = Math.max(0, Math.min(1, Number(tok.hp) / Math.max(1, Number(tok.maxHp))));
        ctx.fillStyle = 'rgba(0,0,0,0.78)';
        ctx.fillRect(bx - 1, by - 1, bw + 2, bh + 2);
        ctx.fillStyle = pct > 0.5 ? '#10b981' : (pct > 0.25 ? '#f59e0b' : '#f43f5e');
        ctx.fillRect(bx, by, bw * pct, bh);
      }

      const fontSize = Math.max(10, Math.min(16, 11 / Math.max(0.55, Math.min(1.2, cam.zoom))));
      ctx.font = `700 ${fontSize}px Inter, sans-serif`;
      const text = tok.isHidden ? `${tok.name} (Hidden)` : tok.name;
      const tw = ctx.measureText(text).width + 8;
      const ty = pos.y + radius + 4;
      ctx.fillStyle = 'rgba(9, 11, 16, 0.85)';
      ctx.fillRect(pos.x - tw / 2, ty, tw, fontSize + 4);
      ctx.fillStyle = tok.isHidden ? '#fcd34d' : '#f4f4f5';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(text, pos.x, ty + 2);

      const conds = Array.isArray(tok.conditions) ? tok.conditions : [];
      if (conds.length > 0) {
        const cfs = Math.max(9, fontSize - 1);
        ctx.font = `800 ${cfs}px Inter, sans-serif`;
        const cLabel = conds.length === 1 ? conds[0] : `${conds[0]} +${conds.length - 1}`;
        const cw = ctx.measureText(cLabel).width + 8;
        const cy = ty + fontSize + 6;
        ctx.fillStyle = 'rgba(159, 18, 57, 0.92)';
        ctx.fillRect(pos.x - cw / 2, cy, cw, cfs + 4);
        ctx.fillStyle = '#ffe4e6';
        ctx.fillText(cLabel, pos.x, cy + 2);
      }
      ctx.restore();
    }

    if (map.fogEnabled && revealed) {
      const { cols, rows } = getMapGridDimensions(map);
      const ox = Number(map.gridOffsetX) || 0;
      const oy = Number(map.gridOffsetY) || 0;
      const playerFogOp = Math.max(0.25, Math.min(1, Number(map.fogOpacity ?? 0.96)));
      ctx.save();
      ctx.fillStyle = map.fogColor || '#06080c';
      ctx.globalAlpha = effDM ? Math.min(playerFogOp, Number((playerFogOp * 0.55).toFixed(2))) : playerFogOp;
      for (let r = 0; r < rows; r++) {
        const y = Math.max(0, oy + r * gs);
        const cellH = Math.min(map.height, oy + (r + 1) * gs) - y;
        if (cellH <= 0) continue;
        for (let c = 0; c < cols; c++) {
          const key = `${c},${r}`;
          const isPreviewRevealed = dragMode === 'fog' && ui.tool === 'fog-reveal' && fogBrushSet.has(key);
          const isPreviewHidden = dragMode === 'fog' && ui.tool === 'fog-hide' && fogBrushSet.has(key);
          const isRev = (revealed.has(key) || isPreviewRevealed) && !isPreviewHidden;
          if (isRev) continue;
          const x = Math.max(0, ox + c * gs);
          const cellW = Math.min(map.width, ox + (c + 1) * gs) - x;
          if (cellW > 0) ctx.fillRect(x, y, cellW + 0.5, cellH + 0.5);
        }
      }
      ctx.restore();
    }

    if (drawPreview) {
      drawShapeOverlay(computeRulerGeometry(drawPreview, map), { color: drawPreview.color, opacity: drawPreview.opacity, showLabel: true, dashedLine: false });
    }

    if (ruler) {
      drawShapeOverlay(computeRulerGeometry(ruler, map), { color: '#eab308', opacity: 0.19, showLabel: true, dashedLine: true });
    }

    const now = Date.now();
    for (const [pid, rr] of remoteRulers.entries()) {
      if (!rr || now - rr.ts > REMOTE_RULER_STALE_MS) { remoteRulers.delete(pid); continue; }
      if (rr.mapId !== map.id) continue;
      const geo = computeRulerGeometry(rr, map);
      const labelText = rr.actor ? `${rr.actor}: ${geo.label}` : geo.label;
      drawShapeOverlay(geo, { color: rr.color || '#38bdf8', opacity: 0.16, showLabel: true, labelText, dashedLine: true });
    }

    pings = pings.filter((p) => now - p.startedAt < PING_DURATION_MS);
    for (const p of pings) {
      const t = (now - p.startedAt) / PING_DURATION_MS;
      const alpha = Math.max(0, 1 - t);
      const baseR = (gs * 0.25) + t * (gs * 1.45);
      ctx.save();
      ctx.strokeStyle = p.color || '#eab308';
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 3.5 / cam.zoom;
      ctx.beginPath();
      ctx.arc(p.x, p.y, baseR, 0, Math.PI * 2);
      ctx.stroke();
      if (t > 0.18) {
        const t2 = (t - 0.18) / 0.82;
        ctx.globalAlpha = (1 - t2) * 0.7;
        ctx.beginPath();
        ctx.arc(p.x, p.y, (gs * 0.15) + t2 * (gs * 1.05), 0, Math.PI * 2);
        ctx.stroke();
      }
      if (p.actor) {
        const fs = Math.max(10, 11 / cam.zoom);
        ctx.font = `800 ${fs}px Inter, sans-serif`;
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.fillText(p.actor, p.x, p.y - baseR - 6 / cam.zoom);
      }
      ctx.restore();
    }
    if (dragMode === 'select' && selectBox) {
      const rx = Math.min(selectBox.x1, selectBox.x2);
      const ry = Math.min(selectBox.y1, selectBox.y2);
      const rw = Math.abs(selectBox.x2 - selectBox.x1);
      const rh = Math.abs(selectBox.y2 - selectBox.y1);
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.8 / cam.zoom;
      ctx.setLineDash([6 / cam.zoom, 4 / cam.zoom]);
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }
    ctx.restore();
    positionTokenPopover(map);
  }

  function startPingLoop() {
    if (pingRaf !== null || destroyed) return;
    const tick = () => {
      if (destroyed) { pingRaf = null; return; }
      const now = Date.now();
      pings = pings.filter((p) => now - p.startedAt < PING_DURATION_MS);
      draw();
      if (pings.length > 0) pingRaf = requestAnimationFrame(tick);
      else pingRaf = null;
    };
    pingRaf = requestAnimationFrame(tick);
  }

  function triggerPing(worldX, worldY, { broadcast = true, color = null, actor = null } = {}) {
    const map = getActiveMap();
    if (!map) return;
    const pingColor = color || (isDM ? '#eab308' : '#38bdf8');
    const pingActor = actor || sess.record.playerName || (isDM ? 'DM' : 'Player');
    pings.push({ x: worldX, y: worldY, color: pingColor, actor: pingActor, startedAt: Date.now() });
    startPingLoop();
    if (broadcast) {
      sendCampaignEphemeral({ kind: 'vtt-ping', mapId: map.id, x: worldX, y: worldY, color: pingColor, actor: pingActor, ts: Date.now() });
    }
  }

  function broadcastRuler(map, active) {
    if (!map) return;
    const now = Date.now();
    if (active && now - lastRulerBroadcastAt < 60) return;
    lastRulerBroadcastAt = now;
    const actor = sess.record.playerName || (isDM ? 'DM' : 'Player');
    const color = isDM ? '#eab308' : '#38bdf8';
    sendCampaignEphemeral(active && ruler
      ? { kind: 'vtt-ruler', peerId: localRulerPeerId, mapId: map.id, shape: ruler.shape, x1: ruler.x1, y1: ruler.y1, x2: ruler.x2, y2: ruler.y2, color, actor, active: true, ts: now }
      : { kind: 'vtt-ruler', peerId: localRulerPeerId, mapId: map.id, active: false, ts: now });
  }

  function hitTestToken(wx, wy, map) {
    const tokens = getHydratedTokens(map);
    const gs = Math.max(16, map.gridSize);
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i];
      const r = (t.size * gs) * 0.48;
      if (Math.hypot(wx - t.x, wy - t.y) <= r) return t;
    }
    return null;
  }

  function cellKeyAt(wx, wy, map) {
    const gs = Math.max(16, map.gridSize);
    const c = Math.floor((wx - (map.gridOffsetX || 0)) / gs);
    const r = Math.floor((wy - (map.gridOffsetY || 0)) / gs);
    const { cols, rows } = getMapGridDimensions(map);
    if (c < 0 || r < 0 || c >= cols || r >= rows) return null;
    return `${c},${r}`;
  }

  function getCanvasLocalPoint(e) {
    const rect = canvasEl.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function onPointerDown(e) {
    if (!canvasEl) return;
    canvasEl.setPointerCapture(e.pointerId);
    const pt = getCanvasLocalPoint(e);
    activePointers.set(e.pointerId, pt);
    const map = getActiveMap();
    if (!map) return;
    if (ui.rulerMenuOpen || ui.drawMenuOpen || ui.fogMenuOpen || ui.initMenuOpen) {
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      renderToolbar(getBattlemaps(sess.sharedDoc), map);
    }

    if (activePointers.size === 2) {
      const [a, b] = Array.from(activePointers.values());
      dragMode = 'pinch';
      dragTokenPreviews.clear();
      dragGroupStart = null;
      dragAnchorStart = null;
      selectBox = null;
      fogBrushSet.clear();
      if (ruler) { ruler = null; broadcastRuler(map, false); }
      drawPreview = null;
      pinchStartDist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
      pinchStartZoom = cam.zoom;
      pinchWorldCenter = screenToWorld((a.x + b.x) / 2, (a.y + b.y) / 2);
      return;
    }

    const world = screenToWorld(pt.x, pt.y);
    if (ui.tool === 'ping' || (ui.tool === 'move' && e.shiftKey)) {
      triggerPing(world.x, world.y);
      return;
    }
    if (ui.tool === 'ruler') {
      dragMode = 'ruler';
      ruler = { shape: ui.rulerShape, x1: world.x, y1: world.y, x2: world.x, y2: world.y };
      lastRulerBroadcastAt = 0;
      broadcastRuler(map, true);
      scheduleDraw();
      return;
    }
    if (effectiveDM() && ui.tool === 'draw') {
      dragMode = 'draw';
      drawPreview = { shape: ui.drawShape, x1: world.x, y1: world.y, x2: world.x, y2: world.y, color: ui.drawColor, opacity: ui.drawOpacity };
      scheduleDraw();
      return;
    }
    if (effectiveDM() && ui.tool === 'draw-move') {
      const hitDrv = hitTestBattlemapDrawing(world.x, world.y, getDrawingsForMap(sess.sharedDoc, map.id), map);
      if (hitDrv) {
        dragMode = 'draw-move';
        dragDrawingState = { id: hitDrv.id, startWx: world.x, startWy: world.y, dx: 0, dy: 0 };
        canvasEl.classList.add('is-dragging');
        scheduleDraw();
        return;
      }
    }
    if (effectiveDM() && (ui.tool === 'fog-reveal' || ui.tool === 'fog-hide')) {
      dragMode = 'fog';
      fogBrushSet.clear();
      const k = cellKeyAt(world.x, world.y, map);
      if (k) fogBrushSet.add(k);
      scheduleDraw();
      return;
    }

    const isMultiIntent = ui.tool === 'select' || e.ctrlKey || e.metaKey;
    const hit = hitTestToken(world.x, world.y, map);
    if (hit) {
      const inGroupDrag = selectedTokenIds.has(hit.id) && selectedTokenIds.size > 1;
      wasSelectedTokenId = isMultiIntent ? null : ui.selectedTokenId;
      if (ui.selectedTokenId) {
        ui.selectedTokenId = null;
        ui.auraMenuOpen = false;
        renderTokenActionBar(map);
      }
      if (!isMultiIntent && !inGroupDrag && selectedTokenIds.size > 0) {
        selectedTokenIds.clear();
      }
      pendingTokenClickId = (isMultiIntent || inGroupDrag) ? null : hit.id;
      dragTokenStartScreen = pt;
      dragTokenMoved = false;
      if (isMultiIntent && canControlToken(hit)) {
        dragTokenId = hit.id;
        dragTokenOffset = { x: world.x - hit.x, y: world.y - hit.y };
        dragAnchorStart = { x: hit.x, y: hit.y };
        const groupTokens = (inGroupDrag
          ? getHydratedTokens(map).filter((t) => selectedTokenIds.has(t.id) && canControlToken(t))
          : [hit]);
        dragGroupStart = new Map(groupTokens.map((t) => [t.id, { id: t.id, x: t.x, y: t.y, size: t.size || 1 }]));
        dragTokenPreviews.clear();
        groupTokens.forEach((t) => dragTokenPreviews.set(t.id, { x: t.x, y: t.y }));
        dragMode = 'token-multi';
        scheduleDraw();
        return;
      }
      if (canControlToken(hit)) {
        dragMode = 'token';
        dragTokenId = hit.id;
        dragTokenOffset = { x: world.x - hit.x, y: world.y - hit.y };
        dragAnchorStart = { x: hit.x, y: hit.y };
        const groupTokens = inGroupDrag
          ? getHydratedTokens(map).filter((t) => selectedTokenIds.has(t.id) && canControlToken(t))
          : [hit];
        dragGroupStart = new Map(groupTokens.map((t) => [t.id, { id: t.id, x: t.x, y: t.y, size: t.size || 1 }]));
        dragTokenPreviews.clear();
        groupTokens.forEach((t) => dragTokenPreviews.set(t.id, { x: t.x, y: t.y }));
      }
      scheduleDraw();
      return;
    }

    wasSelectedTokenId = null;
    if (isMultiIntent) {
      if (ui.selectedTokenId) {
        ui.selectedTokenId = null;
        ui.auraMenuOpen = false;
        renderTokenActionBar(map);
      }
      dragMode = 'select';
      selectAdditive = Boolean(e.ctrlKey || e.metaKey);
      selectBox = { x1: world.x, y1: world.y, x2: world.x, y2: world.y };
      scheduleDraw();
      return;
    }
    if (ui.selectedTokenId || selectedTokenIds.size > 0) {
      ui.selectedTokenId = null;
      selectedTokenIds.clear();
      ui.auraMenuOpen = false;
      renderChrome();
    }
    dragMode = 'pan';
    dragStartScreen = pt;
    dragStartCam = { x: cam.x, y: cam.y, zoom: cam.zoom };
    canvasEl.classList.add('is-dragging');
  }

  function onPointerMove(e) {
    if (!activePointers.has(e.pointerId)) return;
    const pt = getCanvasLocalPoint(e);
    activePointers.set(e.pointerId, pt);
    const map = getActiveMap();
    if (!map) return;

    if (dragMode === 'pinch' && activePointers.size === 2) {
      const [a, b] = Array.from(activePointers.values());
      const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      cam.zoom = Math.max(0.15, Math.min(4, pinchStartZoom * (dist / pinchStartDist)));
      cam.x = midX - pinchWorldCenter.x * cam.zoom;
      cam.y = midY - pinchWorldCenter.y * cam.zoom;
      scheduleDraw();
      return;
    }

    const world = screenToWorld(pt.x, pt.y);
    if (dragMode === 'pan') {
      cam.x = dragStartCam.x + (pt.x - dragStartScreen.x);
      cam.y = dragStartCam.y + (pt.y - dragStartScreen.y);
      scheduleDraw();
    } else if (dragMode === 'select' && selectBox) {
      selectBox.x2 = world.x;
      selectBox.y2 = world.y;
      scheduleDraw();
    } else if (dragMode === 'ruler' && ruler) {
      ruler.x2 = world.x;
      ruler.y2 = world.y;
      broadcastRuler(map, true);
      scheduleDraw();
    } else if (dragMode === 'draw' && drawPreview && effectiveDM()) {
      drawPreview.x2 = world.x;
      drawPreview.y2 = world.y;
      scheduleDraw();
    } else if (dragMode === 'draw-move' && dragDrawingState && effectiveDM()) {
      dragDrawingState.dx = world.x - dragDrawingState.startWx;
      dragDrawingState.dy = world.y - dragDrawingState.startWy;
      scheduleDraw();
    } else if (dragMode === 'fog' && effectiveDM()) {
      const k = cellKeyAt(world.x, world.y, map);
      if (k && !fogBrushSet.has(k)) { fogBrushSet.add(k); scheduleDraw(); }
    } else if ((dragMode === 'token' || dragMode === 'token-multi') && dragTokenId && dragGroupStart && dragAnchorStart) {
      if (!dragTokenMoved) {
        if (Math.hypot(pt.x - dragTokenStartScreen.x, pt.y - dragTokenStartScreen.y) <= 5) return;
        dragTokenMoved = true;
        pendingTokenClickId = null;
        if (canvasEl) canvasEl.classList.add('is-dragging');
      }
      const nx = Math.max(0, Math.min(map.width, world.x - dragTokenOffset.x));
      const ny = Math.max(0, Math.min(map.height, world.y - dragTokenOffset.y));
      const dx = nx - dragAnchorStart.x;
      const dy = ny - dragAnchorStart.y;
      const batch = [];
      dragGroupStart.forEach((st, id) => {
        const tx = Math.max(0, Math.min(map.width, st.x + dx));
        const ty = Math.max(0, Math.min(map.height, st.y + dy));
        dragTokenPreviews.set(id, { x: tx, y: ty });
        batch.push({ id, x: tx, y: ty });
      });
      const now = Date.now();
      if (now - lastSyncMoveAt > 80) {
        lastSyncMoveAt = now;
        moveBattlemapTokensBatch(sess.sharedDoc, sess.dmOnlyDoc, batch);
      }
      scheduleDraw();
    } else if (pendingTokenClickId && Math.hypot(pt.x - dragTokenStartScreen.x, pt.y - dragTokenStartScreen.y) > 5) {
      pendingTokenClickId = null;
    }
  }

  function onPointerUp(e) {
    const map = getActiveMap();
    activePointers.delete(e.pointerId);
    if (canvasEl) {
      try { canvasEl.releasePointerCapture(e.pointerId); } catch (_) {}
      canvasEl.classList.remove('is-dragging');
    }

    if ((dragMode === 'token' || dragMode === 'token-multi') && dragTokenId && dragGroupStart && dragAnchorStart && dragTokenMoved && map) {
      const anchorPrev = dragTokenPreviews.get(dragTokenId);
      if (anchorPrev) {
        const dx = anchorPrev.x - dragAnchorStart.x;
        const dy = anchorPrev.y - dragAnchorStart.y;
        const targets = computeGroupMoveTargets(Array.from(dragGroupStart.values()), dragTokenId, dx, dy, map, ui.snap && map.gridEnabled);
        moveBattlemapTokensBatch(sess.sharedDoc, sess.dmOnlyDoc, targets);
      }
    } else if (dragMode === 'token-multi' && dragTokenId && !dragTokenMoved && map) {
      if (selectedTokenIds.has(dragTokenId)) selectedTokenIds.delete(dragTokenId);
      else selectedTokenIds.add(dragTokenId);
      renderToolbar(getBattlemaps(sess.sharedDoc), map);
    } else if (dragMode === 'select' && selectBox && map) {
      const minX = Math.min(selectBox.x1, selectBox.x2);
      const maxX = Math.max(selectBox.x1, selectBox.x2);
      const minY = Math.min(selectBox.y1, selectBox.y2);
      const maxY = Math.max(selectBox.y1, selectBox.y2);
      const draggedBox = (maxX - minX) >= 4 || (maxY - minY) >= 4;
      if (!selectAdditive) selectedTokenIds.clear();
      if (draggedBox) {
        getHydratedTokens(map).forEach((t) => {
          if (!canControlToken(t)) return;
          if (t.x >= minX && t.x <= maxX && t.y >= minY && t.y <= maxY) selectedTokenIds.add(t.id);
        });
      }
      selectBox = null;
      renderToolbar(getBattlemaps(sess.sharedDoc), map);
    } else if (pendingTokenClickId && !dragTokenMoved && map) {
      // Single-clicking the already-selected token toggles its popover closed
      if (pendingTokenClickId !== wasSelectedTokenId) {
        ui.selectedTokenId = pendingTokenClickId;
        renderTokenActionBar(map);
      }
    } else if (dragMode === 'fog' && effectiveDM() && map && fogBrushSet.size > 0) {
      paintFogCells(sess.sharedDoc, map.id, Array.from(fogBrushSet), ui.tool === 'fog-hide' ? 'hide' : 'reveal');
      fogBrushSet.clear();
    } else if (dragMode === 'draw' && drawPreview && effectiveDM() && map) {
      upsertBattlemapDrawing(sess.sharedDoc, Object.assign({ mapId: map.id }, drawPreview));
      drawPreview = null;
    } else if (dragMode === 'draw-move' && dragDrawingState && effectiveDM() && map) {
      let dx = dragDrawingState.dx;
      let dy = dragDrawingState.dy;
      if (ui.snap && map.gridEnabled) {
        const gs = Math.max(16, Number(map.gridSize) || 70);
        dx = Math.round(dx / gs) * gs;
        dy = Math.round(dy / gs) * gs;
      }
      if (dx !== 0 || dy !== 0) {
        moveBattlemapDrawing(sess.sharedDoc, dragDrawingState.id, dx, dy);
      }
      dragDrawingState = null;
      scheduleDraw();
    } else if (dragMode === 'ruler') {
      ruler = null;
      broadcastRuler(map, false);
    }

    if (activePointers.size === 0) {
      dragMode = null;
      dragTokenId = null;
      dragTokenPreviews.clear();
      dragGroupStart = null;
      dragAnchorStart = null;
      selectBox = null;
      selectAdditive = false;
      dragDrawingState = null;
      dragTokenMoved = false;
      pendingTokenClickId = null;
      wasSelectedTokenId = null;
    } else if (activePointers.size === 1 && dragMode === 'pinch') {
      const rem = Array.from(activePointers.values())[0];
      dragMode = 'pan';
      dragStartScreen = rem;
      dragStartCam = { x: cam.x, y: cam.y, zoom: cam.zoom };
    }
    scheduleDraw();
  }

  function onWheel(e) {
    e.preventDefault();
    const pt = getCanvasLocalPoint(e);
    const before = screenToWorld(pt.x, pt.y);
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    cam.zoom = Math.max(0.15, Math.min(4, cam.zoom * factor));
    cam.x = pt.x - before.x * cam.zoom;
    cam.y = pt.y - before.y * cam.zoom;
    scheduleDraw();
  }

  function onKeyDown(e) {
    const tgt = e.target;
    const tag = tgt && tgt.tagName ? tgt.tagName.toUpperCase() : '';
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(tgt && tgt.isContentEditable);
    if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = String(e.key || '').toLowerCase();
      const effDM = effectiveDM();
      const curMap = getBattlemaps(sess.sharedDoc).find((m) => m.id === getActiveBattlemapId(sess.sharedDoc)) || null;
      if (k === 'm') {
        ui.tool = 'move';
        if (canvasEl) canvasEl.classList.remove('is-crosshair');
        updateTopBadge(curMap);
        renderChrome();
        return;
      }
      if (k === 'r') {
        ui.tool = ui.tool === 'ruler' ? 'move' : 'ruler';
        if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move');
        updateTopBadge(curMap);
        renderChrome();
        return;
      }
      if (k === 'p') {
        ui.tool = ui.tool === 'ping' ? 'move' : 'ping';
        if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move');
        updateTopBadge(curMap);
        renderChrome();
        return;
      }
      if (k === 'f' && effDM) {
        ui.tool = ui.tool === 'fog-reveal' ? 'fog-hide' : (ui.tool === 'fog-hide' ? 'move' : 'fog-reveal');
        if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move');
        updateTopBadge(curMap);
        renderChrome();
        return;
      }
      if (k === 'n' && effDM) {
        const initState = getInitiativeState(sess.sharedDoc);
        if (initState.entries.length > 0 && initState.combatStarted) {
          stepInitiativeTurn(sess.sharedDoc, 1);
          renderChrome();
          scheduleDraw();
          return;
        }
      }
    }
    if (e.key !== 'Escape') return;
    const hasOpenOverlay = app && app.state && (app.state.campaignDrawer || app.state.vttLeftWing || app.state.sourcebooksModalOpen || app.state.sheetEditModal || app.state.inlinePanel);
    if (hasOpenOverlay) return;
    if (ui.rulerMenuOpen || ui.drawMenuOpen || ui.fogMenuOpen || ui.initMenuOpen) {
      e.preventDefault();
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      renderChrome();
      return;
    }
    if (ui.drawer) {
      e.preventDefault();
      ui.drawer = null;
      renderChrome();
      scheduleDraw();
      return;
    }
    if (ui.selectedTokenId || selectedTokenIds.size > 0 || ui.tool === 'select') {
      e.preventDefault();
      ui.selectedTokenId = null;
      selectedTokenIds.clear();
      if (ui.tool === 'select') {
        ui.tool = 'move';
        if (canvasEl) canvasEl.classList.remove('is-crosshair');
      }
      renderChrome();
      scheduleDraw();
      return;
    }
    if (ui.fullscreen) {
      ui.fullscreen = false;
      shellEl.classList.remove('hesavi-vtt-fullscreen');
      renderChrome();
      scheduleDraw();
    }
  }

  function renderInitBanner() {
    if (!initBannerEl || !initTogglePillEl) return;
    const effDM = effectiveDM();
    const initState = getInitiativeState(sess.sharedDoc);
    if (!initState.bannerActive) {
      initBannerEl.classList.add('hidden');
      initBannerEl.innerHTML = '';
      initTogglePillEl.classList.add('hidden');
      initTogglePillEl.innerHTML = '';
      return;
    }

    const roster = getPartyRoster(sess.sharedDoc);
    const rosterById = new Map(roster.map((c) => [c.id, c]));
    const linkedCharId = String((sess && sess.record && sess.record.linkedCharId) || '');
    const activeTurn = initState.combatStarted ? initState.entries[initState.activeIndex] : null;
    const iconSvg = '<svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4.5" cy="6" r="1.25" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.25" fill="currentColor" stroke="none"/></svg>';

    if (ui.initBannerCollapsed) {
      initBannerEl.classList.add('hidden');
      initBannerEl.innerHTML = '';
      initTogglePillEl.classList.remove('hidden');
      initTogglePillEl.setAttribute('aria-expanded', 'false');
      initTogglePillEl.title = 'Show Initiative Banner';
      initTogglePillEl.innerHTML = initState.combatStarted
        ? `${iconSvg}<span>R${initState.round}</span>${activeTurn ? `<span class="hesavi-vtt-init-fab-turn">${esc(activeTurn.name)}</span>` : ''}<span class="ui-num ui-fab-badge">${initState.entries.length}</span>`
        : `${iconSvg}<span>Init</span><span class="ui-num ui-fab-badge">${initState.entries.length}</span>`;
      return;
    }

    initTogglePillEl.classList.add('hidden');
    initTogglePillEl.innerHTML = '';
    initBannerEl.classList.remove('hidden');
    const localCharIds = new Set(((app && app.state && app.state.characters) || []).map((c) => c && c.id).filter(Boolean));
    const rollDieSvg = '<svg width="12" height="12" class="shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="15.5" cy="8.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="8.5" cy="15.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="15.5" cy="15.5" r="1.2" fill="currentColor" stroke="none"/></svg>';
    const hasEntries = initState.entries.length > 0;
    const hiddenMons = effDM ? getHiddenMonsters(sess.dmOnlyDoc) : [];
    const eyeSmallSvg = '<svg width="12" height="12" class="shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    initBannerEl.innerHTML = `
      <div class="hesavi-vtt-init-banner-cap">
        <div class="hesavi-vtt-init-cap-stack">
          <span class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-extrabold text-amber-300 ui-num text-center leading-none">${initState.combatStarted ? `R${initState.round}` : 'Init'}</span>
          ${effDM && initState.combatStarted && hasEntries
            ? `<button type="button" id="vtt-banner-prev" class="hesavi-vtt-init-cap-btn" aria-label="Previous turn" title="Previous Turn">&lsaquo;</button>`
            : ''}
        </div>
      </div>
      <div class="hesavi-vtt-init-strip">
        ${initState.entries.length === 0 && hiddenMons.length === 0 ? `<div class="text-[11px] text-slate-400 px-2 py-1 self-center">Waiting for initiative rolls or Encounter prep...</div>` : initState.entries.map((e, idx) => {
          const isTurn = initState.combatStarted && idx === initState.activeIndex;
          const rCard = e.charId ? rosterById.get(e.charId) : null;
          const dispHp = rCard && rCard.hp !== undefined ? rCard.hp : e.hp;
          const dispMaxHp = rCard && rCard.maxHp !== undefined ? rCard.maxHp : e.maxHp;
          const av = rCard ? safeImgSrc(rCard.avatarDataUrl) : '';
          const hpStatus = getCombatantHealthStatus(dispHp, dispMaxHp);
          const isDown = hpStatus && hpStatus.tone === 'down';
          const canSeeExact = effDM || e.type === 'pc' || (linkedCharId && e.controllerCharId === linkedCharId);
          const canRoll = effDM || Boolean(e.charId && (e.charId === linkedCharId || localCharIds.has(e.charId))) || Boolean(linkedCharId && e.controllerCharId === linkedCharId);
          const isUnrolled = e.init === null || e.init === undefined;
          const barColor = hpStatus ? (hpStatus.tone === 'healthy' ? '#10b981' : (hpStatus.tone === 'bloodied' ? '#f59e0b' : (hpStatus.tone === 'critical' ? '#f43f5e' : '#64748b'))) : '#64748b';
          const initTxt = !isUnrolled ? e.init : '—';
          return `
            <div role="button" tabindex="0" data-banner-entry="${esc(e.id)}" class="hesavi-init-card ${isTurn ? 'is-active' : ''} ${isDown ? 'is-down' : ''}">
              ${isUnrolled && canRoll
                ? `<button type="button" data-banner-roll="${esc(e.id)}" class="hesavi-init-score hesavi-init-score-roll ui-num" title="Roll Initiative for ${esc(e.name)}" aria-label="Roll Initiative for ${esc(e.name)}">${rollDieSvg}</button>`
                : `<span class="hesavi-init-score ui-num">${esc(initTxt)}</span>`}
              <div class="hesavi-init-card-top">
                ${av
                  ? `<img src="${esc(av)}" alt="" class="hesavi-init-avatar" />`
                  : `<span class="hesavi-init-avatar">${esc(String(e.name || '?').slice(0, 2).toUpperCase())}</span>`}
                <span class="text-[11px] font-extrabold text-white truncate min-w-0 pr-5">${esc(e.name)}</span>
              </div>
              ${hpStatus ? `
                <div class="hesavi-hp-bar"><div class="hesavi-hp-fill" style="width:${hpStatus.pct}%;background:${barColor};"></div></div>
                <div class="flex items-center justify-between gap-1 text-[11px] leading-none ui-num font-bold">
                  ${canSeeExact ? `<span class="hesavi-init-hp-val hesavi-init-status-${hpStatus.tone} truncate">${dispHp}/${dispMaxHp}</span>` : `<span class="hesavi-init-status-${hpStatus.tone} truncate">${esc(hpStatus.label)}</span>`}
                  ${canSeeExact ? `<span class="hesavi-init-status-text hesavi-init-status-${hpStatus.tone} shrink-0">${esc(hpStatus.label)}</span>` : ''}
                </div>
              ` : `<div class="text-[11px] text-slate-400 truncate">${e.type === 'npc' ? 'NPC' : 'PC'}</div>`}
            </div>
          `;
        }).join('')}
        ${hiddenMons.map((hm) => {
          const isUnrolled = hm.init === null || hm.init === undefined;
          return `
            <div role="button" tabindex="0" data-banner-entry="${esc(hm.id)}" class="hesavi-init-card is-hidden-mon" title="Hidden ambush monster — click Reveal to show players on map &amp; initiative">
              <span class="hesavi-init-score ui-num text-amber-300">${isUnrolled ? '—' : esc(hm.init)}</span>
              <div class="hesavi-init-card-top">
                <span class="hesavi-init-avatar text-amber-300">${esc(String(hm.name || '?').slice(0, 2).toUpperCase())}</span>
                <span class="text-[11px] font-extrabold text-amber-200 truncate min-w-0 pr-5">${esc(hm.name)}</span>
              </div>
              <div class="flex items-center justify-between gap-1 text-[10px] leading-none">
                <span class="font-bold uppercase text-amber-300/90">Hidden</span>
                <button type="button" data-banner-reveal-hid="${esc(hm.id)}" class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/35 border border-amber-500/50 text-[10px] font-extrabold text-amber-200 shrink-0" title="Reveal ${esc(hm.name)} on map and initiative">${eyeSmallSvg}<span>Reveal</span></button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      <div class="hesavi-vtt-init-banner-cap">
        ${effDM && initState.combatStarted && initState.entries.length > 0 ? `
          <button type="button" id="vtt-banner-next" class="h-7 min-w-7 px-1.5 sm:px-2 rounded ddb-btn-primary text-[11px] font-extrabold inline-flex items-center justify-center" aria-label="Next turn"><span class="hidden sm:inline">Next&nbsp;</span>&rsaquo;</button>
        ` : ''}
        <button type="button" id="vtt-banner-collapse" class="h-7 min-w-7 px-1.5 sm:px-2 rounded bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-slate-300 hover:text-white inline-flex items-center justify-center" aria-label="Hide initiative banner" title="Hide initiative banner"><span class="hidden sm:inline">Hide</span><svg class="w-3.5 h-3.5 sm:hidden" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><polyline points="18 15 12 9 6 15"/></svg></button>
      </div>
    `;

    initBannerEl.querySelector('#vtt-banner-prev')?.addEventListener('click', () => { advanceInitiativeTurn(sess.sharedDoc, -1); renderInitBanner(); scheduleDraw(); });
    initBannerEl.querySelector('#vtt-banner-next')?.addEventListener('click', () => { advanceInitiativeTurn(sess.sharedDoc, 1); renderInitBanner(); scheduleDraw(); });
    initBannerEl.querySelector('#vtt-banner-collapse')?.addEventListener('click', () => { ui.initBannerCollapsed = true; renderInitBanner(); });
    initBannerEl.querySelectorAll('[data-banner-roll]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const eid = btn.getAttribute('data-banner-roll');
        if (!eid) return;
        const rolled = rollInitiativeEntries(sess.sharedDoc, { ids: [eid], onlyUnrolled: false });
        if (rolled[0]) {
          logRollToFeed(rolled[0].entry.name, `${rolled[0].entry.name} Initiative`, rolled[0].entry.type === 'npc' ? 'Monster Initiative' : 'Initiative', `1d20 (${rolled[0].roll})${rolled[0].mod ? ` ${rolled[0].mod >= 0 ? '+' : '-'} ${Math.abs(rolled[0].mod)}` : ''}`, rolled[0].total);
          sortInitiativeByRoll(sess.sharedDoc);
        }
        renderChrome();
        scheduleDraw();
      });
    });
    initBannerEl.querySelectorAll('[data-banner-reveal-hid]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const hidId = btn.getAttribute('data-banner-reveal-hid');
        if (!hidId) return;
        const pub = syncRevealInitAndTokens(hidId);
        if (pub) toast(`Revealed ${pub.name} to party!`);
        renderChrome();
        scheduleDraw();
      });
    });
    const selectBannerCard = (eid) => {
      const map = getActiveMap();
      if (!map) return;
      const tok = getHydratedTokens(map).find((t) => t.initId === eid);
      if (tok) {
        ui.selectedTokenId = tok.id;
        renderTokenActionBar(map);
        scheduleDraw();
      }
    };
    initBannerEl.querySelectorAll('[data-banner-entry]').forEach((card) => {
      const eid = card.getAttribute('data-banner-entry');
      card.addEventListener('click', () => selectBannerCard(eid));
      card.addEventListener('keydown', (ev) => {
        if (ev.target === card && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          selectBannerCard(eid);
        }
      });
    });
  }

  function renderToolbar(maps, activeMap) {
    const effDM = effectiveDM();
    const storageLabel = ui.storageSummary ? formatBytes(ui.storageSummary.vttBytes) : '...';
    const initState = getInitiativeState(sess.sharedDoc);
    const hiddenCount = effDM ? getHiddenMonsters(sess.dmOnlyDoc).length : 0;
    const totalInit = initState.entries.length + hiddenCount;
    const isFogTool = ui.tool === 'fog-reveal' || ui.tool === 'fog-hide';
    const activeRulerShape = RULER_SHAPES.find((s) => s.id === ui.rulerShape) || RULER_SHAPES[0];
    const activeDrawShape = RULER_SHAPES.find((s) => s.id === ui.drawShape) || RULER_SHAPES[1];
    const drawingCount = activeMap ? getDrawingsForMap(sess.sharedDoc, activeMap.id).length : 0;
    const hasInitEntries = initState.entries.length > 0;
    const canSortInit = initState.entries.length > 1;
    const playSvg = '<svg width="12" height="12" class="shrink-0" aria-hidden="true" fill="currentColor" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
    const stopSvg = '<svg width="11" height="11" class="shrink-0" aria-hidden="true" fill="currentColor" viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
    const sortSvg = '<svg width="12" height="12" class="shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" viewBox="0 0 24 24"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="15" y2="12"/><line x1="4" y1="18" x2="10" y2="18"/></svg>';
    const eyeMenuSvg = '<svg width="12" height="12" class="shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    const eyeOffMenuSvg = '<svg width="12" height="12" class="shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

    toolbarEl.innerHTML = `
      <div class="hesavi-vtt-toolbar w-full">
        ${effDM ? `
          <div class="hesavi-vtt-dm-rail" role="group" aria-label="DM tools">
            <span class="hesavi-vtt-dm-tag">DM</span>
            <button type="button" id="vtt-btn-assets" class="hesavi-vtt-tool-btn ${ui.drawer === 'assets' ? 'is-open' : ''}" title="Maps, Grid &amp; Fog settings">Map Library &middot; ${esc(storageLabel)}</button>
            <button type="button" id="vtt-btn-fit" class="hesavi-vtt-tool-btn" title="Fit map to screen">Fit</button>
            <div class="hesavi-vtt-tool-menu">
              <button type="button" id="vtt-btn-fog-mode" class="hesavi-vtt-tool-btn inline-flex items-center gap-1 ${isFogTool ? 'is-active' : ''}" aria-haspopup="menu" aria-expanded="${Boolean(ui.fogMenuOpen)}">
                <span>Fog${isFogTool ? (ui.tool === 'fog-hide' ? ': Hide' : ': Reveal') : ''}</span>
                <span class="text-[10px] opacity-80" aria-hidden="true">&#x25BE;</span>
              </button>
              ${ui.fogMenuOpen ? `
                <div id="vtt-fog-dropdown" class="hesavi-vtt-fog-dropdown" role="menu" aria-label="Fog of War brush">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[10px] font-extrabold uppercase tracking-wider text-amber-300">Fog Brush</span>
                    ${isFogTool ? `<button type="button" id="vtt-fog-off" class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300 hover:text-white">Done</button>` : ''}
                  </div>
                  ${activeMap ? `
                    <label class="inline-flex items-center gap-1.5 px-1 text-[11px] font-bold text-slate-200 cursor-pointer">
                      <input id="vtt-fog-quick-toggle" type="checkbox" ${activeMap.fogEnabled ? 'checked' : ''} class="accent-[#c53131]" />
                      <span>Fog of War Enabled</span>
                    </label>
                  ` : ''}
                  <div class="grid grid-cols-2 gap-1">
                    <button type="button" data-vtt-tool="fog-reveal" class="hesavi-vtt-tool-btn ${ui.tool === 'fog-reveal' ? 'is-active' : ''}">Reveal</button>
                    <button type="button" data-vtt-tool="fog-hide" class="hesavi-vtt-tool-btn ${ui.tool === 'fog-hide' ? 'is-active' : ''}">Hide</button>
                  </div>
                </div>
              ` : ''}
            </div>
            <button type="button" id="vtt-btn-encounter" class="hesavi-vtt-tool-btn ${ui.drawer === 'encounter' ? 'is-open' : ''}">Encounter${totalInit > 0 ? ` (${totalInit})` : ''}</button>
            <button type="button" id="vtt-btn-tokens" class="hesavi-vtt-tool-btn ${ui.drawer === 'tokens' ? 'is-open' : ''}">+ Token</button>
            <div class="hesavi-vtt-tool-menu">
              <button type="button" id="vtt-btn-init-menu" class="hesavi-vtt-tool-btn inline-flex items-center gap-1 ${ui.initMenuOpen ? 'is-open' : ''} ${initState.combatStarted ? 'is-combat-active' : ''}" aria-haspopup="menu" aria-expanded="${Boolean(ui.initMenuOpen)}" title="${initState.combatStarted ? 'Initiative &amp; combat controls (Combat Active)' : 'Initiative &amp; combat controls'}">
                <span>Init</span>
                <span class="text-[10px] opacity-80" aria-hidden="true">&#x25BE;</span>
              </button>
              ${ui.initMenuOpen ? `
                <div id="vtt-init-dropdown" class="hesavi-vtt-fog-dropdown" role="menu" aria-label="Initiative controls">
                  <div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-300">Combat &amp; Order</div>
                  <button type="button" id="vtt-init-menu-banner" role="menuitem" class="w-full h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1.5 border text-[11px] font-bold ${initState.bannerActive ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-200 hover:bg-emerald-900/70' : 'bg-[#232833] border-amber-500/40 text-amber-300 hover:bg-[#2e3543]'}">${initState.bannerActive ? `${eyeMenuSvg}<span>Banner: ON</span>` : `${eyeOffMenuSvg}<span>Show Banner</span>`}</button>
                  ${initState.combatStarted
                    ? `<button type="button" id="vtt-init-menu-end" role="menuitem" class="w-full h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1.5 bg-rose-950/70 border border-rose-500/40 text-[11px] font-bold text-rose-200 hover:bg-rose-900/70">${stopSvg}<span>End Combat</span></button>`
                    : `<button type="button" id="vtt-init-menu-start" role="menuitem" ${hasInitEntries ? '' : 'disabled'} class="w-full h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1.5 text-[11px] font-bold border ${hasInitEntries ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-200 hover:bg-emerald-900/70' : 'bg-[#232833] border-[#384152] text-slate-400 opacity-50 cursor-not-allowed'}">${playSvg}<span>Start Combat</span></button>`}
                  <button type="button" id="vtt-init-menu-sort" role="menuitem" ${canSortInit ? '' : 'disabled'} class="w-full h-7 px-2.5 rounded-lg inline-flex items-center justify-center gap-1.5 bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-200 ${canSortInit ? 'hover:bg-[#2e3543] hover:text-white' : 'opacity-50 cursor-not-allowed'}">${sortSvg}<span>Sort by Initiative</span></button>
                </div>
              ` : ''}
            </div>
            <div class="hesavi-vtt-tool-menu">
              <button type="button" id="vtt-btn-draw" class="hesavi-vtt-tool-btn inline-flex items-center gap-1 ${(ui.tool === 'draw' || ui.tool === 'draw-move') ? 'is-active' : ''}" aria-haspopup="menu" aria-expanded="${Boolean(ui.drawMenuOpen)}">
                <span class="rounded-full shrink-0" style="width:0.55rem;height:0.55rem;background:${esc(ui.drawColor)}"></span>
                <span>Draw${ui.tool === 'draw-move' ? ': Move' : (drawingCount > 0 ? ` (${drawingCount})` : '')}</span>
                <span class="text-[10px] opacity-80" aria-hidden="true">&#x25BE;</span>
              </button>
              ${ui.drawMenuOpen ? `
                <div id="vtt-draw-dropdown" class="hesavi-vtt-draw-dropdown" role="menu" aria-label="Persistent AoE drawing">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[10px] font-extrabold uppercase tracking-wider text-amber-300">AoE Shape (5 ft)</span>
                    ${(ui.tool === 'draw' || ui.tool === 'draw-move') ? `<button type="button" id="vtt-draw-off" class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300 hover:text-white">Done</button>` : ''}
                  </div>
                  <div class="grid grid-cols-2 gap-1">
                    ${RULER_SHAPES.map((s) => `
                      <button type="button" data-vtt-draw-shape="${s.id}" class="hesavi-vtt-tool-btn inline-flex items-center justify-center gap-1.5 ${ui.tool === 'draw' && ui.drawShape === s.id ? 'is-active' : ''}">${s.icon}<span>${s.label}</span></button>
                    `).join('')}
                  </div>
                  <div class="space-y-1 pt-1 border-t border-[#2a303c]">
                    <div class="text-[10px] font-bold text-slate-400">Color</div>
                    <div class="flex items-center gap-1.5">
                      ${DRAW_COLORS.map((col) => `<button type="button" data-vtt-draw-color="${col}" class="w-5 h-5 rounded-full border ${ui.drawColor === col ? 'border-white scale-110' : 'border-black/40'}" style="background:${col}" aria-label="Color ${col}"></button>`).join('')}
                    </div>
                  </div>
                  <label class="space-y-0.5 pt-1 border-t border-[#2a303c] block">
                    <div class="flex items-center justify-between text-[10px] font-bold text-slate-400">
                      <span>Opacity</span>
                      <span class="ui-num text-amber-300" id="vtt-draw-op-val">${Math.round(ui.drawOpacity * 100)}%</span>
                    </div>
                    <input id="vtt-draw-opacity" type="range" min="15" max="75" step="5" value="${Math.round(ui.drawOpacity * 100)}" class="w-full accent-[#c53131]" />
                  </label>
                  ${drawingCount > 0 ? `
                    <div class="flex items-center gap-1.5 pt-1 border-t border-[#2a303c]">
                      <button type="button" id="vtt-draw-move" class="flex-1 h-7 rounded border text-[11px] font-bold ${ui.tool === 'draw-move' ? 'bg-amber-500/20 border-amber-400 text-amber-300' : 'bg-[#232833] border-[#384152] text-slate-200 hover:text-white'}">Move</button>
                      <button type="button" id="vtt-draw-undo" class="flex-1 h-7 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-200 hover:text-white">Undo</button>
                      <button type="button" id="vtt-draw-clear" class="flex-1 h-7 rounded bg-rose-950/70 border border-rose-500/40 text-[11px] font-bold text-rose-200">Clear (${drawingCount})</button>
                    </div>
                  ` : ''}
                </div>
              ` : ''}
            </div>
            <button type="button" id="vtt-btn-pov" class="hesavi-vtt-tool-btn ${ui.playerViewPreview ? 'is-open' : ''}" title="Switch to Player View">POV</button>
          </div>
        ` : ''}
        ${effDM ? `<button type="button" id="vtt-btn-dm-mobile" class="hesavi-vtt-tool-btn hesavi-vtt-mobile-only ${ui.drawer === 'dm-tools' ? 'is-open' : ''}" aria-expanded="${ui.drawer === 'dm-tools'}">DM Tools${totalInit > 0 ? ` (${totalInit})` : ''}</button>` : ''}
        ${isDM && ui.playerViewPreview ? `<button type="button" id="vtt-btn-pov" class="hesavi-vtt-tool-btn is-open hesavi-vtt-desktop-only hesavi-vtt-pov-exit-center" title="Return to DM view">Exit POV</button><button type="button" id="vtt-btn-pov-mobile" class="hesavi-vtt-tool-btn is-open hesavi-vtt-mobile-only" title="Return to DM view">Exit POV</button>` : ''}
        <div class="hesavi-vtt-toolbar-group hesavi-vtt-toolbar-right" role="group" aria-label="Player tools">
          <button type="button" id="vtt-btn-select" class="hesavi-vtt-tool-btn inline-flex items-center gap-1 ${ui.tool === 'select' ? 'is-active' : ''}" aria-pressed="${ui.tool === 'select'}" aria-label="Select and move multiple tokens" title="${selectedTokenIds.size > 1 ? `Select / Move Group (${selectedTokenIds.size} selected)` : 'Select / Move Group (or Ctrl/Cmd + click/drag)'}">
            <svg width="16" height="16" class="shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2" stroke-dasharray="3.5 3"/><circle cx="9.5" cy="9.5" r="1.5" fill="currentColor" stroke="none"/><circle cx="14.5" cy="14.5" r="1.5" fill="currentColor" stroke="none"/></svg>
            ${selectedTokenIds.size > 1 ? `<span class="text-[10px] font-extrabold ui-num">(${selectedTokenIds.size})</span>` : ''}
          </button>
          <div class="hesavi-vtt-tool-menu">
            <button type="button" id="vtt-btn-ruler" class="hesavi-vtt-tool-btn inline-flex items-center gap-0.5 ${ui.tool === 'ruler' ? 'is-active' : ''}" aria-haspopup="menu" aria-expanded="${Boolean(ui.rulerMenuOpen)}" aria-label="${ui.tool === 'ruler' ? `Ruler: ${activeRulerShape.label}` : 'Ruler'}" title="${ui.tool === 'ruler' ? `Ruler: ${activeRulerShape.label}` : 'Ruler (5 ft grid)'}">
              ${ui.tool === 'ruler'
                ? activeRulerShape.icon
                : '<svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.4 2.4 0 0 1 0-3.4l2.6-2.6a2.4 2.4 0 0 1 3.4 0Z"/><path d="m14.5 12.5 2-2"/><path d="m11.5 9.5 2-2"/><path d="m8.5 6.5 2-2"/><path d="m17.5 15.5 2-2"/></svg>'}
              <span class="text-[10px] opacity-80" aria-hidden="true">&#x25BE;</span>
            </button>
            ${ui.rulerMenuOpen ? `
              <div id="vtt-ruler-dropdown" class="hesavi-vtt-ruler-dropdown" role="menu" aria-label="Ruler shape (5 ft grid)">
                <div class="px-1.5 pt-0.5 pb-1 text-[10px] font-extrabold uppercase tracking-wider text-amber-300">Ruler Shape (5 ft)</div>
                ${RULER_SHAPES.map((s) => `
                  <button type="button" role="menuitemradio" aria-checked="${ui.tool === 'ruler' && ui.rulerShape === s.id}" data-vtt-ruler-shape="${s.id}" class="hesavi-vtt-ruler-option ${ui.tool === 'ruler' && ui.rulerShape === s.id ? 'is-active' : ''}">
                    <span class="inline-flex items-center gap-2">${s.icon}<span>${s.label}</span></span>
                    <span class="text-[10px] font-semibold opacity-70">${s.hint}</span>
                  </button>
                `).join('')}
                ${ui.tool === 'ruler' ? `<button type="button" id="vtt-ruler-off" class="mt-0.5 pt-1 border-t border-[#2a303c] h-7 rounded bg-[#232833] hover:bg-[#2e3543] text-[11px] font-bold text-slate-300 hover:text-white">Turn Off Ruler</button>` : ''}
              </div>
            ` : ''}
          </div>
          <button type="button" data-vtt-tool="ping" class="hesavi-vtt-tool-btn ${ui.tool === 'ping' ? 'is-active' : ''}" aria-label="Ping map" title="Ping">
            <svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none"/></svg>
          </button>
          <button type="button" id="vtt-btn-fs" class="hesavi-vtt-tool-btn ${ui.fullscreen ? 'is-open' : ''}" aria-label="${ui.fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}" title="${ui.fullscreen ? 'Exit Fullscreen' : 'Fullscreen'}">
            ${ui.fullscreen
              ? '<svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'
              : '<svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'}
          </button>
        </div>
      </div>
    `;

    const viewBarEl = shellEl.querySelector('#vtt-view-bar');
    if (viewBarEl) viewBarEl.innerHTML = '';

    const setTool = (nextTool) => {
      ui.tool = nextTool;
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move');
      updateTopBadge(activeMap);
      renderChrome();
    };
    const toggleEncounter = () => {
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      ui.drawer = ui.drawer === 'encounter' ? null : 'encounter';
      renderChrome();
    };
    const toggleAssets = () => {
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      ui.drawer = ui.drawer === 'assets' ? null : 'assets';
      if (ui.drawer === 'assets') refreshStorage();
      renderChrome();
    };
    const toggleTokens = () => {
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      ui.drawer = ui.drawer === 'tokens' ? null : 'tokens';
      renderChrome();
    };
    const togglePov = () => {
      ui.playerViewPreview = !ui.playerViewPreview;
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      if (ui.playerViewPreview) {
        if (ui.tool === 'fog-reveal' || ui.tool === 'fog-hide' || ui.tool === 'draw' || ui.tool === 'draw-move') ui.tool = 'move';
        ui.drawer = null;
        ui.selectedTokenId = null;
        selectedTokenIds.clear();
      }
      renderChrome();
      scheduleDraw();
    };
    const toggleFs = () => {
      ui.fullscreen = !ui.fullscreen;
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      shellEl.classList.toggle('hesavi-vtt-fullscreen', ui.fullscreen);
      renderChrome();
      scheduleDraw();
    };

    toolbarEl.querySelector('#vtt-btn-encounter')?.addEventListener('click', toggleEncounter);
    toolbarEl.querySelector('#vtt-btn-assets')?.addEventListener('click', toggleAssets);
    toolbarEl.querySelector('#vtt-btn-tokens')?.addEventListener('click', toggleTokens);
    toolbarEl.querySelector('#vtt-btn-dm-mobile')?.addEventListener('click', () => {
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      ui.drawer = ui.drawer === 'dm-tools' ? null : 'dm-tools';
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-btn-pov-mobile')?.addEventListener('click', togglePov);
    toolbarEl.querySelector('#vtt-btn-select')?.addEventListener('click', () => {
      if (ui.tool === 'select') {
        setTool('move');
      } else {
        ui.selectedTokenId = null;
        ui.auraMenuOpen = false;
        setTool('select');
      }
    });
    toolbarEl.querySelector('#vtt-btn-init-menu')?.addEventListener('click', () => {
      ui.initMenuOpen = !ui.initMenuOpen;
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-init-menu-banner')?.addEventListener('click', () => {
      ui.initMenuOpen = false;
      toggleInitiativeBanner();
      renderChrome();
      scheduleDraw();
    });
    toolbarEl.querySelector('#vtt-init-menu-start')?.addEventListener('click', () => {
      if (!hasInitEntries) return;
      ui.initMenuOpen = false;
      startCombat(sess.sharedDoc);
      renderChrome();
      scheduleDraw();
    });
    toolbarEl.querySelector('#vtt-init-menu-end')?.addEventListener('click', () => {
      ui.initMenuOpen = false;
      endCombat(sess.sharedDoc);
      renderChrome();
      scheduleDraw();
    });
    toolbarEl.querySelector('#vtt-init-menu-sort')?.addEventListener('click', () => {
      if (!canSortInit) return;
      ui.initMenuOpen = false;
      sortInitiativeByRoll(sess.sharedDoc);
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-btn-fog-mode')?.addEventListener('click', () => {
      ui.fogMenuOpen = !ui.fogMenuOpen;
      ui.rulerMenuOpen = false;
      ui.drawMenuOpen = false;
      ui.initMenuOpen = false;
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-fog-off')?.addEventListener('click', () => setTool('move'));
    toolbarEl.querySelector('#vtt-fog-quick-toggle')?.addEventListener('change', (ev) => {
      if (!activeMap) return;
      upsertBattlemap(sess.sharedDoc, { id: activeMap.id, fogEnabled: ev.target.checked });
      scheduleDraw();
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-btn-draw')?.addEventListener('click', () => {
      if (ui.tool !== 'draw' && ui.tool !== 'draw-move') {
        ui.tool = 'draw';
        ui.drawMenuOpen = true;
      } else {
        ui.drawMenuOpen = !ui.drawMenuOpen;
      }
      ui.rulerMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      if (canvasEl) canvasEl.classList.add('is-crosshair');
      updateTopBadge(activeMap);
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-draw-off')?.addEventListener('click', () => setTool('move'));
    toolbarEl.querySelector('#vtt-draw-move')?.addEventListener('click', () => {
      setTool(ui.tool === 'draw-move' ? 'move' : 'draw-move');
      scheduleDraw();
    });
    toolbarEl.querySelectorAll('[data-vtt-draw-shape]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const shape = btn.getAttribute('data-vtt-draw-shape') || 'circle';
        if (ui.tool === 'draw' && ui.drawShape === shape) setTool('move');
        else { ui.drawShape = shape; setTool('draw'); }
      });
    });
    toolbarEl.querySelectorAll('[data-vtt-draw-color]').forEach((btn) => {
      btn.addEventListener('click', () => { ui.drawColor = btn.getAttribute('data-vtt-draw-color') || '#ef4444'; renderChrome(); });
    });
    toolbarEl.querySelector('#vtt-draw-opacity')?.addEventListener('input', (ev) => {
      ui.drawOpacity = Math.max(0.15, Math.min(0.75, (Number(ev.target.value) || 35) / 100));
      const lbl = toolbarEl.querySelector('#vtt-draw-op-val');
      if (lbl) lbl.textContent = `${Math.round(ui.drawOpacity * 100)}%`;
    });
    toolbarEl.querySelector('#vtt-draw-undo')?.addEventListener('click', () => {
      if (!activeMap) return;
      const list = getDrawingsForMap(sess.sharedDoc, activeMap.id);
      if (list.length > 0) deleteBattlemapDrawing(sess.sharedDoc, list[list.length - 1].id);
      renderChrome(); scheduleDraw();
    });
    toolbarEl.querySelector('#vtt-draw-clear')?.addEventListener('click', () => {
      if (!activeMap) return;
      clearBattlemapDrawings(sess.sharedDoc, activeMap.id);
      if (ui.tool === 'draw-move') ui.tool = 'move';
      renderChrome(); scheduleDraw();
    });
    toolbarEl.querySelector('#vtt-btn-ruler')?.addEventListener('click', () => {
      if (ui.tool !== 'ruler') {
        ui.tool = 'ruler';
        ui.rulerMenuOpen = true;
      } else {
        ui.rulerMenuOpen = !ui.rulerMenuOpen;
      }
      ui.drawMenuOpen = false;
      ui.fogMenuOpen = false;
      ui.initMenuOpen = false;
      if (canvasEl) canvasEl.classList.add('is-crosshair');
      updateTopBadge(activeMap);
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-ruler-off')?.addEventListener('click', () => setTool('move'));
    toolbarEl.querySelectorAll('[data-vtt-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-vtt-tool') || 'move';
        // Toggle off active tool back to implicit default Move
        setTool(ui.tool === target ? 'move' : target);
      });
    });
    toolbarEl.querySelectorAll('[data-vtt-ruler-shape]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const shape = btn.getAttribute('data-vtt-ruler-shape') || 'line';
        if (ui.tool === 'ruler' && ui.rulerShape === shape) setTool('move');
        else { ui.rulerShape = shape; setTool('ruler'); }
      });
    });
    toolbarEl.querySelector('#vtt-btn-fit')?.addEventListener('click', () => { fitCameraToMap(activeMap); });
    toolbarEl.querySelector('#vtt-btn-pov')?.addEventListener('click', togglePov);
    toolbarEl.querySelector('#vtt-btn-fs')?.addEventListener('click', toggleFs);
    void activeDrawShape;
  }

  function renderEncounterDrawer(activeMap) {
    const effDM = effectiveDM();
    if (!effDM) { drawerEl.innerHTML = ''; return; }
    const initState = getInitiativeState(sess.sharedDoc);
    const hiddenMons = getHiddenMonsters(sess.dmOnlyDoc);
    const roster = getActivePartyRoster(sess.sharedDoc);
    const dbMons = (app && app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
    const monQ = String(ui.initMonsterQuery || '').trim().toLowerCase();
    const monMatches = monQ
      ? dbMons.filter((m) => m && m.name && (m.name.toLowerCase().includes(monQ) || String(m.type || '').toLowerCase().includes(monQ))).slice(0, 6)
      : [];
    const findBestiary = (entry) => {
      if (!entry || entry.type !== 'npc') return null;
      const key = String(entry.monsterName || entry.name || '').trim().toLowerCase();
      return key ? dbMons.find((m) => m && m.name && m.name.toLowerCase() === key) || null : null;
    };

    const partyLevels = roster.map((c) => Number(c.level) || 1);
    const mapTokens = activeMap ? getTokensForMap(sess.sharedDoc, sess.dmOnlyDoc, activeMap.id, true) : [];
    const mapImportPreview = buildEncounterEntriesFromMapTokens(mapTokens, {
      existingEntries: initState.entries,
      existingHidden: hiddenMons,
      roster,
      bestiary: dbMons,
      stageHidden: ui.initStageHidden
    });
    const mapImportCount = mapImportPreview.publicEntries.length + mapImportPreview.hiddenEntries.length;
    const unplaced = activeMap ? getUnplacedEncounterCombatants(initState.entries, hiddenMons, mapTokens) : { publicEntries: [], hiddenEntries: [] };
    const unplacedCount = unplaced.publicEntries.length + unplaced.hiddenEntries.length;
    const stagedCrs = [
      ...initState.entries.filter((e) => e.type === 'npc').map((e) => e.cr || (findBestiary(e)?.cr || '')),
      ...hiddenMons.map((m) => m.cr || '')
    ].filter((cr) => cr !== '');
    const diff = computeEncounterDifficulty(partyLevels, stagedCrs);
    const diffTone = diff.difficulty === 'Deadly' ? 'text-rose-300 border-rose-500/50 bg-rose-950/60'
      : (diff.difficulty === 'Hard' ? 'text-amber-300 border-amber-500/50 bg-amber-950/60'
        : (diff.difficulty === 'Medium' ? 'text-sky-300 border-sky-500/50 bg-sky-950/60'
          : (diff.difficulty === 'Easy' ? 'text-emerald-300 border-emerald-500/50 bg-emerald-950/60' : 'text-slate-300 border-[#384152] bg-[#14171f]')));

    drawerEl.innerHTML = `
      <div class="ddb-card-alt p-3 space-y-2.5 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#2a303c]">
          <div class="flex items-center gap-2 flex-wrap">
            <strong class="text-white uppercase tracking-wider text-[11px]">Encounter Designer</strong>
            <span class="px-2 py-0.5 rounded border text-[11px] font-extrabold ui-num ${diffTone}">${esc(diff.difficulty)}${diff.totalXp > 0 ? ` &bull; ${diff.totalXp.toLocaleString()} XP (Adj ${diff.adjustedXp.toLocaleString()})` : ''}</span>
            <span class="text-[11px] text-slate-400 ui-num">${roster.length} ${roster.length === 1 ? 'Hero' : 'Heroes'}</span>
          </div>
          <div class="flex items-center gap-1.5 flex-wrap">
            ${initState.combatStarted ? `<button type="button" id="vtt-init-end" class="h-7 px-2 rounded bg-[#1b1f27] border border-[#323949] text-[11px] font-bold text-amber-300">End Combat</button>` : `<button type="button" id="vtt-init-start" class="h-7 px-2.5 rounded ddb-btn-primary text-[11px] font-bold">Start Combat</button>`}
            <button type="button" id="vtt-drawer-close" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-300">Close</button>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" id="vtt-init-add-party" class="h-7 px-2 rounded bg-[#232833] hover:bg-[#2e3543] border border-sky-500/40 text-[11px] font-bold text-sky-300">+ Party (${roster.length})</button>
          ${activeMap ? `<button type="button" id="vtt-init-from-map" class="h-7 px-2 rounded bg-[#232833] hover:bg-[#2e3543] border border-emerald-500/40 text-[11px] font-bold text-emerald-300 ${mapImportCount === 0 ? 'opacity-50 cursor-not-allowed' : ''}" ${mapImportCount === 0 ? 'disabled title="All combatant tokens on this map are already in the encounter"' : ''}>+ From Map (${mapImportCount})</button>` : ''}
          ${activeMap ? `<button type="button" id="vtt-init-to-map" class="h-7 px-2 rounded bg-[#232833] hover:bg-[#2e3543] border border-sky-500/40 text-[11px] font-bold text-sky-300 ${unplacedCount === 0 ? 'opacity-50 cursor-not-allowed' : ''}" ${unplacedCount === 0 ? 'disabled title="All encounter combatants are already on this map"' : ''}>Add Tokens to Map (${unplacedCount})</button>` : ''}
          <label class="inline-flex items-center gap-1 text-[11px] font-bold text-amber-300 cursor-pointer ml-1">
            <input id="vtt-init-stage-hidden" type="checkbox" ${ui.initStageHidden ? 'checked' : ''} class="accent-[#c53131]" />
            <span>Stage Hidden</span>
          </label>
          ${ui.confirmClearInit ? `
            <button type="button" id="vtt-init-clear-confirm" class="h-7 px-2 rounded bg-rose-600 text-[11px] font-extrabold text-white ml-auto">Confirm Clear?</button>
            <button type="button" id="vtt-init-clear-cancel" class="h-7 px-2 rounded bg-[#232833] text-[11px] font-bold text-slate-300">No</button>
          ` : `<button type="button" id="vtt-init-clear" class="h-7 px-2 rounded bg-[#1b1f27] border border-[#323949] text-[11px] font-bold text-rose-300 ml-auto">Clear</button>`}
        </div>

        <div class="space-y-2">
          <div class="space-y-1.5">
            <input id="vtt-init-mon-search" type="search" value="${esc(ui.initMonsterQuery)}" placeholder="Search Bestiary to stage or spawn..." class="w-full h-8 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs text-white" />
            ${monMatches.length > 0 ? `
              <div class="hesavi-vtt-enc-grid max-h-44 overflow-y-auto pr-1">
                ${monMatches.map((m) => `
                  <div class="p-2 rounded bg-[#14171f] border border-[#2a303c] flex flex-wrap items-center justify-between gap-1.5">
                    <div class="min-w-0">
                      <div class="text-xs font-bold text-white truncate">${esc(m.name)}</div>
                      <div class="text-[11px] text-slate-400 ui-num">CR ${esc(m.cr)} &bull; AC ${esc(m.ac)} &bull; HP ${esc(m.hp)}</div>
                    </div>
                    <div class="flex items-center gap-1">
                      <button type="button" data-vtt-init-stage="${esc(m.name)}" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-200">+ Stage</button>
                      <button type="button" data-vtt-init-rolladd="${esc(m.name)}" class="h-7 px-2 rounded bg-amber-500/20 border border-amber-500/50 text-[11px] font-bold text-amber-300">+ Roll</button>
                      <button type="button" data-vtt-init-stat="${esc(m.name)}" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-sky-300">Stat</button>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>

          ${initState.entries.length === 0 && hiddenMons.length === 0
            ? `<div class="text-[11px] text-slate-400 py-2">Stage party members or monsters here. Toggle Show Banner in Init &#x25BE; when ready for players.</div>`
            : `<div class="hesavi-vtt-enc-grid max-h-72 overflow-y-auto pr-1">
                ${initState.entries.map((e, idx) => {
                  const matched = findBestiary(e);
                  return `
                    <div class="p-2 rounded bg-[#14171f] border border-[#2a303c] space-y-1.5">
                      <div class="flex items-center gap-1.5">
                        <input type="number" data-init-val-input="${esc(e.id)}" value="${e.init !== null && e.init !== undefined ? esc(e.init) : ''}" placeholder="—" class="w-11 h-7 rounded bg-[#0f1218] border border-[#384152] text-center text-xs font-extrabold text-amber-300 ui-num shrink-0" />
                        <div class="min-w-0 flex-1">
                          <div class="text-xs font-bold text-white truncate">${esc(e.name)} <span class="text-[11px] text-slate-400">${e.type === 'npc' ? (e.cr ? `CR ${esc(e.cr)}` : 'NPC') : 'PC'}</span></div>
                          <div class="text-[11px] text-slate-400 ui-num">${e.hp !== null && e.hp !== undefined ? `HP ${e.hp}${e.maxHp ? `/${e.maxHp}` : ''}` : ''}${e.ac !== null && e.ac !== undefined ? ` &bull; AC ${e.ac}` : ''}</div>
                        </div>
                        <button type="button" data-init-roll-one="${esc(e.id)}" class="h-7 px-2 rounded bg-[#232833] border border-amber-500/40 text-[11px] font-bold text-amber-300">d20</button>
                      </div>
                      <div class="flex flex-wrap items-center gap-1">
                        <button type="button" data-init-move="${esc(e.id)}" data-dir="-1" class="h-7 px-1.5 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-300" ${idx === 0 ? 'disabled' : ''}>&uarr;</button>
                        <button type="button" data-init-move="${esc(e.id)}" data-dir="1" class="h-7 px-1.5 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-300" ${idx === initState.entries.length - 1 ? 'disabled' : ''}>&darr;</button>
                        ${activeMap ? `<button type="button" data-init-spawn="${esc(e.id)}" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-emerald-300">+ Map</button>` : ''}
                        ${matched ? `<button type="button" data-vtt-init-stat="${esc(matched.name)}" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-sky-300">Stat</button>` : ''}
                        ${e.type === 'npc' ? `
                          <select data-init-ctrl="${esc(e.id)}" aria-label="Control access" class="h-7 px-1.5 rounded bg-[#0f1218] border border-[#323949] text-[11px] font-bold text-sky-300">
                            <option value="" ${!e.controllerCharId ? 'selected' : ''}>DM</option>
                            ${roster.map((c) => `<option value="${esc(c.id)}" ${e.controllerCharId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
                          </select>
                          <button type="button" data-init-hide="${esc(e.id)}" class="h-7 px-2 rounded bg-amber-950/60 border border-amber-500/40 text-[11px] font-bold text-amber-300">Hide</button>
                        ` : ''}
                        <button type="button" data-init-del="${esc(e.id)}" class="h-7 px-2 ml-auto rounded bg-[#1b1f27] border border-[#323949] text-[11px] font-bold text-rose-300">&times;</button>
                      </div>
                    </div>
                  `;
                }).join('')}
                ${hiddenMons.map((hm) => `
                  <div class="p-2 rounded bg-[#14171f] border border-dashed border-amber-500/50 space-y-1.5">
                    <div class="flex items-center gap-1.5">
                      <input type="number" data-hid-val-input="${esc(hm.id)}" value="${hm.init !== null && hm.init !== undefined ? esc(hm.init) : ''}" placeholder="—" class="w-11 h-7 rounded bg-[#0f1218] border border-amber-500/40 text-center text-xs font-extrabold text-amber-300 ui-num shrink-0" />
                      <div class="min-w-0 flex-1">
                        <div class="text-xs font-bold text-white truncate">${esc(hm.name)} <span class="text-[11px] text-amber-300 uppercase">Hidden</span></div>
                        <div class="text-[11px] text-slate-400 ui-num">CR ${esc(hm.cr || '?')} &bull; HP ${hm.hp}/${hm.maxHp} &bull; AC ${hm.ac}</div>
                      </div>
                      <button type="button" data-hid-roll-one="${esc(hm.id)}" class="h-7 px-2 rounded bg-[#232833] border border-amber-500/40 text-[11px] font-bold text-amber-300">d20</button>
                    </div>
                    <div class="flex flex-wrap items-center gap-1">
                      <button type="button" data-hid-reveal="${esc(hm.id)}" class="h-7 px-2 rounded ddb-btn-primary text-[11px] font-bold">Reveal</button>
                      ${activeMap ? `<button type="button" data-hid-spawn="${esc(hm.id)}" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-emerald-300">+ Map</button>` : ''}
                      <button type="button" data-vtt-init-stat="${esc(hm.monsterName || hm.name)}" class="h-7 px-2 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-sky-300">Stat</button>
                      <button type="button" data-hid-del="${esc(hm.id)}" class="h-7 px-2 ml-auto rounded bg-[#1b1f27] border border-[#323949] text-[11px] font-bold text-rose-300">&times;</button>
                    </div>
                  </div>
                `).join('')}
              </div>`}
        </div>
      </div>
    `;

    drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
    drawerEl.querySelector('#vtt-init-start')?.addEventListener('click', () => { startCombat(sess.sharedDoc); ui.initBannerCollapsed = false; renderChrome(); scheduleDraw(); });
    drawerEl.querySelector('#vtt-init-end')?.addEventListener('click', () => { endCombat(sess.sharedDoc); renderChrome(); scheduleDraw(); });
    drawerEl.querySelector('#vtt-init-clear')?.addEventListener('click', () => {
      ui.confirmClearInit = true;
      clearTimeout(clearInitTimer);
      clearInitTimer = setTimeout(() => { ui.confirmClearInit = false; if (!destroyed) renderChrome(); }, 4500);
      renderChrome();
    });
    drawerEl.querySelector('#vtt-init-clear-cancel')?.addEventListener('click', () => { clearTimeout(clearInitTimer); ui.confirmClearInit = false; renderChrome(); });
    drawerEl.querySelector('#vtt-init-clear-confirm')?.addEventListener('click', () => {
      clearTimeout(clearInitTimer);
      ui.confirmClearInit = false;
      clearInitiative(sess.sharedDoc, sess.dmOnlyDoc);
      setInitiativeBannerActive(sess.sharedDoc, false);
      toast('Cleared combat encounter.');
      renderChrome(); scheduleDraw();
    });
    drawerEl.querySelector('#vtt-init-add-party')?.addEventListener('click', () => {
      roster.forEach((c) => {
        upsertInitiativeEntry(sess.sharedDoc, { id: `pc_${c.id}`, charId: c.id, name: c.name, hp: c.hp, maxHp: c.maxHp, ac: c.ac, type: 'pc' });
      });
      renderChrome();
    });
    drawerEl.querySelector('#vtt-init-from-map')?.addEventListener('click', () => {
      if (!activeMap) return;
      const latest = buildEncounterEntriesFromMapTokens(getTokensForMap(sess.sharedDoc, sess.dmOnlyDoc, activeMap.id, true), {
        existingEntries: getInitiativeState(sess.sharedDoc).entries,
        existingHidden: getHiddenMonsters(sess.dmOnlyDoc),
        roster: getPartyRoster(sess.sharedDoc),
        bestiary: dbMons,
        stageHidden: ui.initStageHidden
      });
      latest.publicEntries.forEach((entry) => upsertInitiativeEntry(sess.sharedDoc, entry));
      latest.hiddenEntries.forEach((entry) => upsertHiddenMonster(sess.dmOnlyDoc, entry));
      latest.tokenLinks.forEach((lnk) => {
        upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: lnk.tokenId, initId: lnk.initId }, { hidden: lnk.isHidden });
      });
      const added = latest.publicEntries.length + latest.hiddenEntries.length;
      toast(added > 0 ? `Imported ${added} token${added === 1 ? '' : 's'} from map.` : 'All map tokens are already in the encounter.');
      renderChrome();
      scheduleDraw();
    });
    drawerEl.querySelector('#vtt-init-to-map')?.addEventListener('click', () => {
      if (!activeMap) return;
      const curTokens = getTokensForMap(sess.sharedDoc, sess.dmOnlyDoc, activeMap.id, true);
      const missing = getUnplacedEncounterCombatants(getInitiativeState(sess.sharedDoc).entries, getHiddenMonsters(sess.dmOnlyDoc), curTokens);
      const items = [
        ...missing.publicEntries.map((en) => {
          const rCard = en.charId ? roster.find((c) => c.id === en.charId) : null;
          const mon = en.type === 'npc' ? findBestiary(en) : null;
          const mName = en.monsterName || (en.type === 'npc' ? en.name : '');
          return {
            hidden: false,
            raw: {
              mapId: activeMap.id,
              name: en.name,
              type: en.type,
              size: en.type === 'npc' ? inferMonsterGridSize(mon && mon.size) : 1,
              color: en.type === 'npc' ? '#f43f5e' : '#38bdf8',
              charId: en.charId || '',
              initId: en.id,
              controllerCharId: en.controllerCharId || '',
              monsterName: en.monsterName || '',
              imageHash: mName && isDM ? getMonsterImage(sess.dmOnlyDoc, mName) : '',
              avatarDataUrl: rCard ? rCard.avatarDataUrl : '',
              hp: en.hp,
              maxHp: en.maxHp
            }
          };
        }),
        ...missing.hiddenEntries.map((hm) => {
          const mName = hm.monsterName || hm.name;
          const mon = findBestiary({ type: 'npc', monsterName: mName });
          return {
            hidden: true,
            raw: {
              mapId: activeMap.id,
              name: hm.name,
              type: 'npc',
              size: inferMonsterGridSize(mon && mon.size),
              color: '#f43f5e',
              initId: hm.id,
              monsterName: mName,
              imageHash: mName && isDM ? getMonsterImage(sess.dmOnlyDoc, mName) : '',
              hp: hm.hp,
              maxHp: hm.maxHp
            }
          };
        })
      ];
      if (items.length === 0) {
        toast('All encounter combatants are already on this map.');
        return;
      }
      const hasVisibleCanvas = Boolean(wrapEl && wrapEl.clientWidth >= 20 && wrapEl.clientHeight >= 20);
      const anchor = hasVisibleCanvas
        ? screenToWorld(wrapEl.clientWidth / 2, wrapEl.clientHeight / 2)
        : { x: activeMap.width / 2, y: activeMap.height / 2 };
      const positions = computeBatchSpawnPositions(anchor.x, anchor.y, items.map((it) => ({ size: it.raw.size })), curTokens, activeMap, ui.snap && activeMap.gridEnabled);
      selectedTokenIds.clear();
      items.forEach((it, idx) => {
        const pos = positions[idx] || anchor;
        const tok = upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, Object.assign({}, it.raw, { x: pos.x, y: pos.y }), { hidden: Boolean(it.hidden && isDM) });
        if (tok && tok.id) selectedTokenIds.add(tok.id);
      });
      ui.selectedTokenId = null;
      ui.auraMenuOpen = false;
      toast(`Added ${items.length} token${items.length === 1 ? '' : 's'} to map (selected for group move).`);
      renderChrome();
      scheduleDraw();
    });
    drawerEl.querySelector('#vtt-init-stage-hidden')?.addEventListener('change', (e) => { ui.initStageHidden = e.target.checked; });

    const monSearch = drawerEl.querySelector('#vtt-init-mon-search');
    if (monSearch) {
      monSearch.addEventListener('input', () => {
        ui.initMonsterQuery = monSearch.value;
        const pos = monSearch.selectionStart;
        renderEncounterDrawer(activeMap);
        const ref = drawerEl.querySelector('#vtt-init-mon-search');
        if (ref) { ref.focus(); try { ref.setSelectionRange(pos, pos); } catch (_) {} }
      });
    }

    const addBestiaryMon = (monName, rollNow) => {
      const m = dbMons.find((x) => x && x.name === monName);
      if (!m) return;
      const hp = parseHpNumber(m.hp, 15);
      const ac = parseHpNumber(m.ac, 12);
      const mod = computeMonsterInitBonus(m);
      const label = nextInitiativeMonsterLabel([...initState.entries, ...hiddenMons], m.name);
      const rolled = rollNow ? (Math.floor(Math.random() * 20) + 1) : null;
      const initVal = rollNow ? (rolled + mod) : null;
      if (ui.initStageHidden) {
        upsertHiddenMonster(sess.dmOnlyDoc, { name: label, monsterName: m.name, cr: m.cr || '', hp, maxHp: hp, ac, init: initVal, initMod: mod, monsterKey: m.key || '' });
        toast(`Staged ${label} (hidden).`);
      } else {
        upsertInitiativeEntry(sess.sharedDoc, { name: label, monsterName: m.name, cr: m.cr || '', init: initVal, initMod: mod, hp, maxHp: hp, ac, type: 'npc' });
        if (rollNow) logEncounterRoll(label, `${label} Initiative`, 'Monster Initiative', `1d20 (${rolled})${mod ? ` ${mod >= 0 ? '+' : '-'} ${Math.abs(mod)}` : ''}`, initVal);
        toast(`Added ${label}${initVal !== null ? ` (Init ${initVal})` : ' (staged)'}.`);
      }
      ui.initMonsterQuery = '';
      renderChrome();
    };
    drawerEl.querySelectorAll('[data-vtt-init-stage]').forEach((btn) => btn.addEventListener('click', () => addBestiaryMon(btn.getAttribute('data-vtt-init-stage'), false)));
    drawerEl.querySelectorAll('[data-vtt-init-rolladd]').forEach((btn) => btn.addEventListener('click', () => addBestiaryMon(btn.getAttribute('data-vtt-init-rolladd'), true)));
    drawerEl.querySelectorAll('[data-vtt-init-stat]').forEach((btn) => btn.addEventListener('click', () => openMonsterStat(btn.getAttribute('data-vtt-init-stat'))));

    drawerEl.querySelectorAll('[data-init-val-input]').forEach((inp) => inp.addEventListener('change', () => { setInitiativeValue(sess.sharedDoc, inp.getAttribute('data-init-val-input'), inp.value); renderChrome(); }));
    drawerEl.querySelectorAll('[data-init-roll-one]').forEach((btn) => btn.addEventListener('click', () => {
      const rolled = rollInitiativeEntries(sess.sharedDoc, { ids: [btn.getAttribute('data-init-roll-one')], onlyUnrolled: false });
      if (rolled[0]) logEncounterRoll(rolled[0].entry.name, `${rolled[0].entry.name} Initiative`, rolled[0].entry.type === 'npc' ? 'Monster Initiative' : 'Initiative', `1d20 (${rolled[0].roll})${rolled[0].mod ? ` ${rolled[0].mod >= 0 ? '+' : '-'} ${Math.abs(rolled[0].mod)}` : ''}`, rolled[0].total);
      renderChrome();
    }));
    drawerEl.querySelectorAll('[data-init-move]').forEach((btn) => btn.addEventListener('click', () => { moveInitiativeEntry(sess.sharedDoc, btn.getAttribute('data-init-move'), Number(btn.getAttribute('data-dir'))); renderChrome(); }));
    drawerEl.querySelectorAll('[data-init-ctrl]').forEach((sel) => sel.addEventListener('change', () => { setInitiativeController(sess.sharedDoc, sel.getAttribute('data-init-ctrl'), sel.value); renderChrome(); }));
    drawerEl.querySelectorAll('[data-init-hide]').forEach((btn) => btn.addEventListener('click', () => {
      syncHideInitAndTokens(btn.getAttribute('data-init-hide'));
      renderChrome(); scheduleDraw();
    }));
    drawerEl.querySelectorAll('[data-init-del]').forEach((btn) => btn.addEventListener('click', () => {
      const initId = btn.getAttribute('data-init-del');
      const entry = initState.entries.find((e) => e && e.id === initId);
      removeInitiativeEntry(sess.sharedDoc, initId);
      const removed = deleteBattlemapTokensByInitId(sess.sharedDoc, sess.dmOnlyDoc, initId, { charId: (entry && entry.charId) || '' });
      removed.forEach((id) => selectedTokenIds.delete(id));
      if (ui.selectedTokenId && removed.includes(ui.selectedTokenId)) { ui.selectedTokenId = null; ui.auraMenuOpen = false; }
      renderChrome(); scheduleDraw();
    }));
    drawerEl.querySelectorAll('[data-init-spawn]').forEach((btn) => btn.addEventListener('click', () => {
      const en = initState.entries.find((x) => x.id === btn.getAttribute('data-init-spawn'));
      if (!en) return;
      const rCard = en.charId ? roster.find((c) => c.id === en.charId) : null;
      spawnTokenAtCenter({ name: en.name, type: en.type, color: en.type === 'npc' ? '#f43f5e' : '#38bdf8', charId: en.charId || '', initId: en.id, controllerCharId: en.controllerCharId || '', monsterName: en.monsterName || '', avatarDataUrl: rCard ? rCard.avatarDataUrl : '', hp: en.hp, maxHp: en.maxHp }, false);
    }));
    drawerEl.querySelectorAll('[data-hid-val-input]').forEach((inp) => inp.addEventListener('change', () => { setHiddenMonsterInit(sess.dmOnlyDoc, inp.getAttribute('data-hid-val-input'), inp.value); renderChrome(); }));
    drawerEl.querySelectorAll('[data-hid-roll-one]').forEach((btn) => btn.addEventListener('click', () => {
      const r = rollHiddenMonstersInitiative(sess.dmOnlyDoc, { ids: [btn.getAttribute('data-hid-roll-one')], onlyUnrolled: false });
      if (r[0]) toast(`${r[0].entry.name} rolled Init ${r[0].total} (hidden).`);
      renderChrome();
    }));
    drawerEl.querySelectorAll('[data-hid-reveal]').forEach((btn) => btn.addEventListener('click', () => {
      const pub = syncRevealInitAndTokens(btn.getAttribute('data-hid-reveal'));
      if (pub) toast(`Revealed ${pub.name} to party!`);
      renderChrome(); scheduleDraw();
    }));
    drawerEl.querySelectorAll('[data-hid-spawn]').forEach((btn) => btn.addEventListener('click', () => {
      const hm = hiddenMons.find((x) => x.id === btn.getAttribute('data-hid-spawn'));
      if (!hm) return;
      spawnTokenAtCenter({ name: hm.name, type: 'npc', color: '#f43f5e', initId: hm.id, monsterName: hm.monsterName || hm.name, hp: hm.hp, maxHp: hm.maxHp }, true);
    }));
    drawerEl.querySelectorAll('[data-hid-del]').forEach((btn) => btn.addEventListener('click', () => {
      const hidId = btn.getAttribute('data-hid-del');
      removeHiddenMonster(sess.dmOnlyDoc, hidId);
      const removed = deleteBattlemapTokensByInitId(sess.sharedDoc, sess.dmOnlyDoc, hidId);
      removed.forEach((id) => selectedTokenIds.delete(id));
      if (ui.selectedTokenId && removed.includes(ui.selectedTokenId)) { ui.selectedTokenId = null; ui.auraMenuOpen = false; }
      renderChrome(); scheduleDraw();
    }));
  }

  function renderDrawer(maps, activeMap) {
    const effDM = effectiveDM();
    if (!ui.drawer || !effDM) { drawerEl.innerHTML = ''; return; }
    if (ui.drawer === 'encounter') { renderEncounterDrawer(activeMap); return; }

    if (ui.drawer === 'dm-tools') {
      const initState = getInitiativeState(sess.sharedDoc);
      const hiddenCount = getHiddenMonsters(sess.dmOnlyDoc).length;
      const totalInit = initState.entries.length + hiddenCount;
      const hasInitEntries = initState.entries.length > 0;
      const canSortInit = initState.entries.length > 1;
      const fogOn = Boolean(activeMap && activeMap.fogEnabled);
      drawerEl.innerHTML = `
        <div class="ddb-card-alt p-3 space-y-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <strong class="text-amber-300 uppercase tracking-wider text-xs">DM Battlemap Tools</strong>
            <button type="button" id="vtt-drawer-close" class="h-9 px-3 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-slate-200">Close</button>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <button type="button" id="vtt-mob-assets" class="min-h-[44px] px-3 rounded-lg bg-[#1b1f27] border border-[#323949] font-bold text-white text-left">Map Library</button>
            <button type="button" id="vtt-mob-fit" class="min-h-[44px] px-3 rounded-lg bg-[#1b1f27] border border-[#323949] font-bold text-white text-left">Fit Map</button>
            <button type="button" id="vtt-mob-encounter" class="min-h-[44px] px-3 rounded-lg bg-[#1b1f27] border border-[#323949] font-bold text-white text-left">Encounter${totalInit > 0 ? ` (${totalInit})` : ''}</button>
            <button type="button" id="vtt-mob-tokens" class="min-h-[44px] px-3 rounded-lg bg-[#1b1f27] border border-[#323949] font-bold text-white text-left">+ Add Token</button>
            <button type="button" id="vtt-mob-fog-reveal" class="min-h-[44px] px-3 rounded-lg border font-bold text-left ${ui.tool === 'fog-reveal' ? 'bg-[#c53131] border-[#ef4444] text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-200'}">Fog: Reveal</button>
            <button type="button" id="vtt-mob-fog-hide" class="min-h-[44px] px-3 rounded-lg border font-bold text-left ${ui.tool === 'fog-hide' ? 'bg-[#c53131] border-[#ef4444] text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-200'}">Fog: Hide</button>
            <button type="button" id="vtt-mob-draw" class="min-h-[44px] px-3 rounded-lg border font-bold text-left ${ui.tool === 'draw' ? 'bg-[#c53131] border-[#ef4444] text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-200'}">Draw AoE</button>
            <button type="button" id="vtt-mob-pov" class="min-h-[44px] px-3 rounded-lg bg-[#1b1f27] border border-[#323949] font-bold text-amber-300 text-left">Preview Player POV</button>
          </div>
          ${activeMap ? `
            <label class="flex items-center gap-2 p-2.5 rounded-lg bg-[#14171f] border border-[#2a303c] text-xs font-bold text-slate-200 cursor-pointer">
              <input id="vtt-mob-fog-toggle" type="checkbox" ${fogOn ? 'checked' : ''} class="w-4 h-4 accent-[#c53131]" />
              <span>Fog of War Enabled</span>
            </label>
          ` : ''}
          <div class="pt-2 border-t border-[#2a303c] space-y-2">
            <div class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Combat &amp; Initiative</div>
            <div class="grid grid-cols-2 gap-2">
              <button type="button" id="vtt-mob-banner" class="min-h-[44px] px-3 rounded-lg border font-bold ${initState.bannerActive ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-200' : 'bg-[#1b1f27] border-amber-500/40 text-amber-300'}">${initState.bannerActive ? 'Banner: ON' : 'Show Banner'}</button>
              ${initState.combatStarted
                ? `<button type="button" id="vtt-mob-end" class="min-h-[44px] px-3 rounded-lg bg-rose-950/70 border border-rose-500/40 font-bold text-rose-200">End Combat</button>`
                : `<button type="button" id="vtt-mob-start" ${hasInitEntries ? '' : 'disabled'} class="min-h-[44px] px-3 rounded-lg border font-bold ${hasInitEntries ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-200' : 'bg-[#1b1f27] border-[#323949] text-slate-500 opacity-50'}">Start Combat</button>`}
              <button type="button" id="vtt-mob-sort" ${canSortInit ? '' : 'disabled'} class="min-h-[44px] px-3 rounded-lg bg-[#1b1f27] border border-[#323949] font-bold text-slate-200 col-span-2 ${canSortInit ? '' : 'opacity-50'}">Sort by Initiative</button>
            </div>
          </div>
          ${ui.tool !== 'move' ? `<button type="button" id="vtt-mob-tool-move" class="w-full min-h-[44px] rounded-lg ddb-btn-primary text-xs font-extrabold">Back to Move / Pan Tool</button>` : ''}
        </div>
      `;
      drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
      drawerEl.querySelector('#vtt-mob-assets')?.addEventListener('click', () => { ui.drawer = 'assets'; refreshStorage(); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-fit')?.addEventListener('click', () => { ui.drawer = null; fitCameraToMap(activeMap); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-encounter')?.addEventListener('click', () => { ui.drawer = 'encounter'; renderChrome(); });
      drawerEl.querySelector('#vtt-mob-tokens')?.addEventListener('click', () => { ui.drawer = 'tokens'; renderChrome(); });
      drawerEl.querySelector('#vtt-mob-fog-reveal')?.addEventListener('click', () => { ui.tool = ui.tool === 'fog-reveal' ? 'move' : 'fog-reveal'; ui.drawer = null; if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move'); updateTopBadge(activeMap); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-fog-hide')?.addEventListener('click', () => { ui.tool = ui.tool === 'fog-hide' ? 'move' : 'fog-hide'; ui.drawer = null; if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move'); updateTopBadge(activeMap); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-draw')?.addEventListener('click', () => { ui.tool = ui.tool === 'draw' ? 'move' : 'draw'; ui.drawer = null; if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move'); updateTopBadge(activeMap); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-pov')?.addEventListener('click', () => { ui.drawer = null; togglePov(); });
      drawerEl.querySelector('#vtt-mob-fog-toggle')?.addEventListener('change', (ev) => { if (!activeMap) return; upsertBattlemap(sess.sharedDoc, { id: activeMap.id, fogEnabled: ev.target.checked }); scheduleDraw(); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-banner')?.addEventListener('click', () => { toggleInitiativeBanner(); renderChrome(); scheduleDraw(); });
      drawerEl.querySelector('#vtt-mob-start')?.addEventListener('click', () => { if (!hasInitEntries) return; startCombat(sess.sharedDoc); ui.drawer = null; renderChrome(); scheduleDraw(); });
      drawerEl.querySelector('#vtt-mob-end')?.addEventListener('click', () => { endCombat(sess.sharedDoc); ui.drawer = null; renderChrome(); scheduleDraw(); });
      drawerEl.querySelector('#vtt-mob-sort')?.addEventListener('click', () => { if (!canSortInit) return; sortInitiativeByRoll(sess.sharedDoc); renderChrome(); });
      drawerEl.querySelector('#vtt-mob-tool-move')?.addEventListener('click', () => { ui.tool = 'move'; ui.drawer = null; if (canvasEl) canvasEl.classList.remove('is-crosshair'); updateTopBadge(activeMap); renderChrome(); });
      return;
    }

    if (ui.drawer === 'assets') {
      const sum = ui.storageSummary;
      const pct = sum && sum.quotaBytes ? Math.max(1, Math.min(100, Math.round(sum.percent))) : 0;
      const missingActiveBlob = Boolean(activeMap && activeMap.blobHash && !(imgCache.get(activeMap.blobHash)?.ready));
      drawerEl.innerHTML = `
        <div class="ddb-card-alt p-3 space-y-3 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 flex-wrap">
              <strong class="text-white uppercase tracking-wider text-[11px]">Battlemap Library &amp; Storage</strong>
              <span class="ui-chip-muted ui-num ${sum && sum.nearQuota ? 'text-rose-300 border-rose-500/50' : 'text-emerald-300'}">${sum ? `${formatBytes(sum.vttBytes)} (${sum.vttCount} file${sum.vttCount === 1 ? '' : 's'})` : 'Measuring...'}</span>
            </div>
            <div class="flex items-center gap-1.5">
              <button type="button" id="vtt-storage-refresh" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-amber-300">Refresh</button>
              <button type="button" id="vtt-drawer-close" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300">Close</button>
            </div>
          </div>
          <div class="space-y-1">
            <div class="w-full h-2 rounded-full bg-[#0f1218] border border-[#2a303c] overflow-hidden">
              <div class="h-full ${sum && sum.nearQuota ? 'bg-rose-500' : 'bg-emerald-500'} transition-all" style="width:${pct}%"></div>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
              <span>${sum && sum.quotaMB ? `Browser quota: ${esc(sum.usageMB)} MB / ${esc(sum.quotaMB)} MB (${sum.percent}%)` : 'Maps are cached locally in IndexedDB and synced P2P.'}</span>
              ${sum && sum.vttCount > 0 ? `<button type="button" id="vtt-clear-unused-blobs" class="text-rose-300 hover:text-rose-200 font-bold">Clear Unused Blobs</button>` : ''}
            </div>
          </div>
          ${effDM ? `
            <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[#2a303c]">
              <label class="cursor-pointer px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-extrabold ${ui.uploading ? 'opacity-60 pointer-events-none' : ''}">
                <span>${ui.uploading ? 'Uploading...' : '+ Upload Map'}</span>
                <input id="vtt-upload-input" type="file" accept="image/*,video/webm,video/mp4" class="sr-only" />
              </label>
              <button type="button" id="vtt-blank-grid" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-amber-300">+ Blank Grid</button>
              <span class="text-[10px] text-slate-400">Static images resize to 2048px WebP. Animated GIF, WebP, WebM &amp; MP4 up to 10 MB (warn &gt;5 MB; video is smallest for P2P).</span>
            </div>
          ` : (missingActiveBlob ? `
            <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-[#0f1218] border border-amber-500/40">
              <span class="text-amber-300 font-semibold">Active map media not cached locally yet.</span>
              <button type="button" id="vtt-req-map" class="px-2.5 py-1 rounded bg-amber-500/20 border border-amber-400 text-[11px] font-bold text-amber-200">Request Map</button>
            </div>
          ` : '')}
          ${maps.length === 0 ? `<div class="text-[11px] text-slate-400">No battlemaps yet.</div>` : `
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              ${maps.map((m) => {
                const isAct = activeMap && activeMap.id === m.id;
                return `
                  <div class="ddb-card p-2.5 flex items-center justify-between gap-2 ${isAct ? 'border-amber-400/70' : ''}">
                    <div class="min-w-0">
                      <div class="font-bold text-white truncate">${esc(m.name)}</div>
                      <div class="text-[10px] text-slate-400 ui-num">${m.width}&times;${m.height} &bull; ${m.blobHash ? formatBytes(m.blobSize) : 'Grid only'}</div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                      <button type="button" data-vtt-load-map="${esc(m.id)}" class="px-2 py-1 rounded text-[10px] font-bold ${isAct ? 'bg-amber-500/20 border border-amber-400 text-amber-300' : 'bg-[#232833] border border-[#384152] text-slate-200'}">${isAct ? 'Active' : 'Load'}</button>
                      ${effDM ? `<button type="button" data-vtt-del-map="${esc(m.id)}" class="px-2 py-1 rounded bg-[#1b1f27] border border-[#323949] text-[10px] font-bold text-rose-300" aria-label="Delete map">&times;</button>` : ''}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          `}
          ${activeMap ? `
            <div class="pt-2.5 border-t border-[#2a303c] space-y-2">
              <div class="flex flex-wrap items-center gap-3">
                <strong class="text-white uppercase tracking-wider text-[11px]">Grid &amp; Fog Settings</strong>
                <label class="inline-flex items-center gap-1.5 font-bold text-slate-200 cursor-pointer"><input id="vtt-local-grid" type="checkbox" ${ui.showLocalGrid ? 'checked' : ''} class="accent-[#c53131]" /> Show Grid</label>
                ${effDM ? `
                  <label class="inline-flex items-center gap-1.5 font-bold text-amber-300 cursor-pointer"><input id="vtt-fog-toggle" type="checkbox" ${activeMap.fogEnabled ? 'checked' : ''} class="accent-[#c53131]" /> Fog of War</label>
                  ${activeMap.fogEnabled ? `
                    <button type="button" id="vtt-fog-reveal-all" class="px-2.5 py-1 rounded bg-emerald-950 border border-emerald-500/40 text-[11px] font-bold text-emerald-200">Reveal All</button>
                    <button type="button" id="vtt-fog-cover-all" class="px-2.5 py-1 rounded bg-rose-950 border border-rose-500/40 text-[11px] font-bold text-rose-200">Cover All</button>
                    <label class="inline-flex items-center gap-1.5 text-[10px] font-bold text-slate-300">
                      <span>Fog Color</span>
                      <input id="vtt-fog-color" type="color" value="${esc(activeMap.fogColor || '#06080c')}" class="w-6 h-6 p-0 rounded border border-[#384152] bg-transparent cursor-pointer" aria-label="Fog of War color" />
                    </label>
                    <label class="inline-flex items-center gap-1.5 text-[10px] font-bold text-slate-300">
                      <span>Fog Opacity (<span id="vtt-fog-op-val" class="ui-num">${Math.round((activeMap.fogOpacity ?? 0.96) * 100)}</span>%)</span>
                      <input id="vtt-fog-op" type="range" min="25" max="100" value="${Math.round((activeMap.fogOpacity ?? 0.96) * 100)}" class="w-24 accent-[#c53131]" aria-label="Fog of War opacity" />
                    </label>
                  ` : ''}
                ` : ''}
              </div>
              ${effDM ? `
                <div class="grid grid-cols-2 sm:grid-cols-5 gap-2">
                  <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Cell px (${activeMap.gridSize})</span><input id="vtt-g-size" type="range" min="24" max="200" value="${activeMap.gridSize}" class="w-full accent-[#c53131]" /></label>
                  <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Offset X (${activeMap.gridOffsetX})</span><input id="vtt-g-ox" type="range" min="-200" max="200" value="${activeMap.gridOffsetX}" class="w-full accent-[#c53131]" /></label>
                  <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Offset Y (${activeMap.gridOffsetY})</span><input id="vtt-g-oy" type="range" min="-200" max="200" value="${activeMap.gridOffsetY}" class="w-full accent-[#c53131]" /></label>
                  <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Opacity (${Math.round((activeMap.gridOpacity || 0.28) * 100)}%)</span><input id="vtt-g-op" type="range" min="5" max="85" value="${Math.round((activeMap.gridOpacity || 0.28) * 100)}" class="w-full accent-[#c53131]" /></label>
                  <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Feet / Sq</span><select id="vtt-g-fps" class="w-full h-7 px-2 rounded bg-[#0f1218] border border-[#323949] text-xs text-white"><option value="5" ${activeMap.feetPerSquare === 5 ? 'selected' : ''}>5 ft</option><option value="10" ${activeMap.feetPerSquare === 10 ? 'selected' : ''}>10 ft</option></select></label>
                </div>
              ` : ''}
            </div>
          ` : ''}
        </div>
      `;

      drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
      drawerEl.querySelector('#vtt-storage-refresh')?.addEventListener('click', refreshStorage);
      drawerEl.querySelector('#vtt-req-map')?.addEventListener('click', () => { if (activeMap) ensureMapBlob(activeMap, true); toast('Requested map from DM...'); });
      drawerEl.querySelector('#vtt-clear-unused-blobs')?.addEventListener('click', async () => {
        const keep = new Set(getBattlemaps(sess.sharedDoc).map((m) => m.blobHash).filter(Boolean));
        getTokenImageHashes(sess.sharedDoc, sess.dmOnlyDoc).forEach((h) => keep.add(h));
        const sumNow = await getBattlemapStorageSummary(getBattlemaps(sess.sharedDoc));
        let freed = 0;
        for (const it of sumNow.vttItems) {
          if (!keep.has(it.hash)) { await deleteBlob(it.hash); freed += it.size; }
        }
        toast(freed > 0 ? `Freed ${formatBytes(freed)} of unused map blobs.` : 'All cached blobs are used by active maps.');
        refreshStorage();
      });
      drawerEl.querySelector('#vtt-blank-grid')?.addEventListener('click', () => {
        const m = upsertBattlemap(sess.sharedDoc, { name: `Grid ${getBattlemaps(sess.sharedDoc).length + 1}`, width: 1400, height: 1050, gridSize: 70 });
        setActiveBattlemapId(sess.sharedDoc, m.id);
        ui.drawer = null;
        fitCameraToMap(m);
        renderChrome();
      });
      drawerEl.querySelector('#vtt-upload-input')?.addEventListener('change', async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        ui.uploading = true;
        renderChrome();
        try {
          const res = await storeBattlemapMedia(file);
          const cleanName = String(file.name || 'Map').replace(/\.[^.]+$/, '').slice(0, 60) || 'Battlemap';
          const m = upsertBattlemap(sess.sharedDoc, {
            name: cleanName, blobHash: res.hash, mime: res.mime, blobSize: res.size,
            width: res.width, height: res.height, gridSize: Math.max(40, Math.round(Math.min(res.width, res.height) / 16))
          });
          setActiveBattlemapId(sess.sharedDoc, m.id);
          pushCampaignBlob(res.bytes, { hash: res.hash, mime: res.mime });
          ensureMapBlob(m);
          fitCameraToMap(m);
          ui.drawer = null;
          const fmtLabel = res.mime === 'image/gif' ? 'GIF'
            : res.mime === 'video/webm' ? 'WebM'
            : res.mime === 'video/mp4' ? 'MP4'
            : res.mime === 'image/jpeg' ? 'JPEG'
            : (res.animated ? 'Animated WebP' : 'WebP');
          toast(`Uploaded ${cleanName} (${formatBytes(res.size)} ${fmtLabel})${res.warning ? ' — large file, P2P sync may be slow.' : ''}`);
          refreshStorage();
        } catch (err) {
          toast(`Map upload failed: ${err.message}`);
        } finally {
          ui.uploading = false;
          e.target.value = '';
          renderChrome();
        }
      });
      drawerEl.querySelectorAll('[data-vtt-load-map]').forEach((btn) => {
        btn.addEventListener('click', () => {
          setActiveBattlemapId(sess.sharedDoc, btn.getAttribute('data-vtt-load-map'));
          const next = getActiveMap();
          if (next) { ensureMapBlob(next); fitCameraToMap(next); }
          ui.selectedTokenId = null;
          selectedTokenIds.clear();
          renderChrome();
        });
      });
      drawerEl.querySelectorAll('[data-vtt-del-map]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (btn.dataset.confirmArmed !== '1') {
            const orig = btn.innerHTML;
            btn.dataset.confirmArmed = '1';
            btn.textContent = 'Confirm?';
            btn.classList.add('border-rose-500', 'bg-rose-950', 'text-rose-200');
            setTimeout(() => {
              if (btn.dataset.confirmArmed === '1') {
                delete btn.dataset.confirmArmed;
                btn.innerHTML = orig;
                btn.classList.remove('border-rose-500', 'bg-rose-950', 'text-rose-200');
              }
            }, 3500);
            return;
          }
          const { deletedMap, stillReferencedHash } = deleteBattlemap(sess.sharedDoc, sess.dmOnlyDoc, btn.getAttribute('data-vtt-del-map'));
          if (deletedMap && deletedMap.blobHash && !stillReferencedHash) {
            await deleteBlob(deletedMap.blobHash);
            disposeCacheEntry(imgCache.get(deletedMap.blobHash));
            imgCache.delete(deletedMap.blobHash);
          }
          ui.selectedTokenId = null;
          selectedTokenIds.clear();
          fitCameraToMap(getActiveMap());
          refreshStorage();
        });
      });
      if (activeMap) {
        drawerEl.querySelector('#vtt-local-grid')?.addEventListener('change', (e) => { ui.showLocalGrid = e.target.checked; scheduleDraw(); });
        if (effDM) {
          const patchMap = (patch) => { upsertBattlemap(sess.sharedDoc, Object.assign({ id: activeMap.id }, patch)); scheduleDraw(); };
          drawerEl.querySelector('#vtt-fog-toggle')?.addEventListener('change', (e) => { patchMap({ fogEnabled: e.target.checked }); renderChrome(); });
          drawerEl.querySelector('#vtt-fog-reveal-all')?.addEventListener('click', () => { const { cols, rows } = getMapGridDimensions(activeMap); setAllFog(sess.sharedDoc, activeMap.id, cols, rows, true); scheduleDraw(); });
          drawerEl.querySelector('#vtt-fog-cover-all')?.addEventListener('click', () => { const { cols, rows } = getMapGridDimensions(activeMap); setAllFog(sess.sharedDoc, activeMap.id, cols, rows, false); scheduleDraw(); });
          drawerEl.querySelector('#vtt-fog-color')?.addEventListener('input', (e) => patchMap({ fogColor: e.target.value }));
          drawerEl.querySelector('#vtt-fog-op')?.addEventListener('input', (e) => {
            const pct = Math.max(25, Math.min(100, Number(e.target.value) || 96));
            const lbl = drawerEl.querySelector('#vtt-fog-op-val');
            if (lbl) lbl.textContent = String(pct);
            patchMap({ fogOpacity: pct / 100 });
          });
          drawerEl.querySelector('#vtt-g-size')?.addEventListener('input', (e) => patchMap({ gridSize: Number(e.target.value) }));
          drawerEl.querySelector('#vtt-g-ox')?.addEventListener('input', (e) => patchMap({ gridOffsetX: Number(e.target.value) }));
          drawerEl.querySelector('#vtt-g-oy')?.addEventListener('input', (e) => patchMap({ gridOffsetY: Number(e.target.value) }));
          drawerEl.querySelector('#vtt-g-op')?.addEventListener('input', (e) => patchMap({ gridOpacity: Number(e.target.value) / 100 }));
          drawerEl.querySelector('#vtt-g-fps')?.addEventListener('change', (e) => patchMap({ feetPerSquare: Number(e.target.value) }));
        }
      }
      return;
    }

    if (ui.drawer === 'tokens' && effDM) {
      const roster = getActivePartyRoster(sess.sharedDoc);
      const initEntries = getInitiativeState(sess.sharedDoc).entries;
      const dbMons = (app && app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
      const monQ = String(ui.tokenMonsterQuery || '').trim().toLowerCase();
      const monMatches = monQ
        ? dbMons.filter((m) => m && m.name && (m.name.toLowerCase().includes(monQ) || String(m.type || '').toLowerCase().includes(monQ))).slice(0, 6)
        : [];
      drawerEl.innerHTML = `
        <div class="ddb-card-alt p-3 space-y-2.5 text-xs">
          <div class="flex items-center justify-between gap-2">
            <strong class="text-white uppercase tracking-wider text-[11px]">Add Tokens</strong>
            <div class="flex items-center gap-2">
              <label class="inline-flex items-center gap-1 text-[11px] font-bold text-amber-300 cursor-pointer"><input id="vtt-spawn-hidden" type="checkbox" ${ui.spawnHidden ? 'checked' : ''} class="accent-[#c53131]" /> Spawn Hidden</label>
              <button type="button" id="vtt-drawer-close" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300">Close</button>
            </div>
          </div>
          ${!activeMap ? `<div class="text-[11px] text-amber-300">Create or upload a map first in Map Library.</div>` : `
            ${roster.length > 0 ? `<div class="flex flex-wrap items-center gap-1.5"><span class="text-[10px] font-bold uppercase text-slate-400">Party:</span>${roster.map((c) => `<button type="button" data-spawn-roster="${esc(c.id)}" class="px-2 py-1 rounded-lg bg-[#14171f] border border-sky-500/40 text-[11px] font-bold text-sky-200">+ ${esc(c.name)}</button>`).join('')}</div>` : ''}
            ${initEntries.length > 0 ? `<div class="flex flex-wrap items-center gap-1.5"><span class="text-[10px] font-bold uppercase text-slate-400">Initiative:</span>${initEntries.map((en) => `<button type="button" data-spawn-init="${esc(en.id)}" class="px-2 py-1 rounded-lg bg-[#14171f] border ${en.type === 'npc' ? 'border-rose-500/40 text-rose-200' : 'border-sky-500/40 text-sky-200'} text-[11px] font-bold">+ ${esc(en.name)}</button>`).join('')}</div>` : ''}
            <div class="space-y-1.5 pt-2 border-t border-[#2a303c]">
              <input id="vtt-tok-mon-search" type="search" value="${esc(ui.tokenMonsterQuery)}" placeholder="Search Bestiary monsters to place..." class="w-full h-8 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs text-white" />
              ${monMatches.length > 0 ? `
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-44 overflow-y-auto pr-1">
                  ${monMatches.map((m) => `
                    <div class="p-2 rounded bg-[#14171f] border border-[#2a303c] flex items-center justify-between gap-2">
                      <div class="min-w-0">
                        <div class="text-xs font-bold text-white truncate">${esc(m.name)}</div>
                        <div class="text-[10px] text-slate-400 ui-num">CR ${esc(m.cr)} &bull; AC ${esc(m.ac)} &bull; HP ${esc(m.hp)}</div>
                      </div>
                      <button type="button" data-spawn-monster="${esc(m.name)}" class="h-7 px-2 rounded bg-rose-950/70 hover:bg-rose-900/70 border border-rose-500/50 text-[11px] font-bold text-rose-200 shrink-0">+ Place</button>
                    </div>
                  `).join('')}
                </div>
              ` : (monQ ? `<div class="text-[11px] text-slate-400">No Bestiary matches for &ldquo;${esc(ui.tokenMonsterQuery)}&rdquo;.</div>` : '')}
            </div>
          `}
        </div>
      `;
      drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
      drawerEl.querySelector('#vtt-spawn-hidden')?.addEventListener('change', (e) => { ui.spawnHidden = e.target.checked; });
      const tokMonSearch = drawerEl.querySelector('#vtt-tok-mon-search');
      if (tokMonSearch) {
        tokMonSearch.addEventListener('input', () => {
          ui.tokenMonsterQuery = tokMonSearch.value;
          const pos = tokMonSearch.selectionStart;
          renderDrawer(maps, activeMap);
          const ref = drawerEl.querySelector('#vtt-tok-mon-search');
          if (ref) { ref.focus(); try { ref.setSelectionRange(pos, pos); } catch (_) {} }
        });
      }
      drawerEl.querySelectorAll('[data-spawn-monster]').forEach((btn) => btn.addEventListener('click', () => {
        const m = dbMons.find((x) => x && x.name === btn.getAttribute('data-spawn-monster'));
        if (!m) return;
        const hp = parseHpNumber(m.hp, 15);
        const existingNames = getTokensForMap(sess.sharedDoc, sess.dmOnlyDoc, activeMap.id, true).map((t) => ({ name: t.name }));
        const label = nextInitiativeMonsterLabel(existingNames, m.name);
        spawnTokenAtCenter({
          name: label,
          monsterName: m.name,
          size: inferMonsterGridSize(m.size),
          color: '#f43f5e',
          type: 'npc',
          hp,
          maxHp: hp
        }, ui.spawnHidden);
      }));
      drawerEl.querySelectorAll('[data-spawn-roster]').forEach((btn) => btn.addEventListener('click', () => {
        const card = roster.find((c) => c.id === btn.getAttribute('data-spawn-roster'));
        if (card) spawnTokenAtCenter({ name: card.name, size: 1, color: '#38bdf8', type: 'pc', charId: card.id, avatarDataUrl: card.avatarDataUrl, hp: card.hp, maxHp: card.maxHp }, ui.spawnHidden);
      }));
      drawerEl.querySelectorAll('[data-spawn-init]').forEach((btn) => btn.addEventListener('click', () => {
        const en = initEntries.find((x) => x.id === btn.getAttribute('data-spawn-init'));
        if (en) spawnTokenAtCenter({ name: en.name, size: 1, color: en.type === 'npc' ? '#f43f5e' : '#38bdf8', type: en.type, charId: en.charId || '', initId: en.id, monsterName: en.monsterName || '', hp: en.hp, maxHp: en.maxHp }, ui.spawnHidden);
      }));
      return;
    }
  }

  function renderTokenActionBar(activeMap) {
    if (!tokenBarEl) return;
    if (!activeMap || !ui.selectedTokenId) {
      tokenBarEl.classList.add('hidden');
      tokenBarEl.innerHTML = '';
      return;
    }
    const effDM = effectiveDM();
    const tok = getHydratedTokens(activeMap).find((t) => t.id === ui.selectedTokenId);
    if (!tok) {
      ui.selectedTokenId = null;
      tokenBarEl.classList.add('hidden');
      tokenBarEl.innerHTML = '';
      return;
    }
    const roster = getPartyRoster(sess.sharedDoc);
    const activeRoster = roster.filter((c) => !c.disabled);
    const assignedCharId = tok.controllerCharId || '';
    const controllerOpts = activeRoster.slice();
    if (assignedCharId && assignedCharId !== '__dm__' && !controllerOpts.some((c) => c.id === assignedCharId)) {
      const extra = roster.find((c) => c.id === assignedCharId);
      if (extra) controllerOpts.push(extra);
    }
    const localCharIds = new Set(((app && app.state && app.state.characters) || []).filter((c) => c && !c._campaignRemote).map((c) => c.id));
    const linkedCharId = String((sess && sess.record && sess.record.linkedCharId) || '');
    const isLockedToDm = tok.type === 'pc' && tok.controllerCharId === '__dm__';
    const isOwnerPlayer = !isLockedToDm && Boolean(tok.charId && (tok.charId === linkedCharId || localCharIds.has(tok.charId)));
    const isGrantedController = Boolean(tok.controllerCharId && tok.controllerCharId !== '__dm__' && linkedCharId && tok.controllerCharId === linkedCharId);
    const canEdit = effDM || isOwnerPlayer || isGrantedController;
    const canOpenSheet = Boolean(tok.charId && (effDM || isOwnerPlayer || isGrantedController));
    const canViewStat = Boolean(tok.monsterName && (effDM || isGrantedController));
    const canSeeExactHp = effDM || tok.type === 'pc' || isOwnerPlayer || isGrantedController;
    const hpStatus = getCombatantHealthStatus(tok.hp, tok.maxHp);
    const dmCtrlVal = tok.type === 'pc' ? '__dm__' : '';
    const curCtrlVal = tok.controllerCharId || (tok.type === 'pc' ? (tok.charId || '__dm__') : '');

    tokenBarEl.classList.remove('hidden');
    tokenBarEl.style.visibility = dragMode === 'token' ? 'hidden' : '';
    const iconSheet = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>';
    const iconStat = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
    const iconImg = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
    const iconImgOff = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><line x1="2" y1="2" x2="22" y2="22"/><path d="M10.41 10.41a2 2 0 1 0 2.83 2.83"/><path d="M3.59 3.59A2 2 0 0 0 3 5v14a2 2 0 0 0 2 2h14a2 2 0 0 0 1.41-.59"/><path d="M9.5 3H19a2 2 0 0 1 2 2v9.5"/></svg>';
    const iconEye = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    const iconEyeOff = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
    const iconTrash = '<svg class="w-3.5 h-3.5" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';

    tokenBarEl.innerHTML = `
      <div class="space-y-1.5 text-[11px]">
        <div class="flex items-center gap-1 min-w-0">
          <span class="rounded-full shrink-0" style="width:0.55rem;height:0.55rem;background:${esc(tok.color)}"></span>
          ${canEdit
            ? `<input id="vtt-tok-name-input" type="text" value="${esc(tok.name)}" maxlength="60" aria-label="Token name" class="flex-1 min-w-0 h-6 px-1.5 rounded bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-[11px] font-extrabold text-white" />`
            : `<strong class="flex-1 min-w-0 text-white truncate">${esc(tok.name)}</strong>`}
          ${tok.isHidden ? `<span class="px-1 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-[9px] font-extrabold text-amber-300 uppercase shrink-0">Hid</span>` : ''}
          ${canOpenSheet ? `<button type="button" id="vtt-tok-open-sheet" class="hesavi-vtt-tok-icon-btn text-amber-300" aria-label="Open character sheet" title="Character Sheet">${iconSheet}</button>` : ''}
          ${canViewStat ? `<button type="button" id="vtt-tok-open-mon" class="hesavi-vtt-tok-icon-btn text-sky-300" aria-label="Open statblock" title="Statblock">${iconStat}</button>` : ''}
          <button type="button" id="vtt-tok-close" class="hesavi-vtt-tok-icon-btn text-slate-300 hover:text-white text-sm leading-none" aria-label="Close token inspector" title="Close">&times;</button>
        </div>
        <div class="flex items-center gap-1 flex-wrap">
          ${canEdit && canSeeExactHp ? `
            <div class="inline-flex items-center gap-0.5 ui-num">
              <span class="text-xs font-bold text-slate-400 mr-0.5">HP</span>
              <input id="vtt-tok-hp-input" type="number" min="0" value="${tok.hp !== null && tok.hp !== undefined ? esc(tok.hp) : ''}" placeholder="—" aria-label="Token HP" class="h-7 w-12 px-1 rounded bg-[#0f1218] border border-[#323949] focus:border-emerald-400 focus:outline-none text-center text-xs font-extrabold text-emerald-300" />
              ${effDM ? `<span class="text-slate-500">/</span><input id="vtt-tok-maxhp-input" type="number" min="1" value="${tok.maxHp !== null && tok.maxHp !== undefined ? esc(tok.maxHp) : ''}" placeholder="Max" aria-label="Token max HP" class="h-7 w-12 px-1 rounded bg-[#0f1218] border border-[#323949] focus:border-emerald-400 focus:outline-none text-center text-xs font-bold text-slate-200" />` : (tok.maxHp ? `<span class="text-xs font-bold text-slate-400">/${esc(tok.maxHp)}</span>` : '')}
            </div>
            <div class="inline-flex items-center gap-1 ui-num w-full pt-0.5">
              ${[-5, -1, 1, 5].map((d) => `<button type="button" data-vtt-tok-hp-delta="${d}" class="flex-1 h-7 rounded border text-xs font-bold ${d < 0 ? 'bg-rose-950/60 border-rose-500/40 text-rose-200 hover:bg-rose-900/70' : 'bg-emerald-950/60 border-emerald-500/40 text-emerald-200 hover:bg-emerald-900/70'}" aria-label="${d < 0 ? `Subtract ${Math.abs(d)} HP` : `Add ${d} HP`}">${d > 0 ? `+${d}` : d}</button>`).join('')}
            </div>
          ` : (canSeeExactHp && tok.hp !== null ? `<span class="ui-num text-xs font-bold text-emerald-300">HP ${tok.hp}${tok.maxHp ? `/${tok.maxHp}` : ''}</span>` : '')}
          ${hpStatus ? `<span class="text-xs font-extrabold hesavi-init-status-${hpStatus.tone}">${esc(hpStatus.label)}</span>` : ''}
          ${tok.ac !== null && canSeeExactHp ? `<span class="ui-num text-xs font-bold text-amber-300 ml-auto">AC ${tok.ac}</span>` : ''}
        </div>
        ${effDM ? `
          <div class="flex items-center gap-1 flex-wrap">
            <button type="button" id="vtt-tok-size" class="h-6 px-1.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-extrabold text-slate-200 hover:border-amber-400 ui-num" title="Cycle token size">${tok.size}&times;${tok.size}</button>
            ${tok.type !== 'pc' ? (tok.imageHash
              ? `<button type="button" id="vtt-tok-img-del" class="hesavi-vtt-tok-icon-btn text-slate-200" aria-label="Remove token image" title="Remove image${tok.monsterName ? ' (also clears default for ' + esc(tok.monsterName) + ')' : ''}">${iconImgOff}</button>`
              : `<label class="hesavi-vtt-tok-icon-btn text-slate-200 cursor-pointer" title="Upload token image" aria-label="Upload token image">${iconImg}<input type="file" id="vtt-tok-img" accept="image/*" class="hidden" /></label>`) : ''}
            <button type="button" id="vtt-tok-vis" class="hesavi-vtt-tok-icon-btn text-amber-300" aria-label="${tok.isHidden ? 'Reveal token' : 'Hide token'}" title="${tok.isHidden ? 'Reveal to players' : 'Hide from players'}">${tok.isHidden ? iconEye : iconEyeOff}</button>
            <select id="vtt-tok-controller" aria-label="Token control assignment" class="h-6 px-1 rounded bg-[#0f1218] border border-[#323949] text-[10px] font-bold text-sky-300" style="max-width:5.5rem" title="Assign token control to DM or a player">
              <option value="${dmCtrlVal}" ${curCtrlVal === dmCtrlVal ? 'selected' : ''}>DM</option>
              ${controllerOpts.map((c) => `<option value="${esc(c.id)}" ${curCtrlVal === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select>
            <button type="button" id="vtt-tok-del" class="hesavi-vtt-tok-icon-btn ${confirmDeleteTokenId === tok.id ? 'bg-rose-600 border-rose-400 text-white' : 'bg-rose-950/70 border-rose-500/40 text-rose-200'} ml-auto" aria-label="${confirmDeleteTokenId === tok.id ? 'Confirm delete token' : 'Delete token'}" title="Delete token">${confirmDeleteTokenId === tok.id ? 'Confirm?' : iconTrash}</button>
          </div>
        ` : ''}
        ${(canEdit || (Array.isArray(tok.conditions) && tok.conditions.length > 0) || (Array.isArray(tok.auras) && tok.auras.length > 0)) ? `
          <div class="pt-1 border-t border-[#2a303c] flex flex-wrap items-center gap-1">
            ${canEdit ? `
              <select id="vtt-tok-cond-add" aria-label="Add condition" class="hesavi-vtt-tok-dropdown">
                <option value="">+ Cond</option>
                ${VTT_CONDITIONS.filter((c) => !(tok.conditions || []).includes(c)).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}
              </select>
              <button type="button" id="vtt-tok-aura-toggle" class="hesavi-vtt-tok-dropdown ${ui.auraMenuOpen ? 'is-open' : ''}" aria-expanded="${Boolean(ui.auraMenuOpen)}" aria-controls="vtt-tok-aura-panel">+ Aura &#x25BE;</button>
            ` : ''}
            ${canEdit && ui.auraMenuOpen ? `
              <div id="vtt-tok-aura-panel" class="hesavi-vtt-aura-panel">
                <div class="flex items-center gap-1">
                  <select id="vtt-tok-aura-radius" aria-label="Aura radius" class="h-6 px-1 rounded bg-[#14171f] border border-[#323949] text-[10px] font-bold text-slate-200 flex-1 min-w-0">
                    ${[5, 10, 15, 20, 30, 60].map((ft) => `<option value="${ft}" ${ui.auraRadius === ft ? 'selected' : ''}>${ft} ft</option>`).join('')}
                  </select>
                  <button type="button" data-vtt-aura-shape="circle" class="h-6 px-1.5 rounded border text-[10px] font-bold ${ui.auraShape === 'circle' ? 'bg-amber-500/20 border-amber-400 text-amber-300' : 'bg-[#14171f] border-[#323949] text-slate-300'}">Circle</button>
                  <button type="button" data-vtt-aura-shape="square" class="h-6 px-1.5 rounded border text-[10px] font-bold ${ui.auraShape === 'square' ? 'bg-amber-500/20 border-amber-400 text-amber-300' : 'bg-[#14171f] border-[#323949] text-slate-300'}">Square</button>
                </div>
                <div class="flex items-center justify-between gap-1">
                  <div class="flex items-center gap-1">
                    ${DRAW_COLORS.map((col) => `<button type="button" data-vtt-aura-color="${col}" class="w-4 h-4 rounded-full border ${ui.auraColor === col ? 'border-white scale-110' : 'border-black/40'}" style="background:${col}" aria-label="Aura color ${col}"></button>`).join('')}
                  </div>
                  <button type="button" id="vtt-tok-aura-confirm" class="h-6 px-2 rounded ddb-btn-primary text-[10px] font-extrabold shrink-0">+ Add</button>
                </div>
              </div>
            ` : ''}
            ${(Array.isArray(tok.conditions) ? tok.conditions : []).map((c) => (
              canEdit
                ? `<button type="button" data-vtt-tok-cond-del="${esc(c)}" class="hesavi-vtt-cond-chip" title="Remove ${esc(c)}">${esc(c)} &times;</button>`
                : `<span class="hesavi-vtt-cond-chip">${esc(c)}</span>`
            )).join('')}
            ${(Array.isArray(tok.auras) ? tok.auras : []).map((a) => {
              const glyph = a.shape === 'square' ? '&#x25A0;' : '&#x25CF;';
              const inner = `<span style="color:${esc(a.color)}" aria-hidden="true">${glyph}</span><span>${esc(a.radiusFeet)} ft</span>`;
              return canEdit
                ? `<button type="button" data-vtt-tok-aura-del="${esc(a.id)}" class="hesavi-vtt-aura-chip" title="Remove ${esc(a.radiusFeet)} ft ${esc(a.shape)} aura">${inner} &times;</button>`
                : `<span class="hesavi-vtt-aura-chip">${inner}</span>`;
            }).join('')}
          </div>
        ` : ''}
      </div>
    `;

    const applyConditions = (nextList) => {
      const clean = Array.from(new Set((Array.isArray(nextList) ? nextList : []).filter(Boolean))).slice(0, 12);
      const resolvedInitId = resolveTokenInitId(tok, getInitiativeState(sess.sharedDoc).entries);
      setCombatantConditions(sess, app, { charId: tok.charId || '', initId: resolvedInitId || '', conditions: clean });
      upsertBattlemapToken(
        sess.sharedDoc,
        sess.dmOnlyDoc,
        Object.assign({ id: tok.id, conditions: clean }, resolvedInitId && resolvedInitId !== tok.initId ? { initId: resolvedInitId } : {}),
        { hidden: Boolean(tok.isHidden) }
      );
      tok.conditions = clean;
      renderChrome();
      scheduleDraw();
      return clean;
    };

    tokenBarEl.querySelector('#vtt-tok-close')?.addEventListener('click', () => {
      ui.selectedTokenId = null;
      ui.auraMenuOpen = false;
      renderTokenActionBar(activeMap);
      scheduleDraw();
    });
    tokenBarEl.querySelector('#vtt-tok-open-sheet')?.addEventListener('click', () => { if (app && app.openCampaignCharacterDrawer) app.openCampaignCharacterDrawer(tok.charId); });
    tokenBarEl.querySelector('#vtt-tok-open-mon')?.addEventListener('click', () => {
      if (!canViewStat) return;
      openMonsterStat(tok.monsterName);
    });
    if (canEdit) {
      tokenBarEl.querySelector('#vtt-tok-cond-add')?.addEventListener('change', (ev) => {
        const val = String(ev.target.value || '').trim();
        if (!val) return;
        applyConditions((Array.isArray(tok.conditions) ? tok.conditions : []).concat(val));
      });
      tokenBarEl.querySelectorAll('[data-vtt-tok-cond-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-vtt-tok-cond-del');
          applyConditions((Array.isArray(tok.conditions) ? tok.conditions : []).filter((x) => x !== target));
        });
      });
      tokenBarEl.querySelector('#vtt-tok-aura-toggle')?.addEventListener('click', () => {
        ui.auraMenuOpen = !ui.auraMenuOpen;
        renderTokenActionBar(activeMap);
      });
      tokenBarEl.querySelector('#vtt-tok-aura-radius')?.addEventListener('change', (ev) => {
        ui.auraRadius = Number(ev.target.value) || 10;
      });
      tokenBarEl.querySelectorAll('[data-vtt-aura-shape]').forEach((btn) => {
        btn.addEventListener('click', () => {
          ui.auraShape = btn.getAttribute('data-vtt-aura-shape') === 'square' ? 'square' : 'circle';
          renderTokenActionBar(activeMap);
        });
      });
      tokenBarEl.querySelectorAll('[data-vtt-aura-color]').forEach((btn) => {
        btn.addEventListener('click', () => {
          ui.auraColor = btn.getAttribute('data-vtt-aura-color') || '#eab308';
          renderTokenActionBar(activeMap);
        });
      });
      tokenBarEl.querySelector('#vtt-tok-aura-confirm')?.addEventListener('click', () => {
        const nextAuras = (Array.isArray(tok.auras) ? tok.auras : []).concat({
          id: `aura_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          radiusFeet: ui.auraRadius,
          shape: ui.auraShape,
          color: ui.auraColor,
          opacity: 0.2
        });
        if (nextAuras.length > 6) { toast('Max 6 auras per token.'); return; }
        upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, auras: nextAuras }, { hidden: Boolean(tok.isHidden) });
        ui.auraMenuOpen = false;
        renderChrome();
        scheduleDraw();
      });
      tokenBarEl.querySelectorAll('[data-vtt-tok-aura-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const targetId = btn.getAttribute('data-vtt-tok-aura-del');
          const nextAuras = (Array.isArray(tok.auras) ? tok.auras : []).filter((a) => a && a.id !== targetId);
          upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, auras: nextAuras }, { hidden: Boolean(tok.isHidden) });
          renderChrome();
          scheduleDraw();
        });
      });
    }
    positionTokenPopover(activeMap);
    if (confirmDeleteTokenId && confirmDeleteTokenId !== tok.id) {
      clearTimeout(confirmDeleteTokenTimer);
      confirmDeleteTokenId = null;
    }
    const resolveLiveInitId = () => resolveTokenInitId(tok, getInitiativeState(sess.sharedDoc).entries);
    const resolveHiddenMonId = () => {
      if (!effDM || !tok.initId) return '';
      const hiddenMap = sess.dmOnlyDoc && sess.dmOnlyDoc.getMap('hiddenMonsters');
      if (!hiddenMap) return '';
      if (hiddenMap.has(tok.initId)) return tok.initId;
      const stripped = tok.initId.replace(/^npc_/, '');
      return hiddenMap.has(stripped) ? stripped : '';
    };
    if (canEdit) {
      tokenBarEl.querySelector('#vtt-tok-name-input')?.addEventListener('change', (ev) => {
        const nextName = String(ev.target.value || '').trim().slice(0, 60);
        if (!nextName) return;
        const resolvedInitId = resolveLiveInitId();
        const hidId = resolveHiddenMonId();
        upsertBattlemapToken(
          sess.sharedDoc,
          sess.dmOnlyDoc,
          Object.assign({ id: tok.id, name: nextName }, resolvedInitId && resolvedInitId !== tok.initId ? { initId: resolvedInitId } : {}),
          { hidden: Boolean(tok.isHidden) }
        );
        if (resolvedInitId) renameInitiativeEntry(sess.sharedDoc, resolvedInitId, nextName);
        if (hidId) updateHiddenMonsterFields(sess.dmOnlyDoc, hidId, { name: nextName });
        renderChrome(); scheduleDraw();
      });
      const applyHp = () => {
        const hpRaw = tokenBarEl.querySelector('#vtt-tok-hp-input')?.value;
        const maxInp = tokenBarEl.querySelector('#vtt-tok-maxhp-input');
        const maxRaw = maxInp ? maxInp.value : tok.maxHp;
        const nextMax = maxRaw !== '' && maxRaw !== null && maxRaw !== undefined ? Math.max(1, Math.round(Number(maxRaw) || 1)) : null;
        if (hpRaw === '' || hpRaw === undefined) return;
        const nextHp = Math.max(0, Math.min(nextMax || 9999, Math.round(Number(hpRaw) || 0)));
        const resolvedInitId = resolveLiveInitId();
        const hidId = resolveHiddenMonId();
        const handled = setCombatantHp(sess, app, { charId: tok.charId || '', initId: resolvedInitId || '', hp: nextHp, maxHp: effDM ? nextMax : undefined });
        if (hidId) updateHiddenMonsterFields(sess.dmOnlyDoc, hidId, { hp: nextHp, maxHp: effDM ? nextMax : undefined });
        upsertBattlemapToken(
          sess.sharedDoc,
          sess.dmOnlyDoc,
          Object.assign(
            { id: tok.id, hp: nextHp, maxHp: effDM && nextMax !== null ? nextMax : tok.maxHp },
            resolvedInitId && resolvedInitId !== tok.initId ? { initId: resolvedInitId } : {}
          ),
          { hidden: Boolean(tok.isHidden) }
        );
        if (!handled) scheduleDraw();
        renderChrome(); scheduleDraw();
      };
      tokenBarEl.querySelector('#vtt-tok-hp-input')?.addEventListener('change', applyHp);
      tokenBarEl.querySelector('#vtt-tok-maxhp-input')?.addEventListener('change', applyHp);
      tokenBarEl.querySelectorAll('[data-vtt-tok-hp-delta]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const hpInp = tokenBarEl.querySelector('#vtt-tok-hp-input');
          if (!hpInp) return;
          const delta = Number(btn.getAttribute('data-vtt-tok-hp-delta')) || 0;
          const curVal = Number(hpInp.value !== '' ? hpInp.value : (tok.hp ?? 0)) || 0;
          const cap = tok.maxHp !== null && tok.maxHp !== undefined ? Number(tok.maxHp) : 9999;
          hpInp.value = String(Math.max(0, Math.min(cap || 9999, curVal + delta)));
          applyHp();
        });
      });
    }
    if (effDM) {
      tokenBarEl.querySelector('#vtt-tok-size')?.addEventListener('click', () => {
        upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, size: (tok.size % 4) + 1 }, { hidden: Boolean(tok.isHidden) });
        scheduleDraw(); renderChrome();
      });
      tokenBarEl.querySelector('#vtt-tok-controller')?.addEventListener('change', (ev) => {
        const controllerCharId = String(ev.target.value || '');
        const resolvedInitId = resolveTokenInitId(tok, getInitiativeState(sess.sharedDoc).entries);
        upsertBattlemapToken(
          sess.sharedDoc,
          sess.dmOnlyDoc,
          Object.assign({ id: tok.id, controllerCharId }, resolvedInitId && resolvedInitId !== tok.initId ? { initId: resolvedInitId } : {}),
          { hidden: Boolean(tok.isHidden) }
        );
        if (resolvedInitId) setInitiativeController(sess.sharedDoc, resolvedInitId, controllerCharId);
        renderChrome(); scheduleDraw();
      });
      tokenBarEl.querySelector('#vtt-tok-img')?.addEventListener('change', async (ev) => {
        const file = ev.target.files && ev.target.files[0];
        if (!file) return;
        try {
          const res = await compressBattlemapImage(file, { maxDim: 256, quality: 0.8 });
          upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, imageHash: res.hash }, { hidden: Boolean(tok.isHidden) });
          if (tok.monsterName) setMonsterImage(sess.dmOnlyDoc, tok.monsterName, res.hash);
          if (!tok.isHidden) pushCampaignBlob(res.bytes, { hash: res.hash, mime: res.mime });
          ensureBlobImg(res.hash, res.mime);
          toast(tok.monsterName ? `Image saved for all future ${tok.monsterName} tokens.` : 'Token image set.');
          renderChrome(); scheduleDraw();
        } catch (err) {
          toast(`Could not add image: ${err && err.message ? err.message : 'unknown error'}`);
        }
      });
      tokenBarEl.querySelector('#vtt-tok-img-del')?.addEventListener('click', () => {
        upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, imageHash: '' }, { hidden: Boolean(tok.isHidden) });
        if (tok.monsterName) setMonsterImage(sess.dmOnlyDoc, tok.monsterName, '');
        renderChrome(); scheduleDraw();
      });
      tokenBarEl.querySelector('#vtt-tok-vis')?.addEventListener('click', () => {
        if (tok.isHidden) syncRevealTokenAndInit(tok);
        else syncHideTokenAndInit(tok);
        renderChrome(); scheduleDraw();
      });
      tokenBarEl.querySelector('#vtt-tok-del')?.addEventListener('click', () => {
        if (confirmDeleteTokenId !== tok.id) {
          confirmDeleteTokenId = tok.id;
          clearTimeout(confirmDeleteTokenTimer);
          confirmDeleteTokenTimer = setTimeout(() => {
            if (confirmDeleteTokenId === tok.id) {
              confirmDeleteTokenId = null;
              if (!destroyed) renderTokenActionBar(getActiveMap());
            }
          }, 3500);
          renderTokenActionBar(activeMap);
          return;
        }
        clearTimeout(confirmDeleteTokenTimer);
        confirmDeleteTokenId = null;
        const resolvedInitId = resolveLiveInitId();
        const hidId = resolveHiddenMonId();
        const deletedCharId = tok.charId || '';
        deleteBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, tok.id);
        const hasOtherLink = (targetInitId, targetCharId = '') => {
          const stripped = targetInitId ? String(targetInitId).replace(/^npc_/, '') : '';
          const match = (other) => Boolean(other && (
            (targetInitId && other.initId && (other.initId === targetInitId || other.initId === stripped || other.initId === `npc_${stripped}`))
            || (targetCharId && other.charId && other.charId === targetCharId)
          ));
          let found = false;
          sess.sharedDoc.getMap('battlemapTokens').forEach((other) => { if (!found && match(other)) found = true; });
          if (!found && sess.dmOnlyDoc) {
            sess.dmOnlyDoc.getMap('dmHiddenTokens').forEach((other) => { if (!found && match(other)) found = true; });
          }
          return found;
        };
        if (resolvedInitId && !hasOtherLink(resolvedInitId, deletedCharId)) {
          removeInitiativeEntry(sess.sharedDoc, resolvedInitId);
        }
        if (hidId && !hasOtherLink(hidId)) {
          removeHiddenMonster(sess.dmOnlyDoc, hidId);
        }
        selectedTokenIds.delete(tok.id);
        ui.selectedTokenId = null;
        ui.auraMenuOpen = false;
        renderChrome(); scheduleDraw();
      });
    }
  }

  function renderChrome({ preserveFocus = false } = {}) {
    if (destroyed) return;
    const maps = getBattlemaps(sess.sharedDoc);
    const activeMap = getActiveMap();
    if (activeMap) ensureMapBlob(activeMap);
    const activeEl = document.activeElement;
    const drawerFocused = preserveFocus && activeEl && drawerEl && drawerEl.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.tagName === 'TEXTAREA');
    const tokFocused = preserveFocus && activeEl && tokenBarEl && tokenBarEl.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT');
    renderToolbar(maps, activeMap);
    renderInitBanner();
    if (!drawerFocused) renderDrawer(maps, activeMap);
    if (!tokFocused) renderTokenActionBar(activeMap);
    updateTopBadge(activeMap);
  }

  const stopCanvasEvent = (ev) => { ev.stopPropagation(); };
  initTogglePillEl?.addEventListener('pointerdown', stopCanvasEvent);
  initTogglePillEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  initTogglePillEl?.addEventListener('click', () => {
    ui.initBannerCollapsed = false;
    renderInitBanner();
  });
  initBannerEl?.addEventListener('pointerdown', stopCanvasEvent);
  initBannerEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  tokenBarEl?.addEventListener('pointerdown', stopCanvasEvent);
  tokenBarEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  povBannerEl?.addEventListener('click', () => {
    ui.playerViewPreview = false;
    renderChrome();
    scheduleDraw();
  });
  canvasEl?.addEventListener('pointerdown', onPointerDown);
  canvasEl?.addEventListener('pointermove', onPointerMove);
  canvasEl?.addEventListener('pointerup', onPointerUp);
  canvasEl?.addEventListener('pointercancel', onPointerUp);
  canvasEl?.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKeyDown);

  let lastWrapW = wrapEl ? wrapEl.clientWidth : 0;
  let lastWrapH = wrapEl ? wrapEl.clientHeight : 0;
  let resizeObserver = null;
  if (typeof ResizeObserver === 'function' && wrapEl) {
    resizeObserver = new ResizeObserver(() => {
      const nextW = wrapEl ? wrapEl.clientWidth : 0;
      const nextH = wrapEl ? wrapEl.clientHeight : 0;
      if (cam.initializedForMapId && lastWrapW >= 20 && lastWrapH >= 20 && nextW >= 20 && nextH >= 20) {
        cam.x += (nextW - lastWrapW) / 2;
        cam.y += (nextH - lastWrapH) / 2;
      }
      lastWrapW = nextW;
      lastWrapH = nextH;
      scheduleDraw();
    });
    resizeObserver.observe(wrapEl);
  }

  const unsubEphemeral = subscribeEphemeral((msg) => {
    if (!msg) return;
    const activeMap = getActiveMap();
    if (!activeMap || msg.mapId !== activeMap.id) return;
    if (msg.kind === 'vtt-ping') {
      triggerPing(Number(msg.x) || 0, Number(msg.y) || 0, { broadcast: false, color: msg.color, actor: msg.actor });
    } else if (msg.kind === 'vtt-ruler' && msg.peerId && msg.peerId !== localRulerPeerId) {
      if (msg.active) {
        remoteRulers.set(String(msg.peerId), {
          mapId: activeMap.id,
          shape: msg.shape || 'line',
          x1: Number(msg.x1) || 0,
          y1: Number(msg.y1) || 0,
          x2: Number(msg.x2) || 0,
          y2: Number(msg.y2) || 0,
          color: msg.color || '#38bdf8',
          actor: String(msg.actor || ''),
          ts: Date.now()
        });
      } else {
        remoteRulers.delete(String(msg.peerId));
      }
      scheduleDraw();
    }
  });

  const unsubBlobs = subscribeBlobs((info) => {
    if (!info || !info.hash) return;
    const activeMap = getActiveMap();
    if (activeMap && activeMap.blobHash === info.hash) ensureMapBlob(activeMap, true);
    else if (activeMap && getHydratedTokens(activeMap).some((t) => t.imageHash === info.hash)) { ensureBlobImg(info.hash, '', true); }
    refreshStorage();
  });

  const wingLeftEl = container.querySelector('#vtt-wing-left');
  const wingRightEl = container.querySelector('#vtt-wing-right');
  const leftDockEl = container.querySelector('#vtt-left-dock');
  drawerEl?.addEventListener('pointerdown', stopCanvasEvent);
  drawerEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  leftDockEl?.addEventListener('pointerdown', stopCanvasEvent);
  leftDockEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  wingLeftEl?.addEventListener('pointerdown', stopCanvasEvent);
  wingLeftEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  wingRightEl?.addEventListener('pointerdown', stopCanvasEvent);
  wingRightEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  leftDockEl?.querySelector('#vtt-dock-dice')?.addEventListener('click', () => {
    if (app && typeof app.toggleVttLeftWing === 'function') app.toggleVttLeftWing('dice');
  });
  leftDockEl?.querySelector('#vtt-dock-log')?.addEventListener('click', () => {
    if (app && typeof app.toggleVttLeftWing === 'function') app.toggleVttLeftWing('log');
  });
  leftDockEl?.querySelector('#vtt-dock-compendium')?.addEventListener('click', () => {
    if (app && typeof app.toggleVttLeftWing === 'function') app.toggleVttLeftWing('compendium');
  });
  if (typeof document !== 'undefined' && document.body) document.body.classList.add('in-vtt-maps');

  renderChrome();
  if (app && typeof app.renderVttLeftWing === 'function') app.renderVttLeftWing();
  if (app && typeof app.renderCampaignSidePanel === 'function') app.renderCampaignSidePanel();
  const initialActive = getActiveMap();
  if (initialActive) { ensureMapBlob(initialActive); fitCameraToMap(initialActive); }
  refreshStorage();

  return {
    onSessionUpdate(nextSess) {
      if (destroyed) return;
      sess = nextSess;
      const curPeers = Number(sess.peerCount || 0);
      if (curPeers > lastPeerCount) {
        const m = getActiveMap();
        if (m && m.blobHash && !(imgCache.get(m.blobHash)?.ready)) ensureMapBlob(m, true);
      }
      lastPeerCount = curPeers;
      renderChrome({ preserveFocus: true });
      scheduleDraw();
    },
    destroy() {
      destroyed = true;
      if (typeof document !== 'undefined' && document.body) document.body.classList.remove('in-vtt-maps');
      clearTimeout(clearInitTimer);
      clearTimeout(confirmDeleteTokenTimer);
      unsubEphemeral();
      unsubBlobs();
      document.removeEventListener('keydown', onKeyDown);
      if (resizeObserver) resizeObserver.disconnect();
      if (pingRaf !== null) cancelAnimationFrame(pingRaf);
      canvasEl?.removeEventListener('pointerdown', onPointerDown);
      canvasEl?.removeEventListener('pointermove', onPointerMove);
      canvasEl?.removeEventListener('pointerup', onPointerUp);
      canvasEl?.removeEventListener('pointercancel', onPointerUp);
      canvasEl?.removeEventListener('wheel', onWheel);
      for (const entry of imgCache.values()) {
        disposeCacheEntry(entry);
      }
      imgCache.clear();
      avatarImgCache.clear();
    }
  };
}
