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
