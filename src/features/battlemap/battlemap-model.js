// Pure ESM data model for Phase 4 Live Battlemap / VTT (zero DOM dependencies).
// Shared maps, visible tokens, and Fog of War live in sharedDoc.
// DM-hidden tokens live exclusively in dmOnlyDoc (never transmitted to players).

export const MAX_TOKEN_AVATAR_BYTES = 45000;
const MAX_FOG_CELLS = 10000;

function makeId(prefix = 'bm') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function clamp(num, min, max, fallback) {
  const n = Number(num);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function estimateStringBytes(str) {
  if (!str) return 0;
  return new TextEncoder().encode(String(str)).byteLength;
}

function defaultLabel(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return String(name || '?').trim().slice(0, 2).toUpperCase() || '?';
}

function normalizeMap(raw = {}) {
  const width = clamp(raw.width, 200, 8192, 1400);
  const height = clamp(raw.height, 200, 8192, 1050);
  return {
    id: String(raw.id || makeId('map')),
    name: String(raw.name || 'Untitled Map').trim().slice(0, 80) || 'Untitled Map',
    blobHash: String(raw.blobHash || '').trim().toLowerCase(),
    mime: String(raw.mime || '').trim(),
    blobSize: Math.max(0, Number(raw.blobSize) || 0),
    width: Math.round(width),
    height: Math.round(height),
    gridEnabled: raw.gridEnabled !== undefined ? Boolean(raw.gridEnabled) : true,
    gridSize: Math.round(clamp(raw.gridSize, 16, 300, 70)),
    gridOffsetX: Math.round(clamp(raw.gridOffsetX, -500, 500, 0)),
    gridOffsetY: Math.round(clamp(raw.gridOffsetY, -500, 500, 0)),
    gridColor: /^#[0-9a-fA-F]{3,8}$/.test(String(raw.gridColor || '')) ? String(raw.gridColor) : '#ffffff',
    gridOpacity: Number(clamp(raw.gridOpacity, 0.05, 0.9, 0.28).toFixed(2)),
    feetPerSquare: clamp(raw.feetPerSquare, 1, 100, 5),
    fogEnabled: Boolean(raw.fogEnabled),
    fogColor: /^#[0-9a-fA-F]{3,8}$/.test(String(raw.fogColor || '')) ? String(raw.fogColor) : '#06080c',
    fogOpacity: Number(clamp(raw.fogOpacity, 0.25, 1, 0.96).toFixed(2)),
    createdAt: Number(raw.createdAt || Date.now()),
    updatedAt: Number(raw.updatedAt || Date.now())
  };
}

function normalizeAura(raw = {}) {
  const shape = raw && raw.shape === 'square' ? 'square' : 'circle';
  const color = /^#[0-9a-fA-F]{3,8}$/.test(String((raw && raw.color) || '')) ? String(raw.color) : '#eab308';
  const opacityNum = Number(raw && raw.opacity);
  const opacity = Number.isFinite(opacityNum) ? Math.max(0.08, Math.min(0.65, Number(opacityNum.toFixed(2)))) : 0.2;
  return {
    id: String((raw && raw.id) || makeId('aura')),
    radiusFeet: Math.round(clamp(raw && raw.radiusFeet, 5, 120, 10)),
    shape,
    color,
    opacity
  };
}

function normalizeToken(raw = {}) {
  const rawAvatar = typeof raw.avatarDataUrl === 'string' ? raw.avatarDataUrl.trim() : '';
  const avatarDataUrl = rawAvatar && estimateStringBytes(rawAvatar) <= MAX_TOKEN_AVATAR_BYTES ? rawAvatar : '';
  const type = raw.type === 'npc' ? 'npc' : (raw.type === 'prop' ? 'prop' : 'pc');
  const sizeVal = Number(raw.size);
  const size = [1, 2, 3, 4].includes(sizeVal) ? sizeVal : 1;
  const fallbackColor = type === 'npc' ? '#f43f5e' : (type === 'prop' ? '#f59e0b' : '#38bdf8');
  return {
    id: String(raw.id || makeId('tok')),
    mapId: String(raw.mapId || ''),
    name: String(raw.name || 'Token').trim().slice(0, 60) || 'Token',
    label: String(raw.label || defaultLabel(raw.name)).trim().slice(0, 3) || '?',
    x: Number(Number(raw.x || 0).toFixed(2)),
    y: Number(Number(raw.y || 0).toFixed(2)),
    size,
    color: /^#[0-9a-fA-F]{3,8}$/.test(String(raw.color || '')) ? String(raw.color) : fallbackColor,
    type,
    charId: raw.charId ? String(raw.charId) : '',
    initId: raw.initId ? String(raw.initId) : '',
    controllerCharId: raw.controllerCharId ? String(raw.controllerCharId) : '',
    monsterName: raw.monsterName ? String(raw.monsterName).trim().slice(0, 80) : '',
    avatarDataUrl,
    imageHash: /^[a-f0-9]{64}$/.test(String(raw.imageHash || '')) ? String(raw.imageHash) : '',
    hp: raw.hp !== undefined && raw.hp !== null && raw.hp !== '' ? Math.max(0, Number(raw.hp) || 0) : null,
    maxHp: raw.maxHp !== undefined && raw.maxHp !== null && raw.maxHp !== '' ? Math.max(1, Number(raw.maxHp) || 1) : null,
    conditions: Array.isArray(raw.conditions)
      ? Array.from(new Set(raw.conditions.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 40)))).slice(0, 12)
      : [],
    auras: Array.isArray(raw.auras)
      ? raw.auras.filter((a) => a && typeof a === 'object').map((a) => normalizeAura(a)).slice(0, 6)
      : [],
    updatedAt: Number(raw.updatedAt || Date.now())
  };
}

// ============================================================================
// Battlemap Maps (sharedDoc)
// ============================================================================

export function getActiveBattlemapId(sharedDoc) {
  return String(sharedDoc.getMap('battlemapMeta').get('activeMapId') || '');
}

export function setActiveBattlemapId(sharedDoc, mapId) {
  sharedDoc.getMap('battlemapMeta').set('activeMapId', String(mapId || ''));
}

