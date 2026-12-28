import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import { openCampaignDocs } from '../src/sync/crdt-store.js';
import { connectP2PRoom } from '../src/sync/p2p-transport.js';
import {
  MAX_DICE_FEED,
  MAX_ROSTER_AVATAR_BYTES,
  addSharedListItem,
  applyInitiativeRollToCampaign,
  buildPartyCardSnapshot,
  clearInitiative,
  clearSharedDiceFeed,
  computeEncounterDifficulty,
  computeMonsterInitBonus,
  decodeCampaignSnapshot,
  encodeCampaignSnapshot,
  endCombat,
  exportCampaignSnapshotData,
  findMatchingMonsterInitEntry,
  findMatchingPcInitEntry,
  getActivePartyRoster,
  getCampaignCharacterSheet,
  getCampaignMeta,
  getCombatantHealthStatus,
  getDmPrivateNotes,
  getHiddenMonsters,
  getInitiativeState,
  getPartyRoster,
  getSharedDiceFeed,
  getSharedList,
  hidePublicInitiativeEntry,
  importCampaignSnapshotData,
  moveInitiativeEntry,
  nextInitiativeMonsterLabel,
  removePartyRosterCard,
  removeSharedListItem,
  renameInitiativeEntry,
  revealHiddenMonster,
  rollHiddenMonstersInitiative,
  rollInitiativeEntries,
  setCampaignSummary,
  setDmPrivateNotes,
  setHiddenMonsterInit,
  setInitiativeBannerActive,
  setInitiativeConditions,
  setInitiativeValue,
  setPartyRosterDisabled,
  sortInitiativeByRoll,
  startCombat,
  summarizePartyLoot,
  toggleQuestDone,
  updateHiddenMonsterFields,
  updateHiddenMonsterHp,
  updateLootQty,
  updateLootValue,
  upsertCampaignCharacterSheet,
  upsertHiddenMonster,
  upsertInitiativeEntry,
  upsertPartyRosterCard
} from '../src/features/campaign/campaign-model.js';
import {
  ACTIVE_CAMPAIGN_KEY,
  CAMPAIGNS_LIST_KEY,
  adjustCombatantHp,
  closeCampaignSession,
  openCampaignSession,
  setCombatantConditions,
  setCombatantHp,
  syncLocalCharactersToCampaign
} from '../src/features/campaign/campaign-session.js';

function createMockP2PNetwork() {
  const peers = new Map();

  const makeTransportFactory = (peerId) => () => {
    const entry = {
      actions: new Map(),
      joinHandlers: [],
      leaveHandlers: [],
      errHandlers: []
    };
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
            return () => {
              slot.handlers = slot.handlers.filter((x) => x !== fn);
            };
          }
        };
      },
      onPeerJoin: (fn) => {
        entry.joinHandlers.push(fn);
        return () => { entry.joinHandlers = entry.joinHandlers.filter((x) => x !== fn); };
      },
      onPeerLeave: (fn) => {
        entry.leaveHandlers.push(fn);
        return () => { entry.leaveHandlers = entry.leaveHandlers.filter((x) => x !== fn); };
      },
      onError: (fn) => {
        entry.errHandlers.push(fn);
        return () => { entry.errHandlers = entry.errHandlers.filter((x) => x !== fn); };
      },
      leave: async () => {
        peers.delete(peerId);
        for (const other of peers.values()) {
          other.leaveHandlers.forEach((fn) => fn({ peerId, userId: peerId }));
        }
      }
    };
  };

  const connectAll = () => {
    const ids = Array.from(peers.keys());
    for (const a of ids) {
      for (const b of ids) {
        if (a === b) continue;
        peers.get(a).joinHandlers.forEach((fn) => fn({ peerId: b, userId: b, roles: [] }));
      }
    }
  };

  return { makeTransportFactory, connectAll };
}

function withMockLocalStorage(fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const map = new Map();
  const mock = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true, writable: true });
  return Promise.resolve()
    .then(() => fn(map))
    .finally(() => {
      if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
      else delete globalThis.localStorage;
    });
}

test('1. buildPartyCardSnapshot computes AC, Passive Perception (+5 Observant), vitals, and caps oversized avatars', () => {
  const helpers = {
    getMod: (score) => Math.floor((score - 10) / 2),
    computeTotalAbilities: () => ({ STR: 10, DEX: 16, CON: 14, INT: 12, WIS: 14, CHA: 8 }),
    getEffectiveProfBonus: () => 3,
    computeArmorClass: (_ch, totals) => 12 + Math.floor((totals.DEX - 10) / 2) + 2,
    getCharClassLevel: () => 0,
    getSkillBonus: (_ch, skill, totals, prof) => {
      if (skill === 'Perception') return Math.floor((totals.WIS - 10) / 2) + prof;
      if (skill === 'Investigation') return Math.floor((totals.INT - 10) / 2) + prof;
      if (skill === 'Insight') return Math.floor((totals.WIS - 10) / 2);
      return 0;
    },
    getAllEffectiveFeats: () => [{ name: 'Observant' }],
    formatCharacterClassSummary: () => 'Ranger 5',
    getRaceObj: (rk) => (rk === 'elf' ? { name: 'Elf', darkvision: 60 } : null),
    getSubraceObj: (_r, sk) => (sk === 'drow' ? { name: 'Drow', darkvision: 120 } : null),
    computeActiveMagicItemBenefits: () => ({ darkvisionBonus: 0, truesight: 0 })
  };

  const hugeAvatar = 'data:image/png;base64,' + 'A'.repeat(MAX_ROSTER_AVATAR_BYTES + 100);
  const card = buildPartyCardSnapshot({
    id: 'pc_lyra',
    name: 'Lyra',
    raceKey: 'elf',
    subraceKey: 'drow',
    level: 5,
    currentHp: 31,
    maxHp: 44,
    tempHp: 6,
    customSenses: { blindsight: 10 },
    conditions: ['Poisoned', 'Concentrating', 'Exhaustion 3+'],
    inspiration: true,
    avatarDataUrl: hugeAvatar,
    updatedAt: 12345
  }, helpers, 'Sam');

  assert.equal(card.id, 'pc_lyra');
  assert.equal(card.playerName, 'Sam');
  assert.equal(card.raceName, 'Drow');
  assert.equal(card.classSummary, 'Ranger 5');
  assert.equal(card.ac, 17);
  // 10 + WIS(+2) + Prof(+3) + Observant(+5) = 20
  assert.equal(card.passivePerception, 20);
  // 10 + INT(+1) + Prof(+3) + Observant(+5) = 19
  assert.equal(card.passiveInvestigation, 19);
  // 10 + WIS(+2) = 12
  assert.equal(card.passiveInsight, 12);
  assert.equal(card.exhaustionLevel, 3);
  assert.deepEqual(card.senses, ['Darkvision 120 ft.', 'Blindsight 10 ft.']);
  assert.equal(card.hp, 31);
  assert.equal(card.maxHp, 44);
  assert.equal(card.tempHp, 6);
  assert.deepEqual(card.conditions, ['Poisoned', 'Concentrating', 'Exhaustion 3+']);
  assert.equal(card.inspiration, true);
  assert.equal(card.avatarDataUrl, '', 'Oversized avatarDataUrl must be omitted from party roster card');

  const smallAvatar = 'data:image/webp;base64,UklGR';
  const cardSmall = buildPartyCardSnapshot({ id: 'pc_2', name: 'Toren', maxHp: 20, avatarDataUrl: smallAvatar }, {});
  assert.equal(cardSmall.avatarDataUrl, smallAvatar, 'Small avatarDataUrl should be preserved');
});

