import { openCampaignDocs } from '../../sync/crdt-store.js';
import { connectP2PRoom } from '../../sync/p2p-transport.js';
import { createOfflineQrHost, joinOfflineQrHost, renderQrSvg } from '../../sync/offline-qr-transport.js';
import {
  buildPartyCardSnapshot,
  initCampaignMeta,
  pushSharedDiceRoll,
  upsertInitiativeEntry,
  upsertPartyRosterCard
} from './campaign-model.js';

export const CAMPAIGNS_LIST_KEY = 'dnd5e_companion_campaigns_v1';
export const ACTIVE_CAMPAIGN_KEY = 'dnd5e_companion_active_campaign_v1';

let _session = null;
let _notifyTimer = null;
let _unsubLocalChars = null;
const _listeners = new Set();
const _ephemeralListeners = new Set();
const _blobListeners = new Set();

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

function notifyListeners() {
  if (_notifyTimer) return;
  _notifyTimer = setTimeout(() => {
    _notifyTimer = null;
    for (const fn of _listeners) {
      try { fn(_session); } catch (_) {}
    }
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

export function saveCampaignRecord(rec) {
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
    lastOpenedAt: Number(rec.lastOpenedAt || Date.now())
  };
  const idx = list.findIndex((c) => c.id === clean.id);
  if (idx >= 0) list[idx] = clean;
  else list.unshift(clean);
  try {
    globalThis.localStorage && globalThis.localStorage.setItem(CAMPAIGNS_LIST_KEY, JSON.stringify(list));
  } catch (_) {}
  return list;
}

export function deleteSavedCampaign(id) {
  const next = loadSavedCampaigns().filter((c) => c.id !== id);
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.setItem(CAMPAIGNS_LIST_KEY, JSON.stringify(next));
      if (globalThis.localStorage.getItem(ACTIVE_CAMPAIGN_KEY) === id) {
        globalThis.localStorage.removeItem(ACTIVE_CAMPAIGN_KEY);
      }
    }
  } catch (_) {}
  return next;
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

function syncLinkedCharacterToRoster(app, session) {
  if (!session || !session.sharedDoc || !app || !app.state) return;
  const charId = session.record.linkedCharId;
  if (!charId) return;
  const ch = (app.state.characters || []).find((c) => c && c.id === charId);
  if (!ch) return;
  const card = buildPartyCardSnapshot(ch, app, session.record.playerName);
  if (card) upsertPartyRosterCard(session.sharedDoc, card);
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
    const isMonsterRoll = Boolean(rollItem.isMonsterRoll) || /monster/i.test(String(rollItem.label || ''));
    if (isMonsterRoll) {
      const cleanName = String(rollItem.charName || actor || 'Monster').trim();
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
  if (typeof _unsubLocalChars === 'function') {
    try { _unsubLocalChars(); } catch (_) {}
    _unsubLocalChars = null;
  }
  if (_notifyTimer) {
    clearTimeout(_notifyTimer);
    _notifyTimer = null;
  }
  const prev = _session;
  _session = null;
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

  const onDocUpdate = () => notifyListeners();
  docs.sharedDoc.on('update', onDocUpdate);
  if (docs.dmOnlyDoc) docs.dmOnlyDoc.on('update', onDocUpdate);

  globalThis.__hesaviOnLocalRoll = (rollItem) => handleLocalRollHook(rollItem, app);
  if (app && typeof app.onLocalDataChanged === 'function') {
    _unsubLocalChars = app.onLocalDataChanged((kind) => {
      if (kind === 'characters' || kind === 'import') syncLinkedCharacterToRoster(app, _session);
    });
  } else {
    globalThis.__hesaviOnCharactersSaved = () => syncLinkedCharacterToRoster(app, _session);
  }
  globalThis.__hesaviOnRemoteCharactersMerged = () => syncLinkedCharacterToRoster(app, _session);

  await docs.ready;
  syncLinkedCharacterToRoster(app, session);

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
    syncLinkedCharacterToRoster(app, _session);
  }
  notifyListeners();
  return _session;
}

export function setLinkedCharacter(charId, app) {
  if (!_session) return;
  _session.record.linkedCharId = String(charId || '');
  saveCampaignRecord(_session.record);
  syncLinkedCharacterToRoster(app, _session);
  notifyListeners();
}

export function setDmPrivateRolls(enabled) {
  if (!_session || _session.record.role !== 'dm') return;
  _session.record.dmPrivateRolls = Boolean(enabled);
  saveCampaignRecord(_session.record);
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