export function getBattlemaps(sharedDoc) {
  const list = [];
  sharedDoc.getMap('battlemaps').forEach((m) => {
    if (m && m.id) list.push(m);
  });
  return list.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

export function getBattlemapById(sharedDoc, mapId) {
  if (!mapId) return null;
  return sharedDoc.getMap('battlemaps').get(String(mapId)) || null;
}

export function upsertBattlemap(sharedDoc, raw) {
  const maps = sharedDoc.getMap('battlemaps');
  const existing = raw && raw.id ? maps.get(String(raw.id)) : null;
  const merged = normalizeMap(Object.assign({}, existing || {}, raw || {}, {
    createdAt: existing ? existing.createdAt : (raw && raw.createdAt),
    updatedAt: Date.now()
  }));
  sharedDoc.transact(() => {
    maps.set(merged.id, merged);
    const meta = sharedDoc.getMap('battlemapMeta');
    if (!meta.get('activeMapId')) meta.set('activeMapId', merged.id);
  });
  return merged;
}

export function deleteBattlemap(sharedDoc, dmOnlyDoc, mapId) {
  const id = String(mapId || '');
  const maps = sharedDoc.getMap('battlemaps');
  const deletedMap = maps.get(id) || null;
  if (!deletedMap) return { deletedMap: null, stillReferencedHash: false };

  sharedDoc.transact(() => {
    maps.delete(id);
    sharedDoc.getMap('battlemapFog').delete(id);
    const sharedTokens = sharedDoc.getMap('battlemapTokens');
    const toRemove = [];
    sharedTokens.forEach((tok, key) => {
      if (tok && tok.mapId === id) toRemove.push(key);
    });
    toRemove.forEach((k) => sharedTokens.delete(k));

    const drawings = sharedDoc.getMap('battlemapDrawings');
    const drawRemove = [];
    drawings.forEach((d, key) => {
      if (d && d.mapId === id) drawRemove.push(key);
    });
    drawRemove.forEach((k) => drawings.delete(k));

    const meta = sharedDoc.getMap('battlemapMeta');
    if (String(meta.get('activeMapId') || '') === id) {
      const remaining = getBattlemaps(sharedDoc);
      meta.set('activeMapId', remaining[0] ? remaining[0].id : '');
    }
  });

  if (dmOnlyDoc) {
    const hiddenMap = dmOnlyDoc.getMap('dmHiddenTokens');
    const toRemove = [];
    hiddenMap.forEach((tok, key) => {
      if (tok && tok.mapId === id) toRemove.push(key);
    });
    if (toRemove.length > 0) {
      dmOnlyDoc.transact(() => {
        toRemove.forEach((k) => hiddenMap.delete(k));
      });
    }
  }

  let stillReferencedHash = false;
  if (deletedMap.blobHash) {
    maps.forEach((m) => {
      if (m && m.blobHash === deletedMap.blobHash) stillReferencedHash = true;
    });
  }
  return { deletedMap, stillReferencedHash };
}

// ============================================================================
// Battlemap Tokens (Dual-Doc DM-Only Hidden Tokens)
// ============================================================================

export function upsertBattlemapToken(sharedDoc, dmOnlyDoc, raw, { hidden = false } = {}) {
  const useHidden = Boolean(hidden && dmOnlyDoc);
  const targetMap = useHidden ? dmOnlyDoc.getMap('dmHiddenTokens') : sharedDoc.getMap('battlemapTokens');
  const existing = raw && raw.id ? targetMap.get(String(raw.id)) : null;
  const tok = normalizeToken(Object.assign({}, existing || {}, raw || {}, { updatedAt: Date.now() }));
  targetMap.set(tok.id, tok);
  return useHidden ? Object.assign({}, tok, { isHidden: true }) : tok;
}

export function moveBattlemapToken(sharedDoc, dmOnlyDoc, tokenId, x, y) {
  const id = String(tokenId || '');
  const nextX = Number(Number(x || 0).toFixed(2));
  const nextY = Number(Number(y || 0).toFixed(2));
  if (dmOnlyDoc) {
    const hiddenMap = dmOnlyDoc.getMap('dmHiddenTokens');
    const hid = hiddenMap.get(id);
    if (hid) {
      const updated = Object.assign({}, hid, { x: nextX, y: nextY, updatedAt: Date.now() });
      hiddenMap.set(id, updated);
      return Object.assign({}, updated, { isHidden: true });
    }
  }
  const sharedMap = sharedDoc.getMap('battlemapTokens');
  const cur = sharedMap.get(id);
  if (!cur) return null;
  const updated = Object.assign({}, cur, { x: nextX, y: nextY, updatedAt: Date.now() });
  sharedMap.set(id, updated);
  return updated;
}

export function hideBattlemapToken(dmOnlyDoc, sharedDoc, tokenId) {
  if (!dmOnlyDoc || !sharedDoc) return null;
  const id = String(tokenId || '');
  const sharedMap = sharedDoc.getMap('battlemapTokens');
  const cur = sharedMap.get(id);
  if (!cur) return null;
  const tok = normalizeToken(Object.assign({}, cur, { updatedAt: Date.now() }));
  dmOnlyDoc.getMap('dmHiddenTokens').set(id, tok);
  sharedMap.delete(id);
  return Object.assign({}, tok, { isHidden: true });
}

export function revealBattlemapToken(dmOnlyDoc, sharedDoc, tokenId) {
  if (!dmOnlyDoc || !sharedDoc) return null;
  const id = String(tokenId || '');
  const hiddenMap = dmOnlyDoc.getMap('dmHiddenTokens');
  const cur = hiddenMap.get(id);
  if (!cur) return null;
  const tok = normalizeToken(Object.assign({}, cur, { updatedAt: Date.now() }));
  sharedDoc.getMap('battlemapTokens').set(id, tok);
  hiddenMap.delete(id);
  return tok;
}

export function deleteBattlemapToken(sharedDoc, dmOnlyDoc, tokenId) {
  const id = String(tokenId || '');
  sharedDoc.getMap('battlemapTokens').delete(id);
  if (dmOnlyDoc) dmOnlyDoc.getMap('dmHiddenTokens').delete(id);
}

export function deleteBattlemapTokensByInitId(sharedDoc, dmOnlyDoc, initId, { charId = '' } = {}) {
  const rawInit = initId ? String(initId) : '';
  const stripped = rawInit.replace(/^npc_/, '');
  const matchIds = new Set();
  if (rawInit) {
    matchIds.add(rawInit);
    matchIds.add(stripped);
    matchIds.add(`npc_${stripped}`);
  }
  const targetCharId = charId ? String(charId) : '';
  if (matchIds.size === 0 && !targetCharId) return [];

  const matches = (tok) => Boolean(
    tok && (
      (tok.initId && matchIds.has(String(tok.initId)))
      || (targetCharId && tok.charId && String(tok.charId) === targetCharId)
    )
  );

  const removed = [];
  const purge = (doc, key) => {
    if (!doc) return;
    const map = doc.getMap(key);
    const ids = [];
    map.forEach((tok, id) => {
      if (matches(tok)) ids.push(id);
    });
    if (ids.length > 0) {
      doc.transact(() => {
        ids.forEach((id) => {
          map.delete(id);
          removed.push(id);
        });
      });
    }
  };
  purge(sharedDoc, 'battlemapTokens');
  purge(dmOnlyDoc, 'dmHiddenTokens');
  return removed;
}

export function moveBattlemapTokensBatch(sharedDoc, dmOnlyDoc, moves = []) {
  if (!sharedDoc || !Array.isArray(moves) || moves.length === 0) return [];
  const hiddenMap = dmOnlyDoc ? dmOnlyDoc.getMap('dmHiddenTokens') : null;
  const sharedMap = sharedDoc.getMap('battlemapTokens');
  const hiddenUpdates = [];
  const sharedUpdates = [];
  const now = Date.now();
  for (const mv of moves) {
    if (!mv || !mv.id) continue;
    const id = String(mv.id);
    const nextX = Number(Number(mv.x || 0).toFixed(2));
    const nextY = Number(Number(mv.y || 0).toFixed(2));
    if (hiddenMap && hiddenMap.has(id)) hiddenUpdates.push({ id, x: nextX, y: nextY });
    else if (sharedMap.has(id)) sharedUpdates.push({ id, x: nextX, y: nextY });
  }
  const updated = [];
  if (hiddenUpdates.length > 0 && dmOnlyDoc) {
    dmOnlyDoc.transact(() => {
      hiddenUpdates.forEach(({ id, x, y }) => {
        const cur = hiddenMap.get(id);
        if (!cur) return;
        const next = Object.assign({}, cur, { x, y, updatedAt: now });
        hiddenMap.set(id, next);
        updated.push(Object.assign({}, next, { isHidden: true }));
      });
    });
  }
  if (sharedUpdates.length > 0) {
    sharedDoc.transact(() => {
      sharedUpdates.forEach(({ id, x, y }) => {
        const cur = sharedMap.get(id);
        if (!cur) return;
        const next = Object.assign({}, cur, { x, y, updatedAt: now });
        sharedMap.set(id, next);
        updated.push(next);
      });
    });
  }
  return updated;
}

export function findLinkedTokenIdsByInitId(sharedDoc, dmOnlyDoc, initId, { includePublic = true, includeHidden = true } = {}) {
  const rawInit = initId ? String(initId) : '';
  if (!rawInit) return [];
  const stripped = rawInit.replace(/^npc_/, '');
  const matchIds = new Set([rawInit, stripped, `npc_${stripped}`]);
  const out = [];
  if (includePublic && sharedDoc) {
    sharedDoc.getMap('battlemapTokens').forEach((tok, id) => {
      if (tok && tok.initId && matchIds.has(String(tok.initId))) out.push(id);
    });
  }
  if (includeHidden && dmOnlyDoc) {
    dmOnlyDoc.getMap('dmHiddenTokens').forEach((tok, id) => {
      if (tok && tok.initId && matchIds.has(String(tok.initId))) out.push(id);
    });
  }
  return out;
}

export function getUnplacedEncounterCombatants(initEntries = [], hiddenMonsters = [], mapTokens = []) {
  const placedInitIds = new Set();
  const placedCharIds = new Set();
  for (const tok of mapTokens || []) {
    if (!tok) continue;
    if (tok.initId) {
      const raw = String(tok.initId);
      const stripped = raw.replace(/^npc_/, '');
      placedInitIds.add(raw);
      placedInitIds.add(stripped);
      placedInitIds.add(`npc_${stripped}`);
    }
    const resolved = resolveTokenInitId(tok, initEntries);
    if (resolved) placedInitIds.add(resolved);
    if (tok.charId) placedCharIds.add(String(tok.charId));
  }
  const publicEntries = (initEntries || []).filter((e) => {
    if (!e || !e.id) return false;
    if (placedInitIds.has(e.id)) return false;
    if (e.charId && placedCharIds.has(String(e.charId))) return false;
    return true;
  });
  const hiddenEntries = (hiddenMonsters || []).filter((hm) => hm && hm.id && !placedInitIds.has(hm.id));
  return { publicEntries, hiddenEntries };
}

export function computeBatchSpawnPositions(anchorX, anchorY, items = [], existingTokens = [], mapCfg = null, snap = true) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const gs = Math.max(16, Number(mapCfg && mapCfg.gridSize) || 70);
  const ox = Number(mapCfg && mapCfg.gridOffsetX) || 0;
  const oy = Number(mapCfg && mapCfg.gridOffsetY) || 0;
  const { cols, rows } = getMapGridDimensions(mapCfg || { width: 1400, height: 1050, gridSize: gs });
  const occupied = new Set();
  const markFootprint = (c, r, size) => {
    for (let dc = 0; dc < size; dc++) {
      for (let dr = 0; dr < size; dr++) occupied.add(`${c + dc},${r + dr}`);
    }
  };
  const isFree = (c, r, size) => {
    if (c < 0 || r < 0 || c + size > cols || r + size > rows) return false;
    for (let dc = 0; dc < size; dc++) {
      for (let dr = 0; dr < size; dr++) {
        if (occupied.has(`${c + dc},${r + dr}`)) return false;
      }
    }
    return true;
  };
  for (const tok of existingTokens || []) {
    if (!tok) continue;
    const sz = Math.max(1, Math.min(4, Number(tok.size) || 1));
    const tc = Math.round((Number(tok.x || 0) - ox) / gs - sz / 2);
    const tr = Math.round((Number(tok.y || 0) - oy) / gs - sz / 2);
    markFootprint(tc, tr, sz);
  }
  const maxRing = Math.min(16, Math.max(cols, rows));
  return items.map((item) => {
    const sz = Math.max(1, Math.min(4, Number(item && item.size) || 1));
    const baseC = Math.max(0, Math.min(cols - sz, Math.round((Number(anchorX || 0) - ox) / gs - sz / 2)));
    const baseR = Math.max(0, Math.min(rows - sz, Math.round((Number(anchorY || 0) - oy) / gs - sz / 2)));
    let chosen = null;
    for (let ring = 0; ring <= maxRing && !chosen; ring++) {
      for (let dr = -ring; dr <= ring && !chosen; dr++) {
        for (let dc = -ring; dc <= ring && !chosen; dc++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== ring) continue;
          const c = baseC + dc;
          const r = baseR + dr;
          if (isFree(c, r, sz)) chosen = { c, r };
        }
      }
    }
    if (chosen) {
      markFootprint(chosen.c, chosen.r, sz);
      const cx = ox + (chosen.c + sz / 2) * gs;
      const cy = oy + (chosen.r + sz / 2) * gs;
      return snapToGrid(cx, cy, mapCfg, sz, snap);
    }
    return snapToGrid(anchorX, anchorY, mapCfg, sz, snap);
  });
}

