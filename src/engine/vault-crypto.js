// Pure E2EE Vault Crypto helpers (AES-GCM 256 + PBKDF2 + Gzip)

export function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function computeVaultIdHash(vaultCode) {
  const norm = String(vaultCode || '').trim().toLowerCase();
  const data = new TextEncoder().encode('hesavi-arcane-vault-id-v1:' + norm);
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function deriveVaultAesKey(vaultCode, saltBytes) {
  const norm = String(vaultCode || '').trim().toLowerCase();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('hesavi-arcane-vault-enc-v1:' + norm),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function compressVaultBytes(rawBytes) {
  if (typeof CompressionStream === 'undefined') {
    return { bytes: rawBytes, compressed: false };
  }
  try {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    writer.write(rawBytes);
    writer.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return { bytes: new Uint8Array(buf), compressed: true };
  } catch (e) {
    return { bytes: rawBytes, compressed: false };
  }
}

export async function decompressVaultBytes(bytes, isCompressed) {
  if (!isCompressed || typeof DecompressionStream === 'undefined') {
    return bytes;
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}

export async function encryptVaultObject(obj, vaultCode) {
  const jsonStr = JSON.stringify(obj);
  const rawBytes = new TextEncoder().encode(jsonStr);
  const { bytes, compressed } = await compressVaultBytes(rawBytes);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveVaultAesKey(vaultCode, salt);
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return {
    cipherText: uint8ToBase64(new Uint8Array(cipherBuf)),
    iv: uint8ToBase64(iv),
    salt: uint8ToBase64(salt),
    compressed
  };
}

export async function decryptVaultRecord(record, vaultCode) {
  if (!record || !record.cipherText || !record.iv || !record.salt) return null;
  const salt = base64ToUint8(record.salt);
  const iv = base64ToUint8(record.iv);
  const cipherBytes = base64ToUint8(record.cipherText);
  const key = await deriveVaultAesKey(vaultCode, salt);
  const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
  const decompressed = await decompressVaultBytes(new Uint8Array(plainBuf), Boolean(record.compressed));
  const jsonStr = new TextDecoder().decode(decompressed);
  return JSON.parse(jsonStr);
}
