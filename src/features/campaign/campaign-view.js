import { renderQrSvg, scanQrFromVideo } from '../../sync/offline-qr-transport.js';
import { downloadSnapshotFile } from '../../sync/snapshot-file.js';
import {
  addSharedListItem,
  buildPartyCardSnapshot,
  decodeCampaignSnapshot,
  exportCampaignSnapshotData,
  getCampaignMeta,
  getPartyRoster,
  getSharedList,
  importCampaignSnapshotData,
  removePartyRosterCard,
  removeSharedListItem,
  setCampaignSummary,
  setPartyRosterDisabled,
  summarizePartyLoot,
  toggleQuestDone,
  updateLootQty,
  updateLootValue,
  upsertCampaignCharacterSheet,
  upsertPartyRosterCard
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
  overviewPanel: 'quests', // 'quests' | 'loot' | 'journal'
  summaryOpen: null, // null = auto (open if non-empty), true/false = manual override
  summaryEditing: false,
  createCode: '',
  createName: '',
  joinCode: '',
  joinCharId: '',
  joinPlayerName: ''
};

let _unsub = null;
let _activeScanner = null;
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

function getCompendiumItems(app) {
  return (app && app.DB && Array.isArray(app.DB.items)) ? app.DB.items : [];
}

function findCompendiumItems(app, query, limit = 8) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const items = getCompendiumItems(app);
  const prefix = [];
  const contains = [];
  for (const it of items) {
    const name = String(it && it.name || '');
    if (!name) continue;
    const low = name.toLowerCase();
    if (low.startsWith(q)) prefix.push(it);
    else if (low.includes(q)) contains.push(it);
  }
  return prefix.concat(contains).slice(0, limit);
}

function resolveCompendiumItem(app, lootItem) {
  if (!lootItem) return null;
  const items = getCompendiumItems(app);
  const target = String(lootItem.compendiumName || lootItem.name || '').trim().toLowerCase();
  if (!target) return null;
  return items.find((it) => it && String(it.name || '').trim().toLowerCase() === target) || null;
}

function resolveCompendiumItemName(app, lootItem) {
  const found = resolveCompendiumItem(app, lootItem);
  return found ? String(found.name) : '';
}

function buildCampaignLink(code) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('campaign', code);
  return url.toString();
}