export function computeGroupMoveTargets(tokens = [], anchorId, dx = 0, dy = 0, mapCfg = null, snap = true) {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];
  const anchor = tokens.find((t) => t && t.id === anchorId) || tokens[0];
  if (!anchor) return [];
  const mapW = Math.max(1, Number(mapCfg && mapCfg.width) || 99999);
  const mapH = Math.max(1, Number(mapCfg && mapCfg.height) || 99999);
  const clamp = (v, max) => Math.max(0, Math.min(max, v));
  const rawAnchorX = clamp(Number(anchor.x || 0) + Number(dx || 0), mapW);
  const rawAnchorY = clamp(Number(anchor.y || 0) + Number(dy || 0), mapH);
  const snappedAnchor = snapToGrid(rawAnchorX, rawAnchorY, mapCfg, anchor.size || 1, snap && Boolean(mapCfg && mapCfg.gridEnabled));
  const sdx = snappedAnchor.x - Number(anchor.x || 0);
  const sdy = snappedAnchor.y - Number(anchor.y || 0);
  return tokens.filter(Boolean).map((t) => ({
    id: t.id,
    x: clamp(Number(t.x || 0) + sdx, mapW),
    y: clamp(Number(t.y || 0) + sdy, mapH)
  }));
}

// Monster art library: DM-only (keys are monster names, which may be secret). Token carries the hash to players.
const monsterImageKey = (name) => String(name || '').trim().toLowerCase();

