import { joinRoom } from '@trystero-p2p/nostr';
import { getBlob, putBlob, sha256Bytes } from './blob-cache.js';
import { applyDocUpdate, encodeDocDiff, encodeDocStateVector } from './crdt-store.js';

export const RTC_CONFIG_STORAGE_KEY = 'dnd5e_companion_rtc_config_v1';
const APP_ID = 'hesavi-arcane-compendium-v2';

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

export const MSG_STATE_VECTOR = 0;
export const MSG_DOC_UPDATE = 1;

export function frameYjsMessage(typeByte, payload) {
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = typeByte;
  out.set(payload, 1);
  return out;
}

export function unframeYjsMessage(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 1) return null;
  return { typeByte: bytes[0], payload: bytes.subarray(1) };
}

export function loadRtcConfig() {
  let saved = null;
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(RTC_CONFIG_STORAGE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (_) {}

  const turnUrl = saved && typeof saved.turnUrl === 'string' ? saved.turnUrl.trim() : '';
  const turnUser = saved && typeof saved.turnUser === 'string' ? saved.turnUser.trim() : '';
  const turnPass = saved && typeof saved.turnPass === 'string' ? saved.turnPass.trim() : '';

  const iceServers = [...DEFAULT_ICE_SERVERS];
  if (turnUrl) {
    const entry = { urls: turnUrl };
    if (turnUser) entry.username = turnUser;
    if (turnPass) entry.credential = turnPass;
    iceServers.push(entry);
  }
  return { turnUrl, turnUser, turnPass, iceServers };
}

export function saveRtcConfig(cfg = {}) {
  const clean = {
    turnUrl: String(cfg.turnUrl || '').trim(),
    turnUser: String(cfg.turnUser || '').trim(),
    turnPass: String(cfg.turnPass || '').trim()
  };
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.setItem(RTC_CONFIG_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch (_) {}
  return loadRtcConfig();
}

/**
 * Connects a Y.Doc to a Trystero WebRTC room (Nostr relays, E2E encrypted by password).
 * Supports 3 lightweight actions: yjs (CRDT), blob (SHA-256 assets), and ephemeral (pings/presence).
 */
export function connectP2PRoom({
  roomId,
  secret,
  doc,
  onStatus = () => {},
  onEphemeral = () => {},
  onBlob = () => {},
  transportFactory = null
}) {
  const cleanRoomId = String(roomId || '').trim().toLowerCase();
  if (!cleanRoomId) throw new Error('Room code is required.');
  const roomPassword = String(secret || cleanRoomId);
  const rtcConfig = { iceServers: loadRtcConfig().iceServers };

  const room = transportFactory
    ? transportFactory({ appId: APP_ID, password: roomPassword, rtcConfig }, cleanRoomId)
    : joinRoom({ appId: APP_ID, password: roomPassword, rtcConfig }, cleanRoomId);

  const peers = new Set();
  const yjsAction = room.makeAction('yjs');
  const blobAction = room.makeAction('blob');
  const blobReqAction = room.makeAction('blob-req');
  const ephemeralAction = room.makeAction('ephemeral');

  const emitStatus = (state, text) => {
    onStatus({ state, peerCount: peers.size, text });
  };

  yjsAction.onMessage((data, ctx) => {
    const frame = unframeYjsMessage(data);
    if (!frame) return;
    if (frame.typeByte === MSG_STATE_VECTOR) {
      const diff = encodeDocDiff(doc, frame.payload);
      if (diff && diff.byteLength > 0) {
        yjsAction.send(frameYjsMessage(MSG_DOC_UPDATE, diff), { target: ctx.peerId }).catch(() => {});
      }
    } else if (frame.typeByte === MSG_DOC_UPDATE) {
      applyDocUpdate(doc, frame.payload, 'remote');
      emitStatus('live', `Synced (${peers.size} peer${peers.size === 1 ? '' : 's'})`);
    }
  });

  blobAction.onMessage(async (data, ctx) => {
    try {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const mime = (ctx.metadata && typeof ctx.metadata.mime === 'string') ? ctx.metadata.mime : 'application/octet-stream';
      const expectedHash = (ctx.metadata && typeof ctx.metadata.hash === 'string') ? ctx.metadata.hash : '';
      const actualHash = await sha256Bytes(bytes);
      if (expectedHash && expectedHash !== actualHash) return;
      await putBlob(bytes, mime);
      onBlob({ hash: actualHash, mime, size: bytes.byteLength, peerId: ctx.peerId });
    } catch (_) {}
  });

  blobReqAction.onMessage(async (req, ctx) => {
    const hash = req && typeof req.hash === 'string' ? req.hash : '';
    const found = await getBlob(hash);
    if (!found) return;
    await blobAction.send(found.data, {
      target: ctx.peerId,
      metadata: { hash: found.hash, mime: found.mime }
    }).catch(() => {});
  });

  ephemeralAction.onMessage((msg, ctx) => {
    onEphemeral(msg, ctx.peerId);
  });

  const handleDocUpdate = (update, origin) => {
    if (origin === 'remote' || peers.size === 0) return;
    yjsAction.send(frameYjsMessage(MSG_DOC_UPDATE, update)).catch(() => {});
  };
  doc.on('update', handleDocUpdate);

  const unsubJoin = room.onPeerJoin(({ peerId }) => {
    peers.add(peerId);
    emitStatus('live', `Connected (${peers.size} peer${peers.size === 1 ? '' : 's'})`);
    const sv = encodeDocStateVector(doc);
    yjsAction.send(frameYjsMessage(MSG_STATE_VECTOR, sv), { target: peerId }).catch(() => {});
  });

  const unsubLeave = room.onPeerLeave(({ peerId }) => {
    peers.delete(peerId);
    emitStatus(peers.size > 0 ? 'live' : 'waiting', peers.size > 0 ? `Connected (${peers.size} peer${peers.size === 1 ? '' : 's'})` : 'Waiting for peer...');
  });

  const unsubErr = typeof room.onError === 'function'
    ? room.onError((err) => emitStatus('error', err && err.message ? err.message : 'P2P connection error'))
    : () => {};

  emitStatus('waiting', 'Waiting for peer...');

  return {
    roomId: cleanRoomId,
    getPeerCount: () => peers.size,
    sendEphemeral: (payload, target = null) => ephemeralAction.send(payload, target ? { target } : undefined),
    requestBlob: (hash, target = null) => blobReqAction.send({ hash }, target ? { target } : undefined),
    sendBlob: (bytes, { hash, mime, target = null, onProgress } = {}) =>
      blobAction.send(bytes, { target, metadata: { hash, mime }, onProgress }),
    destroy: async () => {
      doc.off('update', handleDocUpdate);
      unsubJoin();
      unsubLeave();
      unsubErr();
      await room.leave();
    }
  };
}