test('2. Two-peer P2P Campaign Hub sync propagates roster HP edits, dice rolls, and auto-initiative', async () => {
  await withMockLocalStorage(async (storage) => {
    const net = createMockP2PNetwork();
    const roomCode = 'hyland-ab23';

    const dmDocs = openCampaignDocs(roomCode, { isDM: true, persist: false });
    const dmRoom = connectP2PRoom({
      roomId: `camp-${roomCode}`,
      secret: roomCode,
      doc: dmDocs.sharedDoc,
      transportFactory: net.makeTransportFactory('dm')
    });

    const hero = {
      id: 'c_emen',
      name: 'Emen',
      classKey: 'paladin',
      level: 5,
      currentHp: 42,
      maxHp: 42,
      tempHp: 0,
      conditions: [],
      updatedAt: 100
    };
    const playerApp = {
      state: { characters: [hero] },
      computeTotalAbilities: () => ({ STR: 16, DEX: 10, CON: 14, INT: 10, WIS: 12, CHA: 16 }),
      computeArmorClass: () => 18,
      getEffectiveProfBonus: () => 3,
      getCharClassLevel: () => 0,
      getSkillBonus: () => 1,
      getAllEffectiveFeats: () => [],
      formatCharacterClassSummary: () => 'Paladin 5'
    };

    await openCampaignSession(
      { id: 'camp_1', roomCode, name: 'Hyland', role: 'player', linkedCharId: 'c_emen', playerName: 'Alex' },
      playerApp,
      { autoConnect: true, persist: false, transportFactory: net.makeTransportFactory('player') }
    );
    net.connectAll();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(storage.get(ACTIVE_CAMPAIGN_KEY), 'camp_1');
    assert.equal(JSON.parse(storage.get(CAMPAIGNS_LIST_KEY)).length, 1);

    // Initial roster sync
    let dmRoster = getPartyRoster(dmDocs.sharedDoc);
    assert.equal(dmRoster.length, 1);
    assert.equal(dmRoster[0].hp, 42);
    assert.equal(dmRoster[0].ac, 18);

    // Player takes damage and saves -> DM sees updated HP
    hero.currentHp = 27;
    hero.tempHp = 5;
    hero.conditions = ['Blessed'];
    hero.updatedAt = 200;
    globalThis.__hesaviOnCharactersSaved();
    await new Promise((r) => setTimeout(r, 20));

    dmRoster = getPartyRoster(dmDocs.sharedDoc);
    assert.equal(dmRoster[0].hp, 27);
    assert.equal(dmRoster[0].tempHp, 5);
    assert.deepEqual(dmRoster[0].conditions, ['Blessed']);

    // Player rolls an attack -> appears in DM diceFeed
    globalThis.__hesaviOnLocalRoll({
      id: 'r_atk',
      charName: 'Emen',
      title: 'Longsword Attack',
      label: 'Attack',
      formula: '1d20 (15) + 6',
      total: 21,
      tone: 'normal'
    });
    // DM activates initiative banner so initiative rolls auto-insert
    setInitiativeBannerActive(dmDocs.sharedDoc, true);
    await new Promise((r) => setTimeout(r, 20));
    // Player rolls Initiative -> appears in diceFeed AND auto-inserts into Initiative Tracker
    globalThis.__hesaviOnLocalRoll({
      id: 'r_init',
      charName: 'Emen',
      title: 'Initiative Roll',
      label: 'Initiative',
      formula: '1d20 (17) + 0',
      total: 17,
      tone: 'normal'
    });
    upsertInitiativeEntry(dmDocs.sharedDoc, { id: 'npc_gob', name: 'Goblin', init: 12, hp: 7, maxHp: 7, ac: 15, type: 'npc' });
    await new Promise((r) => setTimeout(r, 20));

    const feed = getSharedDiceFeed(dmDocs.sharedDoc);
    assert.equal(feed.length, 2);
    assert.equal(feed[0].id, 'r_init');
    assert.equal(feed[1].id, 'r_atk');
    assert.ok(feed.length <= MAX_DICE_FEED);

    const init = getInitiativeState(dmDocs.sharedDoc);
    assert.deepEqual(init.entries.map((e) => [e.name, e.init]), [['Emen', 17], ['Goblin', 12]]);

    await closeCampaignSession();
    assert.equal(globalThis.__hesaviOnLocalRoll, null);
    assert.equal(globalThis.__hesaviOnCharactersSaved, null);
    await dmRoom.destroy();
    await dmDocs.destroy();
  });
});

test('3. DM Private Roll toggle emits zero sharedDoc updates and hides rolls from players', async () => {
  await withMockLocalStorage(async () => {
    const net = createMockP2PNetwork();
    const roomCode = 'dm-secret-9x';

    const playerDocs = openCampaignDocs(roomCode, { isDM: false, persist: false });
    const playerRoom = connectP2PRoom({
      roomId: `camp-${roomCode}`,
      secret: roomCode,
      doc: playerDocs.sharedDoc,
      transportFactory: net.makeTransportFactory('player')
    });

    const dmSession = await openCampaignSession(
      { id: 'camp_dm', roomCode, name: 'Secret Table', role: 'dm', dmPrivateRolls: true },
      { state: { characters: [] } },
      { autoConnect: true, persist: false, transportFactory: net.makeTransportFactory('dm') }
    );
    net.connectAll();
    await new Promise((r) => setTimeout(r, 20));

    let sharedEmits = 0;
    dmSession.sharedDoc.on('update', () => { sharedEmits++; });

    globalThis.__hesaviOnLocalRoll({
      id: 'r_secret',
      charName: 'DM',
      title: 'Stealth Check',
      label: 'Secret',
      formula: '1d20 (18) + 5',
      total: 23
    });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(sharedEmits, 0, 'Private DM roll must emit 0 updates on sharedDoc');
    assert.equal(getSharedDiceFeed(playerDocs.sharedDoc).length, 0, 'Player must never receive private DM roll');

    await closeCampaignSession();
    await playerRoom.destroy();
    await playerDocs.destroy();
  });
});

