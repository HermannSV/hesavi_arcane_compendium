import {
  applyDocUpdate,
  createPersonalSyncDoc,
  encodeDocState,
  extractPersonalSyncState,
  mergeCampaignDocIntoPersonalDoc,
  openCampaignDocs,
  openPersonalSyncDoc,
  seedPersonalSyncDoc
} from '../sync/crdt-store.js';
import {
  getActiveSession,
  loadSavedCampaigns,
  mergeRemoteCampaignRecords
} from '../features/campaign/campaign-session.js';
import { connectP2PRoom, loadRtcConfig, saveRtcConfig } from '../sync/p2p-transport.js';
import {
  createOfflineQrHost,
  joinOfflineQrHost,
  renderQrSvg,
  scanQrFromVideo
} from '../sync/offline-qr-transport.js';
import { downloadSnapshotFile, readSnapshotFile } from '../sync/snapshot-file.js';

export const P2P_SYNC_STORAGE_KEY = 'dnd5e_companion_p2p_sync_v1';

const uiState = {
  pairCode: '',
  includeBooks: true,
  statusState: 'idle',
  statusText: 'Ready (Zero Server)',
  qrSvg: '',
  pairUrl: '',
  offlineOpen: false,
  offlineMode: 'host', // 'host' | 'join'
  offlineOfferCode: '',
  offlineAnswerCode: '',
  offlineQrSvg: '',
  scanning: false,
  turnOpen: false
};

let _activeRoom = null;
let _activeDocHandle = null;
let _activeDoc = null;
let _activeOffline = null;
let _activeScanner = null;
let _mergeTimer = null;
let _pushTimer = null;
let _unsubLocal = null;
let _activeRoomKey = '';
let _connectingKey = '';
let _sessionSeq = 0;
let _hasMergedOnce = false;
let _lastMergedCharCount = -1;
const _appliedCampaignDocSigs = new Map();

export function loadP2PSyncConfig() {
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(P2P_SYNC_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object') {
      return {
        pairCode: String(parsed.pairCode || '').trim().toLowerCase(),
        includeBooks: Boolean(parsed.includeBooks),
        enabled: Boolean(parsed.enabled)
      };
    }
  } catch (_) {}
  return { pairCode: '', includeBooks: false, enabled: false };
}

export function saveP2PSyncConfig(cfg = {}) {
  const clean = {
    pairCode: String(cfg.pairCode || '').trim().toLowerCase(),
    includeBooks: Boolean(cfg.includeBooks),
    enabled: Boolean(cfg.enabled)
  };
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.setItem(P2P_SYNC_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch (_) {}
  return clean;
}

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function generatePairCode() {
  const words = ['arcane', 'feywild', 'astral', 'shadow', 'ember', 'runic'];
  const word = words[Math.floor(Math.random() * words.length)];
  const alphabet = '23456789abcdefghjkmnpqrstuvwxyz';
  const rand = new Uint8Array(4);
  crypto.getRandomValues(rand);
  let suffix = '';
  for (let i = 0; i < 4; i++) suffix += alphabet[rand[i] % alphabet.length];
  return `${word}-${suffix}`;
}

function buildPairLink(code) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('pair', code);
  return url.toString();
}

function buildLocalSyncSnapshot(app, includeBooks) {
  const s = app.state;
  return {
    characters: s.characters || [],
    campaigns: loadSavedCampaigns(),
    homebrew: s.homebrew || { spells: [], items: [], feats: [], monsters: [] },
    removedSourcebooks: s.removedSourcebooks || [],
    uploadedSourcebooks: includeBooks ? (s.uploadedSourcebooks || []) : [],
    theme: s.theme || app.DEFAULT_APP_THEME,
    tombstones: (s.vaultSync && s.vaultSync.tombstones) || { chars: {}, homebrew: {}, books: {}, campaigns: {} }
  };
}

function computeLocalStateFingerprint(app) {
  const s = app && app.state ? app.state : {};
  try {
    return JSON.stringify({
      characters: s.characters || [],
      campaigns: loadSavedCampaigns(),
      homebrew: s.homebrew || {},
      removedSourcebooks: s.removedSourcebooks || [],
      tombstones: (s.vaultSync && s.vaultSync.tombstones) || {}
    });
  } catch (_) {
    return String(Date.now());
  }
}

