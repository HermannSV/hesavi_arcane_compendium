import { decodeSnapshotBytes, encodeSnapshotBytes } from '../../sync/snapshot-file.js';
import { deleteBattlemapTokensByInitId, exportBattlemapSnapshotData, importBattlemapSnapshotData } from '../battlemap/battlemap-model.js';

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

  const invBonus = typeof helpers.getSkillBonus === 'function'
    ? helpers.getSkillBonus(ch, 'Investigation', totals, prof, bardLvl >= 2)
    : getMod(totals.INT) + ((ch.skillExpertise || []).includes('Investigation') ? prof * 2 : ((ch.skillProfs || []).includes('Investigation') ? prof : 0));

  const insBonus = typeof helpers.getSkillBonus === 'function'
    ? helpers.getSkillBonus(ch, 'Insight', totals, prof, bardLvl >= 2)
    : getMod(totals.WIS) + ((ch.skillExpertise || []).includes('Insight') ? prof * 2 : ((ch.skillProfs || []).includes('Insight') ? prof : 0));

  const feats = typeof helpers.getAllEffectiveFeats === 'function'
    ? helpers.getAllEffectiveFeats(ch)
    : (Array.isArray(ch.feats) ? ch.feats : []);
  const hasObservant = Array.isArray(feats) && feats.some((f) => String((f && f.name) || f || '').toLowerCase().includes('observant'));

  const classSummary = typeof helpers.formatCharacterClassSummary === 'function'
    ? helpers.formatCharacterClassSummary(ch)
    : (ch.classKey || 'Adventurer');

  let raceObj = null;
  let subraceObj = null;
  if (typeof helpers.getRaceObj === 'function' && ch.raceKey) {
    try {
      raceObj = helpers.getRaceObj(ch.raceKey) || null;
      if (raceObj && typeof helpers.getSubraceObj === 'function' && ch.subraceKey) {
        subraceObj = helpers.getSubraceObj(raceObj, ch.subraceKey) || null;
      }
    } catch (_) {}
  }
  const raceName = String((subraceObj && subraceObj.name) || (raceObj && raceObj.name) || ch.raceName || '').trim().slice(0, 60);

  let magicBenefits = {};
  if (typeof helpers.computeActiveMagicItemBenefits === 'function') {
    try {
      magicBenefits = helpers.computeActiveMagicItemBenefits(ch) || {};
    } catch (_) {}
  }
  const cs = ch.customSenses && typeof ch.customSenses === 'object' ? ch.customSenses : {};
  const baseDv = Math.max(
    Number((raceObj && raceObj.darkvision) || 0),
    Number((subraceObj && subraceObj.darkvision) || 0),
    Number(magicBenefits.darkvisionSet || 0),
    Number(cs.darkvision || 0)
  );
  const totalDv = (baseDv > 0 ? baseDv : 0) + Number(magicBenefits.darkvisionBonus || 0);
  const totalBs = Number(cs.blindsight || 0);
  const totalTs = Number(cs.tremorsense || 0);
  const totalTru = Math.max(Number(magicBenefits.truesight || 0), Number(cs.truesight || 0));
  const senses = [];
  if (totalDv > 0) senses.push(`Darkvision ${totalDv} ft.`);
  if (totalBs > 0) senses.push(`Blindsight ${totalBs} ft.`);
  if (totalTs > 0) senses.push(`Tremorsense ${totalTs} ft.`);
  if (totalTru > 0) senses.push(`Truesight ${totalTru} ft.`);

  const cleanConditions = Array.isArray(ch.conditions) ? ch.conditions.filter((x) => typeof x === 'string').slice(0, 12) : [];
  let exhaustionLevel = Math.max(0, Math.min(6, Number(ch.exhaustionLevel) || 0));
  if (exhaustionLevel === 0) {
    if (cleanConditions.some((c) => /exhaustion\s*6/i.test(c))) exhaustionLevel = 6;
    else if (cleanConditions.some((c) => /exhaustion\s*5/i.test(c))) exhaustionLevel = 5;
    else if (cleanConditions.some((c) => /exhaustion\s*4/i.test(c))) exhaustionLevel = 4;
    else if (cleanConditions.some((c) => /exhaustion\s*3/i.test(c))) exhaustionLevel = 3;
    else if (cleanConditions.some((c) => /exhaustion\s*2/i.test(c))) exhaustionLevel = 2;
    else if (cleanConditions.some((c) => /exhaustion\s*1/i.test(c))) exhaustionLevel = 1;
  }

  const rawAvatar = typeof ch.avatarDataUrl === 'string' ? ch.avatarDataUrl.trim() : '';
  const avatarDataUrl = rawAvatar && estimateStringBytes(rawAvatar) <= MAX_ROSTER_AVATAR_BYTES ? rawAvatar : '';

  return {
    id: String(ch.id),
    name: String(ch.name || 'Unnamed Hero').slice(0, 80),
    playerName: String(playerName || ch.updatedBy || '').slice(0, 50),
    raceName,
    classSummary: String(classSummary || '').slice(0, 120),
    level: Math.max(1, Math.min(20, Number(ch.level) || 1)),
    hp: Math.max(0, Number(ch.currentHp !== undefined ? ch.currentHp : ch.maxHp) || 0),
    maxHp: Math.max(1, Number(ch.maxHp) || 10),
    tempHp: Math.max(0, Number(ch.tempHp) || 0),
    ac: Math.max(0, Number(ac) || 10),
    passivePerception: 10 + (Number(percBonus) || 0) + (hasObservant ? 5 : 0),
    passiveInvestigation: 10 + (Number(invBonus) || 0) + (hasObservant ? 5 : 0),
    passiveInsight: 10 + (Number(insBonus) || 0),
    exhaustionLevel,
    senses: senses.slice(0, 4),
    conditions: cleanConditions,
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
    summary: String(meta.get('summary') || ''),
    updatedAt: Number(meta.get('updatedAt') || 0)
  };
}