export function getMonsterImage(dmOnlyDoc, name) {
  const key = monsterImageKey(name);
  return key && dmOnlyDoc ? String(dmOnlyDoc.getMap('dmMonsterImages').get(key) || '') : '';
}

// Empty hash removes the entry so the DM can upload a replacement.
export function setMonsterImage(dmOnlyDoc, name, hash) {
  const key = monsterImageKey(name);
  if (!key || !dmOnlyDoc) return;
  const m = dmOnlyDoc.getMap('dmMonsterImages');
  if (hash) m.set(key, String(hash)); else m.delete(key);
}

// Every image hash still in use, so "clear unused blobs" never deletes token art.
export function getTokenImageHashes(sharedDoc, dmOnlyDoc) {
  const out = new Set();
  const add = (t) => { if (t && t.imageHash) out.add(t.imageHash); };
  sharedDoc.getMap('battlemapTokens').forEach(add);
  if (dmOnlyDoc) {
    dmOnlyDoc.getMap('dmHiddenTokens').forEach(add);
    dmOnlyDoc.getMap('dmMonsterImages').forEach((h) => { if (h) out.add(h); });
  }
  return out;
}

export function getTokensForMap(sharedDoc, dmOnlyDoc, mapId, isDM = false) {
  const id = String(mapId || '');
  const out = [];
  sharedDoc.getMap('battlemapTokens').forEach((tok) => {
    if (tok && tok.mapId === id) out.push(Object.assign({}, tok, { isHidden: false }));
  });
  if (isDM && dmOnlyDoc) {
    dmOnlyDoc.getMap('dmHiddenTokens').forEach((tok) => {
      if (tok && tok.mapId === id) out.push(Object.assign({}, tok, { isHidden: true }));
    });
  }
  return out.sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0));
}

export function filterTokensForView(tokens, map, fogRevealedSet, effectiveDM = false) {
  if (!Array.isArray(tokens)) return [];
  if (effectiveDM) return tokens;
  const gs = Math.max(16, Number((map && map.gridSize) || 70));
  const ox = Number((map && map.gridOffsetX) || 0);
  const oy = Number((map && map.gridOffsetY) || 0);
  const useFog = Boolean(map && map.fogEnabled && fogRevealedSet);
  return tokens.filter((tok) => {
    if (!tok || tok.isHidden) return false;
    if (!useFog) return true;
    const tc = Math.floor((Number(tok.x || 0) - ox) / gs);
    const tr = Math.floor((Number(tok.y || 0) - oy) / gs);
    return fogRevealedSet.has(`${tc},${tr}`);
  });
}

// ============================================================================
// Grid Fog of War (sharedDoc)
// ============================================================================

export function getFogRevealedSet(sharedDoc, mapId) {
  const entry = sharedDoc.getMap('battlemapFog').get(String(mapId || ''));
  const list = entry && Array.isArray(entry.revealed) ? entry.revealed : [];
  return new Set(list.filter((k) => typeof k === 'string'));
}

export function paintFogCells(sharedDoc, mapId, cellKeys, mode = 'reveal') {
  const id = String(mapId || '');
  if (!id || !Array.isArray(cellKeys) || cellKeys.length === 0) return;
  const fogMap = sharedDoc.getMap('battlemapFog');
  const set = getFogRevealedSet(sharedDoc, id);
  let changed = false;
  for (const k of cellKeys) {
    if (typeof k !== 'string' || !k) continue;
    if (mode === 'hide') {
      if (set.delete(k)) changed = true;
    } else if (!set.has(k) && set.size < MAX_FOG_CELLS) {
      set.add(k);
      changed = true;
    }
  }
  if (changed) {
    fogMap.set(id, { revealed: Array.from(set) });
  }
}

