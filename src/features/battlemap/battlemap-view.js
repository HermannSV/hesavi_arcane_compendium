import { deleteBlob, getBlob } from '../../sync/blob-cache.js';
import {
  advanceInitiativeTurn,
  clearInitiative,
  computeMonsterInitBonus,
  endCombat,
  getHiddenMonsters,
  getInitiativeState,
  getPartyRoster,
  hidePublicInitiativeEntry,
  moveInitiativeEntry,
  nextInitiativeMonsterLabel,
  pushSharedDiceRoll,
  removeHiddenMonster,
  removeInitiativeEntry,
  revealHiddenMonster,
  rollHiddenMonstersInitiative,
  rollInitiativeEntries,
  setHiddenMonsterInit,
  setInitiativeValue,
  sortInitiativeByRoll,
  startCombat,
  updateHiddenMonsterHp,
  upsertHiddenMonster,
  upsertInitiativeEntry
} from '../campaign/campaign-model.js';
import {
  adjustCombatantHp,
  pushCampaignBlob,
  requestCampaignBlob,
  sendCampaignEphemeral,
  subscribeBlobs,
  subscribeEphemeral
} from '../campaign/campaign-session.js';
import { compressBattlemapImage, formatBytes, getBattlemapStorageSummary } from './battlemap-assets.js';
import {
  computeGridDistanceFeet,
  deleteBattlemap,
  deleteBattlemapToken,
  filterTokensForView,
  getActiveBattlemapId,
  getBattlemapById,
  getBattlemaps,
  getFogRevealedSet,
  getMapGridDimensions,
  getTokensForMap,
  hideBattlemapToken,
  moveBattlemapToken,
  paintFogCells,
  revealBattlemapToken,
  setActiveBattlemapId,
  setAllFog,
  snapToGrid,
  syncBattlemapTokenVitals,
  upsertBattlemap,
  upsertBattlemapToken
} from './battlemap-model.js';

