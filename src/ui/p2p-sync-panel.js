import { createPersonalSyncDoc, extractPersonalSyncState } from '../sync/crdt-store.js';
import { connectP2PRoom, loadRtcConfig, saveRtcConfig } from '../sync/p2p-transport.js';
import {
  createOfflineQrHost,
  joinOfflineQrHost,
  renderQrSvg,
  scanQrFromVideo
} from '../sync/offline-qr-transport.js';
import { downloadSnapshotFile, readSnapshotFile } from '../sync/snapshot-file.js';

const uiState = {
  pairCode: '',
  includeBooks: false,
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
let _activeDoc = null;
let _activeOffline = null;
let _activeScanner = null;
let _mergeTimer = null;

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
    homebrew: s.homebrew || { spells: [], items: [], feats: [], monsters: [] },
    removedSourcebooks: s.removedSourcebooks || [],
    uploadedSourcebooks: includeBooks ? (s.uploadedSourcebooks || []) : [],
    theme: s.theme || app.DEFAULT_APP_THEME,
    tombstones: (s.vaultSync && s.vaultSync.tombstones) || { chars: {}, homebrew: {}, books: {} }
  };
}

function scheduleMergeIntoApp(app, doc) {
  if (_mergeTimer) clearTimeout(_mergeTimer);
  _mergeTimer = setTimeout(async () => {
    _mergeTimer = null;
    try {
      const merged = extractPersonalSyncState(doc);
      await app.mergeRemoteVaultIntoLocal(merged, merged.uploadedSourcebooks, { preferRemote: false });
      app.showStatusToast(`P2P synced ${merged.characters.length} character(s)!`);
      app.renderApp();
    } catch (err) {
      uiState.statusState = 'error';
      uiState.statusText = err && err.message ? err.message : 'Merge failed';
      renderIntoCurrentRoot(app);
    }
  }, 150);
}

async function stopActiveSessions() {
  if (_activeScanner) {
    _activeScanner.stop();
    _activeScanner = null;
    uiState.scanning = false;
  }
  if (_activeRoom) {
    await _activeRoom.destroy().catch(() => {});
    _activeRoom = null;
  }
  if (_activeOffline) {
    _activeOffline.destroy();
    _activeOffline = null;
  }
  if (_activeDoc) {
    _activeDoc.destroy();
    _activeDoc = null;
  }
}

function renderIntoCurrentRoot(app) {
  const root = document.getElementById('hesavi-p2p-sync-root');
  if (root) renderPanel(root, app);
}