test('4. DM Hidden Monsters & Private Notes stay isolated until revealHiddenMonster strips privateNotes', async () => {
  const dmDocs = openCampaignDocs('iso-room', { isDM: true, persist: false });
  const playerDocs = openCampaignDocs('iso-room', { isDM: false, persist: false });

  let sharedEmits = 0;
  dmDocs.sharedDoc.on('update', (u) => {
    sharedEmits++;
    Y.applyUpdate(playerDocs.sharedDoc, u, 'remote');
  });

  setDmPrivateNotes(dmDocs.dmOnlyDoc, 'Trap triggers on lever 2.');
  const hidden = upsertHiddenMonster(dmDocs.dmOnlyDoc, {
    id: 'ambush_1',
    name: 'Shadow Assassin',
    cr: '8',
    ac: 16,
    hp: 78,
    maxHp: 78,
    init: 19,
    privateNotes: 'Carries fake signet ring'
  });
  updateHiddenMonsterHp(dmDocs.dmOnlyDoc, hidden.id, -10);

  assert.equal(sharedEmits, 0, 'DM notes and hidden monster writes must emit 0 sharedDoc updates');
  assert.equal(getDmPrivateNotes(dmDocs.dmOnlyDoc), 'Trap triggers on lever 2.');
  assert.equal(getHiddenMonsters(dmDocs.dmOnlyDoc)[0].hp, 68);
  assert.equal(getInitiativeState(playerDocs.sharedDoc).entries.length, 0);

  // Reveal strips privateNotes and deletes from hiddenMonsters
  const revealed = revealHiddenMonster(dmDocs.dmOnlyDoc, dmDocs.sharedDoc, hidden.id);
  assert.ok(revealed);
  assert.equal(getHiddenMonsters(dmDocs.dmOnlyDoc).length, 0);
  const playerInit = getInitiativeState(playerDocs.sharedDoc);
  assert.equal(playerInit.entries.length, 1);
  assert.equal(playerInit.entries[0].name, 'Shadow Assassin');
  assert.equal(playerInit.entries[0].hp, 68);
  assert.equal('privateNotes' in playerInit.entries[0], false, 'privateNotes must be stripped on reveal');

  await dmDocs.destroy();
  await playerDocs.destroy();
});

test('5. Shared Quests, Party Loot, Notes CRUD and .hesavi-campaign snapshot round-trip', async () => {
  const srcDocs = openCampaignDocs('snap-src', { isDM: true, persist: false });
  srcDocs.sharedDoc.getMap('meta').set('id', 'snap-src');
  srcDocs.sharedDoc.getMap('meta').set('name', 'Storm King');

  const q = addSharedListItem(srcDocs.sharedDoc, 'quests', { title: 'Rescue Baron', details: 'Check old mill' });
  toggleQuestDone(srcDocs.sharedDoc, q.id);
  assert.equal(getSharedList(srcDocs.sharedDoc, 'quests')[0].done, true);

  const loot = addSharedListItem(srcDocs.sharedDoc, 'partyLoot', { name: 'Healing Potion', qty: 2, value: '50 gp', compendiumName: 'Potion of Healing' });
  updateLootValue(srcDocs.sharedDoc, loot.id, '45 gp');
  assert.equal(getSharedList(srcDocs.sharedDoc, 'partyLoot')[0].value, '45 gp');
  updateLootValue(srcDocs.sharedDoc, loot.id, 'x'.repeat(60));
  assert.equal(getSharedList(srcDocs.sharedDoc, 'partyLoot')[0].value.length, 40);
  updateLootValue(srcDocs.sharedDoc, loot.id, '45 gp');
  updateLootQty(srcDocs.sharedDoc, loot.id, 3);
  assert.equal(getSharedList(srcDocs.sharedDoc, 'partyLoot')[0].qty, 5);
  assert.equal(getSharedList(srcDocs.sharedDoc, 'partyLoot')[0].compendiumName, 'Potion of Healing');

  const customLoot = addSharedListItem(srcDocs.sharedDoc, 'partyLoot', { name: 'Ancient Signet', qty: 1 });
  assert.equal(customLoot.compendiumName, '');

  const note = addSharedListItem(srcDocs.sharedDoc, 'notes', { title: 'Tavern Rumor', body: 'Wolves east' });
  const tempNote = addSharedListItem(srcDocs.sharedDoc, 'notes', { title: 'Delete me', body: 'temp' });
  removeSharedListItem(srcDocs.sharedDoc, 'notes', tempNote.id);
  assert.equal(getSharedList(srcDocs.sharedDoc, 'notes').length, 1);
  assert.equal(getSharedList(srcDocs.sharedDoc, 'notes')[0].id, note.id);

  // Add DM secret and verify snapshot never includes dmOnlyDoc data
  setDmPrivateNotes(srcDocs.dmOnlyDoc, 'TOP SECRET');

  const bytes = await encodeCampaignSnapshot(srcDocs.sharedDoc);
  const env = await decodeCampaignSnapshot(bytes);
  assert.equal(env.type, 'campaign');
  assert.equal(JSON.stringify(env.data).includes('TOP SECRET'), false);

  const destDocs = openCampaignDocs('snap-dest', { isDM: false, persist: false });
  importCampaignSnapshotData(destDocs.sharedDoc, env.data);
  assert.equal(destDocs.sharedDoc.getMap('meta').get('name'), 'Storm King');
  assert.equal(getSharedList(destDocs.sharedDoc, 'quests')[0].done, true);
  assert.equal(getSharedList(destDocs.sharedDoc, 'partyLoot').length, 2);
  assert.equal(getSharedList(destDocs.sharedDoc, 'partyLoot').find((i) => i.name === 'Healing Potion').qty, 5);
  assert.equal(getSharedList(destDocs.sharedDoc, 'partyLoot').find((i) => i.name === 'Healing Potion').compendiumName, 'Potion of Healing');
  assert.equal(getSharedList(destDocs.sharedDoc, 'partyLoot').find((i) => i.name === 'Healing Potion').value, '45 gp');
  assert.equal(getSharedList(destDocs.sharedDoc, 'partyLoot').find((i) => i.name === 'Ancient Signet').compendiumName, '');
  assert.equal(getSharedList(destDocs.sharedDoc, 'notes')[0].title, 'Tavern Rumor');

  // Re-importing same snapshot should not duplicate list entries
  importCampaignSnapshotData(destDocs.sharedDoc, env.data);
  assert.equal(getSharedList(destDocs.sharedDoc, 'quests').length, 1);
  assert.equal(getSharedList(destDocs.sharedDoc, 'partyLoot').length, 2);
  assert.equal(getSharedList(destDocs.sharedDoc, 'notes').length, 1);

  await srcDocs.destroy();
  await destDocs.destroy();
});