export function setCampaignSummary(sharedDoc, summary) {
  if (!sharedDoc) return '';
  const clean = String(summary || '').trim().slice(0, 4000);
  const meta = sharedDoc.getMap('meta');
  sharedDoc.transact(() => {
    meta.set('summary', clean);
    meta.set('updatedAt', Date.now());
  });
  return clean;
}

function sameJson(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (_) {
    return false;
  }
}

export function syncCharacterVitalsToInitiative(sharedDoc, card) {
  if (!sharedDoc || !card || !card.id) return false;
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  let changed = false;
  const nextList = cur.entries.map((e) => {
    if (!e.charId || e.charId !== card.id) return e;
    if (e.name === card.name && e.hp === card.hp && e.maxHp === card.maxHp && e.ac === card.ac) {
      return e;
    }
    changed = true;
    return Object.assign({}, e, {
      name: card.name,
      hp: card.hp,
      maxHp: card.maxHp,
      ac: card.ac
    });
  });
  if (changed) initMap.set('entries', nextList);
  return changed;
}

export function upsertPartyRosterCard(sharedDoc, card) {
  if (!card || !card.id) return;
  const roster = sharedDoc.getMap('roster');
  const existing = roster.get(card.id);
  if (existing && Number(existing.updatedAt || 0) > Number(card.updatedAt || 0)) return;
  const nextCard = Object.assign({}, card, {
    disabled: card.disabled !== undefined ? Boolean(card.disabled) : Boolean(existing && existing.disabled)
  });
  const changed = !existing || !sameJson(existing, nextCard);
  sharedDoc.transact(() => {
    if (changed) {
      roster.set(nextCard.id, nextCard);
      sharedDoc.getMap('meta').set('updatedAt', Date.now());
    }
    syncCharacterVitalsToInitiative(sharedDoc, nextCard);
  });
}

export function setPartyRosterDisabled(sharedDoc, charId, disabled) {
  if (!sharedDoc || !charId) return null;
  const roster = sharedDoc.getMap('roster');
  const cur = roster.get(String(charId));
  if (!cur) return null;
  const updated = Object.assign({}, cur, {
    disabled: Boolean(disabled),
    updatedAt: Math.max(Date.now(), Number(cur.updatedAt || 0) + 1)
  });
  upsertPartyRosterCard(sharedDoc, updated);
  return updated;
}

export function updatePartyRosterHp(sharedDoc, charId, delta) {
  if (!sharedDoc || !charId) return null;
  const cur = sharedDoc.getMap('roster').get(String(charId));
  if (!cur) return null;
  const maxHp = Math.max(1, Number(cur.maxHp || 9999));
  const nextHp = Math.max(0, Math.min(maxHp, Number(cur.hp || 0) + Number(delta || 0)));
  const updated = Object.assign({}, cur, {
    hp: nextHp,
    updatedAt: Math.max(Date.now(), Number(cur.updatedAt || 0) + 1)
  });
  upsertPartyRosterCard(sharedDoc, updated);
  return updated;
}

export function removePartyRosterCard(sharedDoc, charId, dmOnlyDoc = null) {
  if (!sharedDoc || !charId) return;
  const id = String(charId);
  const roster = sharedDoc.getMap('roster');
  const existingCard = roster.get(id);
  const cardName = existingCard && existingCard.name ? String(existingCard.name).trim().toLowerCase() : '';
  const removedInitIds = new Set([`pc_${id}`]);
  sharedDoc.transact(() => {
    roster.delete(id);
    sharedDoc.getMap('characterSheets').delete(id);
    const initMap = sharedDoc.getMap('initiative');
    const cur = getInitiativeState(sharedDoc);
    const activeId = cur.entries[cur.activeIndex] ? cur.entries[cur.activeIndex].id : null;
    const nextEntries = cur.entries.filter((e) => {
      if (!e) return false;
      const matchChar = Boolean(e.charId && String(e.charId) === id);
      const matchPcId = e.id === `pc_${id}`;
      const matchName = Boolean(cardName && e.type === 'pc' && !e.charId && String(e.name || '').trim().toLowerCase() === cardName);
      if (matchChar || matchPcId || matchName) {
        if (e.id) removedInitIds.add(String(e.id));
        return false;
      }
      return true;
    });
    if (nextEntries.length !== cur.entries.length) {
      const nextIdx = activeId ? Math.max(0, nextEntries.findIndex((e) => e.id === activeId)) : 0;
      initMap.set('entries', nextEntries);
      initMap.set('activeIndex', nextIdx);
    }
    removedInitIds.forEach((initId) => {
      deleteBattlemapTokensByInitId(sharedDoc, dmOnlyDoc, initId, { charId: id });
    });
    sharedDoc.getMap('meta').set('updatedAt', Date.now());
  });
}

