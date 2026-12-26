import { applyDocUpdate, encodeDocState, openCampaignDocs } from '../../sync/crdt-store.js';
import { connectP2PRoom } from '../../sync/p2p-transport.js';
import { createOfflineQrHost, joinOfflineQrHost, renderQrSvg } from '../../sync/offline-qr-transport.js';
import {
  buildPartyCardSnapshot,
  clearSharedDiceFeed,
  findMatchingMonsterInitEntry,
  getCampaignCharacterSheet,
  getCampaignMeta,
  getInitiativeState,
  getPartyRoster,
  getSharedDiceFeed,
  initCampaignMeta,
  pushSharedDiceRoll,
  setInitiativeConditions,
  updateInitiativeHp,
  updatePartyRosterHp,
  upsertCampaignCharacterSheet,
  upsertInitiativeEntry,
  upsertPartyRosterCard
} from './campaign-model.js';

export const CAMPAIGNS_LIST_KEY = 'dnd5e_companion_campaigns_v1';
export const ACTIVE_CAMPAIGN_KEY = 'dnd5e_companion_active_campaign_v1';

let _session = null;
let _notifyTimer = null;
let _personalDocPushTimer = null;
let _unsubLocalChars = null;
const _listeners = new Set();
const _ephemeralListeners = new Set();
const _blobListeners = new Set();
const _localPushedRollIds = new Set();

function emitEphemeral(msg, peerId) {
  for (const fn of _ephemeralListeners) {
    try { fn(msg, peerId); } catch (_) {}
  }
}

function emitBlob(info) {
  for (const fn of _blobListeners) {
    try { fn(info); } catch (_) {}
  }
}

function notifyDiceFeedBridge() {
  if (globalThis.HesaviApp && typeof globalThis.HesaviApp.onCampaignDiceFeedUpdated === 'function') {
    try { globalThis.HesaviApp.onCampaignDiceFeedUpdated(); } catch (_) {}
  }
}

function notifyListeners() {
  if (_notifyTimer) return;
  _notifyTimer = setTimeout(() => {
    _notifyTimer = null;
    for (const fn of _listeners) {
      try { fn(_session); } catch (_) {}
    }
    notifyDiceFeedBridge();
  }, 40);
}

export function subscribeSession(fn) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

export function subscribeEphemeral(fn) {
  _ephemeralListeners.add(fn);
  return () => _ephemeralListeners.delete(fn);
}

export function subscribeBlobs(fn) {
  _blobListeners.add(fn);
  return () => _blobListeners.delete(fn);
}

export function sendCampaignEphemeral(payload) {
  if (!_session) return;
  if (_session.room && typeof _session.room.sendEphemeral === 'function') {
    _session.room.sendEphemeral(payload).catch(() => {});
  }
  if (_session.offline && typeof _session.offline.sendEphemeral === 'function') {
    try { _session.offline.sendEphemeral(payload); } catch (_) {}
  }
}

export function requestCampaignBlob(hash) {
  if (!_session || !hash) return;
  if (_session.room && typeof _session.room.requestBlob === 'function') {
    _session.room.requestBlob(hash).catch(() => {});
  }
  if (_session.offline && typeof _session.offline.requestBlob === 'function') {
    try { _session.offline.requestBlob(hash); } catch (_) {}
  }
  if (typeof globalThis.__hesaviRequestPersonalBlob === 'function') {
    try { globalThis.__hesaviRequestPersonalBlob(hash); } catch (_) {}
  }
}

export function pushCampaignBlob(bytes, { hash, mime } = {}) {
  if (!_session || !bytes) return;
  if (_session.room && typeof _session.room.sendBlob === 'function') {
    _session.room.sendBlob(bytes, { hash, mime }).catch(() => {});
  }
  if (_session.offline && typeof _session.offline.sendBlob === 'function') {
    Promise.resolve(_session.offline.sendBlob(bytes, { hash, mime })).catch(() => {});
  }
}

export function loadSavedCampaigns() {
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(CAMPAIGNS_LIST_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((c) => c && c.id && c.roomCode) : [];
  } catch (_) {
    return [];
  }
}