function rerenderIfMounted() {
  const root = document.getElementById('hesavi-campaign-root');
  if (!root || !_currentApp) return;
  const sess = getActiveSession();
  if (sess && normalizeCampaignSubTab(sess.subTab) === 'maps' && _battlemapHandle && root.querySelector('#hesavi-battlemap-root')) {
    const pill = root.querySelector('#camp-live-status-pill');
    if (pill) {
      pill.textContent = sess.statusText;
      pill.className = `hesavi-sync-pill ${statusPillClass(sess.statusState)}`;
    }
    _battlemapHandle.onSessionUpdate(sess);
    return;
  }
  const activeEl = document.activeElement;
  if (activeEl && root.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) {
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
      <div class="ui-tab-banner p-4 sm:p-5 space-y-1.5">
        <h1 class="font-fantasy-title text-xl sm:text-2xl font-black text-white leading-tight">Campaign Hub</h1>
        <p class="text-xs sm:text-sm text-slate-300 max-w-2xl leading-relaxed">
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
                    <span class="px-1.5 py-0.5 rounded text-xs font-extrabold uppercase ${rec.role === 'dm' ? 'bg-amber-500/20 border border-amber-500/50 text-amber-300' : 'bg-sky-500/20 border border-sky-500/40 text-sky-300'}">${rec.role === 'dm' ? 'DM' : 'Player'}</span>
                  </div>
                  <div class="text-xs font-mono text-slate-400 mt-0.5">Room: ${esc(rec.roomCode)}</div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" data-camp-open="${esc(rec.id)}" class="px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">Open</button>
                  <button type="button" data-camp-del="${esc(rec.id)}" class="px-2.5 py-1.5 rounded-lg bg-[#1b1f27] hover:bg-rose-950 border border-[#323949] text-xs font-bold text-rose-300" aria-label="Delete campaign">&times;</button>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-2 gap-4">
        <div class="ddb-card p-4 flex flex-col justify-between gap-3 border border-amber-500/40">
          <div class="space-y-3">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50 text-xs font-extrabold uppercase text-amber-300">Dungeon Master</span>
              <h2 class="text-sm font-extrabold text-white">Create Campaign</h2>
            </div>
            <div class="space-y-2">
              <input id="camp-create-name" type="text" aria-label="Campaign name" value="${esc(viewState.createName)}" placeholder="Campaign name (e.g. Hyland Campaign)" class="w-full h-10 sm:h-9 px-3 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-base sm:text-xs text-white placeholder-slate-500" />
              <div class="flex gap-1.5">
                <input id="camp-create-code" type="text" aria-label="Create campaign room code" value="${esc(viewState.createCode)}" placeholder="Room code" class="flex-1 h-10 sm:h-9 px-3 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-base sm:text-xs font-mono text-amber-300" />
                <button type="button" id="camp-create-gen-btn" class="h-10 sm:h-9 px-3 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-amber-300 whitespace-nowrap">New Code</button>
              </div>
            </div>
          </div>
          <button type="button" id="camp-create-submit" class="w-full h-10 sm:h-9 rounded-xl ddb-btn-primary text-xs font-extrabold">Create &amp; Open Campaign</button>
        </div>

        <div class="ddb-card p-4 flex flex-col justify-between gap-3 border border-sky-500/40">
          <div class="space-y-3">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded bg-sky-500/20 border border-sky-500/40 text-xs font-extrabold uppercase text-sky-300">Player</span>
              <h2 class="text-sm font-extrabold text-white">Join Campaign</h2>
            </div>
            <div class="space-y-2">
              <input id="camp-join-code" type="text" aria-label="DM room code to join" value="${esc(viewState.joinCode)}" placeholder="Enter DM room code (e.g. hyland-4k9p)" class="w-full h-10 sm:h-9 px-3 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-sky-400 focus:outline-none text-base sm:text-xs font-mono text-sky-300 placeholder-slate-500" />
              <select id="camp-join-char" aria-label="Link a character" class="w-full h-10 sm:h-9 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-white">
                <option value="">Link a Character (Optional)</option>
                ${heroes.map((h) => `<option value="${esc(h.id)}" ${viewState.joinCharId === h.id ? 'selected' : ''}>${esc(h.name)} (Lvl ${h.level || 1})</option>`).join('')}
              </select>
              <input id="camp-join-player" type="text" aria-label="Your player name" value="${esc(viewState.joinPlayerName)}" placeholder="Your name (optional)" class="w-full h-10 sm:h-9 px-3 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-white placeholder-slate-500" />
            </div>
          </div>
          <button type="button" id="camp-join-submit" class="w-full h-10 sm:h-9 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-extrabold text-white">Join Campaign</button>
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
  const meta = getCampaignMeta(sess.sharedDoc);
  const roster = getPartyRoster(sess.sharedDoc);
  const quests = getSharedList(sess.sharedDoc, 'quests');
  const loot = getSharedList(sess.sharedDoc, 'partyLoot');
  const notes = getSharedList(sess.sharedDoc, 'notes');
  const ownChars = ((app && app.state && app.state.characters) || []).filter((h) => h && h.id && !h._campaignRemote);
  const localCharIds = new Set(ownChars.map((h) => h.id));
  const rosterIds = new Set(roster.map((c) => c && c.id).filter(Boolean));
  const activeCount = roster.filter((c) => !c.disabled).length;
  const availableToAdd = isDM ? ownChars.filter((h) => !rosterIds.has(h.id)) : [];
  const activePanel = viewState.overviewPanel || 'quests';
  const summaryText = String(meta.summary || '').trim();
  const isSummaryOpen = viewState.summaryEditing || (viewState.summaryOpen !== null ? viewState.summaryOpen : Boolean(summaryText));
  const summaryPreview = summaryText ? summaryText.replace(/\s+/g, ' ').slice(0, 96) + (summaryText.length > 96 ? '...' : '') : (isDM ? 'Add setting context, goals, and world state...' : 'No campaign brief posted yet.');

  return `
    <div class="space-y-3">
      <!-- COLLAPSIBLE CAMPAIGN OVERVIEW BRIEF -->
      <div class="ddb-card overflow-hidden">
        <div class="px-3 py-2 flex items-center justify-between gap-2">
          <button type="button" id="camp-summary-toggle" class="flex items-center gap-2 min-w-0 flex-1 text-left" aria-expanded="${Boolean(isSummaryOpen)}">
            <svg class="w-4 h-4 text-slate-400 shrink-0 transition-transform ${isSummaryOpen ? 'rotate-180' : ''}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
            <h2 class="text-[11px] font-extrabold uppercase tracking-wider text-white shrink-0">Campaign Overview</h2>
            ${!isSummaryOpen ? `<span class="text-xs text-slate-400 truncate min-w-0">${esc(summaryPreview)}</span>` : ''}
          </button>
          ${isDM && !viewState.summaryEditing ? `
            <button type="button" id="camp-summary-edit" class="px-2.5 py-1 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-amber-300 shrink-0">${summaryText ? 'Edit' : 'Write'}</button>
          ` : ''}
        </div>
        ${isSummaryOpen ? `
          <div class="px-3 pb-3 pt-1 border-t border-[#2a303c]">
            ${viewState.summaryEditing && isDM ? `
              <form id="camp-summary-form" class="space-y-2">
                <textarea id="camp-summary-input" rows="4" maxlength="4000" aria-label="Campaign Overview" placeholder="Describe the campaign premise, current world crisis, overarching goals, and tone..." class="w-full p-2.5 rounded-lg bg-[#0f1218] border border-[#323949] focus:border-amber-400 focus:outline-none text-xs text-slate-100 leading-relaxed">${esc(meta.summary || '')}</textarea>
                <div class="flex items-center justify-end gap-2">
                  <button type="button" id="camp-summary-cancel" class="px-3 py-1 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-slate-300">Cancel</button>
                  <button type="submit" class="px-3.5 py-1 rounded-lg ddb-btn-primary text-xs font-bold">Save Overview</button>
                </div>
              </form>
            ` : (summaryText
              ? `<div class="text-xs text-slate-200 leading-relaxed whitespace-pre-line">${esc(summaryText)}</div>`
              : `<div class="text-xs text-slate-400">${isDM ? 'Share what this campaign is about, what the world is going through, and what the party is working toward.' : 'The DM has not posted a campaign overview yet.'}</div>`
            )}
          </div>
        ` : ''}
      </div>

      <!-- PARTY ROSTER MOSAIC -->
      <div class="ddb-card p-2.5 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-[11px] font-extrabold uppercase tracking-wider text-white">Party Roster (${activeCount !== roster.length ? `${activeCount}/${roster.length}` : roster.length})</h2>
          ${isDM && availableToAdd.length > 0 ? `
            <div class="flex items-center gap-1.5">
              <select id="camp-roster-add-select" aria-label="Add character to Party Roster" class="h-7 px-2 rounded-lg bg-[#0f1218] border border-[#323949] text-[11px] font-bold text-slate-200" style="min-height:0;max-width:11rem">
                ${availableToAdd.map((h) => `<option value="${esc(h.id)}">${esc(h.name || 'Hero')} (Lvl ${h.level || 1})</option>`).join('')}
              </select>
              <button type="button" id="camp-roster-add-btn" class="h-7 px-2.5 rounded-lg ddb-btn-primary text-[11px] font-extrabold shrink-0">+ Add</button>
            </div>
          ` : ''}
        </div>
        ${roster.length === 0 ? `
          <div class="text-xs text-slate-400 py-1">${isDM ? 'No heroes on the roster yet. Add one of your characters above or invite players via Invite / QR.' : 'No linked heroes yet. Players link their character above (or join via Invite / QR) to appear here live.'}</div>
        ` : `
          <div class="hesavi-roster-mosaic">
            ${roster.map((rawCard) => {
              let c = rawCard;
              const needFallback = (c.passiveInvestigation === undefined || c.passiveInsight === undefined || !c.raceName || !Array.isArray(c.senses));
              if (needFallback && app && sess.sharedDoc) {
                try {
                  const fullSheet = sess.sharedDoc.getMap('characterSheets').get(c.id);
                  if (fullSheet) {
                    const enriched = buildPartyCardSnapshot(fullSheet, app, c.playerName || '');
                    if (enriched) {
                      c = Object.assign({}, enriched, c, {
                        raceName: c.raceName || enriched.raceName,
                        passiveInvestigation: c.passiveInvestigation !== undefined ? c.passiveInvestigation : enriched.passiveInvestigation,
                        passiveInsight: c.passiveInsight !== undefined ? c.passiveInsight : enriched.passiveInsight,
                        senses: Array.isArray(c.senses) ? c.senses : enriched.senses,
                        exhaustionLevel: c.exhaustionLevel !== undefined ? c.exhaustionLevel : enriched.exhaustionLevel
                      });
                    }
                  }
                } catch (_) {}
              }
              const maxHp = Math.max(1, Number(c.maxHp || 1));
              const curHp = Math.max(0, Number(c.hp || 0));
              const pct = Math.max(0, Math.min(100, Math.round((curHp / maxHp) * 100)));
              const hpToneClass = pct > 50 ? 'is-healthy' : (pct > 25 ? 'is-bloodied' : 'is-critical');
              const hpNumClass = pct > 50 ? 'text-emerald-400' : (pct > 25 ? 'text-amber-400' : 'text-rose-400');
              const av = safeAvatarUrl(c.avatarDataUrl);
              const isLocalHero = localCharIds.has(c.id);
              const isDisabled = Boolean(c.disabled);
              const canOpenSheet = isLocalHero || isDM;
              const openAttr = canOpenSheet ? `role="button" tabindex="0" data-roster-open-char="${esc(c.id)}" title="Open ${esc(c.name)} sheet"` : '';
              const classFormatted = String(c.classSummary || '')
                .replace(/\s*\(\s*/g, ' • ')
                .replace(/\s*\)\s*/g, '')
                .replace(/\s*\/\s*/g, ' • ')
                .trim();
              const exhLvl = Math.max(0, Math.min(6, Number(c.exhaustionLevel) || 0));
              const sensesList = Array.isArray(c.senses) ? c.senses.filter(Boolean) : [];
              const passPerc = c.passivePerception !== undefined ? c.passivePerception : '—';
              const passInv = c.passiveInvestigation !== undefined ? c.passiveInvestigation : '—';
              const passIns = c.passiveInsight !== undefined ? c.passiveInsight : '—';
              const classLine = classFormatted ? esc(classFormatted).replace(/•/g, '<span class="hesavi-roster-dot">&bull;</span>') : '';
              const metaSubParts = [];
              if (c.raceName) metaSubParts.push(esc(c.raceName));
              if (c.playerName) metaSubParts.push(`<span class="text-slate-400">${esc(c.playerName)}</span>`);
              const exhSegs = exhLvl > 0
                ? [1, 2, 3, 4, 5, 6].map((n) => `<span class="hesavi-roster-exh-seg ${n <= exhLvl ? (exhLvl >= 4 ? 'is-crit' : 'is-on') : ''}"></span>`).join('')
                : '';
              const iconPerc = '<svg class="hesavi-roster-stat-icon" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
              const iconInv = '<svg class="hesavi-roster-stat-icon" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
              const iconIns = '<svg class="hesavi-roster-stat-icon" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2V17h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z"/></svg>';
              const iconAc = '<svg class="hesavi-roster-stat-icon" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
              const hasConds = Array.isArray(c.conditions) && c.conditions.length > 0;
              const hasFooter = sensesList.length > 0 || hasConds || isDM;
              return `
                <article ${openAttr} class="hesavi-roster-tile hesavi-roster-card ${canOpenSheet ? 'is-clickable' : ''} ${isDisabled ? 'is-disabled' : ''}">
                  <div class="hesavi-roster-card-top">
                    <div class="hesavi-roster-card-id">
                      ${av
                        ? `<img src="${esc(av)}" alt="${esc(c.name)}" class="hesavi-roster-avatar" />`
                        : `<div class="hesavi-roster-avatar hesavi-roster-avatar-fallback">${esc(String(c.name || '?').slice(0, 2).toUpperCase())}</div>`
                      }
                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1 min-w-0">
                          <span class="hesavi-roster-name truncate">${esc(c.name)}</span>
                          ${c.inspiration ? '<span class="text-amber-300 text-xs shrink-0" title="Heroic Inspiration" aria-label="Has Inspiration">&#9733;</span>' : ''}
                          ${isDisabled ? '<span class="hesavi-roster-inactive">Off</span>' : ''}
                        </div>
                        <div class="hesavi-roster-meta truncate">
                          <span class="font-bold text-amber-400 ui-num">L${c.level}</span>${metaSubParts.length ? ` <span class="hesavi-roster-sep">|</span> ${metaSubParts.join(' <span class="hesavi-roster-sep">&middot;</span> ')}` : ''}
                        </div>
                        ${classLine ? `<div class="hesavi-roster-class truncate">${classLine}</div>` : ''}
                      </div>
                    </div>
                    <div class="hesavi-roster-vitals-col">
                      <div class="hesavi-roster-hp-pill ${hpToneClass}" title="Hit Points: ${curHp} of ${maxHp}${c.tempHp > 0 ? ` (+${c.tempHp} temp)` : ''}">
                        <div class="hesavi-roster-hp-val ui-num"><span class="${hpNumClass}">${curHp}</span><span class="text-slate-400">/${maxHp}</span>${c.tempHp > 0 ? `<span class="text-sky-300">+${c.tempHp}</span>` : ''}</div>
                        <div class="hesavi-roster-hp-bar"><div class="hesavi-roster-hp-bar-fill ${hpToneClass}" style="width:${pct}%"></div></div>
                      </div>
                      ${exhLvl > 0 ? `
                        <div class="hesavi-roster-exh" title="Exhaustion Level ${exhLvl}/6">
                          <div class="hesavi-roster-exh-track">${exhSegs}</div>
                          <span class="hesavi-roster-exh-lbl">EXH ${exhLvl}</span>
                        </div>
                      ` : ''}
                    </div>
                  </div>

                  <div class="hesavi-roster-stats-row">
                    <div class="hesavi-roster-stat-cell" title="Passive Perception" aria-label="Passive Perception: ${esc(passPerc)}">
                      <div class="hesavi-roster-stat-top">
                        ${iconPerc}
                        <span class="hesavi-roster-stat-val ui-num">${passPerc}</span>
                      </div>
                      <span class="hesavi-roster-stat-lbl">Perception</span>
                    </div>
                    <div class="hesavi-roster-stat-cell" title="Passive Investigation" aria-label="Passive Investigation: ${esc(passInv)}">
                      <div class="hesavi-roster-stat-top">
                        ${iconInv}
                        <span class="hesavi-roster-stat-val ui-num">${passInv}</span>
                      </div>
                      <span class="hesavi-roster-stat-lbl">Investigation</span>
                    </div>
                    <div class="hesavi-roster-stat-cell" title="Passive Insight" aria-label="Passive Insight: ${esc(passIns)}">
                      <div class="hesavi-roster-stat-top">
                        ${iconIns}
                        <span class="hesavi-roster-stat-val ui-num">${passIns}</span>
                      </div>
                      <span class="hesavi-roster-stat-lbl">Insight</span>
                    </div>
                    <div class="hesavi-roster-stat-cell is-ac" title="Armor Class" aria-label="Armor Class: ${esc(c.ac)}">
                      <div class="hesavi-roster-stat-top">
                        ${iconAc}
                        <span class="hesavi-roster-stat-val ui-num">${c.ac}</span>
                      </div>
                      <span class="hesavi-roster-stat-lbl">Armor Class</span>
                    </div>
                  </div>

                  ${hasFooter ? `
                    <div class="hesavi-roster-footer">
                      <div class="hesavi-roster-footer-main">
                        ${sensesList.length > 0 ? `<span class="hesavi-roster-senses truncate" title="${esc(sensesList.join(' • '))}">${esc(sensesList.join(' · '))}</span>` : ''}
                        ${hasConds ? c.conditions.slice(0, 3).map((cond) => `<span class="hesavi-roster-cond">${esc(cond)}</span>`).join('') : ''}
                        ${hasConds && c.conditions.length > 3 ? `<span class="hesavi-roster-cond">+${c.conditions.length - 3}</span>` : ''}
                      </div>
                      ${isDM ? `
                        <div class="hesavi-roster-dm-actions">
                          <button type="button" data-roster-toggle-disabled="${esc(c.id)}" class="hesavi-roster-act-btn ${isDisabled ? 'is-enable' : ''}" aria-label="${isDisabled ? `Enable ${esc(c.name)}` : `Disable ${esc(c.name)}`}">${isDisabled ? 'Enable' : 'Hide'}</button>
                          <button type="button" data-roster-remove="${esc(c.id)}" class="hesavi-roster-act-btn is-danger" aria-label="Remove ${esc(c.name)}">&times;</button>
                        </div>
                      ` : ''}
                    </div>
                  ` : ''}
                </article>
              `;
            }).join('')}
          </div>
        `}
      </div>

      <!-- MOBILE 3-TAB SWITCHER FOR QUESTS / LOOT / JOURNAL -->
      <div class="hesavi-overview-tabs" role="tablist" aria-label="Campaign tracking">
        <button type="button" data-overview-panel="quests" role="tab" aria-selected="${activePanel === 'quests'}" class="hesavi-overview-tab ${activePanel === 'quests' ? 'is-active' : ''}">Quests (${quests.length})</button>
        <button type="button" data-overview-panel="loot" role="tab" aria-selected="${activePanel === 'loot'}" class="hesavi-overview-tab ${activePanel === 'loot' ? 'is-active' : ''}">Loot (${loot.length})</button>
        <button type="button" data-overview-panel="journal" role="tab" aria-selected="${activePanel === 'journal'}" class="hesavi-overview-tab ${activePanel === 'journal' ? 'is-active' : ''}">Journal (${notes.length})</button>
      </div>

      <!-- SHARED CAMPAIGN TRACKING: QUESTS, LOOT & JOURNAL -->
      <div class="hesavi-overview-panels">
        <div class="ddb-card p-3 space-y-2 hesavi-overview-panel ${activePanel === 'quests' ? 'is-active' : ''}">
          <h2 class="text-[11px] font-extrabold uppercase tracking-wider text-white">Quests (${quests.length})</h2>
          <form id="camp-quest-form" class="space-y-1">
            <div class="hesavi-camp-inline-form">
              <input id="camp-quest-title" type="text" aria-label="Quest objective" placeholder="Quest objective..." class="flex-1 min-w-0 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-white" required />
              <button type="submit" class="h-9 sm:h-8 px-2.5 rounded-lg ddb-btn-primary text-xs font-extrabold shrink-0" aria-label="Add quest">+</button>
            </div>
            <input id="camp-quest-details" type="text" aria-label="Quest details or NPC" placeholder="Details / NPC (optional)" class="w-full h-9 sm:h-7 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-slate-200" />
          </form>
          <div class="space-y-1.5">
            ${quests.length === 0 ? `<div class="text-[11px] text-slate-400 py-1">No active quests yet.</div>` : quests.map((q) => `
              <div class="ddb-card-alt px-2.5 py-2 flex items-start justify-between gap-2">
                <label class="flex items-start gap-2 min-w-0 cursor-pointer">
                  <input type="checkbox" data-quest-toggle="${esc(q.id)}" ${q.done ? 'checked' : ''} class="mt-0.5 accent-[#c53131]" />
                  <div class="min-w-0">
                    <div class="text-xs font-bold ${q.done ? 'line-through text-slate-500' : 'text-white'}">${esc(q.title)}</div>
                    ${q.details ? `<div class="text-[11px] text-slate-400">${esc(q.details)}</div>` : ''}
                  </div>
                </label>
                <button type="button" data-list-del="quests" data-item-id="${esc(q.id)}" class="hesavi-init-btn text-xs text-slate-500 hover:text-rose-300" aria-label="Delete quest">&times;</button>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="ddb-card p-3 space-y-2 hesavi-overview-panel ${activePanel === 'loot' ? 'is-active' : ''}">
          <h2 class="text-[11px] font-extrabold uppercase tracking-wider text-white">Party Loot</h2>
          ${(() => {
            const s = summarizePartyLoot(loot);
            return `
              <div id="camp-loot-summary" class="pb-1.5 border-b border-[#2a303c] flex items-center justify-between gap-2 text-[11px]">
                <span class="font-bold text-slate-300 ui-num">${s.totalQty} ${s.totalQty === 1 ? 'item' : 'items'}${s.rowCount !== s.totalQty ? ` (${s.rowCount} entries)` : ''}</span>
                <span class="font-extrabold text-amber-300 ui-num">Total: ${esc(s.formattedGp)}</span>
              </div>
            `;
          })()}
          <div class="hesavi-camp-loot-wrap">
            <form id="camp-loot-form" class="hesavi-camp-inline-form">
              <input id="camp-loot-name" type="text" autocomplete="off" aria-label="Loot item or gold" aria-autocomplete="list" aria-controls="camp-loot-suggestions" aria-expanded="false" placeholder="Item or Gold..." class="flex-1 min-w-0 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-white" required />
              <input id="camp-loot-qty" type="number" aria-label="Loot quantity" min="1" value="1" class="hesavi-camp-qty-input px-1.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-center text-amber-300" />
              <input id="camp-loot-value" type="text" maxlength="40" aria-label="Loot value" placeholder="Value" class="hesavi-camp-value-input px-1.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-slate-200" />
              <button type="submit" class="h-9 sm:h-8 px-2.5 rounded-lg ddb-btn-primary text-xs font-extrabold shrink-0" aria-label="Add loot">+</button>
            </form>
            <div id="camp-loot-suggestions" class="hesavi-camp-loot-suggest hidden" role="listbox" aria-label="Compendium item matches"></div>
          </div>
          <div class="space-y-1.5">
            ${loot.length === 0 ? `<div class="text-xs text-slate-400 py-1">No party loot tracked yet.</div>` : loot.map((it) => {
              const matchedName = resolveCompendiumItemName(app, it);
              return `
              <div class="ddb-card-alt px-2.5 py-2 flex items-center justify-between gap-2">
                ${matchedName
                  ? `<button type="button" data-loot-open="${esc(matchedName)}" class="text-xs font-bold text-amber-200 hover:text-amber-300 underline decoration-amber-500/40 underline-offset-2 truncate text-left" title="View in Compendium">${esc(it.name)}</button>`
                  : `<div class="text-xs font-bold text-white truncate">${esc(it.name)}</div>`}
                <div class="flex items-center gap-1 shrink-0">
                  <button type="button" data-loot-qty="${esc(it.id)}" data-delta="-1" class="hesavi-init-btn rounded bg-[#1b1f27] border border-[#323949] text-xs font-bold text-slate-300" aria-label="Decrease quantity">-</button>
                  <span class="px-1.5 text-xs font-extrabold text-amber-300 ui-num">${esc(it.qty)}</span>
                  <button type="button" data-loot-qty="${esc(it.id)}" data-delta="1" class="hesavi-init-btn rounded bg-[#1b1f27] border border-[#323949] text-xs font-bold text-slate-300" aria-label="Increase quantity">+</button>
                  <input type="text" maxlength="40" data-loot-value="${esc(it.id)}" value="${esc(it.value || '')}" placeholder="Value" aria-label="Value of ${esc(it.name)}" class="hesavi-camp-value-input h-8 sm:h-7 px-1.5 rounded bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-slate-200" />
                  <button type="button" data-list-del="partyLoot" data-item-id="${esc(it.id)}" class="hesavi-init-btn text-xs text-slate-500 hover:text-rose-300" aria-label="Delete loot">&times;</button>
                </div>
              </div>`;
            }).join('')}
          </div>
        </div>

        <div class="ddb-card p-3 space-y-2 hesavi-overview-panel ${activePanel === 'journal' ? 'is-active' : ''}">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-white">Journal (${notes.length})</h2>
          <form id="camp-note-form" class="space-y-1">
            <div class="hesavi-camp-inline-form">
              <input id="camp-note-title" type="text" aria-label="Journal entry title" placeholder="Entry title..." class="flex-1 min-w-0 px-2.5 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-white" required />
              <button type="submit" class="h-9 sm:h-8 px-2.5 rounded-lg ddb-btn-primary text-xs font-extrabold shrink-0" aria-label="Add journal entry">+</button>
            </div>
            <textarea id="camp-note-body" rows="2" aria-label="Journal entry details" placeholder="Session recap, handout text, clues..." class="w-full p-2 rounded-lg bg-[#0f1218] border border-[#323949] text-base sm:text-xs text-slate-200"></textarea>
          </form>
          <div class="space-y-1.5">
            ${notes.length === 0 ? `<div class="text-[11px] text-slate-400 py-1">No journal entries yet.</div>` : notes.map((n) => `
              <div class="ddb-card-alt px-2.5 py-2 space-y-1">
                <div class="flex items-start justify-between gap-2">
                  <div class="text-xs font-bold text-white">${esc(n.title)}</div>
                  <button type="button" data-list-del="notes" data-item-id="${esc(n.id)}" class="hesavi-init-btn text-xs text-slate-500 hover:text-rose-300" aria-label="Delete entry">&times;</button>
                </div>
                ${n.body ? `<div class="text-[11px] text-slate-300 whitespace-pre-line">${esc(n.body)}</div>` : ''}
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
  const linkedHero = heroes.find((h) => h && h.id === sess.record.linkedCharId) || null;
  const badge = (h, sz = 'w-5 h-5 text-[11px]') => {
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
    <div class="space-y-3">
      <!-- UNIFIED COMPACT SESSION BAR -->
      <div class="ddb-card hesavi-camp-bar">
        <div class="hesavi-camp-bar-row">
          <div class="hesavi-camp-bar-left">
            <button type="button" id="camp-back-btn" class="hesavi-camp-action-btn" title="Back to Campaigns"><span class="hidden sm:inline">&larr; Campaigns</span><span class="sm:hidden">&larr;</span></button>
            <h1 class="text-xs sm:text-sm font-extrabold text-white truncate">${esc(meta.name || sess.record.name)}</h1>
            <span class="px-1.5 py-0.5 rounded text-[11px] font-extrabold uppercase shrink-0 ${isDM ? 'bg-amber-500/20 border border-amber-500/50 text-amber-300' : 'bg-sky-500/20 border border-sky-500/40 text-sky-300'}">${isDM ? 'DM' : 'Player'}</span>
            <span id="camp-live-status-pill" class="hesavi-sync-pill ${statusPillClass(sess.statusState)}">${esc(sess.statusText)}</span>
          </div>

          <div class="hesavi-camp-bar-right">
            <div class="hesavi-hero-picker">
              <button type="button" id="camp-hero-picker-trigger" class="hesavi-hero-trigger" aria-haspopup="listbox" aria-expanded="${Boolean(viewState.heroMenuOpen)}">
                ${badge(linkedHero, 'w-5 h-5 text-[11px]')}
                <span class="truncate min-w-0">${linkedHero ? esc(linkedHero.name) : 'DM / Spectator'}</span>
                <svg class="w-4 h-4 text-slate-400 shrink-0 ml-auto" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
              </button>
              ${viewState.heroMenuOpen ? `
                <div class="hesavi-hero-menu space-y-0.5" role="listbox" aria-label="Select Linked Hero">
                  <button type="button" role="option" aria-selected="${!linkedHero}" data-pick-hero="" class="hesavi-hero-option ${!linkedHero ? 'is-selected' : ''}">
                    ${badge(null, 'w-7 h-7 text-[11px]')}
                    <div class="min-w-0 flex-1">
                      <div class="text-xs font-bold text-slate-200 truncate">None</div>
                      <div class="text-[11px] text-slate-400 truncate">DM / Spectator</div>
                    </div>
                    ${!linkedHero ? '<span class="text-amber-300 text-xs font-extrabold shrink-0">&#10003;</span>' : ''}
                  </button>
                  ${heroes.map((h) => {
                    const sel = linkedHero && linkedHero.id === h.id;
                    return `
                      <button type="button" role="option" aria-selected="${Boolean(sel)}" data-pick-hero="${esc(h.id)}" class="hesavi-hero-option ${sel ? 'is-selected' : ''}">
                        ${badge(h, 'w-7 h-7 text-[11px]')}
                        <div class="min-w-0 flex-1">
                          <div class="text-xs font-extrabold text-white truncate">${esc(h.name)}</div>
                          <div class="text-[11px] text-slate-400 truncate">${esc(summary(h))}</div>
                        </div>
                        ${sel ? '<span class="text-amber-300 text-xs font-extrabold shrink-0">&#10003;</span>' : ''}
                      </button>
                    `;
                  }).join('')}
                </div>
              ` : ''}
            </div>
            ${sess.record.linkedCharId ? `<button type="button" id="camp-open-sheet-btn" class="hesavi-camp-action-btn text-amber-300">Sheet</button>` : ''}
            <button type="button" id="camp-conn-toggle" class="hesavi-camp-action-btn ${sess.isConnected ? 'text-emerald-300' : 'text-amber-300'}" title="${sess.isConnected ? 'Disconnect live sync' : 'Reconnect live sync'}">${sess.isConnected ? 'Pause Sync' : 'Go Live'}</button>
            <button type="button" id="camp-invite-toggle" class="hesavi-camp-action-btn text-sky-300" title="Room: ${esc(sess.record.roomCode)}" aria-expanded="${Boolean(viewState.inviteOpen)}">Invite / QR</button>
            <button type="button" id="camp-export-btn" class="hesavi-camp-action-btn text-slate-200">Export</button>
          </div>
        </div>

        ${viewState.inviteOpen ? `
          <div class="p-3 rounded-xl bg-[#0f1218] border border-[#2a303c] space-y-3">
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-[#2a303c]">
              <div class="flex flex-wrap items-center gap-2 min-w-0">
                <span class="text-xs font-bold text-white">Invite Link &amp; QR (Online P2P)</span>
                <span class="px-2 py-0.5 rounded bg-[#14171f] border border-[#323949] text-[11px] font-mono text-amber-300">Room: ${esc(sess.record.roomCode)}</span>
              </div>
              <button type="button" id="camp-invite-close" class="h-7 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-slate-300 hover:text-white shrink-0" aria-label="Close Invite panel">&times; Close</button>
            </div>
            <div class="flex flex-col sm:flex-row items-center gap-3">
              <div class="hesavi-qr-box shrink-0">${inviteQr}</div>
              <div class="space-y-2 text-center sm:text-left min-w-0 flex-1 w-full">
                <div class="text-[11px] font-mono text-slate-400 break-all">${esc(inviteUrl)}</div>
                <div class="flex flex-wrap gap-2 justify-center sm:justify-start">
                  <button type="button" id="camp-copy-invite" class="px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">Copy Invite Link</button>
                  <button type="button" id="camp-offline-toggle" class="px-3 py-1.5 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">Offline Local Wi-Fi QR</button>
                </div>
              </div>
            </div>
            ${viewState.offlineOpen ? `
              <div class="p-3 rounded-xl bg-[#10131a] border border-sky-500/40 space-y-2">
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

      <!-- PROMINENT SUB-TAB BAR (matches Character Sheet section pills) -->
      <div class="hesavi-camp-subtabs" role="tablist" aria-label="Campaign views">
        <button type="button" data-camp-subtab="overview" role="tab" aria-selected="${sess.subTab === 'overview'}" class="ui-pill ${sess.subTab === 'overview' ? 'active' : ''}">
          <svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>
          <span>Overview</span>
        </button>
        <button type="button" data-camp-subtab="maps" role="tab" aria-selected="${sess.subTab === 'maps'}" class="ui-pill ${sess.subTab === 'maps' ? 'active' : ''}">
          <svg class="w-4 h-4 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>
          <span>Maps</span>
        </button>
      </div>

      ${sess.subTab === 'maps'
        ? `<div id="hesavi-battlemap-root"><div class="ddb-card p-6 text-center text-xs text-slate-400">Loading Maps...</div></div>`
        : renderOverviewSubTab(sess, isDM, app)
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

  const confirmInlineDelete = (btn, label = 'Confirm?') => {
    if (btn.dataset.confirmArmed === '1') {
      clearTimeout(Number(btn.dataset.confirmTimer || 0));
      delete btn.dataset.confirmArmed;
      return true;
    }
    const orig = btn.innerHTML;
    btn.dataset.confirmArmed = '1';
    btn.textContent = label;
    btn.classList.add('bg-rose-950', 'border-rose-500', 'text-rose-200');
    btn.dataset.confirmTimer = String(setTimeout(() => {
      if (btn.dataset.confirmArmed === '1') {
        delete btn.dataset.confirmArmed;
        btn.innerHTML = orig;
        btn.classList.remove('bg-rose-950', 'border-rose-500', 'text-rose-200');
      }
    }, 3500));
    return false;
  };

  root.querySelectorAll('[data-camp-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!confirmInlineDelete(btn)) return;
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
  root.querySelector('#camp-invite-close')?.addEventListener('click', () => {
    viewState.inviteOpen = false;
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

  root.querySelectorAll('[data-overview-panel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      viewState.overviewPanel = btn.getAttribute('data-overview-panel') || 'quests';
      renderCampaignRoot(root, app);
    });
  });

  // Campaign Overview brief (collapsible, DM-editable)
  root.querySelector('#camp-summary-toggle')?.addEventListener('click', () => {
    const meta = getCampaignMeta(sess.sharedDoc);
    const curOpen = viewState.summaryOpen !== null ? viewState.summaryOpen : Boolean(meta.summary);
    viewState.summaryOpen = !curOpen;
    if (!viewState.summaryOpen) viewState.summaryEditing = false;
    renderCampaignRoot(root, app);
  });
  root.querySelector('#camp-summary-edit')?.addEventListener('click', (e) => {
    e.stopPropagation();
    viewState.summaryOpen = true;
    viewState.summaryEditing = true;
    renderCampaignRoot(root, app);
    setTimeout(() => { root.querySelector('#camp-summary-input')?.focus(); }, 20);
  });
  root.querySelector('#camp-summary-cancel')?.addEventListener('click', () => {
    viewState.summaryEditing = false;
    renderCampaignRoot(root, app);
  });
  root.querySelector('#camp-summary-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = root.querySelector('#camp-summary-input')?.value || '';
    setCampaignSummary(sess.sharedDoc, val);
    viewState.summaryEditing = false;
    viewState.summaryOpen = Boolean(val.trim());
    app.showStatusToast('Saved Campaign Overview!');
    renderCampaignRoot(root, app);
  });

  // Overview events (Party Roster + Quests + Party Loot + Journal)
  root.querySelectorAll('[data-roster-open-char]').forEach((el) => {
    el.addEventListener('click', () => {
      const charId = el.getAttribute('data-roster-open-char');
      if (!charId) return;
      if (typeof app.openCampaignCharacterDrawer === 'function') app.openCampaignCharacterDrawer(charId);
      else if (typeof app.openCharacterSheet === 'function') app.openCharacterSheet(charId);
    });
    el.addEventListener('keydown', (ev) => {
      if (ev.target === el && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        const charId = el.getAttribute('data-roster-open-char');
        if (charId && typeof app.openCampaignCharacterDrawer === 'function') app.openCampaignCharacterDrawer(charId);
      }
    });
  });
  root.querySelector('#camp-roster-add-btn')?.addEventListener('click', () => {
    const sel = root.querySelector('#camp-roster-add-select');
    const charId = sel ? sel.value : '';
    if (!charId) return;
    const ch = ((app && app.state && app.state.characters) || []).find((h) => h && h.id === charId && !h._campaignRemote);
    if (!ch) return;
    const card = buildPartyCardSnapshot(ch, app, sess.record.playerName || 'DM');
    if (card) upsertPartyRosterCard(sess.sharedDoc, card);
    upsertCampaignCharacterSheet(sess.sharedDoc, ch);
    app.showStatusToast(`Added ${ch.name || 'Character'} to Party Roster.`);
    renderCampaignRoot(root, app);
  });
  root.querySelectorAll('[data-roster-toggle-disabled]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const charId = btn.getAttribute('data-roster-toggle-disabled');
      const cur = getPartyRoster(sess.sharedDoc).find((c) => c && c.id === charId);
      if (!cur) return;
      const nextDisabled = !cur.disabled;
      setPartyRosterDisabled(sess.sharedDoc, charId, nextDisabled);
      app.showStatusToast(`${cur.name} ${nextDisabled ? 'disabled for this session' : 'enabled for this session'}.`);
      renderCampaignRoot(root, app);
    });
  });
  root.querySelectorAll('[data-roster-remove]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (btn.dataset.confirmArmed !== '1') {
        const orig = btn.textContent;
        btn.dataset.confirmArmed = '1';
        btn.textContent = 'Confirm?';
        setTimeout(() => {
          if (btn.dataset.confirmArmed === '1') {
            delete btn.dataset.confirmArmed;
            btn.textContent = orig;
          }
        }, 3500);
        return;
      }
      const charId = btn.getAttribute('data-roster-remove');
      if (!charId) return;
      removePartyRosterCard(sess.sharedDoc, charId, sess.dmOnlyDoc);
      if (sess.record.linkedCharId === charId) setLinkedCharacter('', app);
      app.showStatusToast('Removed from Party Roster.');
      renderCampaignRoot(root, app);
    });
  });

  // Quests, Loot & Notes events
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
  const lootNameInput = root.querySelector('#camp-loot-name');
  const lootQtyInput = root.querySelector('#camp-loot-qty');
  const lootValueInput = root.querySelector('#camp-loot-value');
  const lootSuggest = root.querySelector('#camp-loot-suggestions');
  let selectedCompendiumName = '';
  const hideLootSuggestions = () => {
    if (!lootSuggest) return;
    lootSuggest.classList.add('hidden');
    lootSuggest.innerHTML = '';
    lootNameInput?.setAttribute('aria-expanded', 'false');
  };
  const renderLootSuggestions = (query) => {
    if (!lootSuggest || !lootNameInput) return;
    const matches = findCompendiumItems(app, query, 8);
    if (!matches.length) {
      hideLootSuggestions();
      return;
    }
    lootSuggest.innerHTML = matches.map((it) => {
      const meta = [it.subType || it.category, it.rarity && it.rarity !== 'Mundane' ? it.rarity : '', it.cost || ''].filter(Boolean).join(' · ');
      return `<button type="button" role="option" data-loot-pick="${esc(it.name)}" data-loot-cost="${esc(it.cost || '')}" class="hesavi-camp-loot-option">
        <span class="font-bold truncate">${esc(it.name)}</span>
        ${meta ? `<span class="text-[10px] text-slate-400 shrink-0">${esc(meta)}</span>` : ''}
      </button>`;
    }).join('');
    lootSuggest.classList.remove('hidden');
    lootNameInput.setAttribute('aria-expanded', 'true');
    lootSuggest.querySelectorAll('[data-loot-pick]').forEach((opt) => {
      opt.addEventListener('click', () => {
        const picked = opt.getAttribute('data-loot-pick') || '';
        lootNameInput.value = picked;
        selectedCompendiumName = picked;
        const pickedCost = opt.getAttribute('data-loot-cost') || '';
        if (lootValueInput && pickedCost && (!lootValueInput.value.trim() || lootValueInput.dataset.prefilled === '1')) { lootValueInput.value = pickedCost.slice(0, 40); lootValueInput.dataset.prefilled = '1'; }
        hideLootSuggestions();
        lootQtyInput?.focus();
      });
    });
  };
  lootNameInput?.addEventListener('input', () => {
    if (selectedCompendiumName && lootNameInput.value.trim().toLowerCase() !== selectedCompendiumName.toLowerCase()) {
      selectedCompendiumName = '';
    }
    if (lootValueInput && (!lootValueInput.value.trim() || lootValueInput.dataset.prefilled === '1')) {
      const exact = resolveCompendiumItem(app, { name: lootNameInput.value });
      if (exact && exact.cost) {
        lootValueInput.value = String(exact.cost).trim().slice(0, 40);
        lootValueInput.dataset.prefilled = '1';
      } else if (lootValueInput.dataset.prefilled === '1') {
        lootValueInput.value = '';
        delete lootValueInput.dataset.prefilled;
      }
    }
    renderLootSuggestions(lootNameInput.value);
  });
  lootNameInput?.addEventListener('focus', () => {
    if (lootNameInput.value.trim()) renderLootSuggestions(lootNameInput.value);
  });
  lootNameInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideLootSuggestions();
  });
  lootNameInput?.addEventListener('blur', () => {
    setTimeout(hideLootSuggestions, 150);
  });
  root.querySelector('#camp-loot-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = lootNameInput?.value || '';
    const matchedItem = resolveCompendiumItem(app, { name, compendiumName: selectedCompendiumName });
    const compendiumName = selectedCompendiumName || (matchedItem ? String(matchedItem.name) : '');
    const value = String(lootValueInput?.value || '').trim() || String((matchedItem && matchedItem.cost) || '').trim().slice(0, 40);
    addSharedListItem(sess.sharedDoc, 'partyLoot', {
      name,
      qty: Number(lootQtyInput?.value || 1),
      value,
      compendiumName
    });
    renderCampaignRoot(root, app);
  });
  root.querySelectorAll('[data-loot-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.getAttribute('data-loot-open');
      if (!name) return;
      if (typeof app.openCampaignItemDrawer === 'function') app.openCampaignItemDrawer(name);
      else if (typeof app.showItemModalByName === 'function') app.showItemModalByName(name);
    });
  });
  root.querySelectorAll('[data-loot-qty]').forEach((btn) => {
    btn.addEventListener('click', () => { updateLootQty(sess.sharedDoc, btn.getAttribute('data-loot-qty'), Number(btn.getAttribute('data-delta'))); renderCampaignRoot(root, app); });
  });
  lootValueInput?.addEventListener('input', () => { delete lootValueInput.dataset.prefilled; });
  root.querySelectorAll('[data-loot-value]').forEach((inp) => {
    inp.addEventListener('change', () => { updateLootValue(sess.sharedDoc, inp.getAttribute('data-loot-value'), inp.value); renderCampaignRoot(root, app); });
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
      if (btn.dataset.confirmArmed !== '1') {
        const orig = btn.innerHTML;
        btn.dataset.confirmArmed = '1';
        btn.textContent = 'Confirm?';
        btn.classList.add('text-rose-300', 'font-bold');
        setTimeout(() => {
          if (btn.dataset.confirmArmed === '1') {
            delete btn.dataset.confirmArmed;
            btn.innerHTML = orig;
            btn.classList.remove('text-rose-300', 'font-bold');
          }
        }, 3500);
        return;
      }
      removeSharedListItem(sess.sharedDoc, btn.getAttribute('data-list-del'), btn.getAttribute('data-item-id'));
      renderCampaignRoot(root, app);
    });
  });
}

function normalizeCampaignSubTab(raw) {
  if (raw === 'battlemap' || raw === 'maps') return 'maps';
  return 'overview';
}

function renderCampaignRoot(root, app) {
  const sess = getActiveSession();
  if (!sess) {
    destroyBattlemapHandle();
    root.innerHTML = renderLobbyHtml(app);
    bindLobbyEvents(root, app);
    return;
  }
  sess.subTab = normalizeCampaignSubTab(sess.subTab);
  destroyBattlemapHandle();
  root.innerHTML = renderActiveHubHtml(sess, app);
  bindActiveEvents(root, sess, app);
  if (sess.subTab === 'maps') {
    const bmRoot = root.querySelector('#hesavi-battlemap-root');
    if (bmRoot && !_battlemapHandle && !_battlemapMounting) {
      _battlemapMounting = true;
      import('../battlemap/battlemap-view.js')
        .then((mod) => {
          _battlemapMounting = false;
          const liveSess = getActiveSession();
          const curBmRoot = document.getElementById('hesavi-battlemap-root');
          if (!liveSess || normalizeCampaignSubTab(liveSess.subTab) !== 'maps' || !curBmRoot) return;
          _battlemapHandle = mod.mountBattlemapView(curBmRoot, liveSess, app);
        })
        .catch((err) => {
          _battlemapMounting = false;
          const curBmRoot = document.getElementById('hesavi-battlemap-root');
          if (curBmRoot) {
            curBmRoot.innerHTML = `<div class="ddb-card p-4 text-xs text-rose-300">Failed to load Maps: ${esc(err && err.message ? err.message : err)}</div>`;
          }
        });
    }
  }
}

export async function mountCampaignHub(root, app) {
  if (!root || !app) return;
  _currentApp = app;
  globalThis.__hesaviOnCampaignsMerged = () => rerenderIfMounted();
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