export function getPartyRoster(sharedDoc) {
  const list = [];
  sharedDoc.getMap('roster').forEach((card) => {
    if (card && card.id) list.push(card);
  });
  return list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

export function getActivePartyRoster(sharedDoc) {
  return getPartyRoster(sharedDoc).filter((c) => !c.disabled);
}

// ============================================================================
// Synced Full Campaign Character Sheets (sharedDoc)
// ============================================================================

function cloneSheetForSync(ch) {
  if (!ch || !ch.id) return null;
  let copy;
  try {
    copy = JSON.parse(JSON.stringify(ch));
  } catch (_) {
    return null;
  }
  delete copy._campaignRemote;
  const rawAvatar = typeof copy.avatarDataUrl === 'string' ? copy.avatarDataUrl.trim() : '';
  if (rawAvatar && estimateStringBytes(rawAvatar) > MAX_ROSTER_AVATAR_BYTES) {
    copy.avatarDataUrl = '';
  }
  copy.updatedAt = Number(copy.updatedAt || Date.now());
  return copy;
}

export function upsertCampaignCharacterSheet(sharedDoc, ch) {
  if (!sharedDoc || !ch || !ch.id) return false;
  const copy = cloneSheetForSync(ch);
  if (!copy) return false;
  const sheets = sharedDoc.getMap('characterSheets');
  const existing = sheets.get(String(copy.id));
  if (existing && Number(existing.updatedAt || 0) > Number(copy.updatedAt || 0)) return false;
  if (existing && sameJson(existing, copy)) return false;
  sharedDoc.transact(() => {
    sheets.set(String(copy.id), copy);
    sharedDoc.getMap('meta').set('updatedAt', Date.now());
  }, 'sheet-sync');
  return true;
}

export function getCampaignCharacterSheet(sharedDoc, charId) {
  if (!sharedDoc || !charId) return null;
  const raw = sharedDoc.getMap('characterSheets').get(String(charId));
  if (!raw || !raw.id) return null;
  try {
    return JSON.parse(JSON.stringify(raw));
  } catch (_) {
    return null;
  }
}

export function getAllCampaignCharacterSheets(sharedDoc) {
  if (!sharedDoc) return [];
  const out = [];
  sharedDoc.getMap('characterSheets').forEach((sheet) => {
    if (sheet && sheet.id) out.push(sheet);
  });
  return out;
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

export function clearSharedDiceFeed(sharedDoc) {
  const feed = sharedDoc.getArray('diceFeed');
  if (feed.length > 0) {
    sharedDoc.transact(() => {
      feed.delete(0, feed.length);
    });
  }
}

function parseNullableInit(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function sortInitiativeEntries(entries) {
  return entries.slice().sort((a, b) => {
    const aHas = a.init !== null && a.init !== undefined && Number.isFinite(Number(a.init));
    const bHas = b.init !== null && b.init !== undefined && Number.isFinite(Number(b.init));
    if (aHas && !bHas) return -1;
    if (!aHas && bHas) return 1;
    if (aHas && bHas) {
      const diff = Number(b.init) - Number(a.init);
      if (diff !== 0) return diff;
    }
    const modDiff = (Number(b.initMod) || 0) - (Number(a.initMod) || 0);
    if (modDiff !== 0) return modDiff;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

const CR_XP_TABLE = {
  '0': 10, '1/8': 25, '0.125': 25, '1/4': 50, '0.25': 50, '1/2': 100, '0.5': 100,
  '1': 200, '2': 450, '3': 700, '4': 1100, '5': 1800, '6': 2300, '7': 2900, '8': 3900,
  '9': 5000, '10': 5900, '11': 7200, '12': 8400, '13': 10000, '14': 11500, '15': 13000,
  '16': 15000, '17': 18000, '18': 20000, '19': 22000, '20': 25000, '21': 33000, '22': 41000,
  '23': 50000, '24': 62000, '25': 75000, '26': 90000, '27': 105000, '28': 120000, '29': 135000, '30': 155000
};

const LEVEL_XP_THRESHOLDS = {
  1: [25, 50, 75, 100], 2: [50, 100, 150, 200], 3: [75, 150, 225, 400], 4: [125, 250, 375, 500],
  5: [250, 500, 750, 1100], 6: [300, 600, 900, 1400], 7: [350, 750, 1100, 1700], 8: [450, 900, 1400, 2100],
  9: [550, 1100, 1600, 2400], 10: [600, 1200, 1900, 2800], 11: [800, 1600, 2400, 3600], 12: [1000, 2000, 3000, 4500],
  13: [1100, 2200, 3400, 5100], 14: [1250, 2500, 3800, 5700], 15: [1400, 2800, 4300, 6400], 16: [1600, 3200, 4800, 7200],
  17: [2000, 3900, 5900, 8800], 18: [2100, 4200, 6300, 9500], 19: [2400, 4900, 7300, 10900], 20: [2800, 5700, 8500, 12700]
};

export function getCombatantHealthStatus(hp, maxHp) {
  if (hp === null || hp === undefined || maxHp === null || maxHp === undefined || Number(maxHp) <= 0) return null;
  const cur = Math.max(0, Number(hp) || 0);
  const max = Math.max(1, Number(maxHp) || 1);
  if (cur <= 0) return { label: 'Down', tone: 'down', pct: 0 };
  const pct = Math.min(100, Math.round((cur / max) * 100));
  if (pct <= 25) return { label: 'Critical', tone: 'critical', pct };
  if (pct <= 50) return { label: 'Bloodied', tone: 'bloodied', pct };
  return { label: 'Healthy', tone: 'healthy', pct };
}

export function computeEncounterDifficulty(partyLevels = [], monsterCrs = []) {
  const levels = (Array.isArray(partyLevels) ? partyLevels : []).map((l) => Math.max(1, Math.min(20, Math.round(Number(l) || 1))));
  const thresholds = [0, 0, 0, 0];
  for (const lvl of levels) {
    const t = LEVEL_XP_THRESHOLDS[lvl] || LEVEL_XP_THRESHOLDS[1];
    thresholds[0] += t[0]; thresholds[1] += t[1]; thresholds[2] += t[2]; thresholds[3] += t[3];
  }
  const crs = Array.isArray(monsterCrs) ? monsterCrs : [];
  let totalXp = 0;
  for (const raw of crs) {
    const key = String(raw ?? '').trim().replace(/^CR\s*/i, '');
    totalXp += CR_XP_TABLE[key] || 0;
  }
  const count = crs.length;
  let multiplier = count <= 0 ? 1 : (count === 1 ? 1 : (count === 2 ? 1.5 : (count <= 6 ? 2 : (count <= 10 ? 2.5 : (count <= 14 ? 3 : 4)))));
  if (count > 0 && levels.length > 0 && levels.length < 3) {
    const steps = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5];
    multiplier = steps[Math.min(steps.length - 1, Math.max(0, steps.indexOf(multiplier) + 1))];
  } else if (count > 0 && levels.length >= 6) {
    const steps = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5];
    multiplier = steps[Math.max(0, steps.indexOf(multiplier) - 1)];
  }
  const adjustedXp = Math.round(totalXp * multiplier);
  let difficulty = 'None';
  if (count > 0 && levels.length > 0) {
    difficulty = adjustedXp >= thresholds[3] ? 'Deadly'
      : (adjustedXp >= thresholds[2] ? 'Hard'
        : (adjustedXp >= thresholds[1] ? 'Medium'
          : (adjustedXp >= thresholds[0] ? 'Easy' : 'Trivial')));
  }
  return {
    totalXp,
    adjustedXp,
    multiplier,
    difficulty,
    thresholds: { easy: thresholds[0], medium: thresholds[1], hard: thresholds[2], deadly: thresholds[3] }
  };
}

export function getInitiativeState(sharedDoc) {
  const initMap = sharedDoc.getMap('initiative');
  const rawEntries = Array.isArray(initMap.get('entries')) ? initMap.get('entries') : [];
  const entries = rawEntries.filter((e) => e && e.name);
  const round = Math.max(1, Number(initMap.get('round') || 1));
  const rawIdx = Number(initMap.get('activeIndex') || 0);
  const activeIndex = entries.length > 0 ? Math.min(entries.length - 1, Math.max(0, rawIdx)) : 0;
  const combatStarted = Boolean(initMap.get('combatStarted'));
  const bannerActive = Boolean(initMap.get('bannerActive'));
  return { round, activeIndex, combatStarted, bannerActive, entries };
}

export function setInitiativeBannerActive(sharedDoc, active) {
  if (!sharedDoc) return false;
  const next = Boolean(active);
  sharedDoc.getMap('initiative').set('bannerActive', next);
  return next;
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

export function findMatchingMonsterInitEntry(entries, monsterName) {
  const target = String(monsterName || '').trim().toLowerCase();
  if (!target || !Array.isArray(entries)) return null;
  const npcs = entries.filter((e) => e && e.type === 'npc');
  const isUnrolled = (e) => e.init === null || e.init === undefined;
  const nameEq = (e) => String(e.name || '').trim().toLowerCase() === target;
  const monEq = (e) => String(e.monsterName || '').trim().toLowerCase() === target;
  return npcs.find((e) => isUnrolled(e) && nameEq(e))
    || npcs.find((e) => isUnrolled(e) && monEq(e))
    || npcs.find(nameEq)
    || npcs.find(monEq)
    || null;
}

export function findMatchingPcInitEntry(entries, { charId = '', name = '' } = {}) {
  if (!Array.isArray(entries)) return null;
  const cid = String(charId || '').trim();
  const targetName = String(name || '').trim().toLowerCase();
  if (cid) {
    const byChar = entries.find((e) => e && e.charId && String(e.charId) === cid);
    if (byChar) return byChar;
    const byPcId = entries.find((e) => e && e.id === `pc_${cid}`);
    if (byPcId) return byPcId;
  }
  if (targetName) {
    const byPcName = entries.find((e) => e && e.type === 'pc' && String(e.name || '').trim().toLowerCase() === targetName);
    if (byPcName) return byPcName;
    if (!cid) {
      const byAnyName = entries.find((e) => e && String(e.name || '').trim().toLowerCase() === targetName);
      if (byAnyName) return byAnyName;
    }
  }
  return null;
}

export function applyInitiativeRollToCampaign(sharedDoc, dmOnlyDoc, rollItem, {
  linkedCh = null,
  roster = [],
  bestiary = [],
  isDM = false,
  playerName = ''
} = {}) {
  if (!sharedDoc || !rollItem) return { target: 'none', entry: null };
  const initState = getInitiativeState(sharedDoc);
  const total = Number(rollItem.total) || 0;
  const isMonsterRoll = Boolean(rollItem.isMonsterRoll) || /monster/i.test(String(rollItem.label || ''));
  const actor = (rollItem.charName && rollItem.charName !== 'Quick Roll')
    ? String(rollItem.charName).trim()
    : (linkedCh ? String(linkedCh.name || '').trim() : String(playerName || (isDM ? 'DM' : 'Adventurer')).trim());

  if (isMonsterRoll) {
    const cleanName = String(rollItem.charName || actor || 'Monster').trim();
    const existing = findMatchingMonsterInitEntry(initState.entries, cleanName);
    if (existing) {
      const updated = upsertInitiativeEntry(sharedDoc, {
        id: existing.id,
        name: existing.name,
        init: total,
        type: 'npc'
      });
      return { target: 'public', entry: updated };
    }
    if (dmOnlyDoc) {
      const hiddenList = getHiddenMonsters(dmOnlyDoc).map((hm) => Object.assign({}, hm, { type: 'npc' }));
      const hiddenMatch = findMatchingMonsterInitEntry(hiddenList, cleanName);
      if (hiddenMatch) {
        setHiddenMonsterInit(dmOnlyDoc, hiddenMatch.id, total);
        return { target: 'hidden', entry: Object.assign({}, hiddenMatch, { init: total }) };
      }
    }
    if (!initState.bannerActive) return { target: 'none', entry: null };
    const mon = (Array.isArray(bestiary) ? bestiary : []).find((m) => m && m.name && m.name.toLowerCase() === cleanName.toLowerCase()) || null;
    const hpMatch = mon && String(mon.hp || '').match(/\d+/);
    const created = upsertInitiativeEntry(sharedDoc, {
      id: `npc_roll_${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      name: cleanName,
      init: total,
      initMod: mon ? Math.floor(((Number(mon.dex) || 10) - 10) / 2) : 0,
      hp: hpMatch ? Math.max(1, parseInt(hpMatch[0], 10) || 10) : null,
      maxHp: hpMatch ? Math.max(1, parseInt(hpMatch[0], 10) || 10) : null,
      ac: mon ? (Number(mon.ac) || null) : null,
      type: 'npc',
      monsterName: mon ? mon.name : cleanName
    });
    return { target: 'public', entry: created };
  }

  const targetCharId = String(rollItem.charId || (linkedCh ? linkedCh.id : '') || '').trim();
  const existingPc = findMatchingPcInitEntry(initState.entries, { charId: targetCharId, name: actor });
  if (existingPc) {
    const updated = upsertInitiativeEntry(sharedDoc, {
      id: existingPc.id,
      name: existingPc.name,
      init: total,
      type: existingPc.type || 'pc',
      charId: existingPc.charId || targetCharId
    });
    return { target: 'public', entry: updated };
  }

  if (!initState.bannerActive) return { target: 'none', entry: null };
  const rosterList = Array.isArray(roster) ? roster : [];
  const matchedCard = (targetCharId && rosterList.find((c) => c && c.id === targetCharId))
    || rosterList.find((c) => c && String(c.name || '').trim().toLowerCase() === actor.toLowerCase())
    || null;
  const resolvedCharId = targetCharId || (matchedCard ? String(matchedCard.id || '') : '');
  const card = matchedCard || (linkedCh ? { id: linkedCh.id, hp: null, maxHp: null, ac: null } : null);
  const created = upsertInitiativeEntry(sharedDoc, {
    id: resolvedCharId ? `pc_${resolvedCharId}` : `init_${actor.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name: matchedCard ? matchedCard.name : actor,
    init: total,
    hp: card && card.hp !== undefined ? card.hp : null,
    maxHp: card && card.maxHp !== undefined ? card.maxHp : null,
    ac: card && card.ac !== undefined ? card.ac : null,
    type: resolvedCharId ? 'pc' : (isDM ? 'npc' : 'pc'),
    charId: resolvedCharId
  });
  return { target: 'public', entry: created };
}

export function upsertInitiativeEntry(sharedDoc, raw) {
  if (!raw || !raw.name) return null;
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const activeId = cur.entries[cur.activeIndex] ? cur.entries[cur.activeIndex].id : null;
  const id = String(raw.id || makeId('init'));
  const incomingCharId = raw.charId ? String(raw.charId) : '';

  const existingIdx = cur.entries.findIndex((e) => e.id === id || (incomingCharId && e.charId === incomingCharId));
  const prev = existingIdx >= 0 ? cur.entries[existingIdx] : null;
  const entry = {
    id: prev ? prev.id : id,
    name: String(raw.name || (prev && prev.name) || '').trim().slice(0, 80),
    init: raw.init !== undefined ? parseNullableInit(raw.init) : (prev ? parseNullableInit(prev.init) : null),
    initMod: raw.initMod !== undefined && Number.isFinite(Number(raw.initMod))
      ? Number(raw.initMod)
      : (prev && Number.isFinite(Number(prev.initMod)) ? Number(prev.initMod) : 0),
    hp: raw.hp !== undefined && raw.hp !== null
      ? Math.max(0, Number(raw.hp) || 0)
      : (prev ? prev.hp : null),
    maxHp: raw.maxHp !== undefined && raw.maxHp !== null
      ? Math.max(1, Number(raw.maxHp) || 1)
      : (prev ? prev.maxHp : null),
    ac: raw.ac !== undefined && raw.ac !== null
      ? Math.max(0, Number(raw.ac) || 0)
      : (prev ? prev.ac : null),
    type: raw.type === 'npc' ? 'npc' : (raw.type === 'pc' ? 'pc' : (prev ? prev.type : 'pc')),
    charId: incomingCharId || (prev ? (prev.charId || '') : ''),
    controllerCharId: raw.controllerCharId !== undefined
      ? String(raw.controllerCharId || '')
      : (prev ? (prev.controllerCharId || '') : ''),
    cr: raw.cr !== undefined ? String(raw.cr || '') : (prev ? (prev.cr || '') : ''),
    monsterName: raw.monsterName
      ? String(raw.monsterName).trim().slice(0, 80)
      : (prev ? (prev.monsterName || '') : ''),
    conditions: Array.isArray(raw.conditions)
      ? raw.conditions.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 40)).slice(0, 12)
      : (prev && Array.isArray(prev.conditions) ? prev.conditions : [])
  };

  const nextList = cur.entries.slice();
  if (existingIdx >= 0) nextList[existingIdx] = entry;
  else nextList.push(entry);

  const nextIdx = activeId ? Math.max(0, nextList.findIndex((e) => e.id === activeId)) : 0;
  sharedDoc.transact(() => {
    initMap.set('entries', nextList);
    initMap.set('activeIndex', nextIdx);
    if (!initMap.has('round')) initMap.set('round', 1);
  });
  return entry;
}

export function setInitiativeController(sharedDoc, id, controllerCharId) {
  if (!sharedDoc || !id) return;
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const nextList = cur.entries.map((e) => (e.id === id ? Object.assign({}, e, { controllerCharId: String(controllerCharId || '') }) : e));
  initMap.set('entries', nextList);
}

export function setInitiativeConditions(sharedDoc, id, conditions) {
  if (!sharedDoc || !id) return false;
  const clean = Array.isArray(conditions)
    ? Array.from(new Set(conditions.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 40)))).slice(0, 12)
    : [];
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  let found = false;
  const nextList = cur.entries.map((e) => {
    if (e.id !== id) return e;
    found = true;
    return Object.assign({}, e, { conditions: clean });
  });
  if (found) initMap.set('entries', nextList);
  return found;
}

export function renameInitiativeEntry(sharedDoc, id, nextName) {
  if (!sharedDoc || !id) return false;
  const clean = String(nextName || '').trim().slice(0, 80);
  if (!clean) return false;
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  let found = false;
  const nextList = cur.entries.map((e) => {
    if (e.id !== id) return e;
    found = true;
    return Object.assign({}, e, { name: clean });
  });
  if (found) initMap.set('entries', nextList);
  return found;
}

export function setInitiativeValue(sharedDoc, id, val) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const parsed = parseNullableInit(val);
  const nextList = cur.entries.map((e) => (e.id === id ? Object.assign({}, e, { init: parsed }) : e));
  initMap.set('entries', nextList);
}

export function sortInitiativeByRoll(sharedDoc) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const activeId = cur.entries[cur.activeIndex] ? cur.entries[cur.activeIndex].id : null;
  const nextList = sortInitiativeEntries(cur.entries);
  const nextIdx = activeId ? Math.max(0, nextList.findIndex((e) => e.id === activeId)) : 0;
  sharedDoc.transact(() => {
    initMap.set('entries', nextList);
    initMap.set('activeIndex', nextIdx);
  });
  return nextList;
}

export function moveInitiativeEntry(sharedDoc, id, delta) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const idx = cur.entries.findIndex((e) => e.id === id);
  const targetIdx = idx + (delta >= 0 ? 1 : -1);
  if (idx < 0 || targetIdx < 0 || targetIdx >= cur.entries.length) return cur.entries;
  const activeId = cur.entries[cur.activeIndex] ? cur.entries[cur.activeIndex].id : null;
  const nextList = cur.entries.slice();
  const [item] = nextList.splice(idx, 1);
  nextList.splice(targetIdx, 0, item);
  const nextIdx = activeId ? Math.max(0, nextList.findIndex((e) => e.id === activeId)) : 0;
  sharedDoc.transact(() => {
    initMap.set('entries', nextList);
    initMap.set('activeIndex', nextIdx);
  });
  return nextList;
}