test('6. Monster init helpers, monsterName preservation, and multi-listener onLocalDataChanged in Campaign session', async () => {
  assert.equal(computeMonsterInitBonus({ dex: 14 }), 2);
  assert.equal(computeMonsterInitBonus({ dex: 8 }), -1);
  assert.equal(computeMonsterInitBonus({}), 0);

  assert.equal(nextInitiativeMonsterLabel([], 'Goblin'), 'Goblin');
  assert.equal(nextInitiativeMonsterLabel([{ name: 'Goblin' }], 'Goblin'), 'Goblin 2');
  assert.equal(nextInitiativeMonsterLabel([{ name: 'Goblin' }, { name: 'Goblin 2' }], 'Goblin'), 'Goblin 3');

  const dmDocs = openCampaignDocs('mon-meta-room', { isDM: true, persist: false });
  upsertInitiativeEntry(dmDocs.sharedDoc, {
    id: 'm1',
    name: 'Goblin 2',
    init: 14,
    hp: 7,
    maxHp: 7,
    ac: 15,
    type: 'npc',
    monsterName: 'Goblin'
  });
  assert.equal(getInitiativeState(dmDocs.sharedDoc).entries[0].monsterName, 'Goblin');

  const hidden = upsertHiddenMonster(dmDocs.dmOnlyDoc, {
    id: 'hid_ogre',
    name: 'Ogre',
    cr: '2',
    ac: 11,
    hp: 59,
    maxHp: 59,
    init: 9
  });
  const revealed = revealHiddenMonster(dmDocs.dmOnlyDoc, dmDocs.sharedDoc, hidden.id);
  assert.equal(revealed.monsterName, 'Ogre');
  await dmDocs.destroy();

  // Verify openCampaignSession uses app.onLocalDataChanged without blocking other listeners
  await withMockLocalStorage(async () => {
    const listeners = new Set();
    let otherListenerCalls = 0;
    listeners.add((kind) => { if (kind === 'characters') otherListenerCalls++; });
    const hero = { id: 'c_k', name: 'Kael', level: 3, currentHp: 24, maxHp: 24, updatedAt: 100 };
    const app = {
      state: { characters: [hero] },
      onLocalDataChanged: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      computeTotalAbilities: () => ({ STR: 14, DEX: 14, CON: 12, INT: 10, WIS: 12, CHA: 10 }),
      computeArmorClass: () => 15,
      getEffectiveProfBonus: () => 2,
      getCharClassLevel: () => 0,
      getSkillBonus: () => 1,
      getAllEffectiveFeats: () => [],
      formatCharacterClassSummary: () => 'Fighter 3'
    };

    const sess = await openCampaignSession(
      { id: 'c_multi', roomCode: 'multi-list', name: 'Multi', role: 'player', linkedCharId: 'c_k' },
      app,
      { autoConnect: false, persist: false }
    );
    assert.equal(getPartyRoster(sess.sharedDoc)[0].hp, 24);

    hero.currentHp = 11;
    hero.updatedAt = 250;
    listeners.forEach((fn) => fn('characters'));
    assert.equal(otherListenerCalls, 1, 'Other subscribers on onLocalDataChanged must still fire');
    assert.equal(getPartyRoster(sess.sharedDoc)[0].hp, 11, 'Campaign roster should update via onLocalDataChanged');

    await closeCampaignSession();
  });
});

