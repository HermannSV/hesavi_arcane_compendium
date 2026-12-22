import qrcode from 'qrcode-generator';
import { applyDocUpdate, encodeDocDiff, encodeDocStateVector } from './crdt-store.js';
import { frameYjsMessage, MSG_DOC_UPDATE, MSG_STATE_VECTOR, unframeYjsMessage } from './p2p-transport.js';

const SDP_PREFIX = 'H1:';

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

export function bindDataChannelToDoc(channel, doc, onStatus = () => {}) {
  channel.binaryType = 'arraybuffer';
  const sendBytes = (bytes) => {
    if (channel.readyState === 'open') channel.send(bytes);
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
    }
  };
  channel.onclose = () => onStatus({ state: 'idle', text: 'Offline channel closed.' });
  channel.onerror = () => onStatus({ state: 'error', text: 'Offline channel error.' });
  doc.on('update', onUpdate);
  if (channel.readyState === 'open') handleOpen();
  return () => doc.off('update', onUpdate);
}

function wirePeerStateStatus(pc, onStatus = () => {}) {
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    if (st === 'disconnected' || st === 'failed' || st === 'closed') {
      onStatus({ state: st === 'failed' ? 'error' : 'idle', text: 'Offline channel closed.' });
    }
  };
}

export async function createOfflineQrHost(doc, { iceServers = [], onStatus = () => {} } = {}) {
  const pc = new RTCPeerConnection({ iceServers });
  wirePeerStateStatus(pc, onStatus);
  const channel = pc.createDataChannel('hesavi-sync');
  const unbind = bindDataChannelToDoc(channel, doc, onStatus);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceComplete(pc);
  const offerCode = await compressSdp(pc.localDescription);
  return {
    offerCode,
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

export async function joinOfflineQrHost(offerCode, doc, { iceServers = [], onStatus = () => {} } = {}) {
  const pc = new RTCPeerConnection({ iceServers });
  wirePeerStateStatus(pc, onStatus);
  let unbind = () => {};
  pc.ondatachannel = (ev) => {
    if (ev.channel && ev.channel.label === 'hesavi-sync') {
      unbind = bindDataChannelToDoc(ev.channel, doc, onStatus);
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
    destroy: () => {
      unbind();
      pc.close();
    }
  };
}
