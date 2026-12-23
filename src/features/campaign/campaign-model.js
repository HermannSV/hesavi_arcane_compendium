import { decodeSnapshotBytes, encodeSnapshotBytes } from '../../sync/snapshot-file.js';
import { exportBattlemapSnapshotData, importBattlemapSnapshotData } from '../battlemap/battlemap-model.js';

export const MAX_DICE_FEED = 50;
export const MAX_ROSTER_AVATAR_BYTES = 45000;
const VALID_LIST_NAMES = new Set(['quests', 'partyLoot', 'notes']);

function makeId(prefix = 'id') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function estimateStringBytes(str) {
  if (!str) return 0;
  return new TextEncoder().encode(String(str)).byteLength;
}

/**
 * Builds a compact Party Roster card snapshot reusing Hesavi's existing 5e rules helpers.
 */
export function buildPartyCardSnapshot(ch, helpers = {}, playerName = '') {
  if (!ch || !ch.id) return null;
  const getMod = typeof helpers.getMod === 'function'
    ? helpers.getMod
    : (score) => Math.floor(((Number(score) || 10) - 10) / 2);

  const totals = typeof helpers.computeTotalAbilities === 'function'
    ? helpers.computeTotalAbilities(ch)
    : Object.assign({ STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 }, ch.baseAbilities || {});

  const prof = typeof helpers.getEffectiveProfBonus === 'function'
    ? helpers.getEffectiveProfBonus(ch)
    : (2 + Math.floor((Math.max(1, Number(ch.level) || 1) - 1) / 4));

  const ac = typeof helpers.computeArmorClass === 'function'
    ? helpers.computeArmorClass(ch, totals)
    : (10 + getMod(totals.DEX));

  const bardLvl = typeof helpers.getCharClassLevel === 'function' ? helpers.getCharClassLevel(ch, 'bard') : 0;
  const percBonus = typeof helpers.getSkillBonus === 'function'
    ? helpers.getSkillBonus(ch, 'Perception', totals, prof, bardLvl >= 2)
    : getMod(totals.WIS) + ((ch.skillExpertise || []).includes('Perception') ? prof * 2 : ((ch.skillProfs || []).includes('Perception') ? prof : 0));

  const feats = typeof helpers.getAllEffectiveFeats === 'function'
    ? helpers.getAllEffectiveFeats(ch)
    : (Array.isArray(ch.feats) ? ch.feats : []);
  const hasObservant = Array.isArray(feats) && feats.some((f) => String((f && f.name) || f || '').toLowerCase().includes('observant'));

  const classSummary = typeof helpers.formatCharacterClassSummary === 'function'
    ? helpers.formatCharacterClassSummary(ch)
    : (ch.classKey || 'Adventurer');

  const rawAvatar = typeof ch.avatarDataUrl === 'string' ? ch.avatarDataUrl.trim() : '';
  const avatarDataUrl = rawAvatar && estimateStringBytes(rawAvatar) <= MAX_ROSTER_AVATAR_BYTES ? rawAvatar : '';

  return {
    id: String(ch.id),
    name: String(ch.name || 'Unnamed Hero').slice(0, 80),
    playerName: String(playerName || ch.updatedBy || '').slice(0, 50),
    classSummary: String(classSummary || '').slice(0, 80),
    level: Math.max(1, Math.min(20, Number(ch.level) || 1)),
    hp: Math.max(0, Number(ch.currentHp !== undefined ? ch.currentHp : ch.maxHp) || 0),
    maxHp: Math.max(1, Number(ch.maxHp) || 10),
    tempHp: Math.max(0, Number(ch.tempHp) || 0),
    ac: Math.max(0, Number(ac) || 10),
    passivePerception: 10 + (Number(percBonus) || 0) + (hasObservant ? 5 : 0),
    conditions: Array.isArray(ch.conditions) ? ch.conditions.filter((x) => typeof x === 'string').slice(0, 12) : [],
    inspiration: Boolean(ch.inspiration),
    avatarDataUrl,
    updatedAt: Number(ch.updatedAt || Date.now())
  };
}

// ============================================================================
// Shared Campaign Document Operations (synced across DM & Players)
// ============================================================================