export function setAllFog(sharedDoc, mapId, cols, rows, revealAll) {
  const id = String(mapId || '');
  if (!id) return;
  const fogMap = sharedDoc.getMap('battlemapFog');
  if (!revealAll) {
    fogMap.set(id, { revealed: [] });
    return;
  }
  const list = [];
  const maxC = Math.max(0, Math.min(300, Number(cols) || 0));
  const maxR = Math.max(0, Math.min(300, Number(rows) || 0));
  for (let r = 0; r < maxR && list.length < MAX_FOG_CELLS; r++) {
    for (let c = 0; c < maxC && list.length < MAX_FOG_CELLS; c++) {
      list.push(`${c},${r}`);
    }
  }
  fogMap.set(id, { revealed: list });
}

// ============================================================================
// Geometry, Distance & Live Vitals
// ============================================================================

export function getMapGridDimensions(mapCfg) {
  if (!mapCfg) return { cols: 0, rows: 0 };
  const gs = Math.max(16, Number(mapCfg.gridSize) || 70);
  const w = Math.max(1, Number(mapCfg.width) || 1400);
  const h = Math.max(1, Number(mapCfg.height) || 1050);
  const ox = Number(mapCfg.gridOffsetX) || 0;
  const oy = Number(mapCfg.gridOffsetY) || 0;
  return {
    cols: Math.max(1, Math.ceil((w - ox) / gs)),
    rows: Math.max(1, Math.ceil((h - oy) / gs))
  };
}

export function snapToGrid(mapPxX, mapPxY, mapCfg, tokenSize = 1, snap = true) {
  const gs = Math.max(16, Number((mapCfg && mapCfg.gridSize) || 70));
  const ox = Number((mapCfg && mapCfg.gridOffsetX) || 0);
  const oy = Number((mapCfg && mapCfg.gridOffsetY) || 0);
  const w = Number((mapCfg && mapCfg.width) || 1400);
  const h = Number((mapCfg && mapCfg.height) || 1050);
  if (!snap) {
    return {
      x: Number(clamp(mapPxX, 0, w, mapPxX).toFixed(2)),
      y: Number(clamp(mapPxY, 0, h, mapPxY).toFixed(2))
    };
  }
  const halfSpan = (Math.max(1, Number(tokenSize) || 1) * gs) / 2;
  const col = Math.floor((mapPxX - ox - halfSpan) / gs + 0.5);
  const row = Math.floor((mapPxY - oy - halfSpan) / gs + 0.5);
  return {
    x: Number(clamp(ox + col * gs + halfSpan, 0, w, mapPxX).toFixed(2)),
    y: Number(clamp(oy + row * gs + halfSpan, 0, h, mapPxY).toFixed(2))
  };
}

export function computeGridDistanceFeet(x1, y1, x2, y2, feetPerSquare = 5) {
  const dx = Math.abs(Number(x2 || 0) - Number(x1 || 0));
  const dy = Math.abs(Number(y2 || 0) - Number(y1 || 0));
  const fps = Math.max(1, Number(feetPerSquare) || 5);
  const squares = Math.max(dx, dy);
  return {
    squares: Number(squares.toFixed(1)),
    feet: Math.round(squares * fps),
    euclideanFeet: Math.round(Math.hypot(dx, dy) * fps)
  };
}

export function resolveTokenInitId(token, initEntries = []) {
  if (!token || !Array.isArray(initEntries) || initEntries.length === 0) return '';
  if (token.initId) {
    const exact = initEntries.find((e) => e && e.id === token.initId);
    if (exact) return exact.id;
    const stripped = token.initId.replace(/^npc_/, '');
    const prefixed = `npc_${stripped}`;
    const alias = initEntries.find((e) => e && (e.id === stripped || e.id === prefixed));
    if (alias) return alias.id;
  }
  if (token.charId) {
    const byChar = initEntries.find((e) => e && e.charId === token.charId);
    if (byChar) return byChar.id;
  }
  return '';
}

export function inferMonsterGridSize(monsterSizeStr) {
  const s = String(monsterSizeStr || '').trim().toLowerCase();
  if (s.includes('gargantuan')) return 4;
  if (s.includes('huge')) return 3;
  if (s.includes('large')) return 2;
  return 1;
}

function parseFirstPositiveInt(raw, fallback = null) {
  const m = String(raw ?? '').match(/\d+/);
  return m ? Math.max(1, parseInt(m[0], 10) || fallback) : fallback;
}

export function buildEncounterEntriesFromMapTokens(tokens = [], {
  existingEntries = [],
  existingHidden = [],
  roster = [],
  bestiary = [],
  stageHidden = false
} = {}) {
  const publicIds = new Set(existingEntries.map((e) => e && e.id).filter(Boolean));
  const publicCharIds = new Set(existingEntries.map((e) => e && e.charId).filter(Boolean));
  const hiddenIds = new Set(existingHidden.map((e) => e && e.id).filter(Boolean));
  const rosterById = new Map((Array.isArray(roster) ? roster : []).map((c) => [c.id, c]));
  const monByName = new Map();
  (Array.isArray(bestiary) ? bestiary : []).forEach((m) => {
    if (m && m.name) monByName.set(String(m.name).trim().toLowerCase(), m);
  });

  const publicEntries = [];
  const hiddenEntries = [];
  const tokenLinks = [];

  for (const tok of (Array.isArray(tokens) ? tokens : [])) {
    if (!tok || !tok.id || tok.type === 'prop') continue;
    const isLinkedPublic = Boolean(
      (tok.initId && (publicIds.has(tok.initId) || publicIds.has(tok.initId.replace(/^npc_/, '')) || publicIds.has(`npc_${tok.initId}`)))
      || (tok.charId && publicCharIds.has(tok.charId))
    );
    const isLinkedHidden = Boolean(
      tok.initId && (hiddenIds.has(tok.initId) || hiddenIds.has(tok.initId.replace(/^npc_/, '')))
    );
    if (isLinkedPublic || isLinkedHidden) continue;

    if (tok.type === 'pc') {
      const card = tok.charId ? rosterById.get(tok.charId) : null;
      const id = tok.charId ? `pc_${tok.charId}` : `pc_tok_${tok.id}`;
      if (publicIds.has(id)) continue;
      publicIds.add(id);
      if (tok.charId) publicCharIds.add(tok.charId);
      publicEntries.push({
        id,
        charId: tok.charId || '',
        name: tok.name || (card && card.name) || 'Hero',
        hp: tok.hp ?? (card ? card.hp : null),
        maxHp: tok.maxHp ?? (card ? card.maxHp : null),
        ac: tok.ac ?? (card ? card.ac : null),
        type: 'pc',
        conditions: Array.isArray(tok.conditions) ? tok.conditions.slice() : []
      });
      tokenLinks.push({ tokenId: tok.id, initId: id, isHidden: Boolean(tok.isHidden) });
      continue;
    }

    const monKey = String(tok.monsterName || tok.name || '').trim().toLowerCase();
    const mon = monKey ? (monByName.get(monKey) || null) : null;
    const dexMod = mon ? Math.floor(((Number(mon.dex) || 10) - 10) / 2) : 0;
    const hp = tok.hp ?? (mon ? parseFirstPositiveInt(mon.hp, 10) : null);
    const maxHp = tok.maxHp ?? hp;
    const ac = tok.ac ?? (mon ? parseFirstPositiveInt(mon.ac, null) : null);
    const toHidden = Boolean(tok.isHidden || stageHidden);
    const id = toHidden ? `hid_tok_${tok.id}` : `npc_tok_${tok.id}`;
    const entry = {
      id,
      name: tok.name || (mon && mon.name) || 'NPC',
      monsterName: tok.monsterName || (mon ? mon.name : ''),
      monsterKey: (mon && mon.key) || '',
      cr: (mon && mon.cr) || '',
      init: null,
      initMod: dexMod,
      hp,
      maxHp,
      ac,
      type: 'npc',
      controllerCharId: tok.controllerCharId || '',
      conditions: Array.isArray(tok.conditions) ? tok.conditions.slice() : []
    };
    if (toHidden) {
      if (hiddenIds.has(id)) continue;
      hiddenIds.add(id);
      hiddenEntries.push(entry);
    } else {
      if (publicIds.has(id)) continue;
      publicIds.add(id);
      publicEntries.push(entry);
    }
    tokenLinks.push({ tokenId: tok.id, initId: id, isHidden: Boolean(tok.isHidden) });
  }

  return { publicEntries, hiddenEntries, tokenLinks };
}

