import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import {
  createPersonalSyncDoc,
  extractPersonalSyncState,
  openCampaignDocs
} from '../src/sync/crdt-store.js';
import { connectP2PRoom } from '../src/sync/p2p-transport.js';
import { compressSdp, decompressSdp, renderQrSvg } from '../src/sync/offline-qr-transport.js';
import { decodeSnapshotBytes, encodeSnapshotBytes } from '../src/sync/snapshot-file.js';
import { getBlob, hasBlob, putBlob, sha256Bytes } from '../src/sync/blob-cache.js';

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

test('5. SHA-256 content-addressed blob cache put/get/has round-trip', async () => {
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
});
