import qrcode from 'qrcode-generator';
import { getBlob, putBlob, sha256Bytes } from './blob-cache.js';
import { applyDocUpdate, encodeDocDiff, encodeDocStateVector } from './crdt-store.js';
import { frameYjsMessage, MSG_DOC_UPDATE, MSG_STATE_VECTOR, unframeYjsMessage } from './p2p-transport.js';

const SDP_PREFIX = 'H1:';
export const MSG_EPHEMERAL = 2;
export const MSG_BLOB_REQ = 3;
export const MSG_BLOB_CHUNK = 4;
const MAX_CHUNK_BYTES = 14000;
const MAX_BUFFERED_AMOUNT = 262144;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64u) {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function compressSdp(desc) {
  const payload = JSON.stringify({ type: desc.type, sdp: desc.sdp });
  const raw = new TextEncoder().encode(payload);
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      writer.write(raw);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return `${SDP_PREFIX}g:${toBase64Url(new Uint8Array(buf))}`;
    } catch (_) {}
  }
  return `${SDP_PREFIX}r:${toBase64Url(raw)}`;
}

export async function decompressSdp(code) {
  const clean = String(code || '').trim();
  if (!clean.startsWith(SDP_PREFIX)) {
    throw new Error('Invalid Hesavi QR handshake code.');
  }
  const mode = clean.slice(SDP_PREFIX.length, SDP_PREFIX.length + 2);
  const body = clean.slice(SDP_PREFIX.length + 2);
  let bytes = fromBase64Url(body);
  if (mode === 'g:') {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Browser cannot decompress gzip QR codes.');
    }
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    bytes = new Uint8Array(await new Response(ds.readable).arrayBuffer());
  } else if (mode !== 'r:') {
    throw new Error('Unsupported QR handshake encoding.');
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || typeof parsed.type !== 'string' || typeof parsed.sdp !== 'string') {
    throw new Error('Malformed SDP handshake payload.');
  }
  return parsed;
}