export function relinkBattlemapTokensInitId(sharedDoc, dmOnlyDoc, oldInitId, newInitId) {
  if (!oldInitId || !newInitId || oldInitId === newInitId) return 0;
  const oldStr = String(oldInitId);
  const newStr = String(newInitId);
  let count = 0;
  const patchMap = (doc, mapKey) => {
    if (!doc) return;
    const map = doc.getMap(mapKey);
    const updates = [];
    map.forEach((tok, id) => {
      if (tok && tok.initId === oldStr) updates.push([id, Object.assign({}, tok, { initId: newStr, updatedAt: Date.now() })]);
    });
    if (updates.length > 0) {
      doc.transact(() => {
        updates.forEach(([id, next]) => { map.set(id, next); count++; });
      });
    }
  };
  patchMap(sharedDoc, 'battlemapTokens');
  patchMap(dmOnlyDoc, 'dmHiddenTokens');
  return count;
}

export function snapRulerPointToCell(worldX, worldY, map) {
  const gs = Math.max(16, Number(map && map.gridSize) || 70);
  const ox = Number(map && map.gridOffsetX) || 0;
  const oy = Number(map && map.gridOffsetY) || 0;
  const col = Math.floor((Number(worldX || 0) - ox) / gs);
  const row = Math.floor((Number(worldY || 0) - oy) / gs);
  return {
    col,
    row,
    x: ox + (col + 0.5) * gs,
    y: oy + (row + 0.5) * gs
  };
}

export function computeRulerGeometry(ruler, map) {
  const gs = Math.max(16, Number(map && map.gridSize) || 70);
  const ox = Number(map && map.gridOffsetX) || 0;
  const oy = Number(map && map.gridOffsetY) || 0;
  const fps = Math.max(1, Number(map && map.feetPerSquare) || 5);
  const shape = ['line', 'circle', 'cone', 'square'].includes(ruler && ruler.shape) ? ruler.shape : 'line';
  const start = snapRulerPointToCell(ruler && ruler.x1, ruler && ruler.y1, map);
  const end = snapRulerPointToCell(ruler && ruler.x2, ruler && ruler.y2, map);
  const dx = end.col - start.col;
  const dy = end.row - start.row;
  const maxDim = Math.max(Math.abs(dx), Math.abs(dy));
  const euclidSq = Math.hypot(dx, dy);
  const cells = [];

  if (shape === 'line') {
    const feet = maxDim * fps;
    return {
      shape, start, end, squares: maxDim, feet,
      label: `${feet} ft (${maxDim} sq)`,
      cells
    };
  }

  if (shape === 'circle') {
    const radiusSquares = Math.max(1, Math.round(euclidSq));
    const radiusFeet = radiusSquares * fps;
    const radiusPx = radiusSquares * gs;
    for (let r = start.row - radiusSquares; r <= start.row + radiusSquares; r++) {
      for (let c = start.col - radiusSquares; c <= start.col + radiusSquares; c++) {
        if (Math.hypot(c - start.col, r - start.row) <= radiusSquares + 0.01) {
          cells.push({ col: c, row: r, x: ox + c * gs, y: oy + r * gs, size: gs });
        }
      }
    }
    return {
      shape, start, end, radiusSquares, radiusPx, feet: radiusFeet,
      label: `${radiusFeet} ft radius`,
      cells
    };
  }

  if (shape === 'cone') {
    const lengthSquares = Math.max(1, Math.round(euclidSq));
    const lengthFeet = lengthSquares * fps;
    const lengthPx = lengthSquares * gs;
    const angle = (dx === 0 && dy === 0) ? 0 : Math.atan2(dy, dx);
    // Standard 5e cone: width at any distance equals the distance (half-angle = atan(0.5))
    const halfAngle = Math.atan(0.5);
    const pad = lengthSquares;
    for (let r = start.row - pad; r <= start.row + pad; r++) {
      for (let c = start.col - pad; c <= start.col + pad; c++) {
        if (c === start.col && r === start.row) continue;
        const cdx = c - start.col;
        const cdy = r - start.row;
        const dist = Math.hypot(cdx, cdy);
        if (dist > lengthSquares + 0.01) continue;
        let diff = Math.atan2(cdy, cdx) - angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) <= halfAngle + 0.05) {
          cells.push({ col: c, row: r, x: ox + c * gs, y: oy + r * gs, size: gs });
        }
      }
    }
    return {
      shape, start, end, lengthSquares, lengthPx, angle, halfAngle, feet: lengthFeet,
      label: `${lengthFeet} ft cone`,
      cells
    };
  }

  // square (cube) anchored at start cell extending into drag quadrant (inclusive of start & end squares)
  const sideSquares = maxDim + 1;
  const sideFeet = sideSquares * fps;
  const dirX = dx < 0 ? -1 : 1;
  const dirY = dy < 0 ? -1 : 1;
  const minCol = dirX > 0 ? start.col : start.col - sideSquares + 1;
  const minRow = dirY > 0 ? start.row : start.row - sideSquares + 1;
  for (let r = minRow; r < minRow + sideSquares; r++) {
    for (let c = minCol; c < minCol + sideSquares; c++) {
      cells.push({ col: c, row: r, x: ox + c * gs, y: oy + r * gs, size: gs });
    }
  }
  return {
    shape, start, end, sideSquares, feet: sideFeet,
    boxX: ox + minCol * gs,
    boxY: oy + minRow * gs,
    boxSize: sideSquares * gs,
    label: `${sideFeet}\u00d7${sideFeet} ft cube`,
    cells
  };
}