export function saveCampaignRecord(rec, { silent = false } = {}) {
  if (!rec || !rec.id || !rec.roomCode) return [];
  const list = loadSavedCampaigns();
  const clean = {
    id: String(rec.id),
    roomCode: String(rec.roomCode).trim().toLowerCase(),
    name: String(rec.name || 'Campaign').trim().slice(0, 100),
    role: rec.role === 'dm' ? 'dm' : 'player',
    linkedCharId: String(rec.linkedCharId || ''),
    playerName: String(rec.playerName || '').trim().slice(0, 50),
    dmPrivateRolls: Boolean(rec.dmPrivateRolls),
    createdAt: Number(rec.createdAt || Date.now()),
    lastOpenedAt: Number(rec.lastOpenedAt || Date.now()),
    updatedAt: Number(rec.updatedAt || Date.now())
  };
  const idx = list.findIndex((c) => c.id === clean.id);
  if (idx >= 0) list[idx] = clean;
  else list.unshift(clean);
  try {
    globalThis.localStorage && globalThis.localStorage.setItem(CAMPAIGNS_LIST_KEY, JSON.stringify(list));
  } catch (_) {}
  if (!silent && globalThis.HesaviApp && typeof globalThis.HesaviApp.emitLocalDataChanged === 'function') {
    try { globalThis.HesaviApp.emitLocalDataChanged('campaigns'); } catch (_) {}
  }
  return list;
}

export function deleteSavedCampaign(id, { silent = false } = {}) {
  const next = loadSavedCampaigns().filter((c) => c.id !== id);
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.setItem(CAMPAIGNS_LIST_KEY, JSON.stringify(next));
      if (globalThis.localStorage.getItem(ACTIVE_CAMPAIGN_KEY) === id) {
        globalThis.localStorage.removeItem(ACTIVE_CAMPAIGN_KEY);
      }
    }
  } catch (_) {}
  if (!silent && globalThis.HesaviApp) {
    if (typeof globalThis.HesaviApp.recordDeletionTombstone === 'function') {
      try { globalThis.HesaviApp.recordDeletionTombstone('campaigns', id); } catch (_) {}
    }
    if (typeof globalThis.HesaviApp.emitLocalDataChanged === 'function') {
      try { globalThis.HesaviApp.emitLocalDataChanged('campaigns'); } catch (_) {}
    }
  }
  return next;
}

export function mergeRemoteCampaignRecords(remoteCampaigns = [], campaignTombstones = {}) {
  const local = loadSavedCampaigns();
  const tombs = campaignTombstones && typeof campaignTombstones === 'object' ? campaignTombstones : {};
  const map = new Map();
  let removedActive = false;
  let activeId = '';
  try {
    activeId = (globalThis.localStorage && globalThis.localStorage.getItem(ACTIVE_CAMPAIGN_KEY)) || '';
  } catch (_) {}

  for (const c of local) {
    if (!c || !c.id || !c.roomCode) continue;
    const cTs = Number(c.updatedAt || c.lastOpenedAt || c.createdAt || 0);
    if (Number(tombs[c.id] || 0) > cTs) {
      if (activeId && c.id === activeId) removedActive = true;
      continue;
    }
    map.set(c.id, c);
  }

  for (const rc of Array.isArray(remoteCampaigns) ? remoteCampaigns : []) {
    if (!rc || !rc.id || !rc.roomCode) continue;
    const rcTs = Number(rc.updatedAt || rc.lastOpenedAt || rc.createdAt || 1);
    if (Number(tombs[rc.id] || 0) > rcTs) continue;
    const existing = map.get(rc.id);
    if (!existing) {
      map.set(rc.id, {
        id: String(rc.id),
        roomCode: String(rc.roomCode).trim().toLowerCase(),
        name: String(rc.name || 'Campaign').trim().slice(0, 100),
        role: rc.role === 'dm' ? 'dm' : 'player',
        linkedCharId: String(rc.linkedCharId || ''),
        playerName: String(rc.playerName || '').trim().slice(0, 50),
        dmPrivateRolls: Boolean(rc.dmPrivateRolls),
        createdAt: Number(rc.createdAt || rcTs),
        lastOpenedAt: Number(rc.lastOpenedAt || rcTs),
        updatedAt: rcTs
      });
    } else if (rcTs > Number(existing.updatedAt || existing.lastOpenedAt || existing.createdAt || 0)) {
      // Preserve local linkedCharId so each device can stay DM/Spectator or link its own hero
      map.set(rc.id, {
        id: String(existing.id),
        roomCode: String(rc.roomCode).trim().toLowerCase(),
        name: String(rc.name || existing.name || 'Campaign').trim().slice(0, 100),
        role: rc.role === 'dm' ? 'dm' : 'player',
        linkedCharId: String(existing.linkedCharId || ''),
        playerName: String(rc.playerName !== undefined ? rc.playerName : existing.playerName || '').trim().slice(0, 50),
        dmPrivateRolls: Boolean(rc.dmPrivateRolls),
        createdAt: Number(rc.createdAt || existing.createdAt || rcTs),
        lastOpenedAt: Number(existing.lastOpenedAt || rc.lastOpenedAt || rcTs),
        updatedAt: rcTs
      });
    }
  }

  const nextList = Array.from(map.values()).sort((a, b) => Number(b.lastOpenedAt || b.updatedAt || 0) - Number(a.lastOpenedAt || a.updatedAt || 0));
  const changed = JSON.stringify(nextList) !== JSON.stringify(local);
  if (changed) {
    try {
      if (globalThis.localStorage) {
        globalThis.localStorage.setItem(CAMPAIGNS_LIST_KEY, JSON.stringify(nextList));
        if (removedActive) globalThis.localStorage.removeItem(ACTIVE_CAMPAIGN_KEY);
      }
    } catch (_) {}
    if (typeof globalThis.__hesaviOnCampaignsMerged === 'function') {
      try { globalThis.__hesaviOnCampaignsMerged(); } catch (_) {}
    }
  }
  return changed;
}