export function renderQrSvg(text) {
  const qr = qrcode(0, 'L');
  qr.addData(String(text || ''));
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

export async function scanQrFromVideo(videoEl, { onResult, onError = () => {} }) {
  let stopped = false;
  let stream = null;
  let rafId = null;

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Camera access is unavailable. Paste the code manually instead.');
    }
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    videoEl.srcObject = stream;
    await videoEl.play();

    let detector = null;
    if (typeof globalThis.BarcodeDetector === 'function') {
      try {
        detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
      } catch (_) {}
    }

    let jsQrFn = null;
    let canvas = null;
    let ctx = null;
    if (!detector) {
      const mod = await import('jsqr');
      jsQrFn = mod.default || mod.jsQR;
      canvas = document.createElement('canvas');
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }

    const tick = async () => {
      if (stopped) return;
      try {
        if (videoEl.readyState >= 2) {
          if (detector) {
            const codes = await detector.detect(videoEl);
            if (codes && codes.length > 0 && codes[0].rawValue) {
              stop();
              onResult(codes[0].rawValue);
              return;
            }
          } else if (jsQrFn && canvas && ctx) {
            canvas.width = videoEl.videoWidth;
            canvas.height = videoEl.videoHeight;
            ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const hit = jsQrFn(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
            if (hit && hit.data) {
              stop();
              onResult(hit.data);
              return;
            }
          }
        }
      } catch (_) {}
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  } catch (err) {
    stop();
    onError(err instanceof Error ? err : new Error(String(err)));
  }

  function stop() {
    stopped = true;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (videoEl) videoEl.srcObject = null;
  }

  return { stop };
}

function waitForIceComplete(pc, timeoutMs = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }
    function onChange() {
      if (pc.iceGatheringState === 'complete') done();
    }
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

function packBlobChunk(headerObj, slice) {
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const payload = new Uint8Array(2 + headerBytes.byteLength + slice.byteLength);
  payload[0] = (headerBytes.byteLength >> 8) & 0xff;
  payload[1] = headerBytes.byteLength & 0xff;
  payload.set(headerBytes, 2);
  payload.set(slice, 2 + headerBytes.byteLength);
  return frameYjsMessage(MSG_BLOB_CHUNK, payload);
}

function unpackBlobChunk(payload) {
  if (!payload || payload.byteLength < 2) return null;
  const headerLen = (payload[0] << 8) | payload[1];
  if (payload.byteLength < 2 + headerLen) return null;
  const headerStr = new TextDecoder().decode(payload.subarray(2, 2 + headerLen));
  const header = JSON.parse(headerStr);
  const chunk = payload.subarray(2 + headerLen);
  return { header, chunk };
}

export function bindDataChannelToDoc(channel, doc, onStatus = () => {}, opts = {}) {
  const onEphemeral = typeof opts.onEphemeral === 'function' ? opts.onEphemeral : () => {};
  const onBlob = typeof opts.onBlob === 'function' ? opts.onBlob : () => {};
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const incomingBlobs = new Map();

  channel.binaryType = 'arraybuffer';
  const sendBytes = (bytes) => {
    if (channel.readyState === 'open') channel.send(bytes);
  };
  const sendEphemeral = (payload) => {
    try {
      sendBytes(frameYjsMessage(MSG_EPHEMERAL, encoder.encode(JSON.stringify(payload))));
    } catch (_) {}
  };
  const requestBlob = (hash) => {
    const clean = String(hash || '').trim().toLowerCase();
    if (!clean) return;
    sendBytes(frameYjsMessage(MSG_BLOB_REQ, encoder.encode(JSON.stringify({ hash: clean }))));
  };
  const sendBlob = async (bytes, { hash, mime = 'application/octet-stream' } = {}) => {
    if (channel.readyState !== 'open') return;
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const actualHash = hash || await sha256Bytes(raw);
    const count = Math.max(1, Math.ceil(raw.byteLength / MAX_CHUNK_BYTES));
    for (let seq = 0; seq < count; seq++) {
      if (channel.readyState !== 'open') return;
      if (typeof channel.bufferedAmount === 'number' && channel.bufferedAmount > MAX_BUFFERED_AMOUNT) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const start = seq * MAX_CHUNK_BYTES;
      const slice = raw.subarray(start, Math.min(raw.byteLength, start + MAX_CHUNK_BYTES));
      sendBytes(packBlobChunk({ hash: actualHash, mime, total: raw.byteLength, seq, count }, slice));
    }
  };

  const onUpdate = (update, origin) => {
    if (origin === 'remote') return;
    sendBytes(frameYjsMessage(MSG_DOC_UPDATE, update));
  };
  const handleOpen = () => {
    onStatus({ state: 'live', text: 'Offline LAN Connected!' });
    sendBytes(frameYjsMessage(MSG_STATE_VECTOR, encodeDocStateVector(doc)));
  };
  channel.onopen = handleOpen;
  channel.onmessage = (ev) => {
    const frame = unframeYjsMessage(ev.data);
    if (!frame) return;
    if (frame.typeByte === MSG_STATE_VECTOR) {
      const diff = encodeDocDiff(doc, frame.payload);
      if (diff && diff.byteLength > 0) sendBytes(frameYjsMessage(MSG_DOC_UPDATE, diff));
    } else if (frame.typeByte === MSG_DOC_UPDATE) {
      applyDocUpdate(doc, frame.payload, 'remote');
      onStatus({ state: 'live', text: 'Offline LAN Synced!' });
    } else if (frame.typeByte === MSG_EPHEMERAL) {
      try {
        const msg = JSON.parse(decoder.decode(frame.payload));
        onEphemeral(msg, 'offline-peer');
      } catch (_) {}
    } else if (frame.typeByte === MSG_BLOB_REQ) {
      (async () => {
        try {
          const req = JSON.parse(decoder.decode(frame.payload));
          const hash = req && typeof req.hash === 'string' ? req.hash : '';
          const found = await getBlob(hash);
          if (found) await sendBlob(found.data, { hash: found.hash, mime: found.mime });
        } catch (_) {}
      })();
    } else if (frame.typeByte === MSG_BLOB_CHUNK) {
      (async () => {
        try {
          const parsed = unpackBlobChunk(frame.payload);
          if (!parsed || !parsed.header || !parsed.header.hash) return;
          const { hash, mime, total, seq, count } = parsed.header;
          if (!count || count < 1 || seq < 0 || seq >= count) return;
          let entry = incomingBlobs.get(hash);
          if (!entry || entry.count !== count) {
            entry = { mime: mime || 'application/octet-stream', total: Number(total) || 0, count, chunks: new Array(count), received: 0 };
            incomingBlobs.set(hash, entry);
          }
          if (!entry.chunks[seq]) {
            entry.chunks[seq] = parsed.chunk;
            entry.received += 1;
          }
          if (entry.received === entry.count) {
            const fullLen = entry.chunks.reduce((acc, c) => acc + c.byteLength, 0);
            const full = new Uint8Array(fullLen);
            let off = 0;
            for (const c of entry.chunks) {
              full.set(c, off);
              off += c.byteLength;
            }
            incomingBlobs.delete(hash);
            const actualHash = await sha256Bytes(full);
            if (actualHash !== String(hash).toLowerCase()) return;
            await putBlob(full, entry.mime);
            onBlob({ hash: actualHash, mime: entry.mime, size: full.byteLength, peerId: 'offline-peer' });
          }
        } catch (_) {}
      })();
    }
  };
  channel.onclose = () => onStatus({ state: 'idle', text: 'Offline channel closed.' });
  channel.onerror = () => onStatus({ state: 'error', text: 'Offline channel error.' });
  doc.on('update', onUpdate);
  if (channel.readyState === 'open') handleOpen();

  const unbind = () => {
    incomingBlobs.clear();
    doc.off('update', onUpdate);
  };
  unbind.sendEphemeral = sendEphemeral;
  unbind.requestBlob = requestBlob;
  unbind.sendBlob = sendBlob;
  return unbind;
}

function wirePeerStateStatus(pc, onStatus = () => {}) {
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    if (st === 'disconnected' || st === 'failed' || st === 'closed') {
      onStatus({ state: st === 'failed' ? 'error' : 'idle', text: 'Offline channel closed.' });
    }
  };
}

