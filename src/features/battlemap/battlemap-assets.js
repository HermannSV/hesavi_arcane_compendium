import { listBlobMeta, putBlob } from '../../sync/blob-cache.js';

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function decodeImageSource(file) {
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file);
    return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close && bmp.close() };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image file.'));
      el.src = url;
    });
    return { source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, cleanup: () => URL.revokeObjectURL(url) };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export const MAX_ANIMATED_MAP_BYTES = 10 * 1024 * 1024;
export const WARN_ANIMATED_MAP_BYTES = 5 * 1024 * 1024;

const EXT_MIME_MAP = {
  gif: 'image/gif',
  webp: 'image/webp',
  webm: 'video/webm',
  mp4: 'video/mp4'
};

export function isVideoMapMime(mime) {
  return /^video\/(webm|mp4)$/i.test(String(mime || '').trim());
}

export function isAnimatedWebpBytes(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  if (b.byteLength < 21) return false;
  const tag = (off) => String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return false;
  let off = 12;
  while (off + 8 <= b.byteLength) {
    const fourcc = tag(off);
    const chunkSize = b[off + 4] | (b[off + 5] << 8) | (b[off + 6] << 16) | (b[off + 7] << 24);
    if (chunkSize < 0) break;
    if (fourcc === 'ANIM') return true;
    if (fourcc === 'VP8X' && off + 9 <= b.byteLength && (b[off + 8] & 0x02) !== 0) return true;
    const next = off + 8 + chunkSize + (chunkSize & 1);
    if (next <= off) break;
    off = next;
  }
  return false;
}

function inferMediaMime(file) {
  const direct = String((file && file.type) || '').trim().toLowerCase();
  if (direct) return direct;
  const extMatch = String((file && file.name) || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return (extMatch && EXT_MIME_MAP[extMatch[1]]) || '';
}

function assertAnimatedSize(size) {
  if (size > MAX_ANIMATED_MAP_BYTES) {
    throw new Error(`Animated maps must be ${formatBytes(MAX_ANIMATED_MAP_BYTES)} or smaller (got ${formatBytes(size)}).`);
  }
}

async function decodeVideoDimensions(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out reading video metadata.')), 8000);
      video.onloadedmetadata = () => {
        clearTimeout(timer);
        if (!video.videoWidth || !video.videoHeight) reject(new Error('Video has invalid dimensions.'));
        else resolve({ width: video.videoWidth, height: video.videoHeight });
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Could not decode video file (use WebM or H.264 MP4).'));
      };
      video.src = url;
    });
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

export async function storeBattlemapMedia(file, opts = {}) {
  if (!file) throw new Error('No map file selected.');
  const mime = inferMediaMime(file);

  if (isVideoMapMime(mime)) {
    assertAnimatedSize(Number(file.size) || 0);
    const { width, height } = await decodeVideoDimensions(file);
    const bytes = new Uint8Array(await file.arrayBuffer());
    assertAnimatedSize(bytes.byteLength);
    const hash = await putBlob(bytes, mime);
    return {
      hash,
      mime,
      size: bytes.byteLength,
      width,
      height,
      bytes,
      animated: true,
      warning: bytes.byteLength > WARN_ANIMATED_MAP_BYTES
    };
  }

  if (mime === 'image/gif') {
    assertAnimatedSize(Number(file.size) || 0);
    const bytes = new Uint8Array(await file.arrayBuffer());
    assertAnimatedSize(bytes.byteLength);
    const decoded = await decodeImageSource(file);
    try {
      const hash = await putBlob(bytes, 'image/gif');
      return {
        hash,
        mime: 'image/gif',
        size: bytes.byteLength,
        width: decoded.width,
        height: decoded.height,
        bytes,
        animated: true,
        warning: bytes.byteLength > WARN_ANIMATED_MAP_BYTES
      };
    } finally {
      decoded.cleanup();
    }
  }

  if (mime === 'image/webp') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isAnimatedWebpBytes(bytes)) {
      assertAnimatedSize(bytes.byteLength);
      const decoded = await decodeImageSource(file);
      try {
        const hash = await putBlob(bytes, 'image/webp');
        return {
          hash,
          mime: 'image/webp',
          size: bytes.byteLength,
          width: decoded.width,
          height: decoded.height,
          bytes,
          animated: true,
          warning: bytes.byteLength > WARN_ANIMATED_MAP_BYTES
        };
      } finally {
        decoded.cleanup();
      }
    }
  }

  const res = await compressBattlemapImage(file, opts);
  return Object.assign({}, res, { animated: false, warning: false });
}

export async function compressBattlemapImage(file, { maxDim = 2048, quality = 0.82 } = {}) {
  if (!file) throw new Error('No image file selected.');
  const decoded = await decodeImageSource(file);
  try {
    const scale = Math.min(1, maxDim / Math.max(1, decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(decoded.source, 0, 0, width, height);

    const encode = (mime) => new Promise((resolve) => canvas.toBlob(resolve, mime, quality));
    let blob = await encode('image/webp');
    let mime = 'image/webp';
    if (!blob || (blob.type && blob.type !== 'image/webp')) {
      blob = await encode('image/jpeg');
      mime = 'image/jpeg';
    }
    if (!blob) throw new Error('Image compression failed.');

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const hash = await putBlob(bytes, mime);
    return { hash, mime, size: bytes.byteLength, width, height, bytes };
  } finally {
    decoded.cleanup();
  }
}

export async function getBattlemapStorageSummary(maps = []) {
  const { items, totalBytes } = await listBlobMeta();
  const mapHashes = new Set((maps || []).map((m) => m && m.blobHash).filter(Boolean));
  const campaignMapBytes = items.reduce((sum, it) => sum + (mapHashes.has(it.hash) ? it.size : 0), 0);

  let usageBytes = totalBytes;
  let quotaBytes = 0;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      if (est && typeof est.usage === 'number') usageBytes = est.usage;
      if (est && typeof est.quota === 'number') quotaBytes = est.quota;
    }
  } catch (_) {}

  const percent = quotaBytes > 0 ? Math.min(100, Math.round((usageBytes / quotaBytes) * 1000) / 10) : 0;
  return {
    vttBytes: totalBytes,
    vttCount: items.length,
    vttItems: items,
    campaignMapBytes,
    usageBytes,
    quotaBytes,
    usageMB: (usageBytes / (1024 * 1024)).toFixed(2),
    quotaMB: quotaBytes > 0 ? (quotaBytes / (1024 * 1024)).toFixed(0) : '',
    percent,
    nearQuota: quotaBytes > 0 && percent >= 80
  };
}
