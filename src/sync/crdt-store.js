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
 * Populates a Y.Doc with local personal data (characters, homebrew, theme, tombstones, optional books)
 * using updatedAt + tombstone semantics so concurrent edits across devices merge cleanly.
 */
export function seedPersonalSyncDoc(doc, localState = {}, { includeBooks = false } = {}) {
  const tombs = localState.tombstones || { chars: {}, homebrew: {}, books: {} };
  doc.transact(() => {
    const yTombs = doc.getMap('tombstones');
    ['chars', 'homebrew', 'books'].forEach((cat) => {
      const catObj = tombs[cat] || {};
      Object.keys(catObj).forEach((k) => {
        const key = `${cat}:${k}`;
        const ts = Number(catObj[k] || 0);
        if (ts > Number(yTombs.get(key) || 0)) yTombs.set(key, ts);
      });
    });

    const yChars = doc.getMap('characters');
    (localState.characters || []).forEach((ch) => {
      if (!ch || !ch.id) return;
      const delTs = Number(yTombs.get(`chars:${ch.id}`) || 0);
      const chTs = Number(ch.updatedAt || 1);
      if (delTs > chTs) return;
      const existing = yChars.get(ch.id);
      if (!existing || chTs >= Number(existing.updatedAt || 0)) {
        yChars.set(ch.id, JSON.parse(JSON.stringify(ch)));
      }
    });

    const yHb = doc.getMap('homebrew');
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
        if (!existing || rTs >= Number(existing.updatedAt || 0)) {
          yHb.set(mapKey, JSON.parse(JSON.stringify(item)));
        }
      });
    });

    const yRemoved = doc.getMap('removedSourcebooks');
    (localState.removedSourcebooks || []).forEach((name) => {
      if (typeof name === 'string' && name.trim()) yRemoved.set(name.trim().toLowerCase(), name.trim());
    });

    if (localState.theme && typeof localState.theme === 'object') {
      const yTheme = doc.getMap('theme');
      const incomingTs = Number(localState.themeUpdatedAt || 0);
      const curTs = Number(yTheme.get('_updatedAt') || 0);
      if (!yTheme.has('data') || incomingTs >= curTs) {
        yTheme.set('data', JSON.parse(JSON.stringify(localState.theme)));
        yTheme.set('_updatedAt', maxTimestamp(curTs, incomingTs || 1));
      }
    }

    if (includeBooks && Array.isArray(localState.uploadedSourcebooks)) {
      const yBooks = doc.getMap('sourcebooks');
      localState.uploadedSourcebooks.forEach((pack) => {
        if (!pack || !pack.bookName) return;
        const bKey = String(pack.bookName).trim().toLowerCase();
        const delTs = Number(yTombs.get(`books:${bKey}`) || 0);
        const pTs = Date.parse(pack.uploadedAt || '') || 1;
        if (delTs > pTs) return;
        const existing = yBooks.get(bKey);
        const exTs = existing ? (Date.parse(existing.uploadedAt || '') || 0) : 0;
        if (!existing || pTs >= exTs) {
          yBooks.set(bKey, JSON.parse(JSON.stringify(pack)));
        }
      });
    }
  }, 'local-seed');
}

export function extractPersonalSyncState(doc) {
  const tombstones = { chars: {}, homebrew: {}, books: {} };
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