test('7. Encounter Builder staging, sort/manual order, hidden initiative isolation, clearSharedDiceFeed, and monster roll hook', async () => {
  const dm = openCampaignDocs('enc-room', { isDM: true, persist: false });
  let sharedEmits = 0;
  dm.sharedDoc.on('update', () => { sharedEmits++; });

  // Stage pre-combat entries with null init
  const a = upsertInitiativeEntry(dm.sharedDoc, { id: 'pc_1', charId: 'c1', name: 'Aria', init: null, initMod: 3, hp: 30, maxHp: 30, ac: 15, type: 'pc' });
  const b = upsertInitiativeEntry(dm.sharedDoc, { id: 'npc_1', name: 'Orc', init: null, initMod: 1, hp: 15, maxHp: 15, ac: 13, type: 'npc' });
  const c = upsertInitiativeEntry(dm.sharedDoc, { id: 'pc_2', charId: 'c2', name: 'Bram', init: 18, initMod: 0, hp: 40, maxHp: 40, ac: 18, type: 'pc' });
  assert.equal(getInitiativeState(dm.sharedDoc).entries.map((e) => e.name).join(','), 'Aria,Orc,Bram', 'Stored staging order must not auto-sort on read');
  assert.equal(a.init, null);
  assert.equal(b.init, null);
  assert.equal(c.init, 18);

  // Manual reorder moves Orc above Aria
  moveInitiativeEntry(dm.sharedDoc, 'npc_1', -1);
  assert.equal(getInitiativeState(dm.sharedDoc).entries.map((e) => e.name).join(','), 'Orc,Aria,Bram');

  // Roll only unrolled NPCs deterministically
  const rolled = rollInitiativeEntries(dm.sharedDoc, { onlyUnrolled: true, onlyNpcs: true, rng: () => 0.5 });
  assert.equal(rolled.length, 1);
  assert.equal(rolled[0].total, 12); // floor(0.5*20)+1 = 11 + 1 mod = 12
  assert.equal(getInitiativeState(dm.sharedDoc).entries.find((e) => e.id === 'pc_1').init, null, 'PC init must remain null when rolling NPCs');

  // Sort places rolled High->Low and unrolled (null) at the bottom
  sortInitiativeByRoll(dm.sharedDoc);
  assert.deepEqual(
    getInitiativeState(dm.sharedDoc).entries.map((e) => [e.name, e.init]),
    [['Bram', 18], ['Orc', 12], ['Aria', null]]
  );

  // Inline init edit & start/end combat
  setInitiativeValue(dm.sharedDoc, 'pc_1', 21);
  const started = startCombat(dm.sharedDoc);
  assert.equal(started.combatStarted, true);
  assert.equal(started.entries[0].name, 'Aria');
  endCombat(dm.sharedDoc);
  assert.equal(getInitiativeState(dm.sharedDoc).combatStarted, false);

  // Hide public NPC -> vanishes from sharedDoc into dmOnlyDoc; hidden rolls emit 0 sharedDoc updates
  const hidden = hidePublicInitiativeEntry(dm.dmOnlyDoc, dm.sharedDoc, 'npc_1');
  assert.ok(hidden);
  assert.equal(getInitiativeState(dm.sharedDoc).entries.some((e) => e.id === 'npc_1'), false);
  const beforeHiddenOps = sharedEmits;
  setHiddenMonsterInit(dm.dmOnlyDoc, hidden.id, null);
  const hidRolled = rollHiddenMonstersInitiative(dm.dmOnlyDoc, { onlyUnrolled: true, rng: () => 0.7 });
  assert.equal(hidRolled.length, 1);
  assert.equal(sharedEmits, beforeHiddenOps, 'Hidden monster init updates & rolls must emit 0 sharedDoc updates');

  // Clear combat clears both shared & hidden entries
  clearInitiative(dm.sharedDoc, dm.dmOnlyDoc);
  assert.equal(getInitiativeState(dm.sharedDoc).entries.length, 0);
  assert.equal(getHiddenMonsters(dm.dmOnlyDoc).length, 0);

  // Clear shared dice feed
  dm.sharedDoc.getArray('diceFeed').insert(0, [{ id: 'r1', actor: 'Orc', total: 14 }]);
  assert.equal(getSharedDiceFeed(dm.sharedDoc).length, 1);
  clearSharedDiceFeed(dm.sharedDoc);
  assert.equal(getSharedDiceFeed(dm.sharedDoc).length, 0);
  await dm.destroy();

  // Campaign summary, health status, and encounter difficulty helpers
  const dm2 = openCampaignDocs('v2-helpers', { isDM: true, persist: false });
  setCampaignSummary(dm2.sharedDoc, '  The Ashen Gate awakens.  ');
  assert.equal(getCampaignMeta(dm2.sharedDoc).summary, 'The Ashen Gate awakens.');
  assert.equal(getCombatantHealthStatus(10, 10).label, 'Healthy');
  assert.equal(getCombatantHealthStatus(5, 10).label, 'Bloodied');
  assert.equal(getCombatantHealthStatus(2, 10).label, 'Critical');
  assert.equal(getCombatantHealthStatus(0, 10).label, 'Down');
  const diff = computeEncounterDifficulty([5, 5, 5, 5], ['1', '1', '1', '1']);
  assert.equal(diff.totalXp, 800);
  assert.equal(diff.multiplier, 2);
  assert.equal(diff.adjustedXp, 1600);
  assert.equal(diff.difficulty, 'Easy');
  await dm2.destroy();

  // Initiative rolls stay in dice feed while bannerActive is false, then add when DM activates banner
  await withMockLocalStorage(async () => {
    const hero = { id: 'c_aria', name: 'Aria', level: 4, currentHp: 28, maxHp: 28, updatedAt: 100 };
    const app = {
      state: { characters: [hero] },
      DB: { monsters: [{ name: 'Goblin', dex: 14, hp: '7 (2d6)', ac: 15 }] }
    };
    const sess = await openCampaignSession(
      { id: 'c_mhook', roomCode: 'mhook-room', name: 'Hook Test', role: 'dm', linkedCharId: 'c_aria', dmPrivateRolls: false },
      app,
      { autoConnect: false, persist: false }
    );
    assert.equal(getInitiativeState(sess.sharedDoc).bannerActive, false);
    globalThis.__hesaviOnLocalRoll({ id: 'r_pre', charName: 'Aria', title: 'Initiative Roll', label: 'Initiative', formula: '1d20 (11)', total: 11 });
    assert.equal(getInitiativeState(sess.sharedDoc).entries.length, 0, 'Inactive banner must not auto-add initiative rolls');
    assert.equal(getSharedDiceFeed(sess.sharedDoc).length, 1, 'Inactive initiative roll must still appear in live dice feed');

    setInitiativeBannerActive(sess.sharedDoc, true);
    assert.equal(getInitiativeState(sess.sharedDoc).bannerActive, true);
    globalThis.__hesaviOnLocalRoll({ id: 'r_pc', charName: 'Aria', title: 'Initiative Roll', label: 'Initiative', formula: '1d20 (15)', total: 15 });
    globalThis.__hesaviOnLocalRoll({ id: 'r_mon', charName: 'Goblin', isMonsterRoll: true, title: 'Goblin Initiative', label: 'Monster Initiative', formula: '1d20 (10) + 2', total: 12 });
    const entries = getInitiativeState(sess.sharedDoc).entries;
    assert.equal(entries.length, 2, 'Monster initiative should create a separate NPC entry instead of overwriting linked PC');
    assert.equal(entries[0].name, 'Aria');
    assert.equal(entries[1].name, 'Goblin');
    assert.equal(entries[1].type, 'npc');
    await closeCampaignSession();
  });
});