export function getActiveSession() {
  return _session;
}

export function generateCampaignRoomCode(name = '') {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 14) || 'party';
  const alphabet = '23456789abcdefghjkmnpqrstuvwxyz';
  const rand = new Uint8Array(4);
  globalThis.crypto.getRandomValues(rand);
  let suffix = '';
  for (let i = 0; i < 4; i++) suffix += alphabet[rand[i] % alphabet.length];
  return `${slug}-${suffix}`;
}

export function syncLocalCharactersToCampaign(app, session) {
  if (!session || !session.sharedDoc || !app || !app.state) return;
  const localChars = (Array.isArray(app.state.characters) ? app.state.characters : []).filter((c) => c && !c._campaignRemote);
  if (localChars.length === 0) return;

  const targetIds = new Set();
  if (session.record.linkedCharId) targetIds.add(session.record.linkedCharId);
  for (const card of getPartyRoster(session.sharedDoc)) {
    if (card && card.id) targetIds.add(card.id);
  }
  for (const entry of getInitiativeState(session.sharedDoc).entries) {
    if (entry && entry.charId) targetIds.add(entry.charId);
  }
  if (targetIds.size === 0) return;

  const localById = new Map();
  for (const ch of localChars) {
    if (ch && ch.id) localById.set(ch.id, ch);
  }

  const rosterMap = session.sharedDoc.getMap('roster');
  for (const id of targetIds) {
    const ch = localById.get(id);
    if (!ch) continue;
    const existingCard = rosterMap.get(id);
    const playerName = (existingCard && existingCard.playerName)
      || (id === session.record.linkedCharId ? session.record.playerName : '');
    const card = buildPartyCardSnapshot(ch, app, playerName);
    if (card) upsertPartyRosterCard(session.sharedDoc, card);
    upsertCampaignCharacterSheet(session.sharedDoc, ch);
  }
}

let _applyingRemoteSheet = false;

export function syncRemoteCampaignSheetsToLocal(app, session) {
  if (_applyingRemoteSheet || !session || !session.sharedDoc || !app || !app.state) return;
  const chars = Array.isArray(app.state.characters) ? app.state.characters : [];
  if (chars.length === 0) return;
  const sheetsMap = session.sharedDoc.getMap('characterSheets');
  let localUpdated = false;
  let drawerUpdated = false;

  _applyingRemoteSheet = true;
  try {
    for (let i = 0; i < chars.length; i++) {
      const loc = chars[i];
      if (!loc || !loc.id) continue;
      const remote = sheetsMap.get(String(loc.id));
      if (!remote || !remote.id) continue;
      const remoteTs = Number(remote.updatedAt || 0);
      const localTs = Number(loc.updatedAt || 0);
      if (remoteTs <= localTs) continue;
      let merged;
      try {
        merged = JSON.parse(JSON.stringify(remote));
      } catch (_) {
        continue;
      }
      if (loc._campaignRemote) {
        merged._campaignRemote = true;
        chars[i] = merged;
        if (app.state.campaignDrawer && app.state.campaignDrawer.charId === merged.id) drawerUpdated = true;
      } else {
        delete merged._campaignRemote;
        chars[i] = merged;
        localUpdated = true;
        if (typeof app.saveCharacters === 'function') app.saveCharacters(true, merged.id);
      }
    }
  } finally {
    _applyingRemoteSheet = false;
  }
  if (localUpdated || drawerUpdated) {
    if (typeof app.renderCampaignSidePanel === 'function') app.renderCampaignSidePanel();
    if (localUpdated && app.state.activeTab === 'characters' && typeof app.renderApp === 'function') app.renderApp();
  }
}

