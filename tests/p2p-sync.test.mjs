import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import {
  createPersonalSyncDoc,
  extractPersonalSyncState,
  openCampaignDocs
} from '../src/sync/crdt-store.js';
import { connectP2PRoom } from '../src/sync/p2p-transport.js';
import { bindDataChannelToDoc, compressSdp, decompressSdp, renderQrSvg } from '../src/sync/offline-qr-transport.js';
import { decodeSnapshotBytes, encodeSnapshotBytes } from '../src/sync/snapshot-file.js';
import { deleteBlob, getBlob, hasBlob, listBlobMeta, putBlob, sha256Bytes } from '../src/sync/blob-cache.js';
import {
  P2P_SYNC_STORAGE_KEY,
  loadP2PSyncConfig,
  resumePersonalP2PInBackground,
  startPersonalP2PSession,
  stopPersonalP2PSession
} from '../src/ui/p2p-sync-panel.js';

function createMockP2PNetwork() {
  const peers = new Map(); // peerId -> { room, handlers }

  const makeTransportFactory = (peerId) => () => {
    const entry = {
      actions: new Map(),
      joinHandlers: [],
      leaveHandlers: [],
      errHandlers: []
    };
    peers.set(peerId, entry);

    const api = {
      makeAction(ns) {
        if (!entry.actions.has(ns)) {
          entry.actions.set(ns, { handlers: [] });
        }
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
    return api;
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

test('1. Yjs CRDT two-peer personal sync merges distinct heroes and respects tombstones', async () => {
  const net = createMockP2PNetwork();

  const docPc = createPersonalSyncDoc({
    characters: [
      { id: 'c1', name: 'Aldric', level: 5, updatedAt: 100 },
      { id: 'c_old', name: 'Deleted Hero', level: 2, updatedAt: 50 }
    ],
    homebrew: { spells: [{ key: 'star-bolt', name: 'Star Bolt', updatedAt: 100 }], items: [], feats: [], monsters: [] },
    tombstones: { chars: { c_old: 200 }, homebrew: {}, books: {} }
  });

  const docPhone = createPersonalSyncDoc({
    characters: [
      { id: 'c2', name: 'Lyra', level: 4, updatedAt: 150 },
      { id: 'c_old', name: 'Deleted Hero', level: 2, updatedAt: 50 }
    ],
    homebrew: { spells: [], items: [], feats: [], monsters: [] },
    tombstones: { chars: {}, homebrew: {}, books: {} }
  });

  const roomPc = connectP2PRoom({ roomId: 'test-room', secret: 'test-room', doc: docPc, transportFactory: net.makeTransportFactory('pc') });
  const roomPhone = connectP2PRoom({ roomId: 'test-room', secret: 'test-room', doc: docPhone, transportFactory: net.makeTransportFactory('phone') });
  net.connectAll();
  await new Promise((r) => setTimeout(r, 20));

  const pcState = extractPersonalSyncState(docPc);
  const phoneState = extractPersonalSyncState(docPhone);
  assert.deepEqual(pcState.characters.map((c) => c.id).sort(), ['c1', 'c2']);
  assert.deepEqual(phoneState.characters.map((c) => c.id).sort(), ['c1', 'c2']);
  assert.equal(phoneState.homebrew.spells[0].name, 'Star Bolt');
  assert.ok(!phoneState.characters.some((c) => c.id === 'c_old'), 'Deletion tombstone should suppress stale character');

  // Incremental live edit on PC propagates to Phone
  docPc.getMap('characters').set('c1', { id: 'c1', name: 'Aldric', level: 6, updatedAt: 300 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(docPhone.getMap('characters').get('c1').level, 6);

  await roomPc.destroy();
  await roomPhone.destroy();
  docPc.destroy();
  docPhone.destroy();
});

test('2. Dual-doc DM-only isolation guarantees DM secrets never emit on sharedDoc', async () => {
  const dm = openCampaignDocs('Hyland-Test', { isDM: true, persist: false });
  const player = openCampaignDocs('Hyland-Test', { isDM: false, persist: false });
  assert.ok(dm.dmOnlyDoc, 'DM session should have dmOnlyDoc');
  assert.equal(player.dmOnlyDoc, null, 'Player session must not have dmOnlyDoc');

  let sharedEmits = 0;
  dm.sharedDoc.on('update', (u) => {
    sharedEmits++;
    Y.applyUpdate(player.sharedDoc, u, 'remote');
  });

  dm.dmOnlyDoc.getMap('privateNotes').set('boss-hp', '240 HP ambush behind waterfall');
  dm.dmOnlyDoc.getMap('hiddenMonsters').set('m1', { name: 'Vexar', hp: 180 });
  assert.equal(sharedEmits, 0, 'Writing to dmOnlyDoc must emit 0 updates on sharedDoc');

  // Public shared note still propagates
  dm.sharedDoc.getMap('meta').set('name', 'Hyland Campaign');
  assert.equal(sharedEmits, 1);
  assert.equal(player.sharedDoc.getMap('meta').get('name'), 'Hyland Campaign');
  assert.equal(player.sharedDoc.getMap('privateNotes').size, 0);

  await dm.destroy();
  await player.destroy();
});

test('3. Offline QR SDP compression round-trip and SVG rendering', async () => {
  const sampleDesc = {
    type: 'offer',
    sdp: 'v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\n'
  };
  const code = await compressSdp(sampleDesc);
  assert.ok(code.startsWith('H1:'), 'Compressed SDP should carry H1: version prefix');
  const roundTrip = await decompressSdp(code);
  assert.deepEqual(roundTrip, sampleDesc);

  await assert.rejects(() => decompressSdp('BAD:payload'));

  const svg = renderQrSvg('https://example.github.io/hesavi/?pair=arcane-7x9k');
  assert.ok(svg.includes('<svg') && svg.includes('</svg>'), 'renderQrSvg should return inline SVG');
});

test('4. Snapshot file gzip round-trip and invalid magic rejection', async () => {
  const data = { characters: [{ id: 'h1', name: 'Emen' }], campaign: 'Hyland' };
  const bytes = await encodeSnapshotBytes('campaign', data);
  assert.ok(bytes instanceof Uint8Array && bytes.byteLength > 0);
  const decoded = await decodeSnapshotBytes(bytes);
  assert.equal(decoded.type, 'campaign');
  assert.deepEqual(decoded.data, data);

  const badBytes = new TextEncoder().encode(JSON.stringify({ magic: 'WRONG', data: {} }));
  await assert.rejects(() => decodeSnapshotBytes(badBytes));
});

test('5. SHA-256 content-addressed blob cache put/get/has/listBlobMeta/deleteBlob round-trip', async () => {
  const payload = new TextEncoder().encode('fake-battlemap-webp-bytes');
  const expected = await sha256Bytes(payload);
  assert.equal(await hasBlob(expected), false);
  const savedHash = await putBlob(payload, 'image/webp');
  assert.equal(savedHash, expected);
  assert.equal(await hasBlob(expected), true);
  const record = await getBlob(expected);
  assert.equal(record.mime, 'image/webp');
  assert.equal(new TextDecoder().decode(record.data), 'fake-battlemap-webp-bytes');
  assert.equal(await getBlob('not-a-hash'), null);

  const meta = await listBlobMeta();
  assert.ok(meta.totalBytes >= payload.byteLength);
  const entry = meta.items.find((it) => it.hash === expected);
  assert.ok(entry && entry.mime === 'image/webp' && entry.size === payload.byteLength);
  assert.equal('data' in entry, false, 'listBlobMeta must not return raw Uint8Array payloads');

  assert.equal(await deleteBlob('not-a-hash'), false);
  assert.equal(await deleteBlob(expected), true);
  assert.equal(await hasBlob(expected), false);
});

test('6. Live post-connect P2P push propagates HP edits, persists config, resumes on reload, and stops cleanly', async () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const map = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    },
    configurable: true,
    writable: true
  });

  try {
    const net = createMockP2PNetwork();
    const peerDoc = createPersonalSyncDoc({
      characters: [{ id: 'c1', name: 'Emen', currentHp: 40, maxHp: 40, updatedAt: 100 }],
      homebrew: { spells: [], items: [], feats: [], monsters: [] },
      tombstones: { chars: {}, homebrew: {}, books: {} }
    });
    const peerRoom = connectP2PRoom({
      roomId: 'arcane-live',
      secret: 'arcane-live',
      doc: peerDoc,
      transportFactory: net.makeTransportFactory('pc')
    });

    const listeners = new Set();
    let renders = 0;
    const app = {
      state: {
        characters: [{ id: 'c1', name: 'Emen', currentHp: 40, maxHp: 40, updatedAt: 100 }],
        homebrew: { spells: [], items: [], feats: [], monsters: [] },
        removedSourcebooks: [],
        uploadedSourcebooks: [],
        theme: {},
        vaultSync: { tombstones: { chars: {}, homebrew: {}, books: {} } }
      },
      DEFAULT_APP_THEME: {},
      onLocalDataChanged: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      emitLocalDataChanged: (kind) => { listeners.forEach((fn) => fn(kind)); },
      mergeRemoteVaultIntoLocal: async (remote) => {
        app.state.characters = remote.characters;
      },
      renderApp: () => { renders++; },
      showStatusToast: () => {}
    };

    await startPersonalP2PSession('arcane-live', app, { persist: true, transportFactory: net.makeTransportFactory('phone') });
    net.connectAll();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(loadP2PSyncConfig().enabled, true);
    assert.equal(loadP2PSyncConfig().pairCode, 'arcane-live');
    assert.ok(map.has(P2P_SYNC_STORAGE_KEY));

    // Edit HP AFTER initial connection -> should push live to PC peer
    app.state.characters[0].currentHp = 19;
    app.state.characters[0].updatedAt = 500;
    app.emitLocalDataChanged('characters');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(peerDoc.getMap('characters').get('c1').currentHp, 19);

    // Simulate reload: drop in-memory session while keeping localStorage config (enabled: true)
    await stopPersonalP2PSession({ disableAutoReconnect: false, persist: false });
    assert.equal(loadP2PSyncConfig().enabled, true);

    await resumePersonalP2PInBackground(app, { persist: false, transportFactory: net.makeTransportFactory('phone-reloaded') });
    net.connectAll();
    await new Promise((r) => setTimeout(r, 30));

    // Edit HP after reload resume -> still pushes live
    app.state.characters[0].currentHp = 12;
    app.state.characters[0].updatedAt = 700;
    app.emitLocalDataChanged('characters');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(peerDoc.getMap('characters').get('c1').currentHp, 12);

    // Explicit stop disables auto-reconnect
    await stopPersonalP2PSession({ disableAutoReconnect: true, persist: true });
    assert.equal(loadP2PSyncConfig().enabled, false);
    const resumed = await resumePersonalP2PInBackground(app, { persist: false, transportFactory: net.makeTransportFactory('should-not-connect') });
    assert.equal(resumed, null);
    assert.ok(renders >= 0);

    await peerRoom.destroy();
    peerDoc.destroy();
  } finally {
    await stopPersonalP2PSession({ disableAutoReconnect: false, persist: false });
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else delete globalThis.localStorage;
  }
});

test('7. bindDataChannelToDoc handles already-open channels and syncs live post-connect updates', async () => {
  const createChannelPair = () => {
    const a = { readyState: 'open', binaryType: '', onopen: null, onmessage: null, onclose: null, onerror: null };
    const b = { readyState: 'open', binaryType: '', onopen: null, onmessage: null, onclose: null, onerror: null };
    a.send = (data) => { if (b.onmessage) b.onmessage({ data }); };
    b.send = (data) => { if (a.onmessage) a.onmessage({ data }); };
    return [a, b];
  };

  const docA = createPersonalSyncDoc({
    characters: [{ id: 'h1', name: 'Aldric', currentHp: 30, updatedAt: 100 }],
    homebrew: { spells: [], items: [], feats: [], monsters: [] },
    tombstones: { chars: {}, homebrew: {}, books: {} }
  });
  const docB = createPersonalSyncDoc({
    characters: [],
    homebrew: { spells: [], items: [], feats: [], monsters: [] },
    tombstones: { chars: {}, homebrew: {}, books: {} }
  });

  const [chA, chB] = createChannelPair();
  let statusA = null;
  const unbindA = bindDataChannelToDoc(chA, docA, (s) => { statusA = s; });
  const unbindB = bindDataChannelToDoc(chB, docB, () => {});
  assert.equal(statusA.state, 'live', 'Already-open channel should fire handleOpen immediately');
  assert.equal(docB.getMap('characters').get('h1').currentHp, 30);

  // Subsequent incremental edit on docA propagates live to docB
  docA.getMap('characters').set('h1', { id: 'h1', name: 'Aldric', currentHp: 14, updatedAt: 200 });
  assert.equal(docB.getMap('characters').get('h1').currentHp, 14);

  // Close event updates status
  chA.onclose();
  assert.equal(statusA.state, 'idle');

  unbindA();
  unbindB();
  docA.destroy();
  docB.destroy();
});

test('8. bindDataChannelToDoc supports ephemeral pings and multi-chunk (>14KB) SHA-256 blob transfers', async () => {
  const createChannelPair = () => {
    const a = { readyState: 'open', binaryType: '', bufferedAmount: 0, onopen: null, onmessage: null, onclose: null, onerror: null };
    const b = { readyState: 'open', binaryType: '', bufferedAmount: 0, onopen: null, onmessage: null, onclose: null, onerror: null };
    a.send = (data) => { if (b.onmessage) b.onmessage({ data }); };
    b.send = (data) => { if (a.onmessage) a.onmessage({ data }); };
    return [a, b];
  };

  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const [chA, chB] = createChannelPair();

  const pings = [];
  const blobs = [];
  const unbindA = bindDataChannelToDoc(chA, docA, () => {});
  const unbindB = bindDataChannelToDoc(chB, docB, () => {}, {
    onEphemeral: (msg) => pings.push(msg),
    onBlob: (info) => blobs.push(info)
  });

  // Ephemeral ping
  unbindA.sendEphemeral({ kind: 'vtt-ping', mapId: 'm1', x: 120, y: 240, actor: 'DM' });
  assert.equal(pings.length, 1);
  assert.equal(pings[0].kind, 'vtt-ping');
  assert.equal(pings[0].x, 120);

  // Multi-chunk blob (> 14000 bytes => 3 chunks)
  const bigBytes = new Uint8Array(32000);
  for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 31) % 256;
  const expectedHash = await putBlob(bigBytes, 'image/webp');

  await unbindA.sendBlob(bigBytes, { hash: expectedHash, mime: 'image/webp' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(blobs.length, 1, 'Receiver should assemble all chunks and fire onBlob');
  assert.equal(blobs[0].hash, expectedHash);
  assert.equal(blobs[0].size, 32000);

  // Requesting an existing blob triggers chunked transfer back
  unbindB.requestBlob(expectedHash);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(blobs.length, 2, 'requestBlob should trigger chunked reply');

  await deleteBlob(expectedHash);
  unbindA();
  unbindB();
  docA.destroy();
  docB.destroy();
});