test('8. Live HP sync (including 0 HP & DM/Spectator), adjustCombatantHp, setCombatantHp, and __hesaviCampaignDiceBridge', async () => {
  await withMockLocalStorage(async () => {
    const hero = { id: 'c_emen', name: 'Emen', level: 11, currentHp: 110, maxHp: 110, updatedAt: 100 };
    let savedCharId = null;
    const app = {
      state: { characters: [hero] },
      saveCharacters: (_skip, id) => { savedCharId = id; },
      computeTotalAbilities: () => ({ STR: 18, DEX: 10, CON: 14, INT: 10, WIS: 12, CHA: 16 }),
      computeArmorClass: () => 20,
      getEffectiveProfBonus: () => 4,
      getCharClassLevel: () => 0,
      getSkillBonus: () => 4,
      getAllEffectiveFeats: () => [],
      formatCharacterClassSummary: () => 'Paladin 11'
    };

    // Open session as DM / Spectator (linkedCharId empty)
    const sess = await openCampaignSession(
      { id: 'dm_sync', roomCode: 'sync-vitals', name: 'Vitals Test', role: 'dm', linkedCharId: '', dmPrivateRolls: false },
      app,
      { autoConnect: false, persist: false }
    );

    // Stage hero in Initiative Tracker even while DM is not linked
    upsertInitiativeEntry(sess.sharedDoc, { id: 'pc_c_emen', charId: 'c_emen', name: 'Emen', init: 14, hp: 110, maxHp: 110, ac: 20, type: 'pc' });
    syncLocalCharactersToCampaign(app, sess);
    assert.equal(getPartyRoster(sess.sharedDoc)[0].hp, 110);

    // Hero takes damage to 0 HP on another device -> remote merge hook runs
    hero.currentHp = 0;
    hero.updatedAt = 200;
    globalThis.__hesaviOnRemoteCharactersMerged();
    assert.equal(getPartyRoster(sess.sharedDoc)[0].hp, 0, 'Party roster must sync 0 HP even when linkedCharId is empty');
    assert.equal(getInitiativeState(sess.sharedDoc).entries[0].hp, 0, 'Initiative tracker must mirror 0 HP from roster');

    // adjustCombatantHp on local hero heals hero, roster, and initiative together
    assert.equal(adjustCombatantHp(sess, app, { charId: 'c_emen', initId: 'pc_c_emen', delta: 15 }), true);
    assert.equal(hero.currentHp, 15);
    assert.equal(savedCharId, 'c_emen');
    assert.equal(getPartyRoster(sess.sharedDoc)[0].hp, 15);
    assert.equal(getInitiativeState(sess.sharedDoc).entries[0].hp, 15);

    // setCombatantHp sets exact HP & maxHp directly
    assert.equal(setCombatantHp(sess, app, { charId: 'c_emen', initId: 'pc_c_emen', hp: 42, maxHp: 120 }), true);
    assert.equal(hero.currentHp, 42);
    assert.equal(hero.maxHp, 120);
    assert.equal(getPartyRoster(sess.sharedDoc)[0].hp, 42);
    assert.equal(getInitiativeState(sess.sharedDoc).entries[0].hp, 42);

    // adjustCombatantHp on remote PC updates both roster and initiative
    sess.sharedDoc.getMap('roster').set('c_remote', { id: 'c_remote', name: 'Lyra', level: 5, hp: 30, maxHp: 40, ac: 16, updatedAt: 100 });
    upsertInitiativeEntry(sess.sharedDoc, { id: 'pc_c_remote', charId: 'c_remote', name: 'Lyra', init: 16, hp: 30, maxHp: 40, ac: 16, type: 'pc' });
    assert.equal(adjustCombatantHp(sess, app, { charId: 'c_remote', initId: 'pc_c_remote', delta: -10 }), true);
    assert.equal(sess.sharedDoc.getMap('roster').get('c_remote').hp, 20);
    assert.equal(getInitiativeState(sess.sharedDoc).entries.find((e) => e.charId === 'c_remote').hp, 20);

    // __hesaviCampaignDiceBridge exposes live feed, DM private roll toggle, and clear
    assert.ok(globalThis.__hesaviCampaignDiceBridge);
    assert.equal(globalThis.__hesaviCampaignDiceBridge.isDM(), true);
    assert.equal(globalThis.__hesaviCampaignDiceBridge.getCampaignName(), 'Vitals Test');
    globalThis.__hesaviOnLocalRoll({ id: 'r_pub', charName: 'Emen', title: 'Smite', label: 'Damage', formula: '2d8', total: 11 });
    assert.equal(globalThis.__hesaviCampaignDiceBridge.getFeed().length, 1);
    assert.equal(globalThis.__hesaviCampaignDiceBridge.getRoomCode(), 'sync-vitals');
    assert.equal(globalThis.__hesaviCampaignDiceBridge.isLocalRollId('r_pub'), true);
    assert.equal(globalThis.__hesaviCampaignDiceBridge.isLocalRollId('r_remote_other'), false);
    globalThis.__hesaviCampaignDiceBridge.setDmPrivateRolls(true);
    assert.equal(globalThis.__hesaviCampaignDiceBridge.getDmPrivateRolls(), true);
    globalThis.__hesaviOnLocalRoll({ id: 'r_priv', charName: 'DM', title: 'Secret', label: 'Check', formula: '1d20', total: 19 });
    assert.equal(globalThis.__hesaviCampaignDiceBridge.getFeed().length, 1, 'Private DM roll must stay out of bridge feed');
    globalThis.__hesaviCampaignDiceBridge.clearFeed();
    assert.equal(globalThis.__hesaviCampaignDiceBridge.getFeed().length, 0);

    // renameInitiativeEntry updates existing NPC in place and never creates phantom entries
    upsertInitiativeEntry(sess.sharedDoc, { id: 'npc_z1', name: 'Zombie', type: 'npc', hp: 22, maxHp: 22 });
    assert.equal(renameInitiativeEntry(sess.sharedDoc, 'npc_z1', 'Zombie Captain'), true);
    assert.equal(getInitiativeState(sess.sharedDoc).entries.find((e) => e.id === 'npc_z1').name, 'Zombie Captain');
    const beforeCount = getInitiativeState(sess.sharedDoc).entries.length;
    assert.equal(renameInitiativeEntry(sess.sharedDoc, 'npc_missing', 'Ghost'), false);
    assert.equal(getInitiativeState(sess.sharedDoc).entries.length, beforeCount, 'renameInitiativeEntry must never insert a new entry');

    // updateHiddenMonsterFields updates name and clamps HP safely
    upsertHiddenMonster(sess.dmOnlyDoc, { id: 'hid_z', name: 'Zombie', hp: 22, maxHp: 22, ac: 8 });
    assert.equal(updateHiddenMonsterFields(sess.dmOnlyDoc, 'hid_z', { name: 'Risen Guard', hp: 10, maxHp: 20 }), true);
    const hm = getHiddenMonsters(sess.dmOnlyDoc).find((m) => m.id === 'hid_z');
    assert.equal(hm.name, 'Risen Guard');
    assert.equal(hm.hp, 10);
    assert.equal(hm.maxHp, 20);

    // setCombatantConditions syncs PC character sheet, roster, and NPC initiative entries
    assert.equal(setCombatantConditions(sess, app, { charId: 'c_emen', initId: 'pc_c_emen', conditions: ['Blessed', 'Prone'] }), true);
    assert.deepEqual(hero.conditions, ['Blessed', 'Prone']);
    assert.deepEqual(getPartyRoster(sess.sharedDoc)[0].conditions, ['Blessed', 'Prone']);
    assert.equal(setCombatantConditions(sess, app, { initId: 'npc_z1', conditions: ['Restrained'] }), true);
    assert.deepEqual(getInitiativeState(sess.sharedDoc).entries.find((e) => e.id === 'npc_z1').conditions, ['Restrained']);
    assert.equal(setInitiativeConditions(sess.sharedDoc, 'npc_z1', ['Blinded']), true);
    assert.deepEqual(getInitiativeState(sess.sharedDoc).entries.find((e) => e.id === 'npc_z1').conditions, ['Blinded']);

    await closeCampaignSession();
    assert.equal(globalThis.__hesaviCampaignDiceBridge, null);
  });
});

