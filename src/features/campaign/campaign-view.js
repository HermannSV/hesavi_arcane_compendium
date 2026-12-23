import { renderQrSvg, scanQrFromVideo } from '../../sync/offline-qr-transport.js';
import { downloadSnapshotFile } from '../../sync/snapshot-file.js';
import {
  addSharedListItem,
  advanceInitiativeTurn,
  clearInitiative,
  computeMonsterInitBonus,
  decodeCampaignSnapshot,
  exportCampaignSnapshotData,
  getCampaignMeta,
  getDmPrivateNotes,
  getHiddenMonsters,
  getInitiativeState,
  getPartyRoster,
  getSharedDiceFeed,
  getSharedList,
  importCampaignSnapshotData,
  nextInitiativeMonsterLabel,
  removeHiddenMonster,
  removeInitiativeEntry,
  removeSharedListItem,
  revealHiddenMonster,
  setDmPrivateNotes,
  toggleQuestDone,
  updateHiddenMonsterHp,
  updateInitiativeHp,
  updateLootQty,
  upsertHiddenMonster,
  upsertInitiativeEntry
} from './campaign-model.js';
import {
  acceptOfflineCampaignAnswer,
  ACTIVE_CAMPAIGN_KEY,
  closeCampaignSession,
  deleteSavedCampaign,
  generateCampaignRoomCode,
  getActiveSession,
  joinOfflineCampaignOffer,
  loadSavedCampaigns,
  openCampaignSession,
  setDmPrivateRolls,
  setLinkedCharacter,
  startOfflineCampaignHost,
  subscribeSession,
  toggleSessionConnection
} from './campaign-session.js';

const viewState = {
  inviteOpen: false,
  offlineOpen: false,
  offlineMode: 'host',
  heroMenuOpen: false,
  scanning: false,
  dmMonsterQuery: '',
  initMonsterQuery: '',
  createCode: '',
  createName: '',
  joinCode: '',
  joinCharId: '',
  joinPlayerName: ''
};

let _unsub = null;
let _activeScanner = null;
let _notesSaveTimer = null;
let _currentApp = null;
let _heroMenuListenersBound = false;
let _battlemapHandle = null;
let _battlemapMounting = false;

function destroyBattlemapHandle() {
  _battlemapMounting = false;
  if (_battlemapHandle) {
    try { _battlemapHandle.destroy(); } catch (_) {}
    _battlemapHandle = null;
  }
}

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeAvatarUrl(url) {
  const s = String(url || '').trim();
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(s) ? s : '';
}

function buildCampaignLink(code) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('campaign', code);
  return url.toString();
}

function parseHpNumber(raw, fallback = 10) {
  const m = String(raw || '').match(/\d+/);
  return m ? Math.max(1, parseInt(m[0], 10) || fallback) : fallback;
}

function rerenderIfMounted() {
  const root = document.getElementById('hesavi-campaign-root');
  if (!root || !_currentApp) return;
  const sess = getActiveSession();
  if (sess && sess.subTab === 'battlemap' && _battlemapHandle && root.querySelector('#hesavi-battlemap-root')) {
    const pill = root.querySelector('#camp-live-status-pill');
    if (pill) {
      pill.textContent = sess.statusText;
      pill.className = `hesavi-sync-pill ${statusPillClass(sess.statusState)}`;
    }
    _battlemapHandle.onSessionUpdate(sess);
    return;
  }
  const activeId = document.activeElement && document.activeElement.id;
  // Don't blow away focused textarea/search input on background CRDT updates
  if (activeId === 'camp-dm-notes' || activeId === 'camp-dm-mon-search') {
    const pill = root.querySelector('#camp-live-status-pill');
    if (pill && sess) {
      pill.textContent = sess.statusText;
      pill.className = `hesavi-sync-pill ${statusPillClass(sess.statusState)}`;
    }
    return;
  }
  renderCampaignRoot(root, _currentApp);
}

function statusPillClass(state) {
  if (state === 'live') return 'is-live';
  if (state === 'waiting') return 'is-busy';
  if (state === 'error') return 'is-err';
  return '';
}