function patchRemoteSheetVitals(sharedDoc, charId, patch) {
  if (!sharedDoc || !charId) return;
  const cur = getCampaignCharacterSheet(sharedDoc, charId);
  if (!cur) return;
  const next = Object.assign({}, cur, patch, {
    updatedAt: Math.max(Date.now(), Number(cur.updatedAt || 0) + 1)
  });
  upsertCampaignCharacterSheet(sharedDoc, next);
}

export function adjustCombatantHp(session, app, { charId = '', initId = '', delta = 0 } = {}) {
  if (!session || !session.sharedDoc) return false;
  const d = Number(delta || 0);
  if (charId) {
    const chars = (app && app.state && Array.isArray(app.state.characters)) ? app.state.characters : [];
    const ch = chars.find((c) => c && c.id === charId);
    if (ch) {
      const maxHp = Math.max(1, Number(ch.maxHp) || 1);
      ch.currentHp = Math.max(0, Math.min(maxHp, (Number(ch.currentHp) || 0) + d));
      ch.updatedAt = Math.max(Date.now(), Number(ch.updatedAt || 0) + 1);
      if (typeof app.saveCharacters === 'function') app.saveCharacters(false, ch.id);
      syncLocalCharactersToCampaign(app, session);
      if (typeof app.renderCampaignSidePanel === 'function') app.renderCampaignSidePanel();
      return true;
    }
    const updatedCard = updatePartyRosterHp(session.sharedDoc, charId, d);
    if (updatedCard) {
      patchRemoteSheetVitals(session.sharedDoc, charId, { currentHp: updatedCard.hp });
      return true;
    }
  }
  if (initId) {
    updateInitiativeHp(session.sharedDoc, initId, d, true);
    return true;
  }
  return false;
}

export function setCombatantHp(session, app, { charId = '', initId = '', hp, maxHp } = {}) {
  if (!session || !session.sharedDoc) return false;
  const nextHpVal = Math.max(0, Math.round(Number(hp)));
  if (!Number.isFinite(nextHpVal)) return false;
  const hasMax = maxHp !== undefined && maxHp !== null && maxHp !== '' && Number.isFinite(Number(maxHp));
  const nextMaxVal = hasMax ? Math.max(1, Math.round(Number(maxHp))) : null;

  if (charId) {
    const chars = (app && app.state && Array.isArray(app.state.characters)) ? app.state.characters : [];
    const ch = chars.find((c) => c && c.id === charId);
    if (ch) {
      if (nextMaxVal !== null) ch.maxHp = nextMaxVal;
      const cap = Math.max(1, Number(ch.maxHp) || 1);
      ch.currentHp = Math.max(0, Math.min(cap, nextHpVal));
      ch.updatedAt = Math.max(Date.now(), Number(ch.updatedAt || 0) + 1);
      if (typeof app.saveCharacters === 'function') app.saveCharacters(false, ch.id);
      syncLocalCharactersToCampaign(app, session);
      if (typeof app.renderCampaignSidePanel === 'function') app.renderCampaignSidePanel();
      return true;
    }
    const roster = session.sharedDoc.getMap('roster');
    const curCard = roster.get(String(charId));
    if (curCard) {
      const cap = nextMaxVal !== null ? nextMaxVal : Math.max(1, Number(curCard.maxHp || 9999));
      const clampedHp = Math.max(0, Math.min(cap, nextHpVal));
      const nextMax = nextMaxVal !== null ? nextMaxVal : curCard.maxHp;
      upsertPartyRosterCard(session.sharedDoc, Object.assign({}, curCard, {
        hp: clampedHp,
        maxHp: nextMax,
        updatedAt: Math.max(Date.now(), Number(curCard.updatedAt || 0) + 1)
      }));
      patchRemoteSheetVitals(session.sharedDoc, charId, { currentHp: clampedHp, maxHp: nextMax });
      return true;
    }
  }
  if (initId) {
    if (nextMaxVal !== null) {
      const curInit = getInitiativeState(session.sharedDoc).entries.find((e) => e.id === initId);
      if (curInit) {
        upsertInitiativeEntry(session.sharedDoc, Object.assign({}, curInit, {
          hp: Math.max(0, Math.min(nextMaxVal, nextHpVal)),
          maxHp: nextMaxVal
        }));
        return true;
      }
    }
    updateInitiativeHp(session.sharedDoc, initId, nextHpVal, false);
    return true;
  }
  return false;
}