export async function createOfflineQrHost(doc, { iceServers = [], onStatus = () => {}, onEphemeral, onBlob } = {}) {
  const pc = new RTCPeerConnection({ iceServers });
  wirePeerStateStatus(pc, onStatus);
  const channel = pc.createDataChannel('hesavi-sync');
  const unbind = bindDataChannelToDoc(channel, doc, onStatus, { onEphemeral, onBlob });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceComplete(pc);
  const offerCode = await compressSdp(pc.localDescription);
  return {
    offerCode,
    sendEphemeral: (payload) => unbind.sendEphemeral(payload),
    requestBlob: (hash) => unbind.requestBlob(hash),
    sendBlob: (bytes, meta) => unbind.sendBlob(bytes, meta),
    acceptAnswer: async (answerCode) => {
      const desc = await decompressSdp(answerCode);
      await pc.setRemoteDescription(desc);
    },
    destroy: () => {
      unbind();
      channel.close();
      pc.close();
    }
  };
}

export async function joinOfflineQrHost(offerCode, doc, { iceServers = [], onStatus = () => {}, onEphemeral, onBlob } = {}) {
  const pc = new RTCPeerConnection({ iceServers });
  wirePeerStateStatus(pc, onStatus);
  let unbind = () => {};
  pc.ondatachannel = (ev) => {
    if (ev.channel && ev.channel.label === 'hesavi-sync') {
      unbind = bindDataChannelToDoc(ev.channel, doc, onStatus, { onEphemeral, onBlob });
    }
  };
  const remoteOffer = await decompressSdp(offerCode);
  await pc.setRemoteDescription(remoteOffer);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceComplete(pc);
  const answerCode = await compressSdp(pc.localDescription);
  return {
    answerCode,
    sendEphemeral: (payload) => { if (unbind.sendEphemeral) unbind.sendEphemeral(payload); },
    requestBlob: (hash) => { if (unbind.requestBlob) unbind.requestBlob(hash); },
    sendBlob: (bytes, meta) => (unbind.sendBlob ? unbind.sendBlob(bytes, meta) : Promise.resolve()),
    destroy: () => {
      unbind();
      pc.close();
    }
  };
}