function renderLobbyHtml(app) {
  if (globalThis.__hesaviPendingCampaignCode && !viewState.joinCode) {
    viewState.joinCode = String(globalThis.__hesaviPendingCampaignCode).trim().toLowerCase();
    globalThis.__hesaviPendingCampaignCode = '';
  }
  if (!viewState.createCode) {
    viewState.createCode = generateCampaignRoomCode('party');
  }
  const saved = loadSavedCampaigns();
  const heroes = (app.state && Array.isArray(app.state.characters)) ? app.state.characters : [];

  return `
    <div class="space-y-4">
      <div class="ui-tab-banner p-4 sm:p-5">
        <div class="text-[10px] font-extrabold uppercase tracking-[0.25em] text-amber-400">Zero-Server Party Hub</div>
        <h1 class="font-fantasy-title text-xl sm:text-2xl font-black text-white mt-1">Campaign Hub</h1>
        <p class="text-xs text-slate-300 mt-1 max-w-2xl leading-relaxed">
          Sync your party roster, shared initiative tracker, live dice feed, quests, and loot over encrypted peer-to-peer WebRTC — or offline on local Wi-Fi with QR handshakes. DM notes and hidden monsters never leave the DM&rsquo;s device.
        </p>
      </div>

      ${saved.length > 0 ? `
        <div class="ddb-card p-4 space-y-2.5">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-white">Saved Campaigns</h2>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            ${saved.map((rec) => `
              <div class="ddb-card-alt p-3 flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm font-extrabold text-white truncate">${esc(rec.name)}</span>
                    <span class="px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase ${rec.role === 'dm' ? 'bg-amber-500/20 border border-amber-500/50 text-amber-300' : 'bg-sky-500/20 border border-sky-500/40 text-sky-300'}">${rec.role === 'dm' ? 'DM' : 'Player'}</span>
                  </div>
                  <div class="text-[11px] font-mono text-slate-400 mt-0.5">Room: ${esc(rec.roomCode)}</div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" data-camp-open="${esc(rec.id)}" class="px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">Open</button>
                  <button type="button" data-camp-del="${esc(rec.id)}" class="px-2 py-1.5 rounded-lg bg-[#1b1f27] hover:bg-rose-950 border border-[#323949] text-xs font-bold text-rose-300" aria-label="Delete campaign">&times;</button>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="ddb-card p-4 space-y-3 border border-amber-500/40">
          <div class="flex items-center gap-2">
            <span class="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-[10px] font-extrabold uppercase text-amber-300">Dungeon Master</span>
            <h2 class="text-sm font-extrabold text-white">Create Campaign</h2>
          </div>
          <div class="space-y-2">
            <input id="camp-create-name" type="text" value="${esc(viewState.createName)}" placeholder="Campaign name (e.g. Hyland Campaign)" class="w-full h-9 px-3 rounded-lg bg-[#0e0e11] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs text-white placeholder-slate-500" />
            <div class="flex gap-1.5">
              <input id="camp-create-code" type="text" value="${esc(viewState.createCode)}" placeholder="Room code" class="flex-1 h-9 px-3 rounded-lg bg-[#0e0e11] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs font-mono text-amber-300" />
              <button type="button" id="camp-create-gen-btn" class="h-9 px-2.5 rounded-lg bg-[#232833] border border-[#384152] text-[11px] font-bold text-amber-300 whitespace-nowrap">+ Code</button>
            </div>
            <button type="button" id="camp-create-submit" class="w-full py-2.5 rounded-xl ddb-btn-primary text-xs font-extrabold">Create &amp; Open Campaign</button>
          </div>
        </div>

        <div class="ddb-card p-4 space-y-3 border border-sky-500/40">
          <div class="flex items-center gap-2">
            <span class="px-2 py-0.5 rounded bg-sky-500/20 border border-sky-500/40 text-[10px] font-extrabold uppercase text-sky-300">Player</span>
            <h2 class="text-sm font-extrabold text-white">Join Campaign</h2>
          </div>
          <div class="space-y-2">
            <input id="camp-join-code" type="text" value="${esc(viewState.joinCode)}" placeholder="Enter DM room code (e.g. hyland-4k9p)" class="w-full h-9 px-3 rounded-lg bg-[#0e0e11] border border-[#323949] focus:border-sky-400 focus:outline-none text-xs font-mono text-sky-300 placeholder-slate-500" />
            <select id="camp-join-char" class="w-full h-9 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white">
              <option value="">Link a Character (Optional)</option>
              ${heroes.map((h) => `<option value="${esc(h.id)}" ${viewState.joinCharId === h.id ? 'selected' : ''}>${esc(h.name)} (Lvl ${h.level || 1})</option>`).join('')}
            </select>
            <input id="camp-join-player" type="text" value="${esc(viewState.joinPlayerName)}" placeholder="Your name (optional)" class="w-full h-9 px-3 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white placeholder-slate-500" />
            <button type="button" id="camp-join-submit" class="w-full py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-extrabold text-white">Join Campaign</button>
          </div>
        </div>
      </div>

      <div class="ddb-card p-3.5 flex flex-wrap items-center justify-between gap-2">
        <div class="text-xs text-slate-300">Received a <code>.hesavi-campaign</code> snapshot file in Discord or WhatsApp?</div>
        <label class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-slate-200 cursor-pointer">
          Import .hesavi-campaign
          <input id="camp-lobby-import" type="file" accept=".hesavi-campaign,.hesavi-sync,.gz" class="sr-only" />
        </label>
      </div>
    </div>
  `;
}

function renderOverviewSubTab(sess, isDM, app) {
  const roster = getPartyRoster(sess.sharedDoc);
  const initState = getInitiativeState(sess.sharedDoc);
  const diceFeed = getSharedDiceFeed(sess.sharedDoc);
  const privRolls = Boolean(sess.record.dmPrivateRolls);
  const localCharIds = new Set(((app && app.state && app.state.characters) || []).map((h) => h && h.id).filter(Boolean));
  const dbMons = (app && app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
  const initMonQ = String(viewState.initMonsterQuery || '').trim().toLowerCase();
  const initMonMatches = initMonQ
    ? dbMons.filter((m) => m && m.name && (m.name.toLowerCase().includes(initMonQ) || String(m.type || '').toLowerCase().includes(initMonQ))).slice(0, 6)
    : [];
  const findBestiaryMonster = (entry) => {
    if (!entry || entry.type !== 'npc') return null;
    const key = String(entry.monsterName || entry.name || '').trim().toLowerCase();
    if (!key) return null;
    return dbMons.find((m) => m && m.name && m.name.toLowerCase() === key) || null;
  };

  return `
    <div class="space-y-4">
      <!-- PARTY ROSTER -->
      <div class="ddb-card p-3.5 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Party Roster (${roster.length})</h3>
          ${isDM && roster.length > 0 ? `<button type="button" id="camp-init-add-party" class="px-2.5 py-1 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-amber-300">+ Add Party to Initiative</button>` : ''}
        </div>
        ${roster.length === 0 ? `
          <div class="text-xs text-slate-400 py-2">No linked heroes yet. Players link their character above (or join via the invite QR) to appear here live.</div>
        ` : `
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            ${roster.map((c) => {
              const pct = Math.max(0, Math.min(100, Math.round((Number(c.hp || 0) / Math.max(1, Number(c.maxHp || 1))) * 100)));
              const barColor = pct > 50 ? '#10b981' : (pct > 25 ? '#f59e0b' : '#f43f5e');
              const av = safeAvatarUrl(c.avatarDataUrl);
              const isLocalHero = localCharIds.has(c.id);
              return `
                <div class="ddb-card-alt p-3 space-y-2">
                  <div class="flex items-center gap-2.5 ${isLocalHero ? 'cursor-pointer hover:opacity-90' : ''}" ${isLocalHero ? `data-roster-open-char="${esc(c.id)}"` : ''}>
                    ${av
                      ? `<img src="${esc(av)}" alt="" class="w-10 h-10 rounded-full object-cover border border-[#384152] shrink-0" />`
                      : `<div class="w-10 h-10 rounded-full bg-[#14171f] border border-[#384152] flex items-center justify-center text-xs font-extrabold text-amber-300 shrink-0">${esc(String(c.name || '?').slice(0, 2).toUpperCase())}</div>`
                    }
                    <div class="min-w-0 flex-1">
                      <div class="text-xs font-extrabold text-white truncate">${esc(c.name)}</div>
                      <div class="text-[10px] text-slate-400 truncate">Lvl ${c.level} ${esc(c.classSummary)}</div>
                      ${!isLocalHero && c.playerName ? `<div class="text-[9px] text-sky-300/90 truncate">${esc(c.playerName)}</div>` : ''}
                    </div>
                  </div>
                  <div class="space-y-1">
                    <div class="flex justify-between text-[11px] ui-num font-bold">
                      <span class="text-slate-300">HP ${c.hp}/${c.maxHp}${c.tempHp > 0 ? ` <span class="text-sky-300">(+${c.tempHp})</span>` : ''}</span>
                      <span class="text-amber-300">AC ${c.ac}</span>
                    </div>
                    <div class="hesavi-hp-bar"><div class="hesavi-hp-fill" style="width:${pct}%;background:${barColor};"></div></div>
                    <div class="flex items-center justify-between text-[10px] text-slate-400">
                      <span>Pass. PERC ${c.passivePerception}</span>
                      ${c.inspiration ? `<span class="text-amber-300 font-bold">INSP</span>` : ''}
                    </div>
                    ${Array.isArray(c.conditions) && c.conditions.length > 0 ? `
                      <div class="flex flex-wrap gap-1 pt-0.5">${c.conditions.map((cond) => `<span class="px-1.5 py-0.5 rounded bg-rose-950/70 border border-rose-500/40 text-[9px] font-bold text-rose-200">${esc(cond)}</span>`).join('')}</div>
                    ` : ''}
                    ${isLocalHero ? `
                      <button type="button" data-roster-open-char="${esc(c.id)}" class="w-full mt-1 py-1 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[10px] font-bold text-amber-300">Open Sheet</button>
                    ` : ''}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>

      <!-- INITIATIVE + DICE FEED -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <div class="ddb-card p-3.5 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Initiative Tracker</h3>
              <span class="px-2 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-extrabold text-amber-300 ui-num">Round ${initState.round}</span>
            </div>
            ${isDM ? `
              <div class="flex items-center gap-1">
                <button type="button" id="camp-init-prev" class="px-2 py-1 rounded-lg bg-[#232833] border border-[#384152] text-[11px] font-bold text-slate-200">Prev</button>
                <button type="button" id="camp-init-next" class="px-2.5 py-1 rounded-lg ddb-btn-primary text-[11px] font-bold">Next Turn</button>
                <button type="button" id="camp-init-clear" class="px-2 py-1 rounded-lg bg-[#1b1f27] border border-[#323949] text-[11px] font-bold text-rose-300">Clear</button>
              </div>
            ` : ''}
          </div>

          <div class="space-y-1.5">
            <input id="camp-init-mon-search" type="text" value="${esc(viewState.initMonsterQuery)}" placeholder="Search Bestiary monster to add (e.g. Goblin)..." class="w-full h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs text-white" />
            ${initMonMatches.length > 0 ? `
              <div class="space-y-1">
                ${initMonMatches.map((m) => `
                  <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#14171f] border border-[#2a303c]">
                    <div class="text-xs text-white truncate min-w-0">${esc(m.name)} <span class="text-[10px] text-slate-400">CR ${esc(m.cr)} &bull; AC ${esc(m.ac)} &bull; HP ${esc(m.hp)}</span></div>
                    <div class="flex items-center gap-1 shrink-0">
                      <button type="button" data-init-add-mon="${esc(m.name)}" class="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-[10px] font-bold text-amber-300 whitespace-nowrap">+ Roll Init</button>
                      <button type="button" data-init-mon-stat="${esc(m.name)}" class="px-2 py-0.5 rounded bg-[#232833] border border-[#384152] text-[10px] font-bold text-sky-300">Stat</button>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>

          <form id="camp-init-form" class="grid grid-cols-6 gap-1.5">
            <input id="camp-init-name" type="text" placeholder="Combatant name" class="col-span-3 h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white" required />
            <input id="camp-init-val" type="number" placeholder="Init" class="col-span-1 h-8 px-1.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-center text-amber-300" required />
            <input id="camp-init-hp" type="number" placeholder="HP" class="col-span-1 h-8 px-1.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-center text-emerald-300" />
            <button type="submit" class="col-span-1 h-8 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-white">+</button>
          </form>

          ${initState.entries.length === 0 ? `
            <div class="text-xs text-slate-400 py-2">No combatants yet. Roll initiative on your sheet or add one above.</div>
          ` : `
            <div class="space-y-1.5">
              ${initState.entries.map((e, idx) => {
                const isTurn = idx === initState.activeIndex;
                const matchedMon = findBestiaryMonster(e);
                return `
                  <div class="ddb-card-alt p-2.5 flex flex-wrap items-center justify-between gap-2 ${isTurn ? 'hesavi-turn-active' : ''}">
                    <div class="flex items-center gap-2 min-w-0">
                      <span class="w-8 h-8 rounded-lg bg-[#0e0e11] border border-[#384152] flex items-center justify-center text-xs font-extrabold text-amber-300 ui-num shrink-0">${esc(e.init)}</span>
                      <div class="min-w-0">
                        <div class="flex items-center gap-1.5">
                          <span class="text-xs font-extrabold text-white truncate">${esc(e.name)}</span>
                          <span class="px-1 rounded text-[9px] font-bold uppercase ${e.type === 'npc' ? 'bg-rose-950 text-rose-300' : 'bg-sky-950 text-sky-300'}">${e.type === 'npc' ? 'NPC' : 'PC'}</span>
                          ${matchedMon ? `<button type="button" data-init-mon-stat="${esc(matchedMon.name)}" class="px-1.5 py-0.5 rounded bg-[#232833] border border-[#384152] text-[9px] font-bold text-sky-300">Stat</button>` : ''}
                        </div>
                        <div class="text-[10px] text-slate-400 ui-num">
                          ${e.hp !== null ? `HP ${e.hp}${e.maxHp ? `/${e.maxHp}` : ''}` : ''}${e.ac !== null ? ` &bull; AC ${e.ac}` : ''}
                        </div>
                      </div>
                    </div>
                    ${isDM ? `
                      <div class="flex items-center gap-1 shrink-0">
                        ${e.hp !== null ? `
                          <button type="button" data-init-hp="${esc(e.id)}" data-delta="-5" class="px-1.5 py-0.5 rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-5</button>
                          <button type="button" data-init-hp="${esc(e.id)}" data-delta="-1" class="px-1.5 py-0.5 rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-1</button>
                          <button type="button" data-init-hp="${esc(e.id)}" data-delta="1" class="px-1.5 py-0.5 rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+1</button>
                          <button type="button" data-init-hp="${esc(e.id)}" data-delta="5" class="px-1.5 py-0.5 rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+5</button>
                        ` : ''}
                        <button type="button" data-init-del="${esc(e.id)}" class="px-1.5 py-0.5 rounded bg-[#1b1f27] border border-[#323949] text-[10px] font-bold text-slate-400 hover:text-rose-300" aria-label="Remove">&times;</button>
                      </div>
                    ` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          `}
        </div>

        <div class="ddb-card p-3.5 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Live Dice Feed (${diceFeed.length})</h3>
            ${isDM ? `
              <label class="inline-flex items-center gap-1.5 text-[11px] font-bold cursor-pointer ${privRolls ? 'text-amber-300' : 'text-slate-400'}">
                <input id="camp-dm-priv-rolls" type="checkbox" ${privRolls ? 'checked' : ''} class="accent-[#c53131]" />
                <span>${privRolls ? 'Private DM Roll (Hidden)' : 'Share DM Rolls'}</span>
              </label>
            ` : ''}
          </div>
          ${diceFeed.length === 0 ? `
            <div class="text-xs text-slate-400 py-2">Every roll made on your Character Sheet or Quick Dice Roller appears here live for the party.</div>
          ` : `
            <div class="space-y-1.5 max-h-80 overflow-y-auto pr-1">
              ${diceFeed.map((r) => `
                <div class="ddb-card-alt p-2.5 flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-[11px] font-extrabold text-amber-300">${esc(r.actor)}</span>
                      <span class="text-[10px] text-slate-400">${esc(r.timeDisplay)}</span>
                      ${r.isNat20 ? `<span class="ui-log-badge bg-emerald-500/20 border border-emerald-500/50 text-emerald-300">NAT 20</span>` : ''}
                      ${r.isNat1 ? `<span class="ui-log-badge bg-rose-500/20 border border-rose-500/50 text-rose-300">NAT 1</span>` : ''}
                      ${r.isCritDamage ? `<span class="ui-log-badge bg-emerald-500/20 border border-emerald-500/50 text-emerald-300">CRIT DMG</span>` : ''}
                    </div>
                    <div class="text-xs font-bold text-white leading-snug ui-roll-formula">${esc(r.title)}</div>
                    <div class="text-[10px] font-mono text-slate-400 ui-roll-formula">${esc(r.formula)}</div>
                  </div>
                  <div class="text-xl font-black ui-num shrink-0 ${r.isNat20 || r.isCritDamage ? 'text-emerald-400' : (r.isNat1 ? 'text-rose-400' : 'text-amber-400')}">${esc(r.total)}</div>
                </div>
              `).join('')}
            </div>
          `}
        </div>
      </div>
    </div>
  `;
}

function renderNotesLootSubTab(sess) {
  const quests = getSharedList(sess.sharedDoc, 'quests');
  const loot = getSharedList(sess.sharedDoc, 'partyLoot');
  const notes = getSharedList(sess.sharedDoc, 'notes');

  return `
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
      <div class="ddb-card p-3.5 space-y-2.5">
        <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Quests (${quests.length})</h3>
        <form id="camp-quest-form" class="space-y-1.5">
          <input id="camp-quest-title" type="text" placeholder="Quest objective..." class="w-full h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white" required />
          <input id="camp-quest-details" type="text" placeholder="Details / NPC (optional)" class="w-full h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-slate-200" />
          <button type="submit" class="w-full py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">+ Add Quest</button>
        </form>
        <div class="space-y-1.5">
          ${quests.map((q) => `
            <div class="ddb-card-alt p-2.5 flex items-start justify-between gap-2">
              <label class="flex items-start gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" data-quest-toggle="${esc(q.id)}" ${q.done ? 'checked' : ''} class="mt-0.5 accent-[#c53131]" />
                <div class="min-w-0">
                  <div class="text-xs font-bold ${q.done ? 'line-through text-slate-500' : 'text-white'}">${esc(q.title)}</div>
                  ${q.details ? `<div class="text-[11px] text-slate-400">${esc(q.details)}</div>` : ''}
                </div>
              </label>
              <button type="button" data-list-del="quests" data-item-id="${esc(q.id)}" class="text-xs text-slate-500 hover:text-rose-300 px-1">&times;</button>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="ddb-card p-3.5 space-y-2.5">
        <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Party Loot (${loot.length})</h3>
        <form id="camp-loot-form" class="grid grid-cols-5 gap-1.5">
          <input id="camp-loot-name" type="text" placeholder="Item or Gold..." class="col-span-3 h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white" required />
          <input id="camp-loot-qty" type="number" min="1" value="1" class="col-span-1 h-8 px-1.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-center text-amber-300" />
          <button type="submit" class="col-span-1 h-8 rounded-lg ddb-btn-primary text-xs font-bold">+</button>
        </form>
        <div class="space-y-1.5">
          ${loot.map((it) => `
            <div class="ddb-card-alt p-2.5 flex items-center justify-between gap-2">
              <div class="text-xs font-bold text-white truncate">${esc(it.name)}</div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" data-loot-qty="${esc(it.id)}" data-delta="-1" class="w-6 h-6 rounded bg-[#1b1f27] border border-[#323949] text-xs font-bold text-slate-300">-</button>
                <span class="px-1.5 text-xs font-extrabold text-amber-300 ui-num">${esc(it.qty)}</span>
                <button type="button" data-loot-qty="${esc(it.id)}" data-delta="1" class="w-6 h-6 rounded bg-[#1b1f27] border border-[#323949] text-xs font-bold text-slate-300">+</button>
                <button type="button" data-list-del="partyLoot" data-item-id="${esc(it.id)}" class="text-xs text-slate-500 hover:text-rose-300 px-1">&times;</button>
              </div>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="ddb-card p-3.5 space-y-2.5">
        <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Shared Notes (${notes.length})</h3>
        <form id="camp-note-form" class="space-y-1.5">
          <input id="camp-note-title" type="text" placeholder="Note title..." class="w-full h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white" required />
          <textarea id="camp-note-body" rows="2" placeholder="Session recap, handout text, clues..." class="w-full p-2 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-slate-200"></textarea>
          <button type="submit" class="w-full py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">+ Share Note</button>
        </form>
        <div class="space-y-1.5">
          ${notes.map((n) => `
            <div class="ddb-card-alt p-2.5 space-y-1">
              <div class="flex items-start justify-between gap-2">
                <div class="text-xs font-bold text-white">${esc(n.title)}</div>
                <button type="button" data-list-del="notes" data-item-id="${esc(n.id)}" class="text-xs text-slate-500 hover:text-rose-300 px-1">&times;</button>
              </div>
              ${n.body ? `<div class="text-[11px] text-slate-300 whitespace-pre-line">${esc(n.body)}</div>` : ''}
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

function renderDmScreenSubTab(sess, app) {
  const privateNotes = getDmPrivateNotes(sess.dmOnlyDoc);
  const hiddenMons = getHiddenMonsters(sess.dmOnlyDoc);
  const q = viewState.dmMonsterQuery.trim().toLowerCase();
  const dbMons = (app.DB && Array.isArray(app.DB.monsters)) ? app.DB.monsters : [];
  const matches = q
    ? dbMons.filter((m) => m && m.name && m.name.toLowerCase().includes(q)).slice(0, 6)
    : [];

  return `
    <div class="space-y-4">
      <div class="p-3 rounded-xl bg-amber-950/40 border border-amber-500/50 text-xs text-amber-200">
        <strong>Local Only &bull; DM Vault:</strong> Everything on this tab is stored strictly in your browser&rsquo;s private DM database and is <strong>never transmitted to players</strong> until you tap <strong>Reveal to Party</strong>.
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <div class="ddb-card p-3.5 space-y-2">
          <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Private DM Notes</h3>
          <textarea id="camp-dm-notes" rows="10" placeholder="Secret plot twists, traps, hidden DCs, ambush triggers..." class="w-full p-2.5 rounded-xl bg-[#0e0e11] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs text-slate-100 leading-relaxed">${esc(privateNotes)}</textarea>
        </div>

        <div class="ddb-card p-3.5 space-y-3">
          <h3 class="text-xs font-extrabold uppercase tracking-wider text-white">Hidden Monsters &amp; Prep (${hiddenMons.length})</h3>
          <div class="space-y-1.5">
            <input id="camp-dm-mon-search" type="text" value="${esc(viewState.dmMonsterQuery)}" placeholder="Search Compendium Bestiary to stage..." class="w-full h-8 px-2.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white" />
            ${matches.length > 0 ? `
              <div class="space-y-1">
                ${matches.map((m) => `
                  <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#14171f] border border-[#2a303c]">
                    <div class="text-xs text-white truncate">${esc(m.name)} <span class="text-[10px] text-slate-400">CR ${esc(m.cr)} &bull; AC ${esc(m.ac)}</span></div>
                    <button type="button" data-dm-stage-mon="${esc(m.name)}" class="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-[10px] font-bold text-amber-300 shrink-0">+ Stage</button>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>

          <form id="camp-dm-custom-mon-form" class="grid grid-cols-6 gap-1.5 pt-2 border-t border-[#2a303c]">
            <input id="camp-dm-cm-name" type="text" placeholder="Custom monster" class="col-span-2 h-8 px-2 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-white" required />
            <input id="camp-dm-cm-hp" type="number" placeholder="HP" value="20" class="col-span-1 h-8 px-1.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-center text-emerald-300" />
            <input id="camp-dm-cm-ac" type="number" placeholder="AC" value="13" class="col-span-1 h-8 px-1.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-center text-amber-300" />
            <input id="camp-dm-cm-init" type="number" placeholder="Init" value="10" class="col-span-1 h-8 px-1.5 rounded-lg bg-[#0e0e11] border border-[#323949] text-xs text-center text-sky-300" />
            <button type="submit" class="col-span-1 h-8 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-white">+</button>
          </form>

          <div class="space-y-2">
            ${hiddenMons.length === 0 ? `
              <div class="text-xs text-slate-400">No hidden monsters staged yet.</div>
            ` : hiddenMons.map((m) => `
              <div class="ddb-card-alt p-2.5 space-y-2 border border-amber-500/30">
                <div class="flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <div class="text-xs font-extrabold text-white truncate">${esc(m.name)} <span class="text-[10px] text-amber-300">HIDDEN</span></div>
                    <div class="text-[10px] text-slate-400 ui-num">HP ${m.hp}/${m.maxHp} &bull; AC ${m.ac} &bull; Init ${m.init}${m.cr ? ` &bull; CR ${esc(m.cr)}` : ''}</div>
                  </div>
                  <div class="flex items-center gap-1 shrink-0">
                    <button type="button" data-dm-mon-hp="${esc(m.id)}" data-delta="-5" class="px-1.5 py-0.5 rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-5</button>
                    <button type="button" data-dm-mon-hp="${esc(m.id)}" data-delta="-1" class="px-1.5 py-0.5 rounded bg-rose-950 border border-rose-500/40 text-[10px] font-bold text-rose-200">-1</button>
                    <button type="button" data-dm-mon-hp="${esc(m.id)}" data-delta="5" class="px-1.5 py-0.5 rounded bg-emerald-950 border border-emerald-500/40 text-[10px] font-bold text-emerald-200">+5</button>
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <button type="button" data-dm-mon-reveal="${esc(m.id)}" class="px-2.5 py-1 rounded-lg ddb-btn-primary text-[11px] font-bold">Reveal to Party</button>
                  <button type="button" data-dm-mon-stat="${esc(m.name)}" class="px-2.5 py-1 rounded-lg bg-[#232833] border border-[#384152] text-[11px] font-bold text-sky-300">Stat Block</button>
                  <button type="button" data-dm-mon-del="${esc(m.id)}" class="ml-auto px-2 py-1 rounded-lg bg-[#1b1f27] border border-[#323949] text-[11px] font-bold text-rose-300">Delete</button>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderActiveHubHtml(sess, app) {
  const meta = getCampaignMeta(sess.sharedDoc);
  const isDM = sess.record.role === 'dm';
  const heroes = (app.state && Array.isArray(app.state.characters)) ? app.state.characters : [];
  const inviteUrl = buildCampaignLink(sess.record.roomCode);
  const inviteQr = viewState.inviteOpen ? renderQrSvg(inviteUrl) : '';

  return `
    <div class="space-y-3.5">
      <!-- SESSION BAR -->
      <div class="ddb-card p-3.5 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0 flex-wrap">
            <button type="button" id="camp-back-btn" class="h-8 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-slate-200">&larr; Campaigns</button>
            <h1 class="text-sm sm:text-base font-extrabold text-white truncate">${esc(meta.name || sess.record.name)}</h1>
            <span class="px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase ${isDM ? 'bg-amber-500/20 border border-amber-500/50 text-amber-300' : 'bg-sky-500/20 border border-sky-500/40 text-sky-300'}">${isDM ? 'DM' : 'Player'}</span>
            <span id="camp-live-status-pill" class="hesavi-sync-pill ${statusPillClass(sess.statusState)}">${esc(sess.statusText)}</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" id="camp-conn-toggle" class="h-8 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold ${sess.isConnected ? 'text-emerald-300' : 'text-amber-300'}">${sess.isConnected ? 'Go Offline' : 'Connect Live'}</button>
            <button type="button" id="camp-invite-toggle" class="h-8 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-sky-300">Invite / QR</button>
            <button type="button" id="camp-export-btn" class="h-8 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-slate-200">Export</button>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[#2a303c]">
          <span class="text-[11px] font-bold text-slate-400">Linked Hero:</span>
          ${(() => {
            const linkedHero = heroes.find((h) => h && h.id === sess.record.linkedCharId) || null;
            const badge = (h, sz = 'w-6 h-6 text-[9px]') => {
              const av = h ? safeAvatarUrl(h.avatarDataUrl) : '';
              if (av) return `<img src="${esc(av)}" alt="" class="${sz} rounded-full object-cover border border-[#384152] shrink-0" />`;
              const init = h ? esc(String(h.name || '?').slice(0, 2).toUpperCase()) : 'DM';
              return `<span class="${sz} rounded-full bg-[#14171f] border border-[#384152] inline-flex items-center justify-center font-extrabold ${h ? 'text-amber-300' : 'text-slate-400'} shrink-0">${init}</span>`;
            };
            const summary = (h) => {
              if (!h) return 'DM / Spectator';
              const cls = typeof app.formatCharacterClassSummary === 'function' ? app.formatCharacterClassSummary(h) : '';
              return cls ? `Lvl ${h.level || 1} ${cls}` : `Lvl ${h.level || 1}`;
            };
            return `
              <div class="hesavi-hero-picker">
                <button type="button" id="camp-hero-picker-trigger" class="hesavi-hero-trigger" aria-haspopup="listbox" aria-expanded="${Boolean(viewState.heroMenuOpen)}">
                  ${badge(linkedHero, 'w-6 h-6 text-[9px]')}
                  <span class="truncate min-w-0">${linkedHero ? `${esc(linkedHero.name)} <span class="text-slate-400 font-semibold">(Lvl ${linkedHero.level || 1})</span>` : 'None (DM / Spectator)'}</span>
                  <svg class="w-3.5 h-3.5 text-slate-400 shrink-0 ml-auto" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
                </button>
                ${viewState.heroMenuOpen ? `
                  <div class="hesavi-hero-menu space-y-0.5" role="listbox" aria-label="Select Linked Hero">
                    <button type="button" role="option" aria-selected="${!linkedHero}" data-pick-hero="" class="hesavi-hero-option ${!linkedHero ? 'is-selected' : ''}">
                      ${badge(null, 'w-7 h-7 text-[10px]')}
                      <div class="min-w-0 flex-1">
                        <div class="text-xs font-bold text-slate-200 truncate">None</div>
                        <div class="text-[10px] text-slate-400 truncate">DM / Spectator</div>
                      </div>
                      ${!linkedHero ? '<span class="text-amber-300 text-xs font-extrabold shrink-0">&#10003;</span>' : ''}
                    </button>
                    ${heroes.map((h) => {
                      const sel = linkedHero && linkedHero.id === h.id;
                      return `
                        <button type="button" role="option" aria-selected="${Boolean(sel)}" data-pick-hero="${esc(h.id)}" class="hesavi-hero-option ${sel ? 'is-selected' : ''}">
                          ${badge(h, 'w-7 h-7 text-[10px]')}
                          <div class="min-w-0 flex-1">
                            <div class="text-xs font-extrabold text-white truncate">${esc(h.name)}</div>
                            <div class="text-[10px] text-slate-400 truncate">${esc(summary(h))}</div>
                          </div>
                          ${sel ? '<span class="text-amber-300 text-xs font-extrabold shrink-0">&#10003;</span>' : ''}
                        </button>
                      `;
                    }).join('')}
                  </div>
                ` : ''}
              </div>
            `;
          })()}
          ${sess.record.linkedCharId ? `<button type="button" id="camp-open-sheet-btn" class="h-8 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-amber-300">Open Sheet</button>` : ''}
          <span class="ml-auto text-[10px] font-mono text-slate-500">Room: ${esc(sess.record.roomCode)}</span>
        </div>

        ${viewState.inviteOpen ? `
          <div class="p-3 rounded-xl bg-[#0f1318] border border-[#2a303c] space-y-3">
            <div class="flex flex-col sm:flex-row items-center gap-3">
              <div class="hesavi-qr-box shrink-0">${inviteQr}</div>
              <div class="space-y-2 text-center sm:text-left min-w-0 flex-1">
                <div class="text-xs font-bold text-white">Invite Link &amp; QR (Online P2P)</div>
                <div class="text-[11px] font-mono text-slate-400 break-all">${esc(inviteUrl)}</div>
                <div class="flex flex-wrap gap-2 justify-center sm:justify-start">
                  <button type="button" id="camp-copy-invite" class="px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">Copy Invite Link</button>
                  <button type="button" id="camp-offline-toggle" class="px-3 py-1.5 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">Offline Local Wi-Fi QR</button>
                </div>
              </div>
            </div>
            ${viewState.offlineOpen ? `
              <div class="p-3 rounded-xl bg-[#09090b] border border-sky-500/40 space-y-2">
                <div class="flex gap-2">
                  <button type="button" id="camp-off-host-tab" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${viewState.offlineMode === 'host' ? 'bg-sky-600 border-sky-400 text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-300'}">Host Offline</button>
                  <button type="button" id="camp-off-join-tab" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${viewState.offlineMode === 'join' ? 'bg-sky-600 border-sky-400 text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-300'}">Join Offline</button>
                </div>
                ${viewState.offlineMode === 'host' ? `
                  <button type="button" id="camp-off-host-start" class="px-3 py-1.5 rounded-lg bg-sky-600 text-xs font-bold text-white">Generate Offer QR</button>
                  ${sess.offlineOfferCode ? `
                    <div class="flex flex-col sm:flex-row gap-3 items-center">
                      <div class="hesavi-qr-box shrink-0">${sess.offlineQrSvg}</div>
                      <div class="flex-1 w-full space-y-2">
                        <textarea rows="2" readonly class="w-full p-2 rounded-lg bg-[#14171f] border border-[#323949] font-mono text-[10px] text-slate-300">${esc(sess.offlineOfferCode)}</textarea>
                        <input id="camp-off-answer-in" type="text" placeholder="Paste player reply code (H1:...)" class="w-full h-8 px-2.5 rounded-lg bg-[#14171f] border border-[#323949] font-mono text-[11px] text-emerald-300" />
                        <div class="flex gap-2">
                          <button type="button" id="camp-off-accept-btn" class="px-3 py-1 rounded-lg ddb-btn-primary text-xs font-bold">Accept Answer</button>
                          <button type="button" id="camp-off-scan-btn" class="px-3 py-1 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">${viewState.scanning ? 'Stop Camera' : 'Scan Reply'}</button>
                        </div>
                      </div>
                    </div>
                  ` : ''}
                ` : `
                  <input id="camp-off-offer-in" type="text" value="${esc(sess.offlineOfferCode)}" placeholder="Paste Host offer code (H1:...)" class="w-full h-8 px-2.5 rounded-lg bg-[#14171f] border border-[#323949] font-mono text-[11px] text-sky-300" />
                  <div class="flex gap-2">
                    <button type="button" id="camp-off-join-start" class="px-3 py-1 rounded-lg bg-sky-600 text-xs font-bold text-white">Create Reply QR</button>
                    <button type="button" id="camp-off-scan-btn" class="px-3 py-1 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">${viewState.scanning ? 'Stop Camera' : 'Scan Offer'}</button>
                  </div>
                  ${sess.offlineAnswerCode ? `<div class="hesavi-qr-box mt-2">${sess.offlineQrSvg}</div><textarea rows="2" readonly class="w-full p-2 rounded-lg bg-[#14171f] border border-[#323949] font-mono text-[10px] text-emerald-300">${esc(sess.offlineAnswerCode)}</textarea>` : ''}
                `}
                <video id="camp-qr-video" class="hesavi-qr-video ${viewState.scanning ? '' : 'hidden'}" playsinline muted></video>
              </div>
            ` : ''}
          </div>
        ` : ''}
      </div>

      <!-- SUB-TABS -->
      <div class="flex flex-wrap gap-2">
        <button type="button" data-camp-subtab="overview" class="hesavi-subtab-btn ${sess.subTab === 'overview' ? 'is-active' : ''}">Overview</button>
        <button type="button" data-camp-subtab="battlemap" class="hesavi-subtab-btn ${sess.subTab === 'battlemap' ? 'is-active' : ''}">Battlemap</button>
        <button type="button" data-camp-subtab="notes" class="hesavi-subtab-btn ${sess.subTab === 'notes' ? 'is-active' : ''}">Notes &amp; Loot</button>
        ${isDM ? `<button type="button" data-camp-subtab="dm" class="hesavi-subtab-btn ${sess.subTab === 'dm' ? 'is-active' : ''}">DM Screen</button>` : ''}
      </div>

      ${sess.subTab === 'battlemap'
        ? `<div id="hesavi-battlemap-root"><div class="ddb-card p-6 text-center text-xs text-slate-400">Loading Battlemap...</div></div>`
        : (sess.subTab === 'notes'
          ? renderNotesLootSubTab(sess)
          : (sess.subTab === 'dm' && isDM ? renderDmScreenSubTab(sess, app) : renderOverviewSubTab(sess, isDM, app)))
      }
    </div>
  `;
}

function bindLobbyEvents(root, app) {
  const cName = root.querySelector('#camp-create-name');
  const cCode = root.querySelector('#camp-create-code');
  const jCode = root.querySelector('#camp-join-code');
  const jChar = root.querySelector('#camp-join-char');
  const jPlayer = root.querySelector('#camp-join-player');

  if (cName) cName.addEventListener('input', () => { viewState.createName = cName.value; });
  if (cCode) cCode.addEventListener('input', () => { viewState.createCode = cCode.value; });
  if (jCode) jCode.addEventListener('input', () => { viewState.joinCode = jCode.value; });
  if (jChar) jChar.addEventListener('change', () => { viewState.joinCharId = jChar.value; });
  if (jPlayer) jPlayer.addEventListener('input', () => { viewState.joinPlayerName = jPlayer.value; });

  root.querySelector('#camp-create-gen-btn')?.addEventListener('click', () => {
    viewState.createCode = generateCampaignRoomCode(viewState.createName || 'party');
    renderCampaignRoot(root, app);
  });

  root.querySelector('#camp-create-submit')?.addEventListener('click', async () => {
    const name = (viewState.createName || 'My Campaign').trim();
    const roomCode = (viewState.createCode || generateCampaignRoomCode(name)).trim().toLowerCase();
    if (roomCode.length < 4) {
      app.showStatusToast('Room code must be at least 4 characters.');
      return;
    }
    const rec = { id: `dm_${roomCode}`, roomCode, name, role: 'dm', linkedCharId: '', playerName: 'DM', dmPrivateRolls: false };
    await openCampaignSession(rec, app, { autoConnect: true });
    renderCampaignRoot(root, app);
  });

  root.querySelector('#camp-join-submit')?.addEventListener('click', async () => {
    const roomCode = (viewState.joinCode || '').trim().toLowerCase();
    if (roomCode.length < 4) {
      app.showStatusToast('Enter the DM room code (at least 4 characters).');
      return;
    }
    const rec = {
      id: `pl_${roomCode}`,
      roomCode,
      name: `Campaign (${roomCode})`,
      role: 'player',
      linkedCharId: viewState.joinCharId || '',
      playerName: viewState.joinPlayerName || ''
    };
    await openCampaignSession(rec, app, { autoConnect: true });
    renderCampaignRoot(root, app);
  });

  root.querySelectorAll('[data-camp-open]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rec = loadSavedCampaigns().find((c) => c.id === btn.getAttribute('data-camp-open'));
      if (!rec) return;
      await openCampaignSession(rec, app, { autoConnect: true });
      renderCampaignRoot(root, app);
    });
  });

  root.querySelectorAll('[data-camp-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      deleteSavedCampaign(btn.getAttribute('data-camp-del'));
      renderCampaignRoot(root, app);
    });
  });

  root.querySelector('#camp-lobby-import')?.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const env = await decodeCampaignSnapshot(new Uint8Array(await file.arrayBuffer()));
      const code = String((env.data.meta && env.data.meta.id) || generateCampaignRoomCode('imported')).toLowerCase();
      const name = String((env.data.meta && env.data.meta.name) || 'Imported Campaign');
      const sess = await openCampaignSession({ id: `pl_${code}`, roomCode: code, name, role: 'player', linkedCharId: '' }, app, { autoConnect: false });
      importCampaignSnapshotData(sess.sharedDoc, env.data);
      app.showStatusToast(`Imported campaign snapshot: ${name}`);
      renderCampaignRoot(root, app);
    } catch (err) {
      app.showStatusToast(`Import failed: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
}

function bindActiveEvents(root, sess, app) {
  const isDM = sess.record.role === 'dm';

  root.querySelector('#camp-back-btn')?.addEventListener('click', async () => {
    if (_activeScanner) { _activeScanner.stop(); _activeScanner = null; viewState.scanning = false; }
    destroyBattlemapHandle();
    await closeCampaignSession({ clearActiveKey: true });
    renderCampaignRoot(root, app);
  });

  root.querySelector('#camp-conn-toggle')?.addEventListener('click', async () => {
    await toggleSessionConnection(app);
    renderCampaignRoot(root, app);
  });

  root.querySelector('#camp-invite-toggle')?.addEventListener('click', () => {
    viewState.inviteOpen = !viewState.inviteOpen;
    renderCampaignRoot(root, app);
  });

  root.querySelector('#camp-copy-invite')?.addEventListener('click', () => {
    const url = buildCampaignLink(sess.record.roomCode);
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(() => app.showStatusToast('Copied campaign invite link!'));
  });

  root.querySelector('#camp-offline-toggle')?.addEventListener('click', () => {
    viewState.offlineOpen = !viewState.offlineOpen;
    renderCampaignRoot(root, app);
  });
  root.querySelector('#camp-off-host-tab')?.addEventListener('click', () => { viewState.offlineMode = 'host'; renderCampaignRoot(root, app); });
  root.querySelector('#camp-off-join-tab')?.addEventListener('click', () => { viewState.offlineMode = 'join'; renderCampaignRoot(root, app); });
  root.querySelector('#camp-off-host-start')?.addEventListener('click', async () => {
    await startOfflineCampaignHost();
    renderCampaignRoot(root, app);
  });
  root.querySelector('#camp-off-accept-btn')?.addEventListener('click', async () => {
    const val = root.querySelector('#camp-off-answer-in')?.value || '';
    if (!val.trim()) return;
    try {
      await acceptOfflineCampaignAnswer(val.trim());
      app.showStatusToast('Accepted offline reply — connecting!');
    } catch (err) {
      app.showStatusToast(`Invalid reply: ${err.message}`);
    }
  });
  root.querySelector('#camp-off-join-start')?.addEventListener('click', async () => {
    const val = root.querySelector('#camp-off-offer-in')?.value || '';
    if (!val.trim()) return;
    try {
      await joinOfflineCampaignOffer(val.trim());
      renderCampaignRoot(root, app);
    } catch (err) {
      app.showStatusToast(`Could not join offline: ${err.message}`);
    }
  });
  root.querySelector('#camp-off-scan-btn')?.addEventListener('click', async () => {
    if (_activeScanner) {
      _activeScanner.stop(); _activeScanner = null; viewState.scanning = false;
      renderCampaignRoot(root, app);
      return;
    }
    const videoEl = root.querySelector('#camp-qr-video');
    if (!videoEl) return;
    viewState.scanning = true;
    videoEl.classList.remove('hidden');
    _activeScanner = await scanQrFromVideo(videoEl, {
      onResult: (code) => {
        viewState.scanning = false;
        _activeScanner = null;
        if (viewState.offlineMode === 'host') {
          const el = root.querySelector('#camp-off-answer-in');
          if (el) el.value = code;
        } else {
          sess.offlineOfferCode = code;
          renderCampaignRoot(root, app);
        }
        app.showStatusToast('QR scanned!');
      },
      onError: (err) => {
        viewState.scanning = false;
        _activeScanner = null;
        app.showStatusToast(err.message);
        renderCampaignRoot(root, app);
      }
    });
  });

  root.querySelector('#camp-export-btn')?.addEventListener('click', async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    await downloadSnapshotFile(`${sess.record.roomCode}-${stamp}.hesavi-campaign`, 'campaign', exportCampaignSnapshotData(sess.sharedDoc));
    app.showStatusToast('Exported .hesavi-campaign snapshot!');
  });

  const heroTrigger = root.querySelector('#camp-hero-picker-trigger');
  if (heroTrigger) {
    heroTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      viewState.heroMenuOpen = !viewState.heroMenuOpen;
      renderCampaignRoot(root, app);
    });
  }
  root.querySelectorAll('[data-pick-hero]').forEach((opt) => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const heroId = opt.getAttribute('data-pick-hero') || '';
      viewState.heroMenuOpen = false;
      setLinkedCharacter(heroId, app);
      renderCampaignRoot(root, app);
    });
  });
  root.querySelector('#camp-open-sheet-btn')?.addEventListener('click', () => {
    const id = sess.record.linkedCharId;
    if (!id) return;
    if (typeof app.openCampaignCharacterDrawer === 'function') app.openCampaignCharacterDrawer(id);
    else if (typeof app.openCharacterSheet === 'function') app.openCharacterSheet(id);
  });

  root.querySelectorAll('[data-camp-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      viewState.heroMenuOpen = false;
      sess.subTab = btn.getAttribute('data-camp-subtab') || 'overview';
      renderCampaignRoot(root, app);
    });
  });

  // Overview events
  root.querySelectorAll('[data-roster-open-char]').forEach((el) => {
    el.addEventListener('click', () => {
      const charId = el.getAttribute('data-roster-open-char');
      if (!charId) return;
      if (typeof app.openCampaignCharacterDrawer === 'function') app.openCampaignCharacterDrawer(charId);
      else if (typeof app.openCharacterSheet === 'function') app.openCharacterSheet(charId);
    });
  });
  const initMonSearch = root.querySelector('#camp-init-mon-search');
  if (initMonSearch) {
    initMonSearch.addEventListener('input', () => {
      viewState.initMonsterQuery = initMonSearch.value;
      const pos = initMonSearch.selectionStart;
      renderCampaignRoot(root, app);
      const ref = root.querySelector('#camp-init-mon-search');
      if (ref) { ref.focus(); try { ref.setSelectionRange(pos, pos); } catch (_) {} }
    });
  }
  root.querySelectorAll('[data-init-add-mon]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.getAttribute('data-init-add-mon');
      const m = (app.DB && Array.isArray(app.DB.monsters) ? app.DB.monsters : []).find((x) => x && x.name === name);
      if (!m) return;
      const hp = parseHpNumber(m.hp, 15);
      const ac = parseHpNumber(m.ac, 12);
      const mod = computeMonsterInitBonus(m);
      const d20 = Math.floor(Math.random() * 20) + 1;
      const init = d20 + mod;
      const curEntries = getInitiativeState(sess.sharedDoc).entries;
      const label = nextInitiativeMonsterLabel(curEntries, m.name);
      upsertInitiativeEntry(sess.sharedDoc, {
        name: label,
        init,
        hp,
        maxHp: hp,
        ac,
        type: 'npc',
        monsterName: m.name
      });
      viewState.initMonsterQuery = '';
      if (typeof app.showStatusToast === 'function') {
        app.showStatusToast(`Added ${label} (Init ${init})`);
      }
      renderCampaignRoot(root, app);
    });
  });
  root.querySelectorAll('[data-init-mon-stat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.getAttribute('data-init-mon-stat');
      if (typeof app.openCampaignMonsterDrawer === 'function') app.openCampaignMonsterDrawer(name);
      else if (typeof app.showMonsterModal === 'function') app.showMonsterModal(name);
    });
  });
  root.querySelector('#camp-dm-priv-rolls')?.addEventListener('change', (e) => {
    setDmPrivateRolls(e.target.checked);
    renderCampaignRoot(root, app);
  });
  root.querySelector('#camp-init-prev')?.addEventListener('click', () => { advanceInitiativeTurn(sess.sharedDoc, -1); renderCampaignRoot(root, app); });
  root.querySelector('#camp-init-next')?.addEventListener('click', () => { advanceInitiativeTurn(sess.sharedDoc, 1); renderCampaignRoot(root, app); });
  root.querySelector('#camp-init-clear')?.addEventListener('click', () => { clearInitiative(sess.sharedDoc); renderCampaignRoot(root, app); });
  root.querySelector('#camp-init-add-party')?.addEventListener('click', () => {
    getPartyRoster(sess.sharedDoc).forEach((c) => {
      upsertInitiativeEntry(sess.sharedDoc, { id: `pc_${c.id}`, charId: c.id, name: c.name, init: 10, hp: c.hp, maxHp: c.maxHp, ac: c.ac, type: 'pc' });
    });
    renderCampaignRoot(root, app);
  });
  root.querySelector('#camp-init-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = root.querySelector('#camp-init-name')?.value || '';
    const init = Number(root.querySelector('#camp-init-val')?.value || 0);
    const hpRaw = root.querySelector('#camp-init-hp')?.value;
    const hp = hpRaw !== '' && hpRaw !== undefined ? Math.max(0, Number(hpRaw) || 0) : null;
    upsertInitiativeEntry(sess.sharedDoc, { name, init, hp, maxHp: hp !== null ? Math.max(1, hp) : null, type: isDM ? 'npc' : 'pc' });
    renderCampaignRoot(root, app);
  });
  root.querySelectorAll('[data-init-hp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateInitiativeHp(sess.sharedDoc, btn.getAttribute('data-init-hp'), Number(btn.getAttribute('data-delta')), true);
      renderCampaignRoot(root, app);
    });
  });
  root.querySelectorAll('[data-init-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeInitiativeEntry(sess.sharedDoc, btn.getAttribute('data-init-del'));
      renderCampaignRoot(root, app);
    });
  });

  // Notes & Loot events
  root.querySelector('#camp-quest-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    addSharedListItem(sess.sharedDoc, 'quests', {
      title: root.querySelector('#camp-quest-title')?.value || '',
      details: root.querySelector('#camp-quest-details')?.value || ''
    });
    renderCampaignRoot(root, app);
  });
  root.querySelectorAll('[data-quest-toggle]').forEach((chk) => {
    chk.addEventListener('change', () => { toggleQuestDone(sess.sharedDoc, chk.getAttribute('data-quest-toggle')); renderCampaignRoot(root, app); });
  });
  root.querySelector('#camp-loot-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    addSharedListItem(sess.sharedDoc, 'partyLoot', {
      name: root.querySelector('#camp-loot-name')?.value || '',
      qty: Number(root.querySelector('#camp-loot-qty')?.value || 1)
    });
    renderCampaignRoot(root, app);
  });
  root.querySelectorAll('[data-loot-qty]').forEach((btn) => {
    btn.addEventListener('click', () => { updateLootQty(sess.sharedDoc, btn.getAttribute('data-loot-qty'), Number(btn.getAttribute('data-delta'))); renderCampaignRoot(root, app); });
  });
  root.querySelector('#camp-note-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    addSharedListItem(sess.sharedDoc, 'notes', {
      title: root.querySelector('#camp-note-title')?.value || '',
      body: root.querySelector('#camp-note-body')?.value || ''
    });
    renderCampaignRoot(root, app);
  });
  root.querySelectorAll('[data-list-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeSharedListItem(sess.sharedDoc, btn.getAttribute('data-list-del'), btn.getAttribute('data-item-id'));
      renderCampaignRoot(root, app);
    });
  });

  // DM Screen events
  if (isDM && sess.dmOnlyDoc) {
    const notesEl = root.querySelector('#camp-dm-notes');
    if (notesEl) {
      notesEl.addEventListener('input', () => {
        if (_notesSaveTimer) clearTimeout(_notesSaveTimer);
        _notesSaveTimer = setTimeout(() => { setDmPrivateNotes(sess.dmOnlyDoc, notesEl.value); }, 200);
      });
    }
    const monSearch = root.querySelector('#camp-dm-mon-search');
    if (monSearch) {
      monSearch.addEventListener('input', () => {
        viewState.dmMonsterQuery = monSearch.value;
        const pos = monSearch.selectionStart;
        renderCampaignRoot(root, app);
        const ref = root.querySelector('#camp-dm-mon-search');
        if (ref) { ref.focus(); try { ref.setSelectionRange(pos, pos); } catch (_) {} }
      });
    }
    root.querySelectorAll('[data-dm-stage-mon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-dm-stage-mon');
        const m = (app.DB && app.DB.monsters || []).find((x) => x && x.name === name);
        if (!m) return;
        const hp = parseHpNumber(m.hp, 15);
        const ac = parseHpNumber(m.ac, 12);
        upsertHiddenMonster(sess.dmOnlyDoc, { name: m.name, cr: m.cr || '', hp, maxHp: hp, ac, init: 10, monsterKey: m.key || '' });
        viewState.dmMonsterQuery = '';
        app.showStatusToast(`Staged ${m.name} (hidden from players).`);
        renderCampaignRoot(root, app);
      });
    });
    root.querySelector('#camp-dm-custom-mon-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = root.querySelector('#camp-dm-cm-name')?.value || '';
      const hp = Math.max(1, Number(root.querySelector('#camp-dm-cm-hp')?.value || 10));
      const ac = Math.max(0, Number(root.querySelector('#camp-dm-cm-ac')?.value || 10));
      const init = Number(root.querySelector('#camp-dm-cm-init')?.value || 0);
      upsertHiddenMonster(sess.dmOnlyDoc, { name, hp, maxHp: hp, ac, init });
      renderCampaignRoot(root, app);
    });
    root.querySelectorAll('[data-dm-mon-hp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        updateHiddenMonsterHp(sess.dmOnlyDoc, btn.getAttribute('data-dm-mon-hp'), Number(btn.getAttribute('data-delta')));
        renderCampaignRoot(root, app);
      });
    });
    root.querySelectorAll('[data-dm-mon-reveal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pub = revealHiddenMonster(sess.dmOnlyDoc, sess.sharedDoc, btn.getAttribute('data-dm-mon-reveal'));
        if (pub) app.showStatusToast(`Revealed ${pub.name} to party initiative!`);
        renderCampaignRoot(root, app);
      });
    });
    root.querySelectorAll('[data-dm-mon-stat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-dm-mon-stat');
        if (typeof app.openCampaignMonsterDrawer === 'function') app.openCampaignMonsterDrawer(name);
        else if (typeof app.showMonsterModal === 'function') app.showMonsterModal(name);
      });
    });
    root.querySelectorAll('[data-dm-mon-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        removeHiddenMonster(sess.dmOnlyDoc, btn.getAttribute('data-dm-mon-del'));
        renderCampaignRoot(root, app);
      });
    });
  }
}

function renderCampaignRoot(root, app) {
  const sess = getActiveSession();
  if (!sess) {
    destroyBattlemapHandle();
    root.innerHTML = renderLobbyHtml(app);
    bindLobbyEvents(root, app);
    return;
  }
  destroyBattlemapHandle();
  root.innerHTML = renderActiveHubHtml(sess, app);
  bindActiveEvents(root, sess, app);
  if (sess.subTab === 'battlemap') {
    const bmRoot = root.querySelector('#hesavi-battlemap-root');
    if (bmRoot && !_battlemapHandle && !_battlemapMounting) {
      _battlemapMounting = true;
      import('../battlemap/battlemap-view.js')
        .then((mod) => {
          _battlemapMounting = false;
          const liveSess = getActiveSession();
          const curBmRoot = document.getElementById('hesavi-battlemap-root');
          if (!liveSess || liveSess.subTab !== 'battlemap' || !curBmRoot) return;
          _battlemapHandle = mod.mountBattlemapView(curBmRoot, liveSess, app);
        })
        .catch((err) => {
          _battlemapMounting = false;
          const curBmRoot = document.getElementById('hesavi-battlemap-root');
          if (curBmRoot) {
            curBmRoot.innerHTML = `<div class="ddb-card p-4 text-xs text-rose-300">Failed to load Battlemap: ${esc(err && err.message ? err.message : err)}</div>`;
          }
        });
    }
  }
}

export async function mountCampaignHub(root, app) {
  if (!root || !app) return;
  _currentApp = app;
  if (!_unsub) {
    _unsub = subscribeSession(() => rerenderIfMounted());
  }
  if (!_heroMenuListenersBound && typeof document !== 'undefined') {
    _heroMenuListenersBound = true;
    document.addEventListener('click', (e) => {
      if (!viewState.heroMenuOpen) return;
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('.hesavi-hero-picker')) return;
      viewState.heroMenuOpen = false;
      rerenderIfMounted();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && viewState.heroMenuOpen) {
        viewState.heroMenuOpen = false;
        rerenderIfMounted();
      }
    });
  }
  if (!getActiveSession()) {
    const activeId = globalThis.localStorage && globalThis.localStorage.getItem(ACTIVE_CAMPAIGN_KEY);
    if (activeId && !globalThis.__hesaviPendingCampaignCode) {
      const rec = loadSavedCampaigns().find((c) => c.id === activeId);
      if (rec) {
        await openCampaignSession(rec, app, { autoConnect: true });
      }
    }
  }
  renderCampaignRoot(root, app);
}