export function rollInitiativeEntries(sharedDoc, { ids = null, onlyUnrolled = true, onlyNpcs = false, rng = Math.random } = {}) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const idSet = Array.isArray(ids) ? new Set(ids) : null;
  const rolled = [];
  const nextList = cur.entries.map((e) => {
    if (idSet && !idSet.has(e.id)) return e;
    if (onlyNpcs && e.type !== 'npc') return e;
    const isUnrolled = e.init === null || e.init === undefined;
    if (onlyUnrolled && !isUnrolled) return e;
    const roll = Math.floor(rng() * 20) + 1;
    const mod = Number(e.initMod) || 0;
    const total = roll + mod;
    const updated = Object.assign({}, e, { init: total });
    rolled.push({ entry: updated, roll, mod, total });
    return updated;
  });
  if (rolled.length > 0) {
    initMap.set('entries', nextList);
  }
  return rolled;
}

export function startCombat(sharedDoc) {
  const initMap = sharedDoc.getMap('initiative');
  const cur = getInitiativeState(sharedDoc);
  const nextList = sortInitiativeEntries(cur.entries);
  sharedDoc.transact(() => {
    initMap.set('entries', nextList);
    initMap.set('round', 1);
    initMap.set('activeIndex', 0);
    initMap.set('combatStarted', true);
    initMap.set('bannerActive', true);
  });
  return { round: 1, activeIndex: 0, combatStarted: true, bannerActive: true, entries: nextList };
}