export function setCombatantConditions(session, app, { charId = '', initId = '', conditions = [] } = {}) {
  if (!session || !session.sharedDoc) return false;
  const clean = Array.isArray(conditions)
    ? Array.from(new Set(conditions.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 40)))).slice(0, 12)
    : [];
  if (charId) {
    const chars = (app && app.state && Array.isArray(app.state.characters)) ? app.state.characters : [];
    const ch = chars.find((c) => c && c.id === charId);
    if (ch) {
      ch.conditions = clean;
      ch.updatedAt = Math.max(Date.now(), Number(ch.updatedAt || 0) + 1);
      if (typeof app.saveCharacters === 'function') app.saveCharacters(false, ch.id);
      syncLocalCharactersToCampaign(app, session);
      if (typeof app.renderCampaignSidePanel === 'function') app.renderCampaignSidePanel();
      return true;
    }
    const roster = session.sharedDoc.getMap('roster');
    const curCard = roster.get(String(charId));
    if (curCard) {
      upsertPartyRosterCard(session.sharedDoc, Object.assign({}, curCard, {
        conditions: clean,
        updatedAt: Math.max(Date.now(), Number(curCard.updatedAt || 0) + 1)
      }));
      patchRemoteSheetVitals(session.sharedDoc, charId, { conditions: clean });
      return true;
    }
  }
  if (initId) {
    return setInitiativeConditions(session.sharedDoc, initId, clean);
  }
  return false;
}