export function computeTokenAuraGeometry(token, aura, map, posOverride = null) {
  if (!token || !aura || !map) return null;
  const gs = Math.max(16, Number(map.gridSize) || 70);
  const fps = Math.max(1, Number(map.feetPerSquare) || 5);
  const size = [1, 2, 3, 4].includes(Number(token.size)) ? Number(token.size) : 1;
  const cx = Number(posOverride && posOverride.x !== undefined ? posOverride.x : (token.x || 0));
  const cy = Number(posOverride && posOverride.y !== undefined ? posOverride.y : (token.y || 0));
  const halfSpan = (size * gs) / 2;
  const auraSquares = Math.max(1, Math.round(clamp(aura.radiusFeet, 5, 120, 10) / fps));
  const shape = aura.shape === 'square' ? 'square' : 'circle';
  if (shape === 'square') {
    const boxSize = (size + 2 * auraSquares) * gs;
    return {
      shape: 'square',
      cx,
      cy,
      auraSquares,
      boxX: cx - boxSize / 2,
      boxY: cy - boxSize / 2,
      boxSize
    };
  }
  return {
    shape: 'circle',
    cx,
    cy,
    auraSquares,
    radiusPx: halfSpan + auraSquares * gs
  };
}

export function syncBattlemapTokenVitals(token, rosterById = new Map(), initById = new Map()) {
  if (!token) return token;
  const r = token.charId ? rosterById.get(token.charId) : null;
  let it = token.initId ? initById.get(token.initId) : null;
  if (!it && token.initId) {
    const stripped = token.initId.replace(/^npc_/, '');
    it = initById.get(stripped) || initById.get(`npc_${stripped}`) || null;
  }
  const hp = r && r.hp !== undefined ? r.hp : (it && it.hp !== null && it.hp !== undefined ? it.hp : token.hp);
  const maxHp = r && r.maxHp !== undefined ? r.maxHp : (it && it.maxHp !== null && it.maxHp !== undefined ? it.maxHp : token.maxHp);
  const ac = r && r.ac !== undefined ? r.ac : (it && it.ac !== null && it.ac !== undefined ? it.ac : null);
  const controllerCharId = (it && it.controllerCharId) || token.controllerCharId || '';
  const conditions = (r && Array.isArray(r.conditions))
    ? r.conditions
    : ((it && Array.isArray(it.conditions)) ? it.conditions : (Array.isArray(token.conditions) ? token.conditions : []));
  return Object.assign({}, token, {
    hp: hp !== undefined ? hp : null,
    maxHp: maxHp !== undefined ? maxHp : null,
    ac,
    controllerCharId,
    avatarDataUrl: (r && r.avatarDataUrl) ? r.avatarDataUrl : token.avatarDataUrl,
    conditions
  });
}

// ============================================================================
// Persistent AoE Drawings (sharedDoc)
// ============================================================================

function normalizeDrawing(raw) {
  const shape = ['line', 'circle', 'cone', 'square'].includes(raw && raw.shape) ? raw.shape : 'circle';
  const color = /^#[0-9a-fA-F]{3,8}$/.test(String((raw && raw.color) || '')) ? String(raw.color) : '#ef4444';
  const opacityNum = Number(raw && raw.opacity);
  const opacity = Number.isFinite(opacityNum) ? Math.max(0.1, Math.min(0.85, Number(opacityNum.toFixed(2)))) : 0.35;
  return {
    id: String((raw && raw.id) || makeId('drv')),
    mapId: String((raw && raw.mapId) || ''),
    shape,
    x1: Number(Number((raw && raw.x1) || 0).toFixed(2)),
    y1: Number(Number((raw && raw.y1) || 0).toFixed(2)),
    x2: Number(Number((raw && raw.x2) || 0).toFixed(2)),
    y2: Number(Number((raw && raw.y2) || 0).toFixed(2)),
    color,
    opacity,
    createdAt: Number((raw && raw.createdAt) || Date.now())
  };
}

export function getDrawingsForMap(sharedDoc, mapId) {
  if (!sharedDoc || !mapId) return [];
  const target = String(mapId);
  const out = [];
  sharedDoc.getMap('battlemapDrawings').forEach((d) => {
    if (d && d.id && d.mapId === target) out.push(d);
  });
  return out.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
}

export function upsertBattlemapDrawing(sharedDoc, raw) {
  if (!sharedDoc || !raw || !raw.mapId) return null;
  const drv = normalizeDrawing(raw);
  sharedDoc.getMap('battlemapDrawings').set(drv.id, drv);
  return drv;
}

export function moveBattlemapDrawing(sharedDoc, id, dx, dy) {
  if (!sharedDoc || !id) return null;
  const map = sharedDoc.getMap('battlemapDrawings');
  const cur = map.get(String(id));
  if (!cur) return null;
  const offX = Number(dx) || 0;
  const offY = Number(dy) || 0;
  const updated = Object.assign({}, cur, {
    x1: Number((Number(cur.x1 || 0) + offX).toFixed(2)),
    y1: Number((Number(cur.y1 || 0) + offY).toFixed(2)),
    x2: Number((Number(cur.x2 || 0) + offX).toFixed(2)),
    y2: Number((Number(cur.y2 || 0) + offY).toFixed(2))
  });
  map.set(String(id), updated);
  return updated;
}