test('9. summarizePartyLoot totals quantities and converts pp/gp/ep/sp/cp values accurately', () => {
  assert.deepEqual(summarizePartyLoot([]), { rowCount: 0, totalQty: 0, totalGp: 0, formattedGp: '0 gp' });
  const sum = summarizePartyLoot([
    { name: 'Jade Figurine', qty: 3, value: '100' },
    { name: 'Longbow', qty: 1, value: '50 gp' },
    { name: 'Platinum Bar', qty: 2, value: '1 pp' },
    { name: 'Silver Ring', qty: 5, value: '5 sp' },
    { name: 'Copper Bits', qty: 50, value: '1 cp' },
    { name: 'Electrum Coin', qty: 1, value: '1 ep' },
    { name: 'Diamond', qty: 1, value: '1,000 gp' },
    { name: 'Mysterious Letter', qty: 2, value: 'priceless' }
  ]);
  assert.equal(sum.rowCount, 8);
  assert.equal(sum.totalQty, 65);
  // 300 + 50 + 20 + 2.5 + 0.5 + 0.5 + 1000 + 0 = 1373.5
  assert.equal(sum.totalGp, 1373.5);
  assert.equal(sum.formattedGp, '1,373.5 gp');
});

test('10. findMatchingMonsterInitEntry prefers unrolled NPCs and falls back to existing rolled cards', () => {
  const entries = [
    { id: 'pc_1', name: 'Beholder', type: 'pc', init: null },
    { id: 'npc_b1', name: 'Beholder', monsterName: 'Beholder', type: 'npc', init: 14 },
    { id: 'npc_b2', name: 'Beholder 2', monsterName: 'Beholder', type: 'npc', init: null },
    { id: 'npc_g1', name: 'Goblin 1', monsterName: 'Goblin', type: 'npc', init: 8 }
  ];
  assert.equal(findMatchingMonsterInitEntry(entries, 'Beholder')?.id, 'npc_b2', 'Should prefer unrolled matching monsterName over rolled exact name and ignore PCs');
  assert.equal(findMatchingMonsterInitEntry(entries, 'Goblin')?.id, 'npc_g1', 'Should fall back to rolled matching monsterName when none are unrolled');
  assert.equal(findMatchingMonsterInitEntry(entries, 'Dragon'), null, 'Should return null when no matching NPC exists');
  assert.equal(findMatchingMonsterInitEntry([
    { id: 'npc_x1', name: 'Lich', monsterName: 'Lich', type: 'npc', init: null },
    { id: 'npc_x2', name: 'Lich 2', monsterName: 'Lich', type: 'npc', init: null }
  ], 'lich')?.id, 'npc_x1', 'Case-insensitive exact unrolled name match should win first');
});

test('11. Party Roster enable/disable, remove, and synced characterSheets LWW + snapshot round-trip', () => {
  const doc = new Y.Doc();
  upsertPartyRosterCard(doc, { id: 'c_a', name: 'Aria', level: 5, hp: 30, maxHp: 40, ac: 15, updatedAt: 100 });
  upsertPartyRosterCard(doc, { id: 'c_b', name: 'Bram', level: 5, hp: 50, maxHp: 50, ac: 18, updatedAt: 100 });

  setPartyRosterDisabled(doc, 'c_a', true);
  assert.deepEqual(getActivePartyRoster(doc).map((c) => c.id), ['c_b'], 'Disabled PC must be excluded from active roster');

  // Incoming player vitals update without explicit disabled field must preserve DM disabled flag
  upsertPartyRosterCard(doc, { id: 'c_a', name: 'Aria', level: 5, hp: 35, maxHp: 40, ac: 15, updatedAt: Date.now() + 5000 });
  assert.equal(getPartyRoster(doc).find((c) => c.id === 'c_a').disabled, true, 'Vitals sync must preserve disabled flag');
  assert.equal(getPartyRoster(doc).find((c) => c.id === 'c_a').hp, 35);

  // Full character sheet LWW sync & stripping transient _campaignRemote
  assert.equal(upsertCampaignCharacterSheet(doc, { id: 'c_a', name: 'Aria', level: 5, currentHp: 35, _campaignRemote: true, updatedAt: 200 }), true);
  assert.equal(getCampaignCharacterSheet(doc, 'c_a')._campaignRemote, undefined, 'Synced sheet must strip _campaignRemote');
  assert.equal(upsertCampaignCharacterSheet(doc, { id: 'c_a', name: 'Aria Stale', level: 1, updatedAt: 150 }), false, 'Older sheet must not overwrite newer');
  assert.equal(getCampaignCharacterSheet(doc, 'c_a').name, 'Aria');
  assert.equal(upsertCampaignCharacterSheet(doc, { id: 'c_a', name: 'Aria Edited', level: 6, updatedAt: 300 }), true);
  assert.equal(getCampaignCharacterSheet(doc, 'c_a').name, 'Aria Edited');

  // Snapshot export/import preserves characterSheets
  const snap = exportCampaignSnapshotData(doc);
  const restored = new Y.Doc();
  importCampaignSnapshotData(restored, snap);
  assert.equal(getCampaignCharacterSheet(restored, 'c_a').level, 6);
  assert.equal(getPartyRoster(restored).find((c) => c.id === 'c_a').disabled, true);

  // Removing from roster purges synced sheet, initiative card(s), and public/hidden map tokens
  const dmOnly = new Y.Doc();
  upsertInitiativeEntry(doc, { id: 'pc_c_a', charId: 'c_a', name: 'Aria', type: 'pc', init: 14 });
  upsertInitiativeEntry(doc, { id: 'legacy_aria', name: 'Aria', type: 'pc', init: 12 });
  upsertInitiativeEntry(doc, { id: 'pc_c_b', charId: 'c_b', name: 'Bram', type: 'pc', init: 18 });
  doc.getMap('battlemapTokens').set('tok_aria_pub', { id: 'tok_aria_pub', mapId: 'm1', type: 'pc', charId: 'c_a', initId: 'pc_c_a', name: 'Aria' });
  doc.getMap('battlemapTokens').set('tok_aria_leg', { id: 'tok_aria_leg', mapId: 'm1', type: 'pc', initId: 'legacy_aria', name: 'Aria' });
  doc.getMap('battlemapTokens').set('tok_bram', { id: 'tok_bram', mapId: 'm1', type: 'pc', charId: 'c_b', initId: 'pc_c_b', name: 'Bram' });
  dmOnly.getMap('dmHiddenTokens').set('tok_aria_hid', { id: 'tok_aria_hid', mapId: 'm1', type: 'pc', charId: 'c_a', initId: 'pc_c_a', name: 'Aria' });

  removePartyRosterCard(doc, 'c_a', dmOnly);
  assert.equal(getCampaignCharacterSheet(doc, 'c_a'), null, 'Removing from roster must delete synced sheet');
  assert.deepEqual(getPartyRoster(doc).map((c) => c.id), ['c_b']);
  assert.deepEqual(getInitiativeState(doc).entries.map((e) => e.id), ['pc_c_b'], 'Removing from roster must delete matching PC initiative cards');
  assert.equal(doc.getMap('battlemapTokens').has('tok_aria_pub'), false, 'Public PC token must be deleted');
  assert.equal(doc.getMap('battlemapTokens').has('tok_aria_leg'), false, 'Legacy-linked PC token must be deleted');
  assert.equal(dmOnly.getMap('dmHiddenTokens').has('tok_aria_hid'), false, 'Hidden PC token must be deleted');
  assert.equal(doc.getMap('battlemapTokens').has('tok_bram'), true, 'Unrelated PC token must remain');
});