const TOKEN_COLORS = ['#38bdf8', '#f43f5e', '#10b981', '#f59e0b', '#a855f7', '#eab308', '#94a3b8'];
const PING_DURATION_MS = 1800;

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
    tool: 'move', // 'move' | 'ruler' | 'ping' | 'fog-reveal' | 'fog-hide'
    snap: true,
    showLocalGrid: true,
    fullscreen: false,
    drawer: initialMaps.length === 0 ? 'assets' : null, // 'assets' | 'tokens' | 'grid' | null
    initPanelOpen: false,
    playerViewPreview: false,
    initMonsterQuery: '',
    initStageHidden: false,
    confirmClearInit: false,
    selectedTokenId: null,
    spawnHidden: false,
    spawnType: isDM ? 'npc' : 'pc',
    spawnSize: 1,
    spawnColor: isDM ? '#f43f5e' : '#38bdf8',
    spawnName: '',
    uploading: false,
    storageSummary: null
  };

  let clearInitTimer = null;
  const cam = { x: 0, y: 0, zoom: 1, initializedForMapId: '' };
  const imgCache = new Map();
  const avatarImgCache = new Map();
  const pendingRequests = new Map();
  let lastPeerCount = Number(sess.peerCount || 0);
  let pings = [];
  let pingRaf = null;
  let drawPending = false;
  let destroyed = false;

  const activePointers = new Map();
  let dragMode = null;
  let dragTokenId = null;
  let dragStartScreen = { x: 0, y: 0 };
  let dragStartCam = { x: 0, y: 0, zoom: 1 };
  let dragTokenOffset = { x: 0, y: 0 };
  let dragTokenPreview = null;
  let lastSyncMoveAt = 0;
  let ruler = null;
  let fogBrushSet = new Set();
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let pinchWorldCenter = { x: 0, y: 0 };

  container.innerHTML = `
    <div id="vtt-shell" class="hesavi-vtt-shell">
      <div id="vtt-toolbar" class="hesavi-vtt-toolbar"></div>
      <div id="vtt-view-bar" class="empty:hidden"></div>
      <div id="vtt-drawer" class="empty:hidden"></div>
      <div id="vtt-token-bar" class="empty:hidden"></div>
      <div id="vtt-workspace" class="hesavi-vtt-workspace">
        <div id="vtt-canvas-wrap" class="hesavi-vtt-canvas-wrap flex-1">
          <canvas id="vtt-canvas" class="hesavi-vtt-canvas"></canvas>
          <button type="button" id="vtt-pov-banner" class="hesavi-vtt-pov-banner hidden">Viewing as Player &middot; Exit POV</button>
          <div id="vtt-badge-tl" class="hesavi-vtt-overlay-badge hesavi-vtt-badge-tl hidden"></div>
          <div id="vtt-badge-br" class="hesavi-vtt-overlay-badge hesavi-vtt-badge-bl ui-num">100%</div>
          <button type="button" id="vtt-init-fab" class="hesavi-vtt-init-fab" aria-expanded="false" aria-controls="vtt-init-panel"></button>
          <aside id="vtt-init-panel" class="hesavi-vtt-init-popover hidden" role="dialog" aria-label="Initiative Tracker"></aside>
        </div>
      </div>
    </div>
  `;

  const shellEl = container.querySelector('#vtt-shell');
  const toolbarEl = container.querySelector('#vtt-toolbar');
  const drawerEl = container.querySelector('#vtt-drawer');
  const tokenBarEl = container.querySelector('#vtt-token-bar');
  const initFabEl = container.querySelector('#vtt-init-fab');
  const initPanelEl = container.querySelector('#vtt-init-panel');
  const wrapEl = container.querySelector('#vtt-canvas-wrap');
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

  function openMonsterStat(name) {
    if (!name) return;
    if (app && typeof app.openCampaignMonsterDrawer === 'function') app.openCampaignMonsterDrawer(name);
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

  function spawnTokenAtCenter(raw, hidden = false) {
    const map = getActiveMap();
    if (!map) { toast('Load or create a map first in Assets.'); return null; }
    const hasVisibleCanvas = Boolean(wrapEl && wrapEl.clientWidth >= 20 && wrapEl.clientHeight >= 20);
    const w = hasVisibleCanvas
      ? screenToWorld(wrapEl.clientWidth / 2, wrapEl.clientHeight / 2)
      : { x: map.width / 2, y: map.height / 2 };
    const p = snapToGrid(w.x, w.y, map, raw.size || 1, ui.snap && map.gridEnabled);
    const tok = upsertBattlemapToken(
      sess.sharedDoc,
      sess.dmOnlyDoc,
      Object.assign({ mapId: map.id, x: p.x, y: p.y, size: 1 }, raw),
      { hidden: Boolean(hidden && isDM) }
    );
    ui.selectedTokenId = tok.id;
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

  async function refreshStorage() {
    ui.storageSummary = await getBattlemapStorageSummary(getBattlemaps(sess.sharedDoc));
    if (!destroyed) renderChrome();
  }

  function ensureMapBlob(map, forceRequest = false) {
    if (!map || !map.blobHash) return;
    const cached = imgCache.get(map.blobHash);
    if (cached && cached.img && !forceRequest) return;
    if (cached && cached.loading && !forceRequest) return;

    const entry = cached || { img: null, url: '', loading: true, failed: false };
    entry.loading = true;
    imgCache.set(map.blobHash, entry);

    getBlob(map.blobHash).then((rec) => {
      if (destroyed) return;
      if (rec && rec.data) {
        const blob = new Blob([rec.data], { type: rec.mime || map.mime || 'image/webp' });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          if (destroyed) { URL.revokeObjectURL(url); return; }
          if (entry.url) URL.revokeObjectURL(entry.url);
          entry.img = img;
          entry.url = url;
          entry.loading = false;
          entry.failed = false;
          updateTopBadge(getActiveMap());
          scheduleDraw();
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          entry.loading = false;
          entry.failed = true;
          updateTopBadge(getActiveMap());
        };
        img.src = url;
      } else {
        entry.loading = false;
        const lastReq = pendingRequests.get(map.blobHash) || 0;
        if (forceRequest || Date.now() - lastReq > 4000) {
          pendingRequests.set(map.blobHash, Date.now());
          requestCampaignBlob(map.blobHash);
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
      if (!entry || !entry.img) {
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

  function draw() {
    if (!ctx || destroyed) return;
    const { w, h, dpr } = syncCanvasSize();
    if (w <= 0 || h <= 0) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#090b10';
    ctx.fillRect(0, 0, w, h);

    const map = getActiveMap();
    const effDM = effectiveDM();
    if (badgeBrEl) badgeBrEl.textContent = `${Math.round(cam.zoom * 100)}%`;

    if (!map) {
      ctx.fillStyle = '#64748b';
      ctx.font = '700 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(isDM ? 'Upload a map or create a Blank Grid in Assets above.' : 'Waiting for the DM to share a battlemap...', w / 2, h / 2);
      return;
    }

    if (cam.initializedForMapId !== map.id) fitCameraToMap(map);

    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.zoom, cam.zoom);

    ctx.fillStyle = '#12151e';
    ctx.fillRect(0, 0, map.width, map.height);
    if (map.blobHash) {
      const entry = imgCache.get(map.blobHash);
      if (entry && entry.img) {
        ctx.drawImage(entry.img, 0, 0, map.width, map.height);
      } else {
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
    const tokens = getHydratedTokens(map);
    const revealed = map.fogEnabled ? getFogRevealedSet(sess.sharedDoc, map.id) : null;
    for (const tok of tokens) {
      const pos = (dragTokenPreview && dragTokenPreview.id === tok.id)
        ? { x: dragTokenPreview.x, y: dragTokenPreview.y }
        : { x: tok.x, y: tok.y };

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
      }

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = '#0f1318';
      ctx.fill();

      const avatar = tok.avatarDataUrl ? getAvatarImg(tok.avatarDataUrl) : null;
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
      ctx.restore();
    }

    if (map.fogEnabled && revealed) {
      const { cols, rows } = getMapGridDimensions(map);
      const ox = Number(map.gridOffsetX) || 0;
      const oy = Number(map.gridOffsetY) || 0;
      ctx.fillStyle = effDM ? 'rgba(6, 8, 12, 0.52)' : 'rgba(6, 8, 12, 0.96)';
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
    }

    if (ruler) {
      ctx.save();
      ctx.strokeStyle = '#eab308';
      ctx.lineWidth = 2.5 / cam.zoom;
      ctx.setLineDash([8 / cam.zoom, 5 / cam.zoom]);
      ctx.beginPath();
      ctx.moveTo(ruler.x1, ruler.y1);
      ctx.lineTo(ruler.x2, ruler.y2);
      ctx.stroke();
      ctx.setLineDash([]);
      const d = computeGridDistanceFeet(
        (ruler.x1 - (map.gridOffsetX || 0)) / gs,
        (ruler.y1 - (map.gridOffsetY || 0)) / gs,
        (ruler.x2 - (map.gridOffsetX || 0)) / gs,
        (ruler.y2 - (map.gridOffsetY || 0)) / gs,
        map.feetPerSquare || 5
      );
      const label = `${d.feet} ft (${d.squares} sq)`;
      const mx = (ruler.x1 + ruler.x2) / 2;
      const my = (ruler.y1 + ruler.y2) / 2;
      const fs = Math.max(11, 13 / cam.zoom);
      ctx.font = `800 ${fs}px Inter, sans-serif`;
      const tw = ctx.measureText(label).width + 14 / cam.zoom;
      const th = fs + 8 / cam.zoom;
      ctx.fillStyle = 'rgba(9, 11, 16, 0.92)';
      ctx.fillRect(mx - tw / 2, my - th - 4 / cam.zoom, tw, th);
      ctx.strokeStyle = '#eab308';
      ctx.lineWidth = 1.2 / cam.zoom;
      ctx.strokeRect(mx - tw / 2, my - th - 4 / cam.zoom, tw, th);
      ctx.fillStyle = '#fde047';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, mx, my - th / 2 - 4 / cam.zoom);
      ctx.restore();
    }

    const now = Date.now();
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
    ctx.restore();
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

    if (activePointers.size === 2) {
      const [a, b] = Array.from(activePointers.values());
      dragMode = 'pinch';
      dragTokenPreview = null;
      fogBrushSet.clear();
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
      ruler = { x1: world.x, y1: world.y, x2: world.x, y2: world.y };
      scheduleDraw();
      return;
    }
    if (effectiveDM() && (ui.tool === 'fog-reveal' || ui.tool === 'fog-hide')) {
      dragMode = 'fog';
      fogBrushSet.clear();
      const k = cellKeyAt(world.x, world.y, map);
      if (k) fogBrushSet.add(k);
      scheduleDraw();
      return;
    }

    const hit = hitTestToken(world.x, world.y, map);
    if (hit) {
      ui.selectedTokenId = hit.id;
      dragMode = 'token';
      dragTokenId = hit.id;
      dragTokenOffset = { x: world.x - hit.x, y: world.y - hit.y };
      dragTokenPreview = { id: hit.id, x: hit.x, y: hit.y };
      canvasEl.classList.add('is-dragging');
      renderChrome();
      scheduleDraw();
      return;
    }

    if (ui.selectedTokenId) {
      ui.selectedTokenId = null;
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
    } else if (dragMode === 'ruler' && ruler) {
      ruler.x2 = world.x;
      ruler.y2 = world.y;
      scheduleDraw();
    } else if (dragMode === 'fog' && effectiveDM()) {
      const k = cellKeyAt(world.x, world.y, map);
      if (k && !fogBrushSet.has(k)) { fogBrushSet.add(k); scheduleDraw(); }
    } else if (dragMode === 'token' && dragTokenId) {
      const nx = Math.max(0, Math.min(map.width, world.x - dragTokenOffset.x));
      const ny = Math.max(0, Math.min(map.height, world.y - dragTokenOffset.y));
      dragTokenPreview = { id: dragTokenId, x: nx, y: ny };
      const now = Date.now();
      if (now - lastSyncMoveAt > 80) {
        lastSyncMoveAt = now;
        moveBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, dragTokenId, nx, ny);
      }
      scheduleDraw();
    }
  }

  function onPointerUp(e) {
    const map = getActiveMap();
    activePointers.delete(e.pointerId);
    if (canvasEl) {
      try { canvasEl.releasePointerCapture(e.pointerId); } catch (_) {}
      canvasEl.classList.remove('is-dragging');
    }

    if (dragMode === 'token' && dragTokenId && dragTokenPreview && map) {
      const tok = getTokensForMap(sess.sharedDoc, sess.dmOnlyDoc, map.id, effectiveDM()).find((t) => t.id === dragTokenId);
      const snapped = snapToGrid(dragTokenPreview.x, dragTokenPreview.y, map, tok ? tok.size : 1, ui.snap && map.gridEnabled);
      moveBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, dragTokenId, snapped.x, snapped.y);
    } else if (dragMode === 'fog' && effectiveDM() && map && fogBrushSet.size > 0) {
      paintFogCells(sess.sharedDoc, map.id, Array.from(fogBrushSet), ui.tool === 'fog-hide' ? 'hide' : 'reveal');
      fogBrushSet.clear();
    } else if (dragMode === 'ruler') {
      ruler = null;
    }

    if (activePointers.size === 0) {
      dragMode = null;
      dragTokenId = null;
      dragTokenPreview = null;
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
    if (e.key !== 'Escape') return;
    const hasOpenOverlay = app && app.state && (app.state.campaignDrawer || app.state.sourcebooksModalOpen || app.state.sheetEditModal || app.state.inlinePanel);
    if (hasOpenOverlay) return;
    if (ui.initPanelOpen) {
      e.preventDefault();
      ui.initPanelOpen = false;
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

  function renderInitFab() {
    if (!initFabEl) return;
    const effDM = effectiveDM();
    const initState = getInitiativeState(sess.sharedDoc);
    const hiddenCount = effDM ? getHiddenMonsters(sess.dmOnlyDoc).length : 0;
    const totalInit = initState.entries.length + hiddenCount;
    const activeTurn = initState.combatStarted ? initState.entries[initState.activeIndex] : null;
    initFabEl.classList.toggle('is-open', Boolean(ui.initPanelOpen));
    initFabEl.classList.toggle('is-combat', Boolean(initState.combatStarted));
    initFabEl.setAttribute('aria-expanded', String(Boolean(ui.initPanelOpen)));
    initFabEl.title = initState.combatStarted
      ? `Initiative Tracker — Round ${initState.round}`
      : 'Initiative Tracker';
    const iconSvg = '<svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4.5" cy="6" r="1.25" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.25" fill="currentColor" stroke="none"/></svg>';
    initFabEl.innerHTML = initState.combatStarted
      ? `${iconSvg}<span>R${initState.round}</span>${activeTurn ? `<span class="hesavi-vtt-init-fab-turn">${esc(activeTurn.name)}</span>` : ''}<span class="ui-num ui-fab-badge">${totalInit}</span>`
      : `${iconSvg}<span>Init</span><span class="ui-num ui-fab-badge">${totalInit}</span>`;
  }

  function renderToolbar(maps, activeMap) {
    const effDM = effectiveDM();
    const storageLabel = ui.storageSummary ? formatBytes(ui.storageSummary.vttBytes) : '...';
    const isFogTool = ui.tool === 'fog-reveal' || ui.tool === 'fog-hide';
    const primaryTools = [
      { id: 'move', label: 'Move' },
      { id: 'ruler', label: 'Ruler' },
      { id: 'ping', label: 'Ping' }
    ];

    toolbarEl.innerHTML = `
      ${maps.length > 1 ? `
        <select id="vtt-map-select" aria-label="Active battlemap" class="h-8 px-2 rounded-lg bg-[#0f1218] border border-[#323949] text-xs font-bold text-white hesavi-vtt-map-label shrink-0">
          ${maps.map((m) => `<option value="${esc(m.id)}" ${activeMap && activeMap.id === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}
        </select>
      ` : (activeMap ? `<span class="px-2 py-1 rounded-lg bg-[#14171f] border border-[#2a303c] text-[11px] font-bold text-amber-300 truncate hesavi-vtt-map-label shrink-0">${esc(activeMap.name)}</span>` : '')}
      <button type="button" id="vtt-btn-assets" class="hesavi-vtt-tool-btn ${ui.drawer === 'assets' ? 'is-open' : ''}">Assets &middot; ${esc(storageLabel)}</button>
      ${effDM ? `<button type="button" id="vtt-btn-tokens" class="hesavi-vtt-tool-btn ${ui.drawer === 'tokens' ? 'is-open' : ''}">+ Token</button>` : ''}
      <div class="hesavi-vtt-toolbar-group" role="group" aria-label="Canvas tools">
        ${primaryTools.map((t) => `<button type="button" data-vtt-tool="${t.id}" class="hesavi-vtt-tool-btn ${ui.tool === t.id ? 'is-active' : ''}">${t.label}</button>`).join('')}
        ${effDM ? `
          <button type="button" id="vtt-btn-fog-mode" class="hesavi-vtt-tool-btn ${isFogTool ? 'is-active' : ''}">Fog</button>
          ${isFogTool ? `
            <button type="button" data-vtt-tool="fog-reveal" class="hesavi-vtt-tool-btn ${ui.tool === 'fog-reveal' ? 'is-active' : ''}">Reveal</button>
            <button type="button" data-vtt-tool="fog-hide" class="hesavi-vtt-tool-btn ${ui.tool === 'fog-hide' ? 'is-active' : ''}">Hide</button>
          ` : ''}
        ` : ''}
      </div>
      <div class="hesavi-vtt-toolbar-group hesavi-vtt-toolbar-right">
        <button type="button" id="vtt-btn-fit" class="hesavi-vtt-tool-btn">Fit</button>
        <button type="button" id="vtt-btn-snap" class="hesavi-vtt-tool-btn hesavi-vtt-desktop-only ${ui.snap ? 'is-open' : ''}" title="Snap tokens to grid">Snap</button>
        <button type="button" id="vtt-btn-grid" class="hesavi-vtt-tool-btn hesavi-vtt-desktop-only ${ui.drawer === 'grid' ? 'is-open' : ''}">Grid</button>
        ${isDM ? `<button type="button" id="vtt-btn-pov" class="hesavi-vtt-tool-btn hesavi-vtt-desktop-only ${ui.playerViewPreview ? 'is-open' : ''}" title="Preview what players see">${ui.playerViewPreview ? 'Exit POV' : 'Player View'}</button>` : ''}
        <button type="button" id="vtt-btn-fs" class="hesavi-vtt-tool-btn hesavi-vtt-desktop-only ${ui.fullscreen ? 'is-open' : ''}">${ui.fullscreen ? 'Exit Full' : 'Full'}</button>
        <button type="button" id="vtt-btn-view-menu" class="hesavi-vtt-tool-btn hesavi-vtt-mobile-only ${ui.viewMenuOpen || ui.drawer === 'grid' || ui.playerViewPreview || ui.fullscreen ? 'is-open' : ''}" aria-expanded="${Boolean(ui.viewMenuOpen)}">View &#x25BE;</button>
      </div>
    `;

    const viewBarEl = shellEl.querySelector('#vtt-view-bar');
    if (viewBarEl) {
      viewBarEl.innerHTML = ui.viewMenuOpen ? `
        <div class="flex flex-wrap items-center gap-1.5 p-1.5 rounded-lg bg-[#14171f] border border-[#2a303c]">
          <button type="button" id="vtt-m-snap" class="hesavi-vtt-tool-btn ${ui.snap ? 'is-open' : ''}">Snap: ${ui.snap ? 'ON' : 'OFF'}</button>
          <button type="button" id="vtt-m-grid" class="hesavi-vtt-tool-btn ${ui.drawer === 'grid' ? 'is-open' : ''}">Grid</button>
          ${isDM ? `<button type="button" id="vtt-m-pov" class="hesavi-vtt-tool-btn ${ui.playerViewPreview ? 'is-open' : ''}">${ui.playerViewPreview ? 'Exit POV' : 'Player View'}</button>` : ''}
          <button type="button" id="vtt-m-fs" class="hesavi-vtt-tool-btn ${ui.fullscreen ? 'is-open' : ''}">${ui.fullscreen ? 'Exit Full' : 'Full'}</button>
        </div>
      ` : '';
    }
    const togglePov = () => {
      ui.playerViewPreview = !ui.playerViewPreview;
      ui.viewMenuOpen = false;
      if (ui.playerViewPreview) {
        if (ui.tool === 'fog-reveal' || ui.tool === 'fog-hide') ui.tool = 'move';
        if (ui.drawer === 'tokens') ui.drawer = null;
        ui.selectedTokenId = null;
      }
      renderChrome();
      scheduleDraw();
    };
    toolbarEl.querySelector('#vtt-btn-pov')?.addEventListener('click', togglePov);
    viewBarEl?.querySelector('#vtt-m-pov')?.addEventListener('click', togglePov);
    toolbarEl.querySelector('#vtt-map-select')?.addEventListener('change', (e) => {
      setActiveBattlemapId(sess.sharedDoc, e.target.value);
      ui.selectedTokenId = null;
      const next = getActiveMap();
      if (next) { ensureMapBlob(next); fitCameraToMap(next); }
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-btn-assets')?.addEventListener('click', () => {
      ui.viewMenuOpen = false;
      ui.drawer = ui.drawer === 'assets' ? null : 'assets';
      if (ui.drawer === 'assets') refreshStorage();
      renderChrome();
    });
    toolbarEl.querySelector('#vtt-btn-fog-mode')?.addEventListener('click', () => {
      ui.tool = isFogTool ? 'move' : 'fog-reveal';
      if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move');
      updateTopBadge(activeMap);
      renderChrome();
    });
    toolbarEl.querySelectorAll('[data-vtt-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.tool = btn.getAttribute('data-vtt-tool') || 'move';
        if (canvasEl) canvasEl.classList.toggle('is-crosshair', ui.tool !== 'move');
        updateTopBadge(activeMap);
        renderChrome();
      });
    });
    const toggleSnap = () => { ui.snap = !ui.snap; ui.viewMenuOpen = false; renderChrome(); };
    const toggleGrid = () => { ui.drawer = ui.drawer === 'grid' ? null : 'grid'; ui.viewMenuOpen = false; renderChrome(); };
    const toggleFs = () => {
      ui.fullscreen = !ui.fullscreen;
      ui.viewMenuOpen = false;
      shellEl.classList.toggle('hesavi-vtt-fullscreen', ui.fullscreen);
      renderChrome();
      scheduleDraw();
    };
    toolbarEl.querySelector('#vtt-btn-snap')?.addEventListener('click', toggleSnap);
    viewBarEl?.querySelector('#vtt-m-snap')?.addEventListener('click', toggleSnap);
    toolbarEl.querySelector('#vtt-btn-grid')?.addEventListener('click', toggleGrid);
    viewBarEl?.querySelector('#vtt-m-grid')?.addEventListener('click', toggleGrid);
    toolbarEl.querySelector('#vtt-btn-tokens')?.addEventListener('click', () => { ui.viewMenuOpen = false; ui.drawer = ui.drawer === 'tokens' ? null : 'tokens'; renderChrome(); });
    toolbarEl.querySelector('#vtt-btn-fit')?.addEventListener('click', () => { ui.viewMenuOpen = false; fitCameraToMap(activeMap); });
    toolbarEl.querySelector('#vtt-btn-fs')?.addEventListener('click', toggleFs);
    viewBarEl?.querySelector('#vtt-m-fs')?.addEventListener('click', toggleFs);
    toolbarEl.querySelector('#vtt-btn-view-menu')?.addEventListener('click', () => { ui.viewMenuOpen = !ui.viewMenuOpen; renderChrome(); });
  }

  function renderInitPanel(activeMap) {
    if (!initPanelEl) return;
    initPanelEl.classList.toggle('hidden', !ui.initPanelOpen);
    if (!ui.initPanelOpen) { initPanelEl.innerHTML = ''; return; }

    const effDM = effectiveDM();
    const initState = getInitiativeState(sess.sharedDoc);
    const hiddenMons = effDM ? getHiddenMonsters(sess.dmOnlyDoc) : [];
    const roster = getPartyRoster(sess.sharedDoc);
    const rosterById = new Map(roster.map((c) => [c.id, c]));
    const dbMons = (app && app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
    const monQ = String(ui.initMonsterQuery || '').trim().toLowerCase();
    const monMatches = monQ
      ? dbMons.filter((m) => m && m.name && (m.name.toLowerCase().includes(monQ) || String(m.type || '').toLowerCase().includes(monQ))).slice(0, 5)
      : [];
    const findBestiary = (entry) => {
      if (!entry || entry.type !== 'npc') return null;
      const key = String(entry.monsterName || entry.name || '').trim().toLowerCase();
      return key ? dbMons.find((m) => m && m.name && m.name.toLowerCase() === key) || null : null;
    };

    initPanelEl.innerHTML = `
      <div class="px-3 py-2 border-b border-[#2a303c] flex items-center justify-between gap-2 bg-[#14171f]">
        <div class="flex items-center gap-1.5 min-w-0">
          <strong class="text-xs font-extrabold uppercase tracking-wider text-white">Initiative</strong>
          <span class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-extrabold text-amber-300 ui-num">${initState.combatStarted ? `R${initState.round}` : 'Prep'}</span>
        </div>
        <button type="button" id="vtt-init-close" class="px-2 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300">&times;</button>
      </div>
      <div class="hesavi-vtt-init-popover-body space-y-2.5 text-xs">
        ${effDM ? `
          <div class="flex flex-wrap items-center gap-1">
            ${initState.combatStarted ? `
              <button type="button" id="vtt-init-prev" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-200">Prev</button>
              <button type="button" id="vtt-init-next" class="px-2.5 py-1 rounded ddb-btn-primary text-[10px] font-bold">Next Turn</button>
              <button type="button" id="vtt-init-end" class="px-2 py-1 rounded bg-[#1b1f27] border border-[#323949] text-[10px] font-bold text-amber-300">End</button>
            ` : `
              <button type="button" id="vtt-init-start" class="px-2.5 py-1 rounded ddb-btn-primary text-[10px] font-bold">Start Combat</button>
            `}
            <button type="button" id="vtt-init-sort" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-sky-300">Sort</button>
            <button type="button" id="vtt-init-roll-npcs" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-amber-300">Roll NPCs</button>
            ${ui.confirmClearInit ? `
              <button type="button" id="vtt-init-clear-confirm" class="px-2 py-1 rounded bg-rose-600 text-[10px] font-extrabold text-white">Confirm Clear?</button>
              <button type="button" id="vtt-init-clear-cancel" class="px-1.5 py-1 rounded bg-[#232833] text-[10px] font-bold text-slate-300">No</button>
            ` : `
              <button type="button" id="vtt-init-clear" class="px-2 py-1 rounded bg-[#1b1f27] border border-[#323949] text-[10px] font-bold text-rose-300 ml-auto">Clear</button>
            `}
          </div>

          <div class="space-y-1.5 pt-2 border-t border-[#2a303c]">
            <div class="flex items-center justify-between gap-2">
              <button type="button" id="vtt-init-add-party" class="px-2 py-1 rounded bg-[#232833] hover:bg-[#2e3543] border border-sky-500/40 text-[10px] font-bold text-sky-300">+ Party (${roster.length})</button>
              <label class="inline-flex items-center gap-1 text-[10px] font-bold text-amber-300 cursor-pointer" title="Add monsters to DM-only hidden list until revealed">
                <input id="vtt-init-stage-hidden" type="checkbox" ${ui.initStageHidden ? 'checked' : ''} class="accent-[#c53131]" />
                <span>Stage Hidden</span>
              </label>
            </div>
            <input id="vtt-init-mon-search" type="text" value="${esc(ui.initMonsterQuery)}" placeholder="Search Bestiary to stage..." class="w-full h-7 px-2 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-[11px] text-white" />
            ${monMatches.length > 0 ? `
              <div class="space-y-1">
                ${monMatches.map((m) => `
                  <div class="p-1.5 rounded bg-[#14171f] border border-[#2a303c] space-y-1">
                    <div class="text-[11px] font-bold text-white truncate">${esc(m.name)} <span class="text-[9px] text-slate-400">CR ${esc(m.cr)} &bull; AC ${esc(m.ac)}</span></div>
                    <div class="flex items-center gap-1">
                      <button type="button" data-vtt-init-stage="${esc(m.name)}" class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[9px] font-bold text-slate-200">+ Stage</button>
                      <button type="button" data-vtt-init-rolladd="${esc(m.name)}" class="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-[9px] font-bold text-amber-300">+ Roll</button>
                      <button type="button" data-vtt-init-stat="${esc(m.name)}" class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[9px] font-bold text-sky-300">Stat</button>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
            <form id="vtt-init-form" class="grid grid-cols-6 gap-1">
              <input id="vtt-init-name" type="text" placeholder="Name" class="col-span-3 h-7 px-2 rounded bg-[#0f1218] border border-[#323949] text-[11px] text-white" required />
              <input id="vtt-init-val" type="number" placeholder="Init" class="col-span-1 h-7 px-1 rounded bg-[#0f1218] border border-[#323949] text-[11px] text-center text-amber-300" />
              <input id="vtt-init-hp" type="number" placeholder="HP" class="col-span-1 h-7 px-1 rounded bg-[#0f1218] border border-[#323949] text-[11px] text-center text-emerald-300" />
              <button type="submit" class="col-span-1 h-7 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-white">+</button>
            </form>
          </div>
        ` : `
          <form id="vtt-init-form" class="grid grid-cols-6 gap-1 pb-2 border-b border-[#2a303c]">
            <input id="vtt-init-name" type="text" placeholder="Add hero..." class="col-span-3 h-7 px-2 rounded bg-[#0f1218] border border-[#323949] text-[11px] text-white" required />
            <input id="vtt-init-val" type="number" placeholder="Init" class="col-span-2 h-7 px-1 rounded bg-[#0f1218] border border-[#323949] text-[11px] text-center text-amber-300" />
            <button type="submit" class="col-span-1 h-7 rounded bg-[#232833] border border-[#384152] text-[11px] font-bold text-white">+</button>
          </form>
        `}

        <div class="space-y-1.5">
          ${initState.entries.length === 0 && hiddenMons.length === 0 ? `
            <div class="text-[11px] text-slate-400 py-2">Stage players or monsters first, then roll initiative and Sort or Start Combat.</div>
          ` : ''}
          ${initState.entries.map((e, idx) => {
            const isTurn = initState.combatStarted && idx === initState.activeIndex;
            const matched = findBestiary(e);
            const rCard = e.charId ? rosterById.get(e.charId) : null;
            const dispHp = rCard && rCard.hp !== undefined ? rCard.hp : e.hp;
            const dispMaxHp = rCard && rCard.maxHp !== undefined ? rCard.maxHp : e.maxHp;
            const dispAc = rCard && rCard.ac !== undefined ? rCard.ac : e.ac;
            const canEditInit = effDM || (sess.record.linkedCharId && e.charId === sess.record.linkedCharId);
            return `
              <div class="ddb-card-alt p-2 space-y-1.5 ${isTurn ? 'hesavi-turn-active' : ''}">
                <div class="flex items-center gap-1.5">
                  <input type="number" data-init-val-input="${esc(e.id)}" value="${e.init !== null && e.init !== undefined ? esc(e.init) : ''}" placeholder="—" ${canEditInit ? '' : 'readonly'} class="w-10 h-7 rounded bg-[#0f1218] border border-[#384152] text-center text-xs font-extrabold text-amber-300 ui-num shrink-0" />
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1 flex-wrap">
                      <span class="text-[11px] font-extrabold text-white truncate">${esc(e.name)}</span>
                      <span class="px-1 rounded text-[8px] font-bold uppercase ${e.type === 'npc' ? 'bg-rose-950 text-rose-300' : 'bg-sky-950 text-sky-300'}">${e.type === 'npc' ? 'NPC' : 'PC'}</span>
                    </div>
                    <div class="text-[9px] text-slate-400 ui-num">${dispHp !== null && dispHp !== undefined ? `HP ${dispHp}${dispMaxHp ? `/${dispMaxHp}` : ''}` : ''}${dispAc !== null && dispAc !== undefined ? ` &bull; AC ${dispAc}` : ''}</div>
                  </div>
                  ${canEditInit ? `<button type="button" data-init-roll-one="${esc(e.id)}" class="hesavi-init-btn rounded bg-[#14171f] border border-amber-500/40 text-[10px] font-bold text-amber-300 shrink-0" title="Roll d20${e.initMod ? ` ${e.initMod >= 0 ? '+' : ''}${e.initMod}` : ''}">d20</button>` : ''}
                </div>
                <div class="flex flex-wrap items-center gap-1">
                  ${effDM ? `
                    <button type="button" data-init-move="${esc(e.id)}" data-dir="-1" class="hesavi-init-btn rounded bg-[#14171f] border border-[#2e3543] text-[10px] font-bold text-slate-300" title="Move up" aria-label="Move up" ${idx === 0 ? 'disabled' : ''}>&uarr;</button>
                    <button type="button" data-init-move="${esc(e.id)}" data-dir="1" class="hesavi-init-btn rounded bg-[#14171f] border border-[#2e3543] text-[10px] font-bold text-slate-300" title="Move down" aria-label="Move down" ${idx === initState.entries.length - 1 ? 'disabled' : ''}>&darr;</button>
                  ` : ''}
                  ${matched ? `<button type="button" data-vtt-init-stat="${esc(matched.name)}" class="hesavi-init-btn rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-sky-300">Stat</button>` : ''}
                  ${activeMap && effDM ? `<button type="button" data-init-spawn="${esc(e.id)}" class="hesavi-init-btn rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-emerald-300">+ Map</button>` : ''}
                  ${effDM && dispHp !== null && dispHp !== undefined ? `
                    <button type="button" data-init-hp="${esc(e.id)}" data-delta="-5" class="hesavi-init-btn rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-5</button>
                    <button type="button" data-init-hp="${esc(e.id)}" data-delta="-1" class="hesavi-init-btn rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-1</button>
                    <button type="button" data-init-hp="${esc(e.id)}" data-delta="1" class="hesavi-init-btn rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+1</button>
                  ` : ''}
                  ${effDM && e.type === 'npc' ? `<button type="button" data-init-hide="${esc(e.id)}" class="hesavi-init-btn rounded bg-amber-950/60 border border-amber-500/40 text-[10px] font-bold text-amber-300">Hide</button>` : ''}
                  ${effDM ? `<button type="button" data-init-del="${esc(e.id)}" class="hesavi-init-btn ml-auto rounded bg-[#1b1f27] border border-[#323949] text-[10px] font-bold text-rose-300" aria-label="Remove combatant">&times;</button>` : ''}
                </div>
              </div>
            `;
          }).join('')}

          ${hiddenMons.length > 0 ? `
            <div class="pt-2 border-t border-amber-500/30 space-y-1.5">
              <div class="text-[9px] font-extrabold uppercase tracking-wider text-amber-300">Hidden Encounter Combatants (DM Only)</div>
              ${hiddenMons.map((hm) => `
                <div class="ddb-card-alt p-2 space-y-1.5 border border-dashed border-amber-500/50">
                  <div class="flex items-center gap-1.5">
                    <input type="number" data-hid-val-input="${esc(hm.id)}" aria-label="${esc(hm.name)} initiative" value="${hm.init !== null && hm.init !== undefined ? esc(hm.init) : ''}" placeholder="—" class="w-10 h-7 rounded bg-[#0f1218] border border-amber-500/40 text-center text-xs font-extrabold text-amber-300 ui-num shrink-0" />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-1 flex-wrap">
                        <span class="text-[11px] font-extrabold text-white truncate">${esc(hm.name)}</span>
                        <span class="px-1 rounded text-[8px] font-bold uppercase bg-amber-500/20 text-amber-300">HIDDEN</span>
                      </div>
                      <div class="text-[9px] text-slate-400 ui-num">HP ${hm.hp}/${hm.maxHp} &bull; AC ${hm.ac}</div>
                    </div>
                    <button type="button" data-hid-roll-one="${esc(hm.id)}" class="hesavi-init-btn rounded bg-[#14171f] border border-amber-500/40 text-[10px] font-bold text-amber-300 shrink-0">d20</button>
                  </div>
                  <div class="flex flex-wrap items-center gap-1">
                    <button type="button" data-hid-reveal="${esc(hm.id)}" class="hesavi-init-btn rounded ddb-btn-primary text-[10px] font-bold">Reveal</button>
                    <button type="button" data-vtt-init-stat="${esc(hm.monsterName || hm.name)}" class="hesavi-init-btn rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-sky-300">Stat</button>
                    ${activeMap ? `<button type="button" data-hid-spawn="${esc(hm.id)}" class="hesavi-init-btn rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-emerald-300">+ Map</button>` : ''}
                    <button type="button" data-hid-hp="${esc(hm.id)}" data-delta="-5" class="hesavi-init-btn rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-5</button>
                    <button type="button" data-hid-hp="${esc(hm.id)}" data-delta="-1" class="hesavi-init-btn rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-1</button>
                    <button type="button" data-hid-hp="${esc(hm.id)}" data-delta="1" class="hesavi-init-btn rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+1</button>
                    <button type="button" data-hid-del="${esc(hm.id)}" class="hesavi-init-btn ml-auto rounded bg-[#1b1f27] border border-[#323949] text-[10px] font-bold text-rose-300" aria-label="Remove hidden combatant">&times;</button>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>
      </div>
    `;

    initPanelEl.querySelector('#vtt-init-close')?.addEventListener('click', () => { ui.initPanelOpen = false; renderChrome(); scheduleDraw(); });
    initPanelEl.querySelector('#vtt-init-start')?.addEventListener('click', () => { startCombat(sess.sharedDoc); renderChrome(); scheduleDraw(); });
    initPanelEl.querySelector('#vtt-init-end')?.addEventListener('click', () => { endCombat(sess.sharedDoc); renderChrome(); scheduleDraw(); });
    initPanelEl.querySelector('#vtt-init-prev')?.addEventListener('click', () => { advanceInitiativeTurn(sess.sharedDoc, -1); renderChrome(); scheduleDraw(); });
    initPanelEl.querySelector('#vtt-init-next')?.addEventListener('click', () => { advanceInitiativeTurn(sess.sharedDoc, 1); renderChrome(); scheduleDraw(); });
    initPanelEl.querySelector('#vtt-init-sort')?.addEventListener('click', () => { sortInitiativeByRoll(sess.sharedDoc); renderChrome(); });
    initPanelEl.querySelector('#vtt-init-roll-npcs')?.addEventListener('click', () => {
      const pubRolled = rollInitiativeEntries(sess.sharedDoc, { onlyUnrolled: true, onlyNpcs: true });
      pubRolled.forEach((r) => logRollToFeed(r.entry.name, `${r.entry.name} Initiative`, 'Monster Initiative', `1d20 (${r.roll})${r.mod ? ` ${r.mod >= 0 ? '+' : '-'} ${Math.abs(r.mod)}` : ''}`, r.total));
      const hidRolled = effDM ? rollHiddenMonstersInitiative(sess.dmOnlyDoc, { onlyUnrolled: true }) : [];
      toast(`Rolled initiative for ${pubRolled.length + hidRolled.length} NPC(s).`);
      renderChrome();
    });
    initPanelEl.querySelector('#vtt-init-clear')?.addEventListener('click', () => {
      ui.confirmClearInit = true;
      clearTimeout(clearInitTimer);
      clearInitTimer = setTimeout(() => { ui.confirmClearInit = false; if (!destroyed) renderChrome(); }, 4500);
      renderChrome();
    });
    initPanelEl.querySelector('#vtt-init-clear-cancel')?.addEventListener('click', () => {
      clearTimeout(clearInitTimer);
      ui.confirmClearInit = false;
      renderChrome();
    });
    initPanelEl.querySelector('#vtt-init-clear-confirm')?.addEventListener('click', () => {
      clearTimeout(clearInitTimer);
      ui.confirmClearInit = false;
      clearInitiative(sess.sharedDoc, sess.dmOnlyDoc);
      toast('Cleared combat encounter.');
      renderChrome();
      scheduleDraw();
    });
    initPanelEl.querySelector('#vtt-init-add-party')?.addEventListener('click', () => {
      roster.forEach((c) => {
        upsertInitiativeEntry(sess.sharedDoc, { id: `pc_${c.id}`, charId: c.id, name: c.name, hp: c.hp, maxHp: c.maxHp, ac: c.ac, type: 'pc' });
      });
      renderChrome();
    });
    initPanelEl.querySelector('#vtt-init-stage-hidden')?.addEventListener('change', (e) => { ui.initStageHidden = e.target.checked; });

    const monSearch = initPanelEl.querySelector('#vtt-init-mon-search');
    if (monSearch) {
      monSearch.addEventListener('input', () => {
        ui.initMonsterQuery = monSearch.value;
        const pos = monSearch.selectionStart;
        renderInitPanel(activeMap);
        const ref = initPanelEl.querySelector('#vtt-init-mon-search');
        if (ref) { ref.focus(); try { ref.setSelectionRange(pos, pos); } catch (_) {} }
      });
    }

    const addBestiaryMon = (monName, rollNow) => {
      const m = dbMons.find((x) => x && x.name === monName);
      if (!m) return;
      const hp = parseHpNumber(m.hp, 15);
      const ac = parseHpNumber(m.ac, 12);
      const mod = computeMonsterInitBonus(m);
      const existingNames = [
        ...initState.entries,
        ...hiddenMons
      ];
      const label = nextInitiativeMonsterLabel(existingNames, m.name);
      const rolled = rollNow ? (Math.floor(Math.random() * 20) + 1) : null;
      const initVal = rollNow ? (rolled + mod) : null;

      if (effDM && ui.initStageHidden) {
        upsertHiddenMonster(sess.dmOnlyDoc, { name: label, monsterName: m.name, cr: m.cr || '', hp, maxHp: hp, ac, init: initVal, initMod: mod, monsterKey: m.key || '' });
        toast(`Staged ${label} (hidden${initVal !== null ? `, Init ${initVal}` : ''}).`);
      } else {
        upsertInitiativeEntry(sess.sharedDoc, { name: label, monsterName: m.name, init: initVal, initMod: mod, hp, maxHp: hp, ac, type: 'npc' });
        if (rollNow) logRollToFeed(label, `${label} Initiative`, 'Monster Initiative', `1d20 (${rolled})${mod ? ` ${mod >= 0 ? '+' : '-'} ${Math.abs(mod)}` : ''}`, initVal);
        toast(`Added ${label}${initVal !== null ? ` (Init ${initVal})` : ' (staged)'}.`);
      }
      ui.initMonsterQuery = '';
      renderChrome();
    };

    initPanelEl.querySelectorAll('[data-vtt-init-stage]').forEach((btn) => btn.addEventListener('click', () => addBestiaryMon(btn.getAttribute('data-vtt-init-stage'), false)));
    initPanelEl.querySelectorAll('[data-vtt-init-rolladd]').forEach((btn) => btn.addEventListener('click', () => addBestiaryMon(btn.getAttribute('data-vtt-init-rolladd'), true)));
    initPanelEl.querySelectorAll('[data-vtt-init-stat]').forEach((btn) => btn.addEventListener('click', () => openMonsterStat(btn.getAttribute('data-vtt-init-stat'))));

    initPanelEl.querySelector('#vtt-init-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = initPanelEl.querySelector('#vtt-init-name')?.value || '';
      const valRaw = initPanelEl.querySelector('#vtt-init-val')?.value;
      const hpRaw = initPanelEl.querySelector('#vtt-init-hp')?.value;
      const initVal = valRaw !== '' && valRaw !== undefined ? Number(valRaw) : null;
      const hp = hpRaw !== '' && hpRaw !== undefined ? Math.max(0, Number(hpRaw) || 0) : null;
      if (effDM && ui.initStageHidden) {
        upsertHiddenMonster(sess.dmOnlyDoc, { name, init: initVal, hp: hp !== null ? hp : 10, maxHp: hp !== null ? Math.max(1, hp) : 10, ac: 12 });
      } else {
        upsertInitiativeEntry(sess.sharedDoc, { name, init: initVal, hp, maxHp: hp !== null ? Math.max(1, hp) : null, type: effDM ? 'npc' : 'pc' });
      }
      renderChrome();
    });

    initPanelEl.querySelectorAll('[data-init-val-input]').forEach((inp) => {
      inp.addEventListener('change', () => {
        setInitiativeValue(sess.sharedDoc, inp.getAttribute('data-init-val-input'), inp.value);
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-init-roll-one]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rolled = rollInitiativeEntries(sess.sharedDoc, { ids: [btn.getAttribute('data-init-roll-one')], onlyUnrolled: false });
        if (rolled[0]) {
          const r = rolled[0];
          logRollToFeed(r.entry.name, `${r.entry.name} Initiative`, r.entry.type === 'npc' ? 'Monster Initiative' : 'Initiative', `1d20 (${r.roll})${r.mod ? ` ${r.mod >= 0 ? '+' : '-'} ${Math.abs(r.mod)}` : ''}`, r.total);
        }
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-init-move]').forEach((btn) => {
      btn.addEventListener('click', () => {
        moveInitiativeEntry(sess.sharedDoc, btn.getAttribute('data-init-move'), Number(btn.getAttribute('data-dir')));
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-init-hp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const initId = btn.getAttribute('data-init-hp');
        const entry = initState.entries.find((x) => x.id === initId);
        adjustCombatantHp(sess, app, {
          charId: (entry && entry.charId) || '',
          initId,
          delta: Number(btn.getAttribute('data-delta'))
        });
        renderChrome();
        scheduleDraw();
      });
    });
    initPanelEl.querySelectorAll('[data-init-hide]').forEach((btn) => {
      btn.addEventListener('click', () => {
        hidePublicInitiativeEntry(sess.dmOnlyDoc, sess.sharedDoc, btn.getAttribute('data-init-hide'));
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-init-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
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
        removeInitiativeEntry(sess.sharedDoc, btn.getAttribute('data-init-del'));
        renderChrome();
        scheduleDraw();
      });
    });
    initPanelEl.querySelectorAll('[data-init-spawn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const en = initState.entries.find((x) => x.id === btn.getAttribute('data-init-spawn'));
        if (!en) return;
        const rCard = en.charId ? roster.find((c) => c.id === en.charId) : null;
        spawnTokenAtCenter({
          name: en.name, type: en.type, color: en.type === 'npc' ? '#f43f5e' : '#38bdf8',
          charId: en.charId || '', initId: en.id, monsterName: en.monsterName || '',
          avatarDataUrl: rCard ? rCard.avatarDataUrl : '', hp: en.hp, maxHp: en.maxHp
        }, false);
      });
    });

    // Hidden monster row handlers
    initPanelEl.querySelectorAll('[data-hid-val-input]').forEach((inp) => {
      inp.addEventListener('change', () => {
        setHiddenMonsterInit(sess.dmOnlyDoc, inp.getAttribute('data-hid-val-input'), inp.value);
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-hid-roll-one]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const r = rollHiddenMonstersInitiative(sess.dmOnlyDoc, { ids: [btn.getAttribute('data-hid-roll-one')], onlyUnrolled: false });
        if (r[0]) toast(`${r[0].entry.name} rolled Init ${r[0].total} (hidden).`);
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-hid-reveal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pub = revealHiddenMonster(sess.dmOnlyDoc, sess.sharedDoc, btn.getAttribute('data-hid-reveal'));
        if (pub) toast(`Revealed ${pub.name} to party initiative!`);
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-hid-spawn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hm = hiddenMons.find((x) => x.id === btn.getAttribute('data-hid-spawn'));
        if (!hm) return;
        spawnTokenAtCenter({ name: hm.name, type: 'npc', color: '#f43f5e', monsterName: hm.monsterName || hm.name, hp: hm.hp, maxHp: hm.maxHp }, true);
      });
    });
    initPanelEl.querySelectorAll('[data-hid-hp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        updateHiddenMonsterHp(sess.dmOnlyDoc, btn.getAttribute('data-hid-hp'), Number(btn.getAttribute('data-delta')));
        renderChrome();
      });
    });
    initPanelEl.querySelectorAll('[data-hid-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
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
        removeHiddenMonster(sess.dmOnlyDoc, btn.getAttribute('data-hid-del'));
        renderChrome();
      });
    });
  }

  function renderDrawer(maps, activeMap) {
    if (!ui.drawer) { drawerEl.innerHTML = ''; return; }
    const effDM = effectiveDM();

    if (ui.drawer === 'assets') {
      const sum = ui.storageSummary;
      const pct = sum && sum.quotaBytes ? Math.max(1, Math.min(100, Math.round(sum.percent))) : 0;
      const missingActiveBlob = Boolean(activeMap && activeMap.blobHash && !(imgCache.get(activeMap.blobHash)?.img));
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
              <span>${sum && sum.quotaMB ? `Browser quota: ${esc(sum.usageMB)} MB / ${esc(sum.quotaMB)} MB (${sum.percent}%)` : 'All map images are compressed locally to WebP in IndexedDB.'}</span>
              ${sum && sum.vttCount > 0 ? `<button type="button" id="vtt-clear-unused-blobs" class="text-rose-300 hover:text-rose-200 font-bold">Clear Unused Blobs</button>` : ''}
            </div>
          </div>
          ${effDM ? `
            <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[#2a303c]">
              <label class="cursor-pointer px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-extrabold ${ui.uploading ? 'opacity-60 pointer-events-none' : ''}">
                <span>${ui.uploading ? 'Compressing...' : '+ Upload Map'}</span>
                <input id="vtt-upload-input" type="file" accept="image/*" class="sr-only" />
              </label>
              <button type="button" id="vtt-blank-grid" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-amber-300">+ Blank Grid</button>
              <span class="text-[10px] text-slate-400">Resizes up to 2048px WebP and syncs P2P automatically.</span>
            </div>
          ` : (missingActiveBlob ? `
            <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-[#0f1218] border border-amber-500/40">
              <span class="text-amber-300 font-semibold">Active map image not cached locally yet.</span>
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
        </div>
      `;

      drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
      drawerEl.querySelector('#vtt-storage-refresh')?.addEventListener('click', refreshStorage);
      drawerEl.querySelector('#vtt-req-map')?.addEventListener('click', () => { if (activeMap) ensureMapBlob(activeMap, true); toast('Requested map from DM...'); });
      drawerEl.querySelector('#vtt-clear-unused-blobs')?.addEventListener('click', async () => {
        const keep = new Set(getBattlemaps(sess.sharedDoc).map((m) => m.blobHash).filter(Boolean));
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
          const res = await compressBattlemapImage(file);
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
          toast(`Uploaded ${cleanName} (${formatBytes(res.size)} WebP)`);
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
            const c = imgCache.get(deletedMap.blobHash);
            if (c && c.url) URL.revokeObjectURL(c.url);
            imgCache.delete(deletedMap.blobHash);
          }
          ui.selectedTokenId = null;
          fitCameraToMap(getActiveMap());
          refreshStorage();
        });
      });
      return;
    }

    if (ui.drawer === 'tokens' && effDM) {
      const roster = getPartyRoster(sess.sharedDoc);
      const initEntries = getInitiativeState(sess.sharedDoc).entries;
      drawerEl.innerHTML = `
        <div class="ddb-card-alt p-3 space-y-2.5 text-xs">
          <div class="flex items-center justify-between gap-2">
            <strong class="text-white uppercase tracking-wider text-[11px]">Add Tokens</strong>
            <div class="flex items-center gap-2">
              <label class="inline-flex items-center gap-1 text-[11px] font-bold text-amber-300 cursor-pointer"><input id="vtt-spawn-hidden" type="checkbox" ${ui.spawnHidden ? 'checked' : ''} class="accent-[#c53131]" /> Spawn Hidden</label>
              <button type="button" id="vtt-drawer-close" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300">Close</button>
            </div>
          </div>
          ${!activeMap ? `<div class="text-[11px] text-amber-300">Create or upload a map first in Assets.</div>` : `
            ${roster.length > 0 ? `<div class="flex flex-wrap items-center gap-1.5"><span class="text-[10px] font-bold uppercase text-slate-400">Party:</span>${roster.map((c) => `<button type="button" data-spawn-roster="${esc(c.id)}" class="px-2 py-1 rounded-lg bg-[#14171f] border border-sky-500/40 text-[11px] font-bold text-sky-200">+ ${esc(c.name)}</button>`).join('')}</div>` : ''}
            ${initEntries.length > 0 ? `<div class="flex flex-wrap items-center gap-1.5"><span class="text-[10px] font-bold uppercase text-slate-400">Initiative:</span>${initEntries.map((en) => `<button type="button" data-spawn-init="${esc(en.id)}" class="px-2 py-1 rounded-lg bg-[#14171f] border ${en.type === 'npc' ? 'border-rose-500/40 text-rose-200' : 'border-sky-500/40 text-sky-200'} text-[11px] font-bold">+ ${esc(en.name)}</button>`).join('')}</div>` : ''}
            <form id="vtt-custom-token-form" class="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[#2a303c]">
              <input id="vtt-tok-name" type="text" value="${esc(ui.spawnName)}" placeholder="Token name (e.g. Bandit)" class="flex-1 min-w-[130px] h-8 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] text-xs text-white" required />
              <select id="vtt-tok-type" class="h-8 px-2 rounded-lg bg-[#0f1218] border border-[#323949] text-xs text-white">
                <option value="npc" ${ui.spawnType === 'npc' ? 'selected' : ''}>NPC</option>
                <option value="pc" ${ui.spawnType === 'pc' ? 'selected' : ''}>PC</option>
                <option value="prop" ${ui.spawnType === 'prop' ? 'selected' : ''}>Prop</option>
              </select>
              <select id="vtt-tok-size" class="h-8 px-2 rounded-lg bg-[#0f1218] border border-[#323949] text-xs text-white">
                ${[1, 2, 3, 4].map((s) => `<option value="${s}" ${ui.spawnSize === s ? 'selected' : ''}>${s}&times;${s}</option>`).join('')}
              </select>
              <div class="flex items-center gap-1">${TOKEN_COLORS.map((col) => `<button type="button" data-spawn-color="${col}" class="w-5 h-5 rounded-full border ${ui.spawnColor === col ? 'border-white scale-110' : 'border-black/40'}" style="background:${col}" aria-label="Color ${col}"></button>`).join('')}</div>
              <button type="submit" class="h-8 px-3 rounded-lg ddb-btn-primary text-xs font-extrabold">+ Place</button>
            </form>
          `}
        </div>
      `;
      drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
      drawerEl.querySelector('#vtt-spawn-hidden')?.addEventListener('change', (e) => { ui.spawnHidden = e.target.checked; });
      drawerEl.querySelectorAll('[data-spawn-roster]').forEach((btn) => btn.addEventListener('click', () => {
        const card = roster.find((c) => c.id === btn.getAttribute('data-spawn-roster'));
        if (card) spawnTokenAtCenter({ name: card.name, size: 1, color: '#38bdf8', type: 'pc', charId: card.id, avatarDataUrl: card.avatarDataUrl, hp: card.hp, maxHp: card.maxHp }, ui.spawnHidden);
      }));
      drawerEl.querySelectorAll('[data-spawn-init]').forEach((btn) => btn.addEventListener('click', () => {
        const en = initEntries.find((x) => x.id === btn.getAttribute('data-spawn-init'));
        if (en) spawnTokenAtCenter({ name: en.name, size: 1, color: en.type === 'npc' ? '#f43f5e' : '#38bdf8', type: en.type, charId: en.charId || '', initId: en.id, monsterName: en.monsterName || '', hp: en.hp, maxHp: en.maxHp }, ui.spawnHidden);
      }));
      drawerEl.querySelector('#vtt-tok-name')?.addEventListener('input', (e) => { ui.spawnName = e.target.value; });
      drawerEl.querySelector('#vtt-tok-type')?.addEventListener('change', (e) => { ui.spawnType = e.target.value; });
      drawerEl.querySelector('#vtt-tok-size')?.addEventListener('change', (e) => { ui.spawnSize = Number(e.target.value) || 1; });
      drawerEl.querySelectorAll('[data-spawn-color]').forEach((btn) => btn.addEventListener('click', () => { ui.spawnColor = btn.getAttribute('data-spawn-color'); renderChrome(); }));
      drawerEl.querySelector('#vtt-custom-token-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!ui.spawnName.trim()) return;
        const name = ui.spawnName.trim();
        ui.spawnName = '';
        spawnTokenAtCenter({ name, size: ui.spawnSize, color: ui.spawnColor, type: ui.spawnType }, ui.spawnHidden);
      });
      return;
    }

    if (ui.drawer === 'grid') {
      if (!activeMap) { drawerEl.innerHTML = `<div class="ddb-card-alt p-3 text-xs text-slate-400">Load or create a map first.</div>`; return; }
      drawerEl.innerHTML = `
        <div class="ddb-card-alt p-3 space-y-2.5 text-xs">
          <div class="flex items-center justify-between gap-2">
            <strong class="text-white uppercase tracking-wider text-[11px]">Grid &amp; Fog Settings</strong>
            <button type="button" id="vtt-drawer-close" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-300">Close</button>
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <label class="inline-flex items-center gap-1.5 font-bold text-slate-200 cursor-pointer"><input id="vtt-local-grid" type="checkbox" ${ui.showLocalGrid ? 'checked' : ''} class="accent-[#c53131]" /> Show Grid</label>
            ${effDM ? `
              <label class="inline-flex items-center gap-1.5 font-bold text-amber-300 cursor-pointer"><input id="vtt-fog-toggle" type="checkbox" ${activeMap.fogEnabled ? 'checked' : ''} class="accent-[#c53131]" /> Fog of War</label>
              ${activeMap.fogEnabled ? `
                <button type="button" id="vtt-fog-reveal-all" class="px-2.5 py-1 rounded bg-emerald-950 border border-emerald-500/40 text-[11px] font-bold text-emerald-200">Reveal All</button>
                <button type="button" id="vtt-fog-cover-all" class="px-2.5 py-1 rounded bg-rose-950 border border-rose-500/40 text-[11px] font-bold text-rose-200">Cover All</button>
              ` : ''}
            ` : ''}
          </div>
          ${effDM ? `
            <div class="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2 border-t border-[#2a303c]">
              <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Cell px (${activeMap.gridSize})</span><input id="vtt-g-size" type="range" min="24" max="200" value="${activeMap.gridSize}" class="w-full accent-[#c53131]" /></label>
              <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Offset X (${activeMap.gridOffsetX})</span><input id="vtt-g-ox" type="range" min="-200" max="200" value="${activeMap.gridOffsetX}" class="w-full accent-[#c53131]" /></label>
              <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Offset Y (${activeMap.gridOffsetY})</span><input id="vtt-g-oy" type="range" min="-200" max="200" value="${activeMap.gridOffsetY}" class="w-full accent-[#c53131]" /></label>
              <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Opacity (${Math.round((activeMap.gridOpacity || 0.28) * 100)}%)</span><input id="vtt-g-op" type="range" min="5" max="85" value="${Math.round((activeMap.gridOpacity || 0.28) * 100)}" class="w-full accent-[#c53131]" /></label>
              <label class="space-y-0.5"><span class="text-[10px] text-slate-400">Feet / Sq</span><select id="vtt-g-fps" class="w-full h-7 px-2 rounded bg-[#0f1218] border border-[#323949] text-xs text-white"><option value="5" ${activeMap.feetPerSquare === 5 ? 'selected' : ''}>5 ft</option><option value="10" ${activeMap.feetPerSquare === 10 ? 'selected' : ''}>10 ft</option></select></label>
            </div>
          ` : ''}
        </div>
      `;
      drawerEl.querySelector('#vtt-drawer-close')?.addEventListener('click', () => { ui.drawer = null; renderChrome(); });
      drawerEl.querySelector('#vtt-local-grid')?.addEventListener('change', (e) => { ui.showLocalGrid = e.target.checked; scheduleDraw(); });
      if (effDM) {
        const patchMap = (patch) => { upsertBattlemap(sess.sharedDoc, Object.assign({ id: activeMap.id }, patch)); scheduleDraw(); };
        drawerEl.querySelector('#vtt-fog-toggle')?.addEventListener('change', (e) => { patchMap({ fogEnabled: e.target.checked }); renderChrome(); });
        drawerEl.querySelector('#vtt-fog-reveal-all')?.addEventListener('click', () => { const { cols, rows } = getMapGridDimensions(activeMap); setAllFog(sess.sharedDoc, activeMap.id, cols, rows, true); scheduleDraw(); });
        drawerEl.querySelector('#vtt-fog-cover-all')?.addEventListener('click', () => { const { cols, rows } = getMapGridDimensions(activeMap); setAllFog(sess.sharedDoc, activeMap.id, cols, rows, false); scheduleDraw(); });
        drawerEl.querySelector('#vtt-g-size')?.addEventListener('input', (e) => patchMap({ gridSize: Number(e.target.value) }));
        drawerEl.querySelector('#vtt-g-ox')?.addEventListener('input', (e) => patchMap({ gridOffsetX: Number(e.target.value) }));
        drawerEl.querySelector('#vtt-g-oy')?.addEventListener('input', (e) => patchMap({ gridOffsetY: Number(e.target.value) }));
        drawerEl.querySelector('#vtt-g-op')?.addEventListener('input', (e) => patchMap({ gridOpacity: Number(e.target.value) / 100 }));
        drawerEl.querySelector('#vtt-g-fps')?.addEventListener('change', (e) => patchMap({ feetPerSquare: Number(e.target.value) }));
      }
    }
  }

  function renderTokenActionBar(activeMap) {
    if (!activeMap || !ui.selectedTokenId) { tokenBarEl.innerHTML = ''; return; }
    const effDM = effectiveDM();
    const tok = getHydratedTokens(activeMap).find((t) => t.id === ui.selectedTokenId);
    if (!tok) { ui.selectedTokenId = null; tokenBarEl.innerHTML = ''; return; }
    const localCharIds = new Set(((app && app.state && app.state.characters) || []).map((c) => c && c.id).filter(Boolean));
    const canOpenSheet = Boolean(tok.charId && localCharIds.has(tok.charId));
    const canOpenMonster = Boolean(tok.monsterName);

    tokenBarEl.innerHTML = `
      <div class="ddb-card-alt px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex items-center gap-2 min-w-0 flex-wrap">
          <span class="rounded-full shrink-0" style="width:0.75rem;height:0.75rem;background:${esc(tok.color)}"></span>
          <strong class="text-white truncate">${esc(tok.name)}</strong>
          ${tok.isHidden ? `<span class="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-[9px] font-bold text-amber-300 uppercase">Hidden</span>` : ''}
          ${tok.hp !== null ? `<span class="ui-num text-[11px] font-bold text-emerald-300">HP ${tok.hp}${tok.maxHp ? `/${tok.maxHp}` : ''}</span>` : ''}
          ${tok.ac !== null ? `<span class="ui-num text-[11px] font-bold text-amber-300">AC ${tok.ac}</span>` : ''}
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          ${canOpenSheet ? `<button type="button" id="vtt-tok-open-sheet" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-amber-300">Open Sheet</button>` : ''}
          ${canOpenMonster ? `<button type="button" id="vtt-tok-open-mon" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-sky-300">Statblock</button>` : ''}
          <button type="button" id="vtt-tok-size" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-slate-200">${tok.size}&times;${tok.size}</button>
          ${effDM ? `
            ${tok.hp !== null ? `
              <button type="button" data-vtt-tok-hp="-5" class="px-1.5 py-1 rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-5</button>
              <button type="button" data-vtt-tok-hp="-1" class="px-1.5 py-1 rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-1</button>
              <button type="button" data-vtt-tok-hp="1" class="px-1.5 py-1 rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+1</button>
              <button type="button" data-vtt-tok-hp="5" class="px-1.5 py-1 rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+5</button>
            ` : ''}
            <button type="button" id="vtt-tok-vis" class="px-2 py-1 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-amber-300">${tok.isHidden ? 'Reveal' : 'Hide'}</button>
            <button type="button" id="vtt-tok-del" class="px-2 py-1 rounded bg-rose-950/70 border border-rose-500/40 text-[10px] font-bold text-rose-200">Delete</button>
          ` : ''}
        </div>
      </div>
    `;

    tokenBarEl.querySelector('#vtt-tok-open-sheet')?.addEventListener('click', () => { if (app && app.openCampaignCharacterDrawer) app.openCampaignCharacterDrawer(tok.charId); });
    tokenBarEl.querySelector('#vtt-tok-open-mon')?.addEventListener('click', () => openMonsterStat(tok.monsterName));
    tokenBarEl.querySelector('#vtt-tok-size')?.addEventListener('click', () => {
      upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, size: (tok.size % 4) + 1 }, { hidden: Boolean(tok.isHidden) });
      scheduleDraw(); renderChrome();
    });
    if (effDM) {
      tokenBarEl.querySelectorAll('[data-vtt-tok-hp]').forEach((btn) => btn.addEventListener('click', () => {
        const delta = Number(btn.getAttribute('data-vtt-tok-hp')) || 0;
        const handled = adjustCombatantHp(sess, app, {
          charId: tok.charId || '',
          initId: tok.initId || '',
          delta
        });
        if (!handled) {
          upsertBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, { id: tok.id, hp: Math.max(0, Math.min(tok.maxHp || 9999, Number(tok.hp || 0) + delta)) }, { hidden: Boolean(tok.isHidden) });
        }
        renderChrome(); scheduleDraw();
      }));
      tokenBarEl.querySelector('#vtt-tok-vis')?.addEventListener('click', () => {
        if (tok.isHidden) revealBattlemapToken(sess.dmOnlyDoc, sess.sharedDoc, tok.id);
        else hideBattlemapToken(sess.dmOnlyDoc, sess.sharedDoc, tok.id);
        renderChrome(); scheduleDraw();
      });
      tokenBarEl.querySelector('#vtt-tok-del')?.addEventListener('click', (ev) => {
        const btn = ev.currentTarget;
        if (btn && btn.dataset.confirmArmed !== '1') {
          const orig = btn.innerHTML;
          btn.dataset.confirmArmed = '1';
          btn.textContent = 'Confirm?';
          setTimeout(() => {
            if (btn.dataset.confirmArmed === '1') {
              delete btn.dataset.confirmArmed;
              btn.innerHTML = orig;
            }
          }, 3500);
          return;
        }
        deleteBattlemapToken(sess.sharedDoc, sess.dmOnlyDoc, tok.id);
        ui.selectedTokenId = null;
        renderChrome(); scheduleDraw();
      });
    }
  }

  function renderChrome({ preserveFocus = false } = {}) {
    if (destroyed) return;
    const maps = getBattlemaps(sess.sharedDoc);
    const activeMap = getActiveMap();
    if (activeMap) ensureMapBlob(activeMap);
    renderToolbar(maps, activeMap);
    renderInitFab();
    const activeEl = document.activeElement;
    const drawerFocused = preserveFocus && activeEl && drawerEl && drawerEl.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT');
    const initFocused = preserveFocus && activeEl && initPanelEl && initPanelEl.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
    if (!drawerFocused) renderDrawer(maps, activeMap);
    if (!initFocused) renderInitPanel(activeMap);
    renderTokenActionBar(activeMap);
    updateTopBadge(activeMap);
  }

  const stopCanvasEvent = (ev) => { ev.stopPropagation(); };
  initFabEl?.addEventListener('pointerdown', stopCanvasEvent);
  initFabEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
  initFabEl?.addEventListener('click', () => {
    ui.initPanelOpen = !ui.initPanelOpen;
    renderChrome();
    scheduleDraw();
  });
  initPanelEl?.addEventListener('pointerdown', stopCanvasEvent);
  initPanelEl?.addEventListener('wheel', stopCanvasEvent, { passive: true });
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
    if (!msg || msg.kind !== 'vtt-ping') return;
    const activeMap = getActiveMap();
    if (!activeMap || msg.mapId !== activeMap.id) return;
    triggerPing(Number(msg.x) || 0, Number(msg.y) || 0, { broadcast: false, color: msg.color, actor: msg.actor });
  });

  const unsubBlobs = subscribeBlobs((info) => {
    if (!info || !info.hash) return;
    const activeMap = getActiveMap();
    if (activeMap && activeMap.blobHash === info.hash) ensureMapBlob(activeMap, true);
    refreshStorage();
  });

  renderChrome();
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
        if (m && m.blobHash && !(imgCache.get(m.blobHash)?.img)) ensureMapBlob(m, true);
      }
      lastPeerCount = curPeers;
      renderChrome({ preserveFocus: true });
      scheduleDraw();
    },
    destroy() {
      destroyed = true;
      clearTimeout(clearInitTimer);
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
        if (entry && entry.url) URL.revokeObjectURL(entry.url);
      }
      imgCache.clear();
      avatarImgCache.clear();
    }
  };
}