export function getDrawingHandlePoint(drawing, map) {
  const geo = computeRulerGeometry(drawing, map);
  if (geo.shape === 'line') {
    return { x: (geo.start.x + geo.end.x) / 2, y: (geo.start.y + geo.end.y) / 2 };
  }
  if (geo.shape === 'square') {
    return { x: geo.boxX + geo.boxSize / 2, y: geo.boxY + geo.boxSize / 2 };
  }
  if (geo.shape === 'cone') {
    return {
      x: geo.start.x + Math.cos(geo.angle) * (geo.lengthPx * 0.5),
      y: geo.start.y + Math.sin(geo.angle) * (geo.lengthPx * 0.5)
    };
  }
  return { x: geo.start.x, y: geo.start.y };
}

export function hitTestBattlemapDrawing(wx, wy, drawings, map) {
  if (!Array.isArray(drawings) || drawings.length === 0 || !map) return null;
  const gs = Math.max(16, Number(map.gridSize) || 70);
  for (let i = drawings.length - 1; i >= 0; i--) {
    const drv = drawings[i];
    if (!drv) continue;
    const geo = computeRulerGeometry(drv, map);
    if (geo.shape === 'circle') {
      if (Math.hypot(wx - geo.start.x, wy - geo.start.y) <= Math.max(gs * 0.45, geo.radiusPx)) return drv;
    } else if (geo.shape === 'square') {
      if (wx >= geo.boxX && wx <= geo.boxX + geo.boxSize && wy >= geo.boxY && wy <= geo.boxY + geo.boxSize) return drv;
    } else if (geo.shape === 'cone') {
      const dist = Math.hypot(wx - geo.start.x, wy - geo.start.y);
      if (dist <= gs * 0.45) return drv;
      if (dist <= Math.max(gs * 0.6, geo.lengthPx)) {
        let diff = Math.atan2(wy - geo.start.y, wx - geo.start.x) - geo.angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) <= geo.halfAngle + 0.08) return drv;
      }
    } else if (geo.shape === 'line') {
      const ax = geo.start.x; const ay = geo.start.y;
      const bx = geo.end.x; const by = geo.end.y;
      const lenSq = (bx - ax) ** 2 + (by - ay) ** 2;
      const t = lenSq > 0 ? Math.max(0, Math.min(1, ((wx - ax) * (bx - ax) + (wy - ay) * (by - ay)) / lenSq)) : 0;
      const px = ax + t * (bx - ax);
      const py = ay + t * (by - ay);
      if (Math.hypot(wx - px, wy - py) <= Math.max(14, gs * 0.3)) return drv;
    }
  }
  return null;
}

export function deleteBattlemapDrawing(sharedDoc, id) {
  if (!sharedDoc || !id) return;
  sharedDoc.getMap('battlemapDrawings').delete(String(id));
}

export function clearBattlemapDrawings(sharedDoc, mapId) {
  if (!sharedDoc || !mapId) return 0;
  const target = String(mapId);
  const map = sharedDoc.getMap('battlemapDrawings');
  const keys = [];
  map.forEach((d, k) => {
    if (d && d.mapId === target) keys.push(k);
  });
  if (keys.length > 0) {
    sharedDoc.transact(() => {
      keys.forEach((k) => map.delete(k));
    });
  }
  return keys.length;
}

// ============================================================================
// Snapshot Export / Import (sharedDoc ONLY — NEVER includes hidden tokens)
// ============================================================================

export function exportBattlemapSnapshotData(sharedDoc) {
  const maps = getBattlemaps(sharedDoc);
  const tokens = [];
  sharedDoc.getMap('battlemapTokens').forEach((t) => { if (t && t.id) tokens.push(t); });
  const drawings = [];
  sharedDoc.getMap('battlemapDrawings').forEach((d) => { if (d && d.id) drawings.push(d); });
  const fog = {};
  sharedDoc.getMap('battlemapFog').forEach((v, k) => {
    if (v && Array.isArray(v.revealed)) fog[k] = { revealed: v.revealed.slice(0, MAX_FOG_CELLS) };
  });
  return {
    activeMapId: getActiveBattlemapId(sharedDoc),
    maps,
    tokens,
    drawings,
    fog
  };
}

export function importBattlemapSnapshotData(sharedDoc, data) {
  if (!data || typeof data !== 'object') return;
  sharedDoc.transact(() => {
    const mapsMap = sharedDoc.getMap('battlemaps');
    if (Array.isArray(data.maps)) {
      data.maps.forEach((m) => {
        if (!m || !m.id) return;
        const norm = normalizeMap(m);
        const cur = mapsMap.get(norm.id);
        if (!cur || Number(norm.updatedAt || 0) >= Number(cur.updatedAt || 0)) {
          mapsMap.set(norm.id, norm);
        }
      });
    }
    const tokMap = sharedDoc.getMap('battlemapTokens');
    if (Array.isArray(data.tokens)) {
      data.tokens.forEach((t) => {
        if (!t || !t.id) return;
        const norm = normalizeToken(t);
        const cur = tokMap.get(norm.id);
        if (!cur || Number(norm.updatedAt || 0) >= Number(cur.updatedAt || 0)) {
          tokMap.set(norm.id, norm);
        }
      });
    }
    const drvMap = sharedDoc.getMap('battlemapDrawings');
    if (Array.isArray(data.drawings)) {
      data.drawings.forEach((d) => {
        if (!d || !d.id || !d.mapId) return;
        const norm = normalizeDrawing(d);
        drvMap.set(norm.id, norm);
      });
    }
    if (data.fog && typeof data.fog === 'object') {
      const fogMap = sharedDoc.getMap('battlemapFog');
      Object.entries(data.fog).forEach(([mapId, entry]) => {
        if (!entry || !Array.isArray(entry.revealed)) return;
        fogMap.set(mapId, { revealed: entry.revealed.filter((x) => typeof x === 'string').slice(0, MAX_FOG_CELLS) });
      });
    }
    if (data.activeMapId && !sharedDoc.getMap('battlemapMeta').get('activeMapId')) {
      sharedDoc.getMap('battlemapMeta').set('activeMapId', String(data.activeMapId));
    }
  }, 'snapshot-import');
}