export function initCampaignMeta(sharedDoc, { id, name }) {
  const meta = sharedDoc.getMap('meta');
  sharedDoc.transact(() => {
    if (!meta.has('id') && id) meta.set('id', String(id));
    if (!meta.has('name') && name) meta.set('name', String(name).trim().slice(0, 100));
    if (!meta.has('updatedAt')) meta.set('updatedAt', Date.now());
  }, 'local-init');
}

export function getCampaignMeta(sharedDoc) {
  const meta = sharedDoc.getMap('meta');
  return {
    id: String(meta.get('id') || ''),
    name: String(meta.get('name') || 'Campaign'),
    updatedAt: Number(meta.get('updatedAt') || 0)
  };
}

export function upsertPartyRosterCard(sharedDoc, card) {
  if (!card || !card.id) return;
  const roster = sharedDoc.getMap('roster');
  const existing = roster.get(card.id);
  if (existing && Number(existing.updatedAt || 0) > Number(card.updatedAt || 0)) return;
  sharedDoc.transact(() => {
    roster.set(card.id, card);
    sharedDoc.getMap('meta').set('updatedAt', Date.now());
  });
}

export function removePartyRosterCard(sharedDoc, charId) {
  if (!charId) return;
  sharedDoc.getMap('roster').delete(String(charId));
}