function renderPanel(root, app) {
  if (globalThis.__hesaviPendingPairCode && !uiState.pairCode) {
    uiState.pairCode = String(globalThis.__hesaviPendingPairCode).trim().toLowerCase();
    globalThis.__hesaviPendingPairCode = '';
  }

  const rtcCfg = loadRtcConfig();
  const pillCls = uiState.statusState === 'live'
    ? 'is-live'
    : uiState.statusState === 'waiting'
      ? 'is-busy'
      : uiState.statusState === 'error'
        ? 'is-err'
        : '';

  root.innerHTML = `
    <div class="ddb-card-alt p-4 border-2 border-emerald-500/40 bg-gradient-to-b from-[#131d1a] to-[#151820] space-y-3">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="space-y-0.5">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-[10px] font-extrabold uppercase tracking-wider text-emerald-300">P2P &bull; Zero Server</span>
            <h4 class="text-sm font-extrabold text-white">Device-to-Device Sync (No Account Needed)</h4>
          </div>
          <p class="text-xs text-slate-300 leading-relaxed">
            Sync directly between your desktop, tablet, and phone using end-to-end encrypted WebRTC &amp; Yjs CRDTs. No logins, no servers.
          </p>
        </div>
        <span class="hesavi-sync-pill ${pillCls}">${esc(uiState.statusText)}</span>
      </div>

      <div class="flex flex-col sm:flex-row gap-2">
        <input id="hesavi-p2p-code-input" type="text" value="${esc(uiState.pairCode)}" placeholder="Room code (e.g. arcane-7x9k)" class="flex-1 h-9 px-3 rounded-lg bg-[#0e0e11] border border-[#323949] focus:border-emerald-400 focus:outline-none text-xs font-mono text-emerald-300 placeholder-slate-500" />
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" id="hesavi-p2p-gen-btn" class="h-9 px-2.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-amber-300 whitespace-nowrap">+ Code</button>
          <button type="button" id="hesavi-p2p-start-btn" class="h-9 px-3.5 rounded-lg ddb-btn-primary text-xs font-extrabold whitespace-nowrap">${_activeRoom ? 'Stop Pair' : 'Start Pair'}</button>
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

      <div class="pt-2 border-t border-[#2a303c] flex flex-wrap items-center gap-2">
        <button type="button" id="hesavi-offline-toggle-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-sky-300">Offline Local Wi-Fi / QR Handshake</button>
        <button type="button" id="hesavi-snap-export-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-slate-200">Export .hesavi-sync</button>
        <label class="px-3 py-1.5 rounded-lg bg-[#232833] hover:bg-[#2e3543] border border-[#384152] text-[11px] font-bold text-slate-200 cursor-pointer">
          Import .hesavi-sync
          <input id="hesavi-snap-import-input" type="file" accept=".hesavi-sync,.hesavi-campaign,.gz" class="sr-only" />
        </label>
        <button type="button" id="hesavi-turn-toggle-btn" class="ml-auto px-2.5 py-1.5 rounded-lg bg-[#1b1f27] border border-[#323949] text-[11px] font-semibold text-slate-400 hover:text-white">TURN / ICE</button>
      </div>

      ${uiState.offlineOpen ? `
        <div class="p-3 rounded-xl bg-[#0e1217] border border-sky-500/40 space-y-2.5">
          <div class="flex items-center gap-2">
            <button type="button" id="hesavi-off-host-tab" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${uiState.offlineMode === 'host' ? 'bg-sky-600 border-sky-400 text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-300'}">Host Offline (Show QR)</button>
            <button type="button" id="hesavi-off-join-tab" class="px-2.5 py-1 rounded-lg text-[11px] font-bold border ${uiState.offlineMode === 'join' ? 'bg-sky-600 border-sky-400 text-white' : 'bg-[#1b1f27] border-[#323949] text-slate-300'}">Join Offline (Scan / Paste)</button>
          </div>
          ${uiState.offlineMode === 'host' ? `
            <p class="text-[11px] text-slate-400">Works on local Wi-Fi or a phone hotspot with zero internet. Generate an offer QR, let the other device answer, then paste or scan their reply.</p>
            <button type="button" id="hesavi-off-host-start" class="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold text-white">Generate Offline Offer QR</button>
            ${uiState.offlineOfferCode ? `
              <div class="flex flex-col sm:flex-row gap-3 items-center">
                <div class="hesavi-qr-box shrink-0">${uiState.offlineQrSvg}</div>
                <div class="flex-1 w-full space-y-2">
                  <textarea id="hesavi-off-offer-out" rows="2" readonly class="w-full p-2 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-[10px] text-slate-300">${esc(uiState.offlineOfferCode)}</textarea>
                  <input id="hesavi-off-answer-in" type="text" placeholder="Paste reply answer code (H1:...)" class="w-full h-9 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-[11px] text-emerald-300" />
                  <div class="flex gap-2">
                    <button type="button" id="hesavi-off-accept-btn" class="px-3 py-1.5 rounded-lg ddb-btn-primary text-xs font-bold">Accept Answer</button>
                    <button type="button" id="hesavi-off-scan-btn" class="px-3 py-1.5 rounded-lg bg-[#232833] border border-[#384152] text-xs font-bold text-sky-300">${uiState.scanning ? 'Stop Camera' : 'Scan Reply QR'}</button>
                  </div>
                </div>
              </div>
            ` : ''}
          ` : `
            <p class="text-[11px] text-slate-400">Scan or paste the Host's offer code to generate your reply QR code.</p>
            <input id="hesavi-off-offer-in" type="text" value="${esc(uiState.offlineOfferCode)}" placeholder="Paste Host offer code (H1:...)" class="w-full h-9 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] font-mono text-[11px] text-sky-300" />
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
            <input id="hesavi-turn-url" type="text" value="${esc(rtcCfg.turnUrl)}" placeholder="turn:relay.example.com:3478" class="h-8 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] text-[11px] font-mono text-slate-200" />
            <input id="hesavi-turn-user" type="text" value="${esc(rtcCfg.turnUser)}" placeholder="Username" class="h-8 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] text-[11px] text-slate-200" />
            <input id="hesavi-turn-pass" type="password" value="${esc(rtcCfg.turnPass)}" placeholder="Credential" class="h-8 px-2.5 rounded-lg bg-[#09090b] border border-[#323949] text-[11px] text-slate-200" />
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
    booksChk.addEventListener('change', () => { uiState.includeBooks = booksChk.checked; });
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
        await stopActiveSessions();
        uiState.qrSvg = '';
        uiState.pairUrl = '';
        uiState.statusState = 'idle';
        uiState.statusText = 'Disconnected';
        renderPanel(root, app);
        return;
      }
      const code = (uiState.pairCode || generatePairCode()).trim().toLowerCase();
      if (code.length < 4) {
        app.showStatusToast('Enter a room code with at least 4 characters.');
        return;
      }
      uiState.pairCode = code;
      const doc = createPersonalSyncDoc(buildLocalSyncSnapshot(app, uiState.includeBooks), { includeBooks: uiState.includeBooks });
      doc.on('update', (_u, origin) => {
        if (origin === 'remote') scheduleMergeIntoApp(app, doc);
      });
      _activeDoc = doc;
      _activeRoom = connectP2PRoom({
        roomId: code,
        secret: code,
        doc,
        onStatus: ({ state, text }) => {
          uiState.statusState = state;
          uiState.statusText = text;
          renderIntoCurrentRoot(app);
        }
      });
      uiState.pairUrl = buildPairLink(code);
      uiState.qrSvg = renderQrSvg(uiState.pairUrl);
      renderPanel(root, app);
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
      const doc = createPersonalSyncDoc(buildLocalSyncSnapshot(app, uiState.includeBooks), { includeBooks: uiState.includeBooks });
      doc.on('update', (_u, origin) => { if (origin === 'remote') scheduleMergeIntoApp(app, doc); });
      _activeDoc = doc;
      _activeOffline = await createOfflineQrHost(doc, {
        iceServers: [],
        onStatus: ({ state, text }) => {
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
        const doc = createPersonalSyncDoc(buildLocalSyncSnapshot(app, uiState.includeBooks), { includeBooks: uiState.includeBooks });
        doc.on('update', (_u, origin) => { if (origin === 'remote') scheduleMergeIntoApp(app, doc); });
        _activeDoc = doc;
        _activeOffline = await joinOfflineQrHost(offer.trim(), doc, {
          iceServers: [],
          onStatus: ({ state, text }) => {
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
  renderPanel(root, app);
}