function hasNewerLocalThanDoc(app, doc) {
  const s = app && app.state ? app.state : {};
  const yChars = doc.getMap('characters');
  for (const ch of s.characters || []) {
    if (!ch || !ch.id) continue;
    const docCh = yChars.get(ch.id);
    if (!docCh || Number(ch.updatedAt || 0) > Number(docCh.updatedAt || 0)) return true;
  }
  const yCampaigns = doc.getMap('campaigns');
  for (const camp of loadSavedCampaigns()) {
    if (!camp || !camp.id) continue;
    const docCamp = yCampaigns.get(camp.id);
    const cTs = Number(camp.updatedAt || camp.lastOpenedAt || camp.createdAt || 0);
    const dTs = docCamp ? Number(docCamp.updatedAt || docCamp.lastOpenedAt || docCamp.createdAt || 0) : 0;
    if (!docCamp || cTs > dTs) return true;
  }
  const yHb = doc.getMap('homebrew');
  const hb = s.homebrew || {};
  for (const cat of ['spells', 'items', 'feats', 'monsters']) {
    for (const item of hb[cat] || []) {
      const rawKey = String((item && (item.key || item.name)) || '').toLowerCase();
      if (!rawKey) continue;
      const docItem = yHb.get(`${cat}:${rawKey}`);
      if (!docItem || Number(item.updatedAt || 0) > Number(docItem.updatedAt || 0)) return true;
    }
  }
  return false;
}

