// Portable compressed snapshot files (.hesavi-sync / .hesavi-campaign) for Discord/WhatsApp sharing

export const SNAPSHOT_MAGIC = 'HESAVI_SNAPSHOT_V1';

export async function encodeSnapshotBytes(type, data) {
  const envelope = {
    magic: SNAPSHOT_MAGIC,
    type: String(type || 'personal'),
    exportedAt: new Date().toISOString(),
    data
  };
  const raw = new TextEncoder().encode(JSON.stringify(envelope));
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      writer.write(raw);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return new Uint8Array(buf);
    } catch (_) {}
  }
  return raw;
}

export async function decodeSnapshotBytes(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let raw = input;
  // Detect gzip magic header (0x1f 0x8b)
  if (input.byteLength >= 2 && input[0] === 0x1f && input[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot decompress gzip snapshots.');
    }
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    writer.write(input);
    writer.close();
    raw = new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  const parsed = JSON.parse(new TextDecoder().decode(raw));
  if (!parsed || parsed.magic !== SNAPSHOT_MAGIC || !parsed.data || typeof parsed.data !== 'object') {
    throw new Error('Invalid Hesavi snapshot file.');
  }
  return parsed;
}

export async function downloadSnapshotFile(filename, type, data) {
  const bytes = await encodeSnapshotBytes(type, data);
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function readSnapshotFile(file) {
  const buf = await file.arrayBuffer();
  return decodeSnapshotBytes(new Uint8Array(buf));
}
