import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';

/**
 * Opens isolated Yjs documents for a campaign.
 * dmOnlyDoc is NEVER attached to any network transport — DM secrets stay local-only.
 */
export function openCampaignDocs(campaignId, { isDM = false, persist = true } = {}) {
  const cleanId = String(campaignId || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const sharedDoc = new Y.Doc();
  const dmOnlyDoc = isDM ? new Y.Doc() : null;

  const persistences = [];
  const shouldPersist = persist && typeof indexedDB !== 'undefined';
  if (shouldPersist) {
    persistences.push(new IndexeddbPersistence(`hesavi-shared-${cleanId}`, sharedDoc));
    if (dmOnlyDoc) {
      persistences.push(new IndexeddbPersistence(`hesavi-dm-${cleanId}`, dmOnlyDoc));
    }
  }

  const ready = Promise.all(persistences.map((p) => p.whenSynced)).then(() => undefined);
  const destroy = async () => {
    await Promise.allSettled(persistences.map((p) => p.destroy()));
    sharedDoc.destroy();
    if (dmOnlyDoc) dmOnlyDoc.destroy();
  };

  return { campaignId: cleanId, sharedDoc, dmOnlyDoc, ready, destroy };
}

export function encodeDocState(doc) {
  return Y.encodeStateAsUpdate(doc);
}

export function encodeDocStateVector(doc) {
  return Y.encodeStateVector(doc);
}

export function encodeDocDiff(doc, remoteStateVector) {
  return Y.encodeStateAsUpdate(doc, remoteStateVector);
}

export function applyDocUpdate(doc, updateBytes, origin = 'remote') {
  const bytes = updateBytes instanceof Uint8Array ? updateBytes : new Uint8Array(updateBytes);
  Y.applyUpdate(doc, bytes, origin);
}

function maxTimestamp(a, b) {
  return Math.max(Number(a) || 0, Number(b) || 0);
}

/**
 * Opens a persistent personal Y.Doc backed by IndexedDB so P2P room state survives reloads.
 */
export function openPersonalSyncDoc(roomCode, { persist = true } = {}) {
  const cleanId = String(roomCode || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const doc = new Y.Doc();
  let persistence = null;
  if (persist && typeof indexedDB !== 'undefined') {
    persistence = new IndexeddbPersistence(`hesavi-personal-${cleanId}`, doc);
  }
  const ready = persistence ? persistence.whenSynced.then(() => undefined) : Promise.resolve();
  const destroy = async () => {
    if (persistence) await persistence.destroy().catch(() => {});
    doc.destroy();
  };
  return { roomId: cleanId, doc, ready, destroy };
}

function sameJson(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (_) {
    return false;
  }
}

export function hasNewYjsOps(existingUpdate, incomingUpdate) {
  if (!incomingUpdate || incomingUpdate.byteLength <= 2) return false;
  if (!existingUpdate || existingUpdate.byteLength <= 2) return true;
  const diff = Y.diffUpdate(incomingUpdate, Y.encodeStateVectorFromUpdate(existingUpdate));
  return diff.byteLength > 2 || (diff.byteLength === 2 && (diff[0] !== 0 || diff[1] !== 0));
}

export function mergeCampaignDocIntoPersonalDoc(personalDoc, roomCode, updateBytes) {
  if (!personalDoc || !roomCode || !updateBytes) return false;
  const cleanRoom = String(roomCode).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  if (!cleanRoom) return false;
  const bytes = updateBytes instanceof Uint8Array
    ? updateBytes
    : new Uint8Array(updateBytes.buffer || updateBytes, updateBytes.byteOffset || 0, updateBytes.byteLength);
  const yDocs = personalDoc.getMap('campaignDocs');
  const rawExisting = yDocs.get(cleanRoom);
  const existing = rawExisting instanceof Uint8Array
    ? rawExisting
    : (ArrayBuffer.isView(rawExisting) ? new Uint8Array(rawExisting.buffer, rawExisting.byteOffset, rawExisting.byteLength) : null);
  if (!hasNewYjsOps(existing, bytes)) return false;
  const merged = existing && existing.byteLength > 2 ? Y.mergeUpdates([existing, bytes]) : bytes;
  personalDoc.transact(() => {
    yDocs.set(cleanRoom, merged);
  }, 'local-seed');
  return true;
}

/**
 * Populates a Y.Doc with local personal data (characters, campaigns, homebrew, theme, tombstones, optional books)
 * using updatedAt + tombstone semantics so concurrent edits across devices merge cleanly
 * without emitting redundant CRDT updates for unchanged entries.
 */
export function seedPersonalSyncDoc(doc, localState = {}, { includeBooks = false } = {}) {
  const tombs = localState.tombstones || { chars: {}, homebrew: {}, books: {}, campaigns: {} };
  doc.transact(() => {
    const yTombs = doc.getMap('tombstones');
    ['chars', 'homebrew', 'books', 'campaigns'].forEach((cat) => {
      const catObj = tombs[cat] || {};
      Object.keys(catObj).forEach((k) => {
        const key = `${cat}:${k}`;
        const ts = Number(catObj[k] || 0);
        if (ts > Number(yTombs.get(key) || 0)) yTombs.set(key, ts);
      });
    });

    const yChars = doc.getMap('characters');
    yChars.forEach((existing, id) => {
      const delTs = Number(yTombs.get(`chars:${id}`) || 0);
      if (existing && delTs > Number(existing.updatedAt || 0)) yChars.delete(id);
    });
    (localState.characters || []).forEach((ch) => {
      if (!ch || !ch.id) return;
      const delTs = Number(yTombs.get(`chars:${ch.id}`) || 0);
      const chTs = Number(ch.updatedAt || 1);
      if (delTs > chTs) return;
      const existing = yChars.get(ch.id);
      const exTs = existing ? Number(existing.updatedAt || 0) : 0;
      if (!existing || chTs > exTs || (chTs === exTs && !sameJson(existing, ch))) {
        yChars.set(ch.id, JSON.parse(JSON.stringify(ch)));
      }
    });

    const yCampaigns = doc.getMap('campaigns');
    yCampaigns.forEach((existing, id) => {
      const delTs = Number(yTombs.get(`campaigns:${id}`) || 0);
      const exTs = existing ? Number(existing.updatedAt || existing.lastOpenedAt || existing.createdAt || 0) : 0;
      if (existing && delTs > exTs) yCampaigns.delete(id);
    });
    (localState.campaigns || []).forEach((camp) => {
      if (!camp || !camp.id || !camp.roomCode) return;
      const delTs = Number(yTombs.get(`campaigns:${camp.id}`) || 0);
      const cTs = Number(camp.updatedAt || camp.lastOpenedAt || camp.createdAt || 1);
      if (delTs > cTs) return;
      const existing = yCampaigns.get(camp.id);
      const exTs = existing ? Number(existing.updatedAt || existing.lastOpenedAt || existing.createdAt || 0) : 0;
      if (!existing || cTs > exTs || (cTs === exTs && !sameJson(existing, camp))) {
        yCampaigns.set(camp.id, JSON.parse(JSON.stringify(camp)));
      }
    });

    const yHb = doc.getMap('homebrew');
    yHb.forEach((existing, mapKey) => {
      const idx = String(mapKey).indexOf(':');
      const rawKey = idx >= 0 ? String(mapKey).slice(idx + 1) : String(mapKey);
      const delTs = Number(yTombs.get(`homebrew:${rawKey}`) || 0);
      if (existing && delTs > Number(existing.updatedAt || 0)) yHb.delete(mapKey);
    });
    const hb = localState.homebrew || {};
    ['spells', 'items', 'feats', 'monsters'].forEach((cat) => {
      (hb[cat] || []).forEach((item) => {
        const rawKey = String((item && (item.key || item.name)) || '').toLowerCase();
        if (!rawKey) return;
        const delTs = Number(yTombs.get(`homebrew:${rawKey}`) || 0);
        const rTs = Number(item.updatedAt || 1);
        if (delTs > rTs) return;
        const mapKey = `${cat}:${rawKey}`;
        const existing = yHb.get(mapKey);
        const exTs = existing ? Number(existing.updatedAt || 0) : 0;
        if (!existing || rTs > exTs || (rTs === exTs && !sameJson(existing, item))) {
          yHb.set(mapKey, JSON.parse(JSON.stringify(item)));
        }
      });
    });

    const yRemoved = doc.getMap('removedSourcebooks');
    const desiredRemoved = new Map();
    (localState.removedSourcebooks || []).forEach((name) => {
      if (typeof name === 'string' && name.trim()) {
        desiredRemoved.set(name.trim().toLowerCase(), name.trim());
      }
    });
    yRemoved.forEach((_val, k) => {
      if (!desiredRemoved.has(k)) yRemoved.delete(k);
    });
    desiredRemoved.forEach((val, k) => {
      if (yRemoved.get(k) !== val) yRemoved.set(k, val);
    });

    if (localState.theme && typeof localState.theme === 'object') {
      const yTheme = doc.getMap('theme');
      const incomingTs = Number(localState.themeUpdatedAt || 0);
      const curTs = Number(yTheme.get('_updatedAt') || 0);
      const existingTheme = yTheme.get('data');
      if (!yTheme.has('data') || incomingTs > curTs || (incomingTs >= curTs && !sameJson(existingTheme, localState.theme))) {
        yTheme.set('data', JSON.parse(JSON.stringify(localState.theme)));
        yTheme.set('_updatedAt', maxTimestamp(curTs, incomingTs || 1));
      }
    }

    if (includeBooks && Array.isArray(localState.uploadedSourcebooks)) {
      const yBooks = doc.getMap('sourcebooks');
      yBooks.forEach((existing, bKey) => {
        const delTs = Number(yTombs.get(`books:${bKey}`) || 0);
        const exTs = existing ? (Date.parse(existing.uploadedAt || '') || 1) : 0;
        if (delTs > exTs) yBooks.delete(bKey);
      });
      localState.uploadedSourcebooks.forEach((pack) => {
        if (!pack || !pack.bookName) return;
        const bKey = String(pack.bookName).trim().toLowerCase();
        const delTs = Number(yTombs.get(`books:${bKey}`) || 0);
        const pTs = Date.parse(pack.uploadedAt || '') || 1;
        if (delTs > pTs) return;
        const existing = yBooks.get(bKey);
        const exTs = existing ? (Date.parse(existing.uploadedAt || '') || 0) : 0;
        if (!existing || pTs > exTs || (pTs === exTs && !sameJson(existing, pack))) {
          yBooks.set(bKey, JSON.parse(JSON.stringify(pack)));
        }
      });
    }
  }, 'local-seed');
}

export function extractPersonalSyncState(doc) {
  const tombstones = { chars: {}, homebrew: {}, books: {}, campaigns: {} };
  const yTombs = doc.getMap('tombstones');
  yTombs.forEach((ts, compositeKey) => {
    const idx = String(compositeKey).indexOf(':');
    if (idx === -1) return;
    const cat = compositeKey.slice(0, idx);
    const k = compositeKey.slice(idx + 1);
    if (tombstones[cat]) tombstones[cat][k] = Number(ts) || 0;
  });

  const characters = [];
  doc.getMap('characters').forEach((ch) => {
    if (!ch || !ch.id) return;
    const delTs = Number(tombstones.chars[ch.id] || 0);
    if (delTs > Number(ch.updatedAt || 0)) return;
    characters.push(ch);
  });

  const campaigns = [];
  doc.getMap('campaigns').forEach((camp) => {
    if (!camp || !camp.id || !camp.roomCode) return;
    const delTs = Number(tombstones.campaigns[camp.id] || 0);
    const cTs = Number(camp.updatedAt || camp.lastOpenedAt || camp.createdAt || 0);
    if (delTs > cTs) return;
    campaigns.push(camp);
  });

  const homebrew = { spells: [], items: [], feats: [], monsters: [] };
  doc.getMap('homebrew').forEach((item, compositeKey) => {
    const idx = String(compositeKey).indexOf(':');
    if (idx === -1) return;
    const cat = compositeKey.slice(0, idx);
    const k = compositeKey.slice(idx + 1);
    if (!homebrew[cat] || !item) return;
    const delTs = Number(tombstones.homebrew[k] || 0);
    if (delTs > Number(item.updatedAt || 0)) return;
    homebrew[cat].push(item);
  });

  const removedSourcebooks = [];
  doc.getMap('removedSourcebooks').forEach((val) => {
    if (typeof val === 'string' && val.trim()) removedSourcebooks.push(val);
  });

  const yBooks = doc.getMap('sourcebooks');
  const uploadedSourcebooks = yBooks.size > 0 ? [] : null;
  if (uploadedSourcebooks) {
    yBooks.forEach((pack, bKey) => {
      const delTs = Number(tombstones.books[bKey] || 0);
      const pTs = Date.parse((pack && pack.uploadedAt) || '') || 1;
      if (delTs > pTs) return;
      uploadedSourcebooks.push(pack);
    });
  }

  const yTheme = doc.getMap('theme');
  const theme = yTheme.has('data') ? yTheme.get('data') : null;

  return {
    characters,
    campaigns,
    homebrew,
    removedSourcebooks,
    uploadedSourcebooks,
    theme,
    tombstones
  };
}

export function createPersonalSyncDoc(localState = {}, opts = {}) {
  const doc = new Y.Doc();
  seedPersonalSyncDoc(doc, localState, opts);
  return doc;
}