function bytesSig(bytes) {
  let h = 2166136261;
  for (let i = 0; i < bytes.byteLength; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return `${bytes.byteLength}:${(h >>> 0).toString(16)}`;
}

async function seedLocalCampaignDocsIntoPersonal(doc) {
  if (!doc) return;
  const active = getActiveSession();
  const activeRoom = active && active.record ? String(active.record.roomCode || '').trim().toLowerCase() : '';
  if (active && active.sharedDoc && activeRoom) {
    try {
      mergeCampaignDocIntoPersonalDoc(doc, activeRoom, encodeDocState(active.sharedDoc));
    } catch (_) {}
  }
  if (typeof indexedDB === 'undefined') return;
  const seen = new Set(activeRoom ? [activeRoom] : []);
  for (const rec of loadSavedCampaigns()) {
    if (_activeDoc !== doc) return;
    const room = String(rec.roomCode || '').trim().toLowerCase();
    if (!room || seen.has(room)) continue;
    seen.add(room);
    let handle = null;
    try {
      handle = openCampaignDocs(room, { isDM: false, persist: true });
      await handle.ready;
      mergeCampaignDocIntoPersonalDoc(doc, room, encodeDocState(handle.sharedDoc));
    } catch (_) {
    } finally {
      if (handle) await handle.destroy().catch(() => {});
    }
  }
}

async function applyRemoteCampaignDocs(doc) {
  if (!doc) return;
  const pending = [];
  doc.getMap('campaignDocs').forEach((val, roomCode) => {
    if (val instanceof Uint8Array || ArrayBuffer.isView(val)) {
      pending.push([String(roomCode || '').trim().toLowerCase(), val]);
    }
  });
  for (const [roomCode, raw] of pending) {
    if (!roomCode || _activeDoc !== doc) continue;
    const bytes = raw instanceof Uint8Array
      ? raw
      : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const sig = bytesSig(bytes);
    if (_appliedCampaignDocSigs.get(roomCode) === sig) continue;
    _appliedCampaignDocSigs.set(roomCode, sig);

    const active = getActiveSession();
    if (active && active.record && active.record.roomCode === roomCode && active.sharedDoc) {
      try {
        applyDocUpdate(active.sharedDoc, bytes, 'personal-sync');
        mergeCampaignDocIntoPersonalDoc(doc, roomCode, encodeDocState(active.sharedDoc));
      } catch (_) {}
    } else if (typeof indexedDB !== 'undefined') {
      let handle = null;
      try {
        handle = openCampaignDocs(roomCode, { isDM: false, persist: true });
        await handle.ready;
        applyDocUpdate(handle.sharedDoc, bytes, 'personal-sync');
        mergeCampaignDocIntoPersonalDoc(doc, roomCode, encodeDocState(handle.sharedDoc));
        await new Promise((r) => setTimeout(r, 50));
      } catch (_) {
      } finally {
        if (handle) await handle.destroy().catch(() => {});
      }
    }
  }
}

function detachLocalPushListener() {
  if (_pushTimer) {
    clearTimeout(_pushTimer);
    _pushTimer = null;
  }
  if (typeof _unsubLocal === 'function') {
    try { _unsubLocal(); } catch (_) {}
    _unsubLocal = null;
  }
}

function attachLocalPushListener(app, doc) {
  detachLocalPushListener();
  if (!app || typeof app.onLocalDataChanged !== 'function' || !doc) return;
  _unsubLocal = app.onLocalDataChanged(() => {
    if (_activeDoc !== doc) return;
    if (_pushTimer) clearTimeout(_pushTimer);
    _pushTimer = setTimeout(() => {
      _pushTimer = null;
      if (_activeDoc !== doc) return;
      try {
        seedPersonalSyncDoc(doc, buildLocalSyncSnapshot(app, uiState.includeBooks), {
          includeBooks: uiState.includeBooks
        });
      } catch (_) {}
    }, 60);
  });
}

function scheduleMergeIntoApp(app, doc) {
  if (_mergeTimer) clearTimeout(_mergeTimer);
  _mergeTimer = setTimeout(async () => {
    _mergeTimer = null;
    if (_activeDoc !== doc) return;
    try {
      const beforeFp = computeLocalStateFingerprint(app);
      const merged = extractPersonalSyncState(doc);
      await app.mergeRemoteVaultIntoLocal(merged, merged.uploadedSourcebooks, { preferRemote: false });
      const campaignsChanged = mergeRemoteCampaignRecords(
        merged.campaigns || [],
        (merged.tombstones && merged.tombstones.campaigns) || {}
      );
      await applyRemoteCampaignDocs(doc);

      if (_activeDoc === doc && hasNewerLocalThanDoc(app, doc)) {
        seedPersonalSyncDoc(doc, buildLocalSyncSnapshot(app, uiState.includeBooks), {
          includeBooks: uiState.includeBooks
        });
      }

      const afterFp = computeLocalStateFingerprint(app);
      const count = (app.state && Array.isArray(app.state.characters)) ? app.state.characters.length : merged.characters.length;
      if (!_hasMergedOnce || count !== _lastMergedCharCount) {
        if (typeof app.showStatusToast === 'function') {
          app.showStatusToast(`P2P synced ${count} character(s)!`);
        }
      }
      _hasMergedOnce = true;
      _lastMergedCharCount = count;
      if ((afterFp !== beforeFp || campaignsChanged) && typeof app.renderApp === 'function') {
        app.renderApp();
      }
    } catch (err) {
      uiState.statusState = 'error';
      uiState.statusText = err && err.message ? err.message : 'Merge failed';
      renderIntoCurrentRoot(app);
    }
  }, 150);
}

async function stopActiveSessions() {
  _sessionSeq++;
  _activeRoomKey = '';
  _connectingKey = '';
  _hasMergedOnce = false;
  _lastMergedCharCount = -1;
  _appliedCampaignDocSigs.clear();
  globalThis.__hesaviSyncCampaignDocToPersonal = null;
  globalThis.__hesaviRequestPersonalBlob = null;
  detachLocalPushListener();
  if (_mergeTimer) {
    clearTimeout(_mergeTimer);
    _mergeTimer = null;
  }
  if (_activeScanner) {
    _activeScanner.stop();
    _activeScanner = null;
    uiState.scanning = false;
  }
  if (_activeRoom) {
    const r = _activeRoom;
    _activeRoom = null;
    await r.destroy().catch(() => {});
  }
  if (_activeOffline) {
    const o = _activeOffline;
    _activeOffline = null;
    o.destroy();
  }
  if (_activeDocHandle) {
    const h = _activeDocHandle;
    _activeDocHandle = null;
    _activeDoc = null;
    await h.destroy().catch(() => {});
  } else if (_activeDoc) {
    const d = _activeDoc;
    _activeDoc = null;
    d.destroy();
  }
}

export async function startPersonalP2PSession(
  code,
  app,
  { includeBooks = uiState.includeBooks, persist = true, transportFactory = null } = {}
) {
  const cleanCode = String(code || '').trim().toLowerCase();
  if (cleanCode.length < 4) throw new Error('Enter a room code with at least 4 characters.');
  const incBooks = Boolean(includeBooks);
  const key = `${cleanCode}:${incBooks ? '1' : '0'}`;

  if ((_activeRoom && _activeRoomKey === key) || _connectingKey === key) {
    return _activeRoom;
  }

  await stopActiveSessions();
  const mySeq = ++_sessionSeq;
  _connectingKey = key;
  uiState.pairCode = cleanCode;
  uiState.includeBooks = incBooks;
  if (persist) {
    saveP2PSyncConfig({ pairCode: cleanCode, includeBooks: incBooks, enabled: true });
  }

  const docHandle = openPersonalSyncDoc(cleanCode, { persist });
  await docHandle.ready;
  if (mySeq !== _sessionSeq) {
    await docHandle.destroy().catch(() => {});
    return null;
  }

  const doc = docHandle.doc;
  seedPersonalSyncDoc(doc, buildLocalSyncSnapshot(app, incBooks), { includeBooks: incBooks });
  doc.on('update', (_u, origin) => {
    if (origin === 'remote') scheduleMergeIntoApp(app, doc);
  });

  _activeDocHandle = docHandle;
  _activeDoc = doc;
  _activeRoomKey = key;
  globalThis.__hesaviSyncCampaignDocToPersonal = (roomCode, bytes) => {
    if (_activeDoc === doc) mergeCampaignDocIntoPersonalDoc(doc, roomCode, bytes);
  };
  globalThis.__hesaviRequestPersonalBlob = (hash) => {
    if (_activeRoom && hash) _activeRoom.requestBlob(hash).catch(() => {});
  };
  attachLocalPushListener(app, doc);
  seedLocalCampaignDocsIntoPersonal(doc).catch(() => {});

  _activeRoom = connectP2PRoom({
    roomId: cleanCode,
    secret: cleanCode,
    doc,
    transportFactory,
    onBlob: (info) => {
      if (typeof globalThis.__hesaviOnPersonalBlob === 'function') {
        try { globalThis.__hesaviOnPersonalBlob(info); } catch (_) {}
      }
    },
    onStatus: ({ state, text }) => {
      if (mySeq !== _sessionSeq) return;
      uiState.statusState = state;
      uiState.statusText = text;
      globalThis.__hesaviP2pStatus = state;
      if (app && typeof app.updateVaultStatusDomBadge === 'function') app.updateVaultStatusDomBadge();
      renderIntoCurrentRoot(app);
    }
  });
  _connectingKey = '';

  if (typeof window !== 'undefined' && window.location) {
    uiState.pairUrl = buildPairLink(cleanCode);
    uiState.qrSvg = renderQrSvg(uiState.pairUrl);
  }
  renderIntoCurrentRoot(app);
  return _activeRoom;
}

export async function stopPersonalP2PSession({ disableAutoReconnect = true, persist = true } = {}) {
  await stopActiveSessions();
  uiState.qrSvg = '';
  uiState.pairUrl = '';
  uiState.statusState = 'idle';
  uiState.statusText = 'Disconnected';
  globalThis.__hesaviP2pStatus = 'idle';
  if (disableAutoReconnect && persist) {
    saveP2PSyncConfig({ pairCode: uiState.pairCode, includeBooks: uiState.includeBooks, enabled: false });
  }
}

export async function resumePersonalP2PInBackground(app, opts = {}) {
  if (!app) return null;
  const cfg = loadP2PSyncConfig();
  if (globalThis.__hesaviPendingPairCode) {
    const code = String(globalThis.__hesaviPendingPairCode).trim().toLowerCase();
    globalThis.__hesaviPendingPairCode = '';
    if (code.length >= 4) {
      return startPersonalP2PSession(code, app, Object.assign({ includeBooks: cfg.includeBooks }, opts));
    }
  }
  if (cfg.enabled && cfg.pairCode && cfg.pairCode.length >= 4) {
    uiState.pairCode = uiState.pairCode || cfg.pairCode;
    uiState.includeBooks = cfg.includeBooks;
    if (!_activeRoom && !_activeOffline && !_connectingKey) {
      return startPersonalP2PSession(cfg.pairCode, app, Object.assign({ includeBooks: cfg.includeBooks }, opts));
    }
  }
  return _activeRoom;
}

function renderIntoCurrentRoot(app) {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('hesavi-p2p-sync-root');
  if (root) renderPanel(root, app);
}

function renderPanel(root, app) {
  const rtcCfg = loadRtcConfig();
  const pillCls = uiState.statusState === 'live'
    ? 'is-live'
    : uiState.statusState === 'waiting'
      ? 'is-busy'
      : uiState.statusState === 'error'
        ? 'is-err'
        : '';

  root.innerHTML = `
    <div class="ddb-card-alt p-4 border-2 border-emerald-500/40 space-y-3" style="background: linear-gradient(180deg, color-mix(in srgb, #10b981 10%, var(--ddb-card-alt)) 0%, var(--ddb-card) 100%);">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="space-y-0.5">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-[11px] font-extrabold uppercase tracking-wider text-emerald-300">P2P &bull; No Account</span>
            <h3 class="text-sm font-extrabold text-white">Live Device-to-Device Sync</h3>
          </div>
          <p class="text-xs text-slate-300 leading-relaxed">
            Sync characters, campaigns, homebrew, and maps directly between your desktop, tablet, and phone over an encrypted peer link.
          </p>
        </div>
        <span class="hesavi-sync-pill ${pillCls}">${esc(uiState.statusText)}</span>
      </div>

      <div class="flex flex-col sm:flex-row gap-2">
        <input id="hesavi-p2p-code-input" type="text" aria-label="P2P room code" value="${esc(uiState.pairCode)}" placeholder="Room code (e.g. arcane-7x9k)" class="flex-1 h-10 sm:h-9 px-3 rounded-lg bg-[#0e0e11] border border-[#323949] focus:border-emerald-400 focus:outline-none text-base sm:text-xs font-mono text-emerald-300 placeholder-slate-500" />
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" id="hesavi-p2p-gen-btn" class="h-10 sm:h-9 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-amber-300 whitespace-nowrap">New Code</button>
          <button type="button" id="hesavi-p2p-start-btn" class="h-10 sm:h-9 px-3.5 rounded-lg ddb-btn-primary text-xs font-extrabold whitespace-nowrap">${_activeRoom ? 'Stop Pair' : 'Start Pair'}</button>
        </div>
      </div>

      <label class="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
        <input type="checkbox" id="hesavi-p2p-books-chk" ${uiState.includeBooks ? 'checked' : ''} class="accent-[#c53131]" />
        <span>Include uploaded sourcebook packs</span>
      </label>

      ${uiState.qrSvg ? `
        <div class="p-3 rounded-xl bg-[#0f1318] border border-[#2a303c] flex flex-col sm:flex-row items-center gap-3">
          <div class="hesavi-qr-box shrink-0">${uiState.qrSvg}</div>
          <div class="space-y-2 text-center sm:text-left min-w-0">
            <div class="text-xs font-bold text-white">Scan on your other device or share the link</div>
            <div class="text-[11px] text-slate-400 break-all font-mono">${esc(uiState.pairUrl)}</div>
            <button type="button" id="hesavi-p2p-copy-link-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-xs font-bold text-emerald-300">Copy Pair Link</button>
          </div>
        </div>
      ` : ''}

      <div class="pt-2 border-t border-[#2a303c] ui-p2p-actions">
        <button type="button" id="hesavi-offline-toggle-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-sky-300">Offline Local Wi-Fi / QR</button>
        <button type="button" id="hesavi-snap-export-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-slate-200">Export Backup (.hesavi-sync)</button>
        <label class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-slate-200 cursor-pointer inline-flex items-center">
          Import Backup
          <input id="hesavi-snap-import-input" type="file" accept=".hesavi-sync,.hesavi-campaign,.gz" class="sr-only" />
        </label>
        <button type="button" id="hesavi-turn-toggle-btn" class="ui-p2p-actions-end px-2.5 py-1.5 rounded-lg bg-[#1b1f27] border border-[#323949] text-[11px] font-semibold text-slate-400 hover:text-white">Network (TURN)</button>
      </div>

      ${uiState.offlineOpen ? `
        <div class="p-3 rounded-xl bg-[#0e1217] border border-sky-500/40 space-y-2.5">
          <div class="flex items-center gap-2">
            <button type="button" id="hesavi-off-host-tab" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${uiState.offlineMode === 'host' ? 'bg-sky-600 border-sky-400 text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-300'}">Host Offline (Show QR)</button>
            <button type="button" id="hesavi-off-join-tab" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${uiState.offlineMode === 'join' ? 'bg-sky-600 border-sky-400 text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-300'}">Join Offline (Scan / Paste)</button>
          </div>
          <p class="text-[11px] text-amber-200/90">Changes sync live while both tabs stay open; refreshing closes raw offline LAN links (use Room Code / QR above for auto-reconnect on reload).</p>
          ${uiState.offlineMode === 'host' ? `
            <p class="text-[11px] text-slate-400">Works on local Wi-Fi or a phone hotspot with zero internet. Generate an offer QR, let the other device answer, then paste or scan their reply.</p>
            <button type="button" id="hesavi-off-host-start" class="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold text-white">Generate Offline Offer QR</button>
            ${uiState.offlineOfferCode ? `
              <div class="flex flex-col sm:flex-row gap-3 items-center">
                <div class="hesavi-qr-box shrink-0">${uiState.offlineQrSvg}</div>
                <div class="flex-1 w-full space-y-2">
                  <textarea id="hesavi-off-offer-out" rows="2" readonly class="w-full p-2 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-[10px] text-slate-300">${esc(uiState.offlineOfferCode)}</textarea>
                  <input id="hesavi-off-answer-in" type="text" placeholder="Paste reply answer code (H1:...)" class="w-full h-10 sm:h-9 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-base sm:text-xs text-emerald-300" />
                  <div class="flex gap-2">
                    <button type="button" id="hesavi-off-accept-btn" class="px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">Accept Answer</button>
                    <button type="button" id="hesavi-off-scan-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">${uiState.scanning ? 'Stop Camera' : 'Scan Reply QR'}</button>
                  </div>
                </div>
              </div>
            ` : ''}
          ` : `
            <p class="text-xs text-slate-400">Scan or paste the Host's offer code to generate your reply QR code.</p>
            <input id="hesavi-off-offer-in" type="text" value="${esc(uiState.offlineOfferCode)}" placeholder="Paste Host offer code (H1:...)" class="w-full h-10 sm:h-9 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-base sm:text-xs text-sky-300" />
            <div class="flex gap-2">
              <button type="button" id="hesavi-off-join-start" class="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold text-white">Create Reply QR</button>
              <button type="button" id="hesavi-off-scan-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">${uiState.scanning ? 'Stop Camera' : 'Scan Offer QR'}</button>
            </div>
            ${uiState.offlineAnswerCode ? `
              <div class="flex flex-col sm:flex-row gap-3 items-center pt-2">
                <div class="hesavi-qr-box shrink-0">${uiState.offlineQrSvg}</div>
                <textarea rows="3" readonly class="w-full p-2 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-[10px] text-emerald-300">${esc(uiState.offlineAnswerCode)}</textarea>
              </div>
            ` : ''}
          `}
          <video id="hesavi-qr-video" class="hesavi-qr-video ${uiState.scanning ? '' : 'hidden'}" playsinline muted></video>
        </div>
      ` : ''}

      ${uiState.turnOpen ? `
        <div class="p-3 rounded-xl bg-[#0e1217] border border-[#323949] space-y-2">
          <div class="text-[11px] font-bold text-white">Optional Custom TURN Server (for strict cellular networks)</div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input id="hesavi-turn-url" type="text" aria-label="TURN server URL" value="${esc(rtcCfg.turnUrl)}" placeholder="turn:relay.example.com:3478" class="h-8 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] text-[11px] font-mono text-slate-200" />
            <input id="hesavi-turn-user" type="text" aria-label="TURN username" value="${esc(rtcCfg.turnUser)}" placeholder="Username" class="h-8 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] text-[11px] text-slate-200" />
            <input id="hesavi-turn-pass" type="password" aria-label="TURN credential" value="${esc(rtcCfg.turnPass)}" placeholder="Credential" class="h-8 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] text-[11px] text-slate-200" />
          </div>
          <button type="button" id="hesavi-turn-save-btn" class="px-3 py-1 rounded-lg bg-[#232833] border border-[#384152] text-[11px] font-bold text-amber-300">Save ICE / TURN</button>
        </div>
      ` : ''}
    </div>
  `;

  bindEvents(root, app);
}

function bindEvents(root, app) {
  const codeInput = root.querySelector('#hesavi-p2p-code-input');
  if (codeInput) {
    codeInput.addEventListener('input', () => { uiState.pairCode = codeInput.value.trim().toLowerCase(); });
  }
  const booksChk = root.querySelector('#hesavi-p2p-books-chk');
  if (booksChk) {
    booksChk.addEventListener('change', () => {
      uiState.includeBooks = booksChk.checked;
      saveP2PSyncConfig({ pairCode: uiState.pairCode, includeBooks: uiState.includeBooks, enabled: Boolean(_activeRoom) });
    });
  }

  const genBtn = root.querySelector('#hesavi-p2p-gen-btn');
  if (genBtn) {
    genBtn.addEventListener('click', () => {
      uiState.pairCode = generatePairCode();
      renderPanel(root, app);
    });
  }

  const startBtn = root.querySelector('#hesavi-p2p-start-btn');
  if (startBtn) {
    startBtn.addEventListener('click', async () => {
      if (_activeRoom) {
        await stopPersonalP2PSession({ disableAutoReconnect: true });
        renderPanel(root, app);
        return;
      }
      const code = (uiState.pairCode || generatePairCode()).trim().toLowerCase();
      if (code.length < 4) {
        app.showStatusToast('Enter a room code with at least 4 characters.');
        return;
      }
      try {
        await startPersonalP2PSession(code, app, { includeBooks: uiState.includeBooks });
      } catch (err) {
        app.showStatusToast(err && err.message ? err.message : 'Could not start P2P sync.');
      }
    });
  }

  const copyLinkBtn = root.querySelector('#hesavi-p2p-copy-link-btn');
  if (copyLinkBtn) {
    copyLinkBtn.addEventListener('click', () => {
      if (navigator.clipboard && uiState.pairUrl) {
        navigator.clipboard.writeText(uiState.pairUrl).then(() => app.showStatusToast('Copied P2P pair link!'));
      }
    });
  }

  const offToggle = root.querySelector('#hesavi-offline-toggle-btn');
  if (offToggle) {
    offToggle.addEventListener('click', () => {
      uiState.offlineOpen = !uiState.offlineOpen;
      renderPanel(root, app);
    });
  }

  const turnToggle = root.querySelector('#hesavi-turn-toggle-btn');
  if (turnToggle) {
    turnToggle.addEventListener('click', () => {
      uiState.turnOpen = !uiState.turnOpen;
      renderPanel(root, app);
    });
  }

  const turnSave = root.querySelector('#hesavi-turn-save-btn');
  if (turnSave) {
    turnSave.addEventListener('click', () => {
      saveRtcConfig({
        turnUrl: root.querySelector('#hesavi-turn-url')?.value || '',
        turnUser: root.querySelector('#hesavi-turn-user')?.value || '',
        turnPass: root.querySelector('#hesavi-turn-pass')?.value || ''
      });
      app.showStatusToast('Saved STUN / TURN settings!');
    });
  }

  const snapExport = root.querySelector('#hesavi-snap-export-btn');
  if (snapExport) {
    snapExport.addEventListener('click', async () => {
      const snap = buildLocalSyncSnapshot(app, uiState.includeBooks);
      const stamp = new Date().toISOString().slice(0, 10);
      await downloadSnapshotFile(`hesavi-backup-${stamp}.hesavi-sync`, 'personal', snap);
      app.showStatusToast('Exported .hesavi-sync snapshot!');
    });
  }

  const snapImport = root.querySelector('#hesavi-snap-import-input');
  if (snapImport) {
    snapImport.addEventListener('change', async () => {
      const file = snapImport.files && snapImport.files[0];
      if (!file) return;
      try {
        const env = await readSnapshotFile(file);
        const books = Array.isArray(env.data.uploadedSourcebooks) && env.data.uploadedSourcebooks.length > 0
          ? env.data.uploadedSourcebooks
          : null;
        await app.mergeRemoteVaultIntoLocal(env.data, books, { preferRemote: false });
        mergeRemoteCampaignRecords(
          env.data.campaigns || [],
          (env.data.tombstones && env.data.tombstones.campaigns) || {}
        );
        if (typeof app.emitLocalDataChanged === 'function') app.emitLocalDataChanged('import');
        app.showStatusToast('Imported & merged .hesavi-sync snapshot!');
        app.renderApp();
      } catch (err) {
        app.showStatusToast(`Snapshot import failed: ${err && err.message ? err.message : 'invalid file'}`);
      } finally {
        snapImport.value = '';
      }
    });
  }

  const hostTab = root.querySelector('#hesavi-off-host-tab');
  if (hostTab) hostTab.addEventListener('click', () => { uiState.offlineMode = 'host'; uiState.offlineQrSvg = ''; renderPanel(root, app); });
  const joinTab = root.querySelector('#hesavi-off-join-tab');
  if (joinTab) joinTab.addEventListener('click', () => { uiState.offlineMode = 'join'; uiState.offlineQrSvg = ''; renderPanel(root, app); });

  const hostStart = root.querySelector('#hesavi-off-host-start');
  if (hostStart) {
    hostStart.addEventListener('click', async () => {
      await stopActiveSessions();
      const mySeq = ++_sessionSeq;
      const doc = createPersonalSyncDoc(buildLocalSyncSnapshot(app, uiState.includeBooks), { includeBooks: uiState.includeBooks });
      doc.on('update', (_u, origin) => { if (origin === 'remote') scheduleMergeIntoApp(app, doc); });
      _activeDoc = doc;
      globalThis.__hesaviSyncCampaignDocToPersonal = (roomCode, bytes) => {
        if (_activeDoc === doc) mergeCampaignDocIntoPersonalDoc(doc, roomCode, bytes);
      };
      attachLocalPushListener(app, doc);
      seedLocalCampaignDocsIntoPersonal(doc).catch(() => {});
      _activeOffline = await createOfflineQrHost(doc, {
        iceServers: [],
        onStatus: ({ state, text }) => {
          if (mySeq !== _sessionSeq) return;
          uiState.statusState = state;
          uiState.statusText = text;
          renderIntoCurrentRoot(app);
        }
      });
      uiState.offlineOfferCode = _activeOffline.offerCode;
      uiState.offlineQrSvg = renderQrSvg(_activeOffline.offerCode);
      renderPanel(root, app);
    });
  }

  const acceptBtn = root.querySelector('#hesavi-off-accept-btn');
  if (acceptBtn) {
    acceptBtn.addEventListener('click', async () => {
      const code = root.querySelector('#hesavi-off-answer-in')?.value || '';
      if (!_activeOffline || !code.trim()) return;
      try {
        await _activeOffline.acceptAnswer(code.trim());
        app.showStatusToast('Accepted answer — connecting over local Wi-Fi...');
      } catch (err) {
        app.showStatusToast(`Invalid answer code: ${err.message}`);
      }
    });
  }

  const joinStart = root.querySelector('#hesavi-off-join-start');
  if (joinStart) {
    joinStart.addEventListener('click', async () => {
      const offer = root.querySelector('#hesavi-off-offer-in')?.value || uiState.offlineOfferCode;
      if (!offer.trim()) return;
      try {
        await stopActiveSessions();
        const mySeq = ++_sessionSeq;
        const doc = createPersonalSyncDoc(buildLocalSyncSnapshot(app, uiState.includeBooks), { includeBooks: uiState.includeBooks });
        doc.on('update', (_u, origin) => { if (origin === 'remote') scheduleMergeIntoApp(app, doc); });
        _activeDoc = doc;
        globalThis.__hesaviSyncCampaignDocToPersonal = (roomCode, bytes) => {
          if (_activeDoc === doc) mergeCampaignDocIntoPersonalDoc(doc, roomCode, bytes);
        };
        attachLocalPushListener(app, doc);
        seedLocalCampaignDocsIntoPersonal(doc).catch(() => {});
        _activeOffline = await joinOfflineQrHost(offer.trim(), doc, {
          iceServers: [],
          onStatus: ({ state, text }) => {
            if (mySeq !== _sessionSeq) return;
            uiState.statusState = state;
            uiState.statusText = text;
            renderIntoCurrentRoot(app);
          }
        });
        uiState.offlineOfferCode = offer.trim();
        uiState.offlineAnswerCode = _activeOffline.answerCode;
        uiState.offlineQrSvg = renderQrSvg(_activeOffline.answerCode);
        renderPanel(root, app);
      } catch (err) {
        app.showStatusToast(`Could not join offline host: ${err.message}`);
      }
    });
  }

  const scanBtn = root.querySelector('#hesavi-off-scan-btn');
  if (scanBtn) {
    scanBtn.addEventListener('click', async () => {
      if (_activeScanner) {
        _activeScanner.stop();
        _activeScanner = null;
        uiState.scanning = false;
        renderPanel(root, app);
        return;
      }
      const videoEl = root.querySelector('#hesavi-qr-video');
      if (!videoEl) return;
      uiState.scanning = true;
      videoEl.classList.remove('hidden');
      _activeScanner = await scanQrFromVideo(videoEl, {
        onResult: (value) => {
          uiState.scanning = false;
          _activeScanner = null;
          if (uiState.offlineMode === 'host') {
            const ans = root.querySelector('#hesavi-off-answer-in');
            if (ans) ans.value = value;
          } else {
            uiState.offlineOfferCode = value;
            renderPanel(root, app);
          }
          app.showStatusToast('QR code scanned!');
        },
        onError: (err) => {
          uiState.scanning = false;
          _activeScanner = null;
          app.showStatusToast(err.message || 'Camera scan error.');
          renderPanel(root, app);
        }
      });
    });
  }
}

export function mountP2PSyncPanel(root, app) {
  if (!root || !app) return;
  const cfg = loadP2PSyncConfig();
  if (!uiState.pairCode && cfg.pairCode) {
    uiState.pairCode = cfg.pairCode;
    uiState.includeBooks = cfg.includeBooks;
  }
  renderPanel(root, app);

  if (globalThis.__hesaviPendingPairCode) {
    const code = String(globalThis.__hesaviPendingPairCode).trim().toLowerCase();
    globalThis.__hesaviPendingPairCode = '';
    if (code.length >= 4) {
      startPersonalP2PSession(code, app, { includeBooks: cfg.includeBooks }).catch((err) => {
        app.showStatusToast(err && err.message ? err.message : 'Could not start P2P pair.');
      });
      return;
    }
  }
  if (cfg.enabled && cfg.pairCode && !_activeRoom && !_activeOffline && !_connectingKey) {
    resumePersonalP2PInBackground(app).catch(() => {});
  }
}