export function endCombat(sharedDoc) {
  sharedDoc.getMap('initiative').set('combatStarted', false);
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
  return { round: nextRound, activeIndex: nextIdx, combatStarted: cur.combatStarted, entries: cur.entries };
}

export function clearInitiative(sharedDoc, dmOnlyDoc = null) {
  const initMap = sharedDoc.getMap('initiative');
  sharedDoc.transact(() => {
    initMap.set('entries', []);
    initMap.set('activeIndex', 0);
    initMap.set('round', 1);
    initMap.set('combatStarted', false);
  });
  if (dmOnlyDoc) {
    const hiddenMap = dmOnlyDoc.getMap('hiddenMonsters');
    const keys = Array.from(hiddenMap.keys());
    if (keys.length > 0) {
      dmOnlyDoc.transact(() => {
        keys.forEach((k) => hiddenMap.delete(k));
      });
    }
  }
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
    entry.value = String(item.value || '').trim().slice(0, 40);
    entry.notes = String(item.notes || '').trim().slice(0, 300);
    entry.compendiumName = String(item.compendiumName || '').trim().slice(0, 120);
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

export function updateLootValue(sharedDoc, itemId, value) {
  const arr = sharedDoc.getArray('partyLoot');
  const items = arr.toArray();
  const idx = items.findIndex((it) => it && it.id === itemId);
  if (idx === -1) return;
  const next = Object.assign({}, items[idx], { value: String(value || '').trim().slice(0, 40) });
  sharedDoc.transact(() => {
    arr.delete(idx, 1);
    arr.insert(idx, [next]);
  });
}

const LOOT_COIN_TO_GP = { pp: 10, gp: 1, ep: 0.5, sp: 0.1, cp: 0.01 };

export function summarizePartyLoot(loot = []) {
  let rowCount = 0;
  let totalQty = 0;
  let totalGp = 0;
  for (const it of (Array.isArray(loot) ? loot : [])) {
    if (!it) continue;
    const qty = Math.max(1, Number(it.qty) || 1);
    rowCount++;
    totalQty += qty;
    const raw = String(it.value ?? '').trim().toLowerCase().replace(/,/g, '');
    const m = raw.match(/(\d+(?:\.\d+)?)\s*(pp|gp|ep|sp|cp)?/);
    if (m) {
      const unit = m[2] || 'gp';
      totalGp += Number(m[1]) * (LOOT_COIN_TO_GP[unit] || 1) * qty;
    }
  }
  const roundedGp = Math.round(totalGp * 100) / 100;
  const formattedGp = `${Number.isInteger(roundedGp) ? roundedGp.toLocaleString() : roundedGp.toLocaleString(undefined, { maximumFractionDigits: 2 })} gp`;
  return { rowCount, totalQty, totalGp: roundedGp, formattedGp };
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
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const id = String(raw.id || makeId('hid'));
  const prev = map.get(id) || null;
  const maxHp = Math.max(1, Number(raw.maxHp !== undefined ? raw.maxHp : (raw.hp !== undefined ? raw.hp : (prev && prev.maxHp))) || 10);
  const hp = Math.max(0, Math.min(maxHp, Number(raw.hp !== undefined ? raw.hp : (prev && prev.hp !== undefined ? prev.hp : maxHp)) || 0));
  const entry = {
    id,
    name: String(raw.name || (prev && prev.name) || '').trim().slice(0, 80),
    monsterName: String(raw.monsterName || raw.name || (prev && prev.monsterName) || '').trim().slice(0, 80),
    cr: String(raw.cr !== undefined ? raw.cr : ((prev && prev.cr) || '')).slice(0, 12),
    ac: Math.max(0, Number(raw.ac !== undefined ? raw.ac : ((prev && prev.ac) || 10)) || 0),
    hp,
    maxHp,
    init: raw.init !== undefined ? parseNullableInit(raw.init) : (prev ? parseNullableInit(prev.init) : null),
    initMod: raw.initMod !== undefined && Number.isFinite(Number(raw.initMod))
      ? Number(raw.initMod)
      : (prev && Number.isFinite(Number(prev.initMod)) ? Number(prev.initMod) : 0),
    monsterKey: String(raw.monsterKey !== undefined ? raw.monsterKey : ((prev && prev.monsterKey) || '')),
    privateNotes: String(raw.privateNotes !== undefined ? raw.privateNotes : ((prev && prev.privateNotes) || '')).slice(0, 500)
  };
  map.set(id, entry);
  return entry;
}

export function setHiddenMonsterInit(dmOnlyDoc, id, val) {
  if (!dmOnlyDoc) return;
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const cur = map.get(id);
  if (!cur) return;
  map.set(id, Object.assign({}, cur, { init: parseNullableInit(val) }));
}

export function rollHiddenMonstersInitiative(dmOnlyDoc, { ids = null, onlyUnrolled = true, rng = Math.random } = {}) {
  if (!dmOnlyDoc) return [];
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const idSet = Array.isArray(ids) ? new Set(ids) : null;
  const rolled = [];
  dmOnlyDoc.transact(() => {
    map.forEach((m, key) => {
      if (!m || (idSet && !idSet.has(key))) return;
      const isUnrolled = m.init === null || m.init === undefined;
      if (onlyUnrolled && !isUnrolled) return;
      const roll = Math.floor(rng() * 20) + 1;
      const mod = Number(m.initMod) || 0;
      const total = roll + mod;
      const updated = Object.assign({}, m, { init: total });
      map.set(key, updated);
      rolled.push({ entry: updated, roll, mod, total });
    });
  });
  return rolled;
}

export function hidePublicInitiativeEntry(dmOnlyDoc, sharedDoc, entryId) {
  if (!dmOnlyDoc || !sharedDoc || !entryId) return null;
  const cur = getInitiativeState(sharedDoc);
  const found = cur.entries.find((e) => e.id === entryId);
  if (!found || found.type !== 'npc') return null;
  const hidden = upsertHiddenMonster(dmOnlyDoc, {
    id: found.id.replace(/^npc_/, ''),
    name: found.name,
    monsterName: found.monsterName || found.name,
    cr: found.cr || '',
    ac: found.ac !== null ? found.ac : 10,
    hp: found.hp !== null ? found.hp : 10,
    maxHp: found.maxHp !== null ? found.maxHp : 10,
    init: found.init,
    initMod: found.initMod || 0
  });
  removeInitiativeEntry(sharedDoc, found.id);
  return hidden;
}

export function updateHiddenMonsterHp(dmOnlyDoc, id, delta) {
  if (!dmOnlyDoc) return;
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const cur = map.get(id);
  if (!cur) return;
  const nextHp = Math.max(0, Math.min(Number(cur.maxHp || 9999), Number(cur.hp || 0) + Number(delta || 0)));
  map.set(id, Object.assign({}, cur, { hp: nextHp }));
}

export function updateHiddenMonsterFields(dmOnlyDoc, id, patch = {}) {
  if (!dmOnlyDoc || !id || !patch || typeof patch !== 'object') return false;
  const map = dmOnlyDoc.getMap('hiddenMonsters');
  const cur = map.get(id);
  if (!cur) return false;
  const next = Object.assign({}, cur);
  if (patch.name !== undefined) {
    const clean = String(patch.name || '').trim().slice(0, 80);
    if (clean) next.name = clean;
  }
  if (patch.maxHp !== undefined && patch.maxHp !== null && patch.maxHp !== '') {
    next.maxHp = Math.max(1, Math.round(Number(patch.maxHp) || 1));
  }
  if (patch.hp !== undefined && patch.hp !== null && patch.hp !== '') {
    next.hp = Math.max(0, Math.min(Number(next.maxHp || 9999), Math.round(Number(patch.hp) || 0)));
  }
  map.set(id, next);
  return true;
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
    init: mon.init !== undefined ? mon.init : null,
    initMod: mon.initMod || 0,
    hp: mon.hp,
    maxHp: mon.maxHp,
    ac: mon.ac,
    cr: mon.cr || '',
    type: 'npc',
    monsterName: mon.monsterName || mon.name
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
    characterSheets: getAllCampaignCharacterSheets(sharedDoc),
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
      if (snap.meta.summary !== undefined) meta.set('summary', String(snap.meta.summary || '').slice(0, 4000));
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
    if (Array.isArray(snap.characterSheets)) {
      snap.characterSheets.forEach((ch) => {
        if (!ch || !ch.id) return;
        upsertCampaignCharacterSheet(sharedDoc, ch);
      });
    }
    if (snap.initiative && typeof snap.initiative === 'object') {
      const initMap = sharedDoc.getMap('initiative');
      initMap.set('round', Math.max(1, Number(snap.initiative.round || 1)));
      initMap.set('activeIndex', Math.max(0, Number(snap.initiative.activeIndex || 0)));
      initMap.set('combatStarted', Boolean(snap.initiative.combatStarted));
      initMap.set('bannerActive', Boolean(snap.initiative.bannerActive));
      initMap.set('entries', Array.isArray(snap.initiative.entries) ? snap.initiative.entries.filter((e) => e && e.name) : []);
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