export function getPartyRoster(sharedDoc) {
  const list = [];
  sharedDoc.getMap('roster').forEach((card) => {
    if (card && card.id) list.push(card);
  });
  return list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

export function pushSharedDiceRoll(sharedDoc, roll) {
  if (!roll) return null;
  const feed = sharedDoc.getArray('diceFeed');
  const entry = {
    id: roll.id || makeId('roll'),
    ts: Number(roll.ts || Date.now()),
    timeDisplay: String(roll.timeDisplay || ''),
    actor: String(roll.actor || roll.charName || 'Adventurer').slice(0, 60),
    title: String(roll.title || 'Dice Roll').slice(0, 100),
    label: String(roll.label || 'Roll').slice(0, 40),
    formula: String(roll.formula || '').slice(0, 200),
    total: roll.total !== undefined ? roll.total : 0,
    tone: String(roll.tone || 'normal'),
    isNat20: Boolean(roll.isNat20),
    isNat1: Boolean(roll.isNat1),
    isCritDamage: Boolean(roll.isCritDamage)
  };
  sharedDoc.transact(() => {
    feed.insert(0, [entry]);
    if (feed.length > MAX_DICE_FEED) {
      feed.delete(MAX_DICE_FEED, feed.length - MAX_DICE_FEED);
    }
  });
  return entry;
}

export function getSharedDiceFeed(sharedDoc) {
  return sharedDoc.getArray('diceFeed').toArray();
}

function sortInitiativeEntries(entries) {
  return entries.slice().sort((a, b) => {
    const diff = (Number(b.init) || 0) - (Number(a.init) || 0);
    if (diff !== 0) return diff;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

export function getInitiativeState(sharedDoc) {
  const initMap = sharedDoc.getMap('initiative');
  const entries = sortInitiativeEntries(Array.isArray(initMap.get('entries')) ? initMap.get('entries') : []);
  const round = Math.max(1, Number(initMap.get('round') || 1));
  const rawIdx = Number(initMap.get('activeIndex') || 0);
  const activeIndex = entries.length > 0 ? Math.min(entries.length - 1, Math.max(0, rawIdx)) : 0;
  return { round, activeIndex, entries };
}

export function computeMonsterInitBonus(monster) {
  return Math.floor(((Number(monster && monster.dex) || 10) - 10) / 2);
}

export function nextInitiativeMonsterLabel(entries, baseName) {
  const clean = String(baseName || '').trim();
  if (!clean) return 'Monster';
  const taken = new Set((entries || []).map((e) => String((e && e.name) || '').trim().toLowerCase()));
  if (!taken.has(clean.toLowerCase())) return clean;
  let n = 2;
  while (taken.has(`${clean.toLowerCase()} ${n}`)) n++;
  return `${clean} ${n}`;
}

export function upsertInitiativeEntry(sharedDoc, raw) {
  if (!raw || !raw.name) return null;
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const activeId = cur.entries[cur.activeIndex] ? cur.entries[cur.activeIndex].id : null;
  const id = String(raw.id || makeId('init'));
  const entry = {
    id,
    name: String(raw.name).trim().slice(0, 80),
    init: Number(raw.init) || 0,
    hp: raw.hp !== undefined && raw.hp !== null ? Math.max(0, Number(raw.hp) || 0) : null,
    maxHp: raw.maxHp !== undefined && raw.maxHp !== null ? Math.max(1, Number(raw.maxHp) || 1) : null,
    ac: raw.ac !== undefined && raw.ac !== null ? Math.max(0, Number(raw.ac) || 0) : null,
    type: raw.type === 'npc' ? 'npc' : 'pc',
    charId: raw.charId ? String(raw.charId) : '',
    monsterName: raw.monsterName ? String(raw.monsterName).trim().slice(0, 80) : ''
  };
  const nextList = sortInitiativeEntries([
    ...cur.entries.filter((e) => e.id !== id && (!entry.charId || e.charId !== entry.charId)),
    entry
  ]);
  const nextIdx = activeId ? Math.max(0, nextList.findIndex((e) => e.id === activeId)) : 0;
  sharedDoc.transact(() => {
    initMap.set('entries', nextList);
    initMap.set('activeIndex', nextIdx);
    if (!initMap.has('round')) initMap.set('round', 1);
  });
  return entry;
}

export function updateInitiativeHp(sharedDoc, id, deltaOrVal, isDelta = true) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const nextList = cur.entries.map((e) => {
    if (e.id !== id) return e;
    const base = Number(e.hp || 0);
    const max = e.maxHp ? Number(e.maxHp) : 9999;
    const nextHp = isDelta ? base + Number(deltaOrVal || 0) : Number(deltaOrVal || 0);
    return Object.assign({}, e, { hp: Math.max(0, Math.min(max, nextHp)) });
  });
  initMap.set('entries', nextList);
}

export function removeInitiativeEntry(sharedDoc, id) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const activeId = cur.entries[cur.activeIndex] ? cur.entries[cur.activeIndex].id : null;
  const nextList = cur.entries.filter((e) => e.id !== id);
  const nextIdx = nextList.length === 0
    ? 0
    : (activeId && activeId !== id
      ? Math.max(0, nextList.findIndex((e) => e.id === activeId))
      : Math.min(cur.activeIndex, nextList.length - 1));
  sharedDoc.transact(() => {
    initMap.set('entries', nextList);
    initMap.set('activeIndex', nextIdx);
  });
}

export function advanceInitiativeTurn(sharedDoc, delta = 1) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  if (cur.entries.length === 0) return cur;
  let nextIdx = cur.activeIndex + (delta >= 0 ? 1 : -1);
  let nextRound = cur.round;
  if (nextIdx >= cur.entries.length) {
    nextIdx = 0;
    nextRound += 1;
  } else if (nextIdx < 0) {
    if (nextRound > 1) {
      nextIdx = cur.entries.length - 1;
      nextRound -= 1;
    } else {
      nextIdx = 0;
    }
  }
  sharedDoc.transact(() => {
    initMap.set('activeIndex', nextIdx);
    initMap.set('round', nextRound);
  });
  return { round: nextRound, activeIndex: nextIdx, entries: cur.entries };
}

export function clearInitiative(sharedDoc) {
  const initMap = sharedDoc.getMap('initiative');
  sharedDoc.transact(() => {
    initMap.set('entries', []);
    initMap.set('activeIndex', 0);
    initMap.set('round', 1);
  });
}

function assertListName(listName) {
  if (!VALID_LIST_NAMES.has(listName)) throw new Error(`Invalid shared list: ${listName}`);
}

export function getSharedList(sharedDoc, listName) {
  assertListName(listName);
  return sharedDoc.getArray(listName).toArray();
}

export function addSharedListItem(sharedDoc, listName, item) {
  assertListName(listName);
  if (!item || !String(item.title || item.name || '').trim()) return null;
  const entry = Object.assign({ id: makeId(listName), createdAt: Date.now() }, item);
  if (listName === 'quests') {
    entry.title = String(item.title || '').trim().slice(0, 120);
    entry.details = String(item.details || '').trim().slice(0, 500);
    entry.done = Boolean(item.done);
  } else if (listName === 'partyLoot') {
    entry.name = String(item.name || '').trim().slice(0, 120);
    entry.qty = Math.max(1, Number(item.qty) || 1);
    entry.notes = String(item.notes || '').trim().slice(0, 300);
  } else if (listName === 'notes') {
    entry.title = String(item.title || '').trim().slice(0, 120);
    entry.body = String(item.body || '').trim().slice(0, 2000);
  }
  sharedDoc.getArray(listName).insert(0, [entry]);
  return entry;
}

export function toggleQuestDone(sharedDoc, questId) {
  const arr = sharedDoc.getArray('quests');
  const items = arr.toArray();
  const idx = items.findIndex((q) => q && q.id === questId);
  if (idx === -1) return;
  const updated = Object.assign({}, items[idx], { done: !items[idx].done });
  sharedDoc.transact(() => {
    arr.delete(idx, 1);
    arr.insert(idx, [updated]);
  });
}

export function updateLootQty(sharedDoc, itemId, delta) {
  const arr = sharedDoc.getArray('partyLoot');
  const items = arr.toArray();
  const idx = items.findIndex((it) => it && it.id === itemId);
  if (idx === -1) return;
  const nextQty = Math.max(0, (Number(items[idx].qty) || 0) + Number(delta || 0));
  sharedDoc.transact(() => {
    arr.delete(idx, 1);
    if (nextQty > 0) arr.insert(idx, [Object.assign({}, items[idx], { qty: nextQty })]);
  });
}

export function removeSharedListItem(sharedDoc, listName, itemId) {
  assertListName(listName);
  const arr = sharedDoc.getArray(listName);
  const idx = arr.toArray().findIndex((it) => it && it.id === itemId);
  if (idx !== -1) arr.delete(idx, 1);
}

// ============================================================================
// DM-Only Local Document Operations (NEVER transmitted to players)
// ============================================================================

export function getDmPrivateNotes(dmOnlyDoc) {
  if (!dmOnlyDoc) return '';
  return String(dmOnlyDoc.getMap('dm').get('privateNotes') || '');
}

export function setDmPrivateNotes(dmOnlyDoc, text) {
  if (!dmOnlyDoc) return;
  dmOnlyDoc.getMap('dm').set('privateNotes', String(text || ''));
}

export function upsertHiddenMonster(dmOnlyDoc, raw) {
  if (!dmOnlyDoc || !raw || !raw.name) return null;
  const id = String(raw.id || makeId('hid'));
  const maxHp = Math.max(1, Number(raw.maxHp !== undefined ? raw.maxHp : raw.hp) || 10);
  const hp = Math.max(0, Math.min(maxHp, Number(raw.hp !== undefined ? raw.hp : maxHp) || maxHp));
  const entry = {
    id,
    name: String(raw.name).trim().slice(0, 80),
    cr: String(raw.cr || '').slice(0, 12),
    ac: Math.max(0, Number(raw.ac) || 10),
    hp,
    maxHp,
    init: Number(raw.init) || 0,
    monsterKey: String(raw.monsterKey || ''),
    privateNotes: String(raw.privateNotes || '').slice(0, 500)
  };
  dmOnlyDoc.getMap('hiddenMonsters').set(id, entry);
  return entry;
}

export function updateHiddenMonsterHp(dmOnlyDoc, id, delta) {
  if (!dmOnlyDoc) return;
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const cur = map.get(id);
  if (!cur) return;
  const nextHp = Math.max(0, Math.min(Number(cur.maxHp || 9999), Number(cur.hp || 0) + Number(delta || 0)));
  map.set(id, Object.assign({}, cur, { hp: nextHp }));
}

export function removeHiddenMonster(dmOnlyDoc, id) {
  if (!dmOnlyDoc) return;
  dmOnlyDoc.getMap('hiddenMonsters').delete(id);
}

export function getHiddenMonsters(dmOnlyDoc) {
  if (!dmOnlyDoc) return [];
  const out = [];
  dmOnlyDoc.getMap('hiddenMonsters').forEach((m) => { if (m && m.id) out.push(m); });
  return out.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

/**
 * Reveals a hidden monster to players by pushing only its public combat stats
 * (explicitly omitting privateNotes) into sharedDoc initiative, then removing it from dmOnlyDoc.
 */
export function revealHiddenMonster(dmOnlyDoc, sharedDoc, monsterId) {
  if (!dmOnlyDoc || !sharedDoc) return null;
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const mon = map.get(monsterId);
  if (!mon) return null;
  const publicEntry = upsertInitiativeEntry(sharedDoc, {
    id: `npc_${mon.id}`,
    name: mon.name,
    init: mon.init,
    hp: mon.hp,
    maxHp: mon.maxHp,
    ac: mon.ac,
    type: 'npc',
    monsterName: mon.name
  });
  map.delete(monsterId);
  return publicEntry;
}

// ============================================================================
// Portable .hesavi-campaign Snapshot Helpers (Shared Doc ONLY)
// ============================================================================

export function exportCampaignSnapshotData(sharedDoc) {
  return {
    meta: getCampaignMeta(sharedDoc),
    roster: getPartyRoster(sharedDoc),
    diceFeed: getSharedDiceFeed(sharedDoc),
    initiative: getInitiativeState(sharedDoc),
    quests: getSharedList(sharedDoc, 'quests'),
    partyLoot: getSharedList(sharedDoc, 'partyLoot'),
    notes: getSharedList(sharedDoc, 'notes'),
    battlemap: exportBattlemapSnapshotData(sharedDoc)
  };
}

export function importCampaignSnapshotData(sharedDoc, snap) {
  if (!snap || typeof snap !== 'object') return;
  sharedDoc.transact(() => {
    if (snap.meta && typeof snap.meta === 'object') {
      const meta = sharedDoc.getMap('meta');
      if (snap.meta.id && !meta.has('id')) meta.set('id', String(snap.meta.id));
      if (snap.meta.name) meta.set('name', String(snap.meta.name).slice(0, 100));
      meta.set('updatedAt', Math.max(Number(meta.get('updatedAt') || 0), Number(snap.meta.updatedAt || Date.now())));
    }
    if (Array.isArray(snap.roster)) {
      const roster = sharedDoc.getMap('roster');
      snap.roster.forEach((card) => {
        if (!card || !card.id) return;
        const cur = roster.get(card.id);
        if (!cur || Number(card.updatedAt || 0) >= Number(cur.updatedAt || 0)) {
          roster.set(card.id, card);
        }
      });
    }
    if (snap.initiative && typeof snap.initiative === 'object') {
      const initMap = sharedDoc.getMap('initiative');
      initMap.set('round', Math.max(1, Number(snap.initiative.round || 1)));
      initMap.set('activeIndex', Math.max(0, Number(snap.initiative.activeIndex || 0)));
      initMap.set('entries', sortInitiativeEntries(Array.isArray(snap.initiative.entries) ? snap.initiative.entries : []));
    }
    ['quests', 'partyLoot', 'notes'].forEach((listName) => {
      if (!Array.isArray(snap[listName])) return;
      const arr = sharedDoc.getArray(listName);
      const seen = new Set(arr.toArray().map((x) => x && x.id).filter(Boolean));
      const toAdd = snap[listName].filter((x) => x && (!x.id || !seen.has(x.id)));
      if (toAdd.length > 0) arr.push(toAdd);
    });
    if (Array.isArray(snap.diceFeed)) {
      const feed = sharedDoc.getArray('diceFeed');
      const seen = new Set(feed.toArray().map((x) => x && x.id).filter(Boolean));
      const merged = [...feed.toArray(), ...snap.diceFeed.filter((x) => x && x.id && !seen.has(x.id))]
        .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
        .slice(0, MAX_DICE_FEED);
      if (feed.length > 0) feed.delete(0, feed.length);
      if (merged.length > 0) feed.insert(0, merged);
    }
    if (snap.battlemap && typeof snap.battlemap === 'object') {
      importBattlemapSnapshotData(sharedDoc, snap.battlemap);
    }
  }, 'snapshot-import');
}

export function encodeCampaignSnapshot(sharedDoc) {
  return encodeSnapshotBytes('campaign', exportCampaignSnapshotData(sharedDoc));
}

export async function decodeCampaignSnapshot(bytes) {
  const env = await decodeSnapshotBytes(bytes);
  if (env.type !== 'campaign') {
    throw new Error('Selected file is not a campaign snapshot.');
  }
  return env;
}