function handleLocalRollHook(rollItem, app) {
  if (!_session || !_session.sharedDoc || !rollItem) return;
  if (_session.record.role === 'dm' && _session.record.dmPrivateRolls) return;

  const linkedCh = (_session.record.linkedCharId && app && app.state && Array.isArray(app.state.characters))
    ? app.state.characters.find((c) => c.id === _session.record.linkedCharId)
    : null;
  const actor = (rollItem.charName && rollItem.charName !== 'Quick Roll')
    ? rollItem.charName
    : (linkedCh ? linkedCh.name : (_session.record.playerName || (_session.record.role === 'dm' ? 'DM' : 'Adventurer')));

  if (rollItem.id) _localPushedRollIds.add(rollItem.id);
  pushSharedDiceRoll(_session.sharedDoc, {
    id: rollItem.id,
    ts: Date.now(),
    timeDisplay: rollItem.timeDisplay || '',
    actor,
    title: rollItem.title,
    label: rollItem.label,
    formula: rollItem.formula,
    total: rollItem.total,
    tone: rollItem.tone,
    isNat20: rollItem.isNat20,
    isNat1: rollItem.isNat1,
    isCritDamage: rollItem.isCritDamage
  });

  if (/initiative/i.test(`${rollItem.title || ''} ${rollItem.label || ''}`)) {
    if (!getInitiativeState(_session.sharedDoc).bannerActive) return;
    const isMonsterRoll = Boolean(rollItem.isMonsterRoll) || /monster/i.test(String(rollItem.label || ''));
    if (isMonsterRoll) {
      const cleanName = String(rollItem.charName || actor || 'Monster').trim();
      const existing = findMatchingMonsterInitEntry(getInitiativeState(_session.sharedDoc).entries, cleanName);
      if (existing) {
        upsertInitiativeEntry(_session.sharedDoc, {
          id: existing.id,
          name: existing.name,
          init: Number(rollItem.total) || 0,
          type: 'npc'
        });
      } else {
        const dbMons = (app && app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
        const mon = dbMons.find((m) => m && m.name && m.name.toLowerCase() === cleanName.toLowerCase()) || null;
        const hpMatch = mon && String(mon.hp || '').match(/\d+/);
        upsertInitiativeEntry(_session.sharedDoc, {
          id: `npc_roll_${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
          name: cleanName,
          init: Number(rollItem.total) || 0,
          initMod: mon ? Math.floor(((Number(mon.dex) || 10) - 10) / 2) : 0,
          hp: hpMatch ? Math.max(1, parseInt(hpMatch[0], 10) || 10) : null,
          maxHp: hpMatch ? Math.max(1, parseInt(hpMatch[0], 10) || 10) : null,
          ac: mon ? (Number(mon.ac) || null) : null,
          type: 'npc',
          monsterName: mon ? mon.name : cleanName
        });
      }
    } else {
      const card = linkedCh ? buildPartyCardSnapshot(linkedCh, app, _session.record.playerName) : null;
      upsertInitiativeEntry(_session.sharedDoc, {
        id: linkedCh ? `pc_${linkedCh.id}` : `init_${actor.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        name: actor,
        init: Number(rollItem.total) || 0,
        hp: card ? card.hp : null,
        maxHp: card ? card.maxHp : null,
        ac: card ? card.ac : null,
        type: (_session.record.role === 'dm' && !linkedCh) ? 'npc' : 'pc',
        charId: linkedCh ? linkedCh.id : ''
      });
    }
  }
}

export async function closeCampaignSession({ clearActiveKey = true } = {}) {
  globalThis.__hesaviOnLocalRoll = null;
  globalThis.__hesaviOnCharactersSaved = null;
  globalThis.__hesaviOnRemoteCharactersMerged = null;
  globalThis.__hesaviCampaignDiceBridge = null;
  globalThis.__hesaviCampaignSheetBridge = null;
  globalThis.__hesaviOnPersonalBlob = null;
  _localPushedRollIds.clear();
  if (typeof _unsubLocalChars === 'function') {
    try { _unsubLocalChars(); } catch (_) {}
    _unsubLocalChars = null;
  }
  if (_personalDocPushTimer) {
    clearTimeout(_personalDocPushTimer);
    _personalDocPushTimer = null;
  }
  if (_notifyTimer) {
    clearTimeout(_notifyTimer);
    _notifyTimer = null;
  }
  const prev = _session;
  _session = null;
  if (prev && prev._app && prev._app.state && Array.isArray(prev._app.state.characters)) {
    prev._app.state.characters = prev._app.state.characters.filter((c) => !(c && c._campaignRemote));
  }
  if (clearActiveKey) {
    try { globalThis.localStorage && globalThis.localStorage.removeItem(ACTIVE_CAMPAIGN_KEY); } catch (_) {}
  }
  if (prev) {
    if (prev.room) await prev.room.destroy().catch(() => {});
    if (prev.offline) prev.offline.destroy();
    if (prev.docs) await prev.docs.destroy().catch(() => {});
  }
  for (const fn of _listeners) {
    try { fn(null); } catch (_) {}
  }
  notifyDiceFeedBridge();
}

export async function openCampaignSession(record, app, { autoConnect = true, persist = true, transportFactory = null } = {}) {
  await closeCampaignSession({ clearActiveKey: false });
  const updatedRec = Object.assign({}, record, { lastOpenedAt: Date.now() });
  saveCampaignRecord(updatedRec);
  try {
    globalThis.localStorage && globalThis.localStorage.setItem(ACTIVE_CAMPAIGN_KEY, updatedRec.id);
  } catch (_) {}

  const docs = openCampaignDocs(updatedRec.roomCode, { isDM: updatedRec.role === 'dm', persist });
  initCampaignMeta(docs.sharedDoc, { id: updatedRec.roomCode, name: updatedRec.name });

  const session = {
    record: updatedRec,
    _app: app || null,
    docs,
    sharedDoc: docs.sharedDoc,
    dmOnlyDoc: docs.dmOnlyDoc,
    room: null,
    offline: null,
    statusState: 'idle',
    statusText: 'Offline Cached',
    peerCount: 0,
    isConnected: false,
    subTab: 'overview',
    offlineOfferCode: '',
    offlineAnswerCode: '',
    offlineQrSvg: ''
  };
  _session = session;

  const schedulePersonalDocPush = () => {
    if (_personalDocPushTimer || _session !== session) return;
    _personalDocPushTimer = setTimeout(() => {
      _personalDocPushTimer = null;
      if (_session !== session) return;
      if (typeof globalThis.__hesaviSyncCampaignDocToPersonal === 'function') {
        try {
          globalThis.__hesaviSyncCampaignDocToPersonal(session.record.roomCode, encodeDocState(session.sharedDoc));
        } catch (_) {}
      }
    }, 400);
  };

  const onDocUpdate = (_u, origin) => {
    notifyListeners();
    if (origin !== 'personal-sync') schedulePersonalDocPush();
    if (origin !== 'sheet-sync' && origin !== 'local-init') syncRemoteCampaignSheetsToLocal(app, session);
  };
  docs.sharedDoc.on('update', onDocUpdate);
  if (docs.dmOnlyDoc) docs.dmOnlyDoc.on('update', onDocUpdate);

  globalThis.__hesaviOnPersonalBlob = (info) => emitBlob(info);
  globalThis.__hesaviCampaignDiceBridge = {
    getCampaignName: () => getCampaignMeta(session.sharedDoc).name || session.record.name,
    getRoomCode: () => session.record.roomCode,
    isLocalRollId: (id) => Boolean(id && _localPushedRollIds.has(id)),
    isDM: () => session.record.role === 'dm',
    getDmPrivateRolls: () => Boolean(session.record.dmPrivateRolls),
    setDmPrivateRolls: (enabled) => {
      setDmPrivateRolls(enabled);
      notifyDiceFeedBridge();
    },
    getFeed: () => getSharedDiceFeed(session.sharedDoc),
    clearFeed: () => clearSharedDiceFeed(session.sharedDoc),
    getStatusState: () => session.statusState,
    getPeerCount: () => session.peerCount
  };
  globalThis.__hesaviCampaignSheetBridge = {
    isDM: () => session.record.role === 'dm',
    hasSheet: (charId) => Boolean(charId && session.sharedDoc.getMap('characterSheets').has(String(charId))),
    getSheet: (charId) => getCampaignCharacterSheet(session.sharedDoc, charId),
    saveSheet: (ch) => {
      if (!ch || !ch.id) return false;
      const existing = getCampaignCharacterSheet(session.sharedDoc, ch.id);
      const nextTs = Math.max(Date.now(), Number((existing && existing.updatedAt) || 0) + 1, Number(ch.updatedAt || 0));
      const payload = Object.assign({}, ch, { updatedAt: nextTs });
      delete payload._campaignRemote;
      upsertCampaignCharacterSheet(session.sharedDoc, payload);
      const existingCard = session.sharedDoc.getMap('roster').get(String(ch.id));
      const playerName = (existingCard && existingCard.playerName) || '';
      const card = buildPartyCardSnapshot(payload, app, playerName);
      if (card) upsertPartyRosterCard(session.sharedDoc, card);
      notifyListeners();
      return true;
    }
  };

  globalThis.__hesaviOnLocalRoll = (rollItem) => handleLocalRollHook(rollItem, app);
  if (app && typeof app.onLocalDataChanged === 'function') {
    _unsubLocalChars = app.onLocalDataChanged((kind) => {
      if (kind === 'characters' || kind === 'import') syncLocalCharactersToCampaign(app, _session);
    });
  } else {
    globalThis.__hesaviOnCharactersSaved = () => syncLocalCharactersToCampaign(app, _session);
  }
  globalThis.__hesaviOnRemoteCharactersMerged = () => syncLocalCharactersToCampaign(app, _session);

  await docs.ready;
  syncLocalCharactersToCampaign(app, session);
  syncRemoteCampaignSheetsToLocal(app, session);
  if (typeof globalThis.__hesaviSyncCampaignDocToPersonal === 'function') {
    try {
      globalThis.__hesaviSyncCampaignDocToPersonal(updatedRec.roomCode, encodeDocState(docs.sharedDoc));
    } catch (_) {}
  }

  if (autoConnect) {
    session.room = connectP2PRoom({
      roomId: `camp-${updatedRec.roomCode}`,
      secret: updatedRec.roomCode,
      doc: docs.sharedDoc, // dmOnlyDoc is NEVER passed to any transport
      transportFactory,
      onEphemeral: emitEphemeral,
      onBlob: emitBlob,
      onStatus: ({ state, peerCount, text }) => {
        if (_session !== session) return;
        session.statusState = state;
        session.peerCount = peerCount;
        session.statusText = state === 'live' ? `P2P Live • ${peerCount}` : text;
        notifyListeners();
      }
    });
    session.isConnected = true;
  }

  notifyListeners();
  notifyDiceFeedBridge();
  return session;
}

export async function toggleSessionConnection(app, { transportFactory = null } = {}) {
  if (!_session) return null;
  if (_session.room) {
    await _session.room.destroy().catch(() => {});
    _session.room = null;
    _session.isConnected = false;
    _session.peerCount = 0;
    _session.statusState = 'idle';
    _session.statusText = 'Offline Cached';
  } else {
    _session.room = connectP2PRoom({
      roomId: `camp-${_session.record.roomCode}`,
      secret: _session.record.roomCode,
      doc: _session.sharedDoc,
      transportFactory,
      onEphemeral: emitEphemeral,
      onBlob: emitBlob,
      onStatus: ({ state, peerCount, text }) => {
        if (!_session) return;
        _session.statusState = state;
        _session.peerCount = peerCount;
        _session.statusText = state === 'live' ? `P2P Live • ${peerCount}` : text;
        notifyListeners();
      }
    });
    _session.isConnected = true;
    syncLocalCharactersToCampaign(app, _session);
  }
  notifyListeners();
  return _session;
}

export function setLinkedCharacter(charId, app) {
  if (!_session) return;
  _session.record.linkedCharId = String(charId || '');
  saveCampaignRecord(_session.record, { silent: true });
  syncLocalCharactersToCampaign(app, _session);
  notifyListeners();
}

export function setDmPrivateRolls(enabled) {
  if (!_session || _session.record.role !== 'dm') return;
  _session.record.dmPrivateRolls = Boolean(enabled);
  saveCampaignRecord(_session.record, { silent: true });
  notifyListeners();
}

export async function startOfflineCampaignHost() {
  if (!_session) return null;
  if (_session.offline) _session.offline.destroy();
  _session.offline = await createOfflineQrHost(_session.sharedDoc, {
    iceServers: [],
    onEphemeral: emitEphemeral,
    onBlob: emitBlob,
    onStatus: ({ state, text }) => {
      if (!_session) return;
      _session.statusState = state;
      _session.statusText = text;
      notifyListeners();
    }
  });
  _session.offlineOfferCode = _session.offline.offerCode;
  _session.offlineAnswerCode = '';
  _session.offlineQrSvg = renderQrSvg(_session.offline.offerCode);
  notifyListeners();
  return _session.offline.offerCode;
}

export async function acceptOfflineCampaignAnswer(answerCode) {
  if (!_session || !_session.offline) return;
  await _session.offline.acceptAnswer(String(answerCode || '').trim());
}

export async function joinOfflineCampaignOffer(offerCode) {
  if (!_session) return null;
  if (_session.offline) _session.offline.destroy();
  _session.offline = await joinOfflineQrHost(String(offerCode || '').trim(), _session.sharedDoc, {
    iceServers: [],
    onEphemeral: emitEphemeral,
    onBlob: emitBlob,
    onStatus: ({ state, text }) => {
      if (!_session) return;
      _session.statusState = state;
      _session.statusText = text;
      notifyListeners();
    }
  });
  _session.offlineOfferCode = String(offerCode || '').trim();
  _session.offlineAnswerCode = _session.offline.answerCode;
  _session.offlineQrSvg = renderQrSvg(_session.offline.answerCode);
  notifyListeners();
  return _session.offline.answerCode;
}

export async function resumeActiveCampaignInBackground(app) {
  if (_session) return _session;
  try {
    const activeId = globalThis.localStorage && globalThis.localStorage.getItem(ACTIVE_CAMPAIGN_KEY);
    if (!activeId) return null;
    const rec = loadSavedCampaigns().find((c) => c.id === activeId);
    if (!rec) return null;
    return openCampaignSession(rec, app, { autoConnect: true });
  } catch (_) {
    return null;
  }
}

export { applyDocUpdate };