test('12. Initiative rolls from PC sheets and hidden monster statblocks update existing entries instead of adding duplicate NPCs', () => {
  const shared = new Y.Doc();
  const dmOnly = new Y.Doc();
  setInitiativeBannerActive(shared, true);
  upsertPartyRosterCard(shared, { id: 'c_emen', name: 'Emen', level: 10, hp: 110, maxHp: 110, ac: 20 });
  upsertPartyRosterCard(shared, { id: 'c_lyra', name: 'Lyra', level: 10, hp: 65, maxHp: 65, ac: 16 });
  upsertInitiativeEntry(shared, { id: 'pc_c_emen', charId: 'c_emen', name: 'Emen', hp: 110, maxHp: 110, ac: 20, init: 12, type: 'pc' });
  upsertInitiativeEntry(shared, { id: 'tok_no_char', name: 'Kylian', hp: 66, maxHp: 66, ac: 19, init: 8, type: 'pc' });
  upsertHiddenMonster(dmOnly, { id: 'hid_ambush', name: 'Assassin', monsterName: 'Assassin', hp: 78, maxHp: 78, ac: 15, init: null });

  assert.equal(findMatchingPcInitEntry(getInitiativeState(shared).entries, { charId: 'c_emen', name: 'Emen' })?.id, 'pc_c_emen');
  assert.equal(findMatchingPcInitEntry(getInitiativeState(shared).entries, { charId: 'c_kylian', name: 'kylian' })?.id, 'tok_no_char');

  // DM rolls Initiative from Emen's character sheet (linkedCh = null)
  const r1 = applyInitiativeRollToCampaign(shared, dmOnly, {
    charId: 'c_emen',
    charName: 'Emen',
    title: 'Initiative',
    label: 'Initiative',
    total: 19
  }, { linkedCh: null, roster: getPartyRoster(shared), isDM: true });
  assert.equal(r1.target, 'public');
  assert.equal(r1.entry.id, 'pc_c_emen');
  assert.equal(r1.entry.type, 'pc');
  assert.equal(r1.entry.init, 19);
  assert.equal(getInitiativeState(shared).entries.length, 2, 'Must update Emen in place without adding an NPC');

  // DM rolls Initiative from Kylian's sheet when entry lacked charId -> updates & backfills charId
  const r2 = applyInitiativeRollToCampaign(shared, dmOnly, {
    charId: 'c_kylian',
    charName: 'Kylian',
    title: 'Initiative',
    label: 'Initiative',
    total: 21
  }, { linkedCh: null, roster: getPartyRoster(shared), isDM: true });
  assert.equal(r2.entry.id, 'tok_no_char');
  assert.equal(r2.entry.type, 'pc');
  assert.equal(r2.entry.init, 21);
  assert.equal(r2.entry.charId, 'c_kylian');
  assert.equal(getInitiativeState(shared).entries.length, 2);

  // DM rolls Initiative from Lyra's sheet (in roster, not yet in initiative) -> adds as PC, never NPC
  const r3 = applyInitiativeRollToCampaign(shared, dmOnly, {
    charId: 'c_lyra',
    charName: 'Lyra',
    title: 'Initiative',
    label: 'Initiative',
    total: 15
  }, { linkedCh: null, roster: getPartyRoster(shared), isDM: true });
  assert.equal(r3.entry.id, 'pc_c_lyra');
  assert.equal(r3.entry.type, 'pc');
  assert.equal(r3.entry.init, 15);
  assert.equal(getInitiativeState(shared).entries.length, 3);

  // DM rolls Initiative from hidden Assassin statblock -> updates hidden monster, never leaks public NPC
  const r4 = applyInitiativeRollToCampaign(shared, dmOnly, {
    charName: 'Assassin',
    isMonsterRoll: true,
    title: 'Assassin Initiative',
    label: 'Monster Initiative',
    total: 22
  }, { linkedCh: null, roster: getPartyRoster(shared), isDM: true });
  assert.equal(r4.target, 'hidden');
  assert.equal(getHiddenMonsters(dmOnly)[0].init, 22);
  assert.equal(getInitiativeState(shared).entries.length, 3, 'Hidden monster roll must not create a public NPC entry');
});

test('13. Party Roster cards use green healthy HP, conditional exhaustion track, and Option A icon + full-word stats', () => {
  const root = process.cwd();
  const campSrc = fs.readFileSync(path.join(root, 'src/features/campaign/campaign-view.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/styles/app.css'), 'utf8');

  const hpLine = campSrc.match(/const hpNumClass = [^\n]+/);
  assert.ok(hpLine && hpLine[0].includes('text-emerald-400') && !hpLine[0].includes('text-sky-400'), 'Healthy roster HP number must use emerald green, not sky blue');
  assert.ok(css.includes('.hesavi-roster-hp-bar-fill.is-healthy { background-color: #10b981; }'), 'Healthy roster HP bar must use emerald green');
  assert.ok(css.includes('.hesavi-roster-hp-pill.is-healthy { border-color: rgba(16, 185, 129, 0.55); }'), 'Healthy roster HP pill border must use emerald green');
  assert.ok(css.includes('html.theme-light .hesavi-roster-hp-bar-fill.is-healthy'), 'Light theme override for healthy HP bar must exist');

  assert.ok(campSrc.includes('${exhLvl > 0 ? `') && !campSrc.includes('No Exhaustion (0/6)'), 'Exhaustion track must render only when exhaustion > 0');
  assert.ok(campSrc.includes('class="hesavi-roster-stat-lbl">Perception</span>'), 'Perception must use full word label');
  assert.ok(campSrc.includes('class="hesavi-roster-stat-lbl">Investigation</span>'), 'Investigation must use full word label');
  assert.ok(campSrc.includes('class="hesavi-roster-stat-lbl">Insight</span>'), 'Insight must use full word label');
  assert.ok(campSrc.includes('class="hesavi-roster-stat-lbl">Armor Class</span>'), 'Armor Class must use full word label');
  assert.ok(campSrc.includes('class="hesavi-roster-stat-icon"') && css.includes('.hesavi-roster-stat-top'), 'Option A stat icons and top row wrapper must exist');
  assert.ok(css.includes('grid-template-columns: minmax(0, 1fr) minmax(0, 1.22fr) minmax(0, 0.78fr) minmax(0, 1fr);'), 'Roster stats row must use proportional columns for full labels');
});

