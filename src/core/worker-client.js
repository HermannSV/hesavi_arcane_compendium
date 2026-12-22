import { parseStructuredCompendiumFile } from '../engine/edn-parser.js';

let _worker = null;
let _nextId = 1;
const _pending = new Map();

function getCompendiumWorker() {
  if (_worker) return _worker;
  if (typeof Worker === 'undefined') return null;
  try {
    _worker = new Worker(new URL('../workers/compendium.worker.js', import.meta.url), { type: 'module' });
    _worker.addEventListener('message', (event) => {
      const msg = event && event.data;
      if (!msg || !_pending.has(msg.id)) return;
      const { resolve, reject } = _pending.get(msg.id);
      _pending.delete(msg.id);
      if (msg.ok) resolve(msg.packs);
      else reject(new Error(msg.error || 'Worker parse failed'));
    });
    _worker.addEventListener('error', (err) => {
      const error = err instanceof Error ? err : new Error((err && err.message) || 'Worker error');
      for (const { reject } of _pending.values()) reject(error);
      _pending.clear();
      _worker.terminate();
      _worker = null;
    });
    return _worker;
  } catch (_) {
    return null;
  }
}

export async function parseCompendiumInWorker(rawText, fileName) {
  const deps = {
    baseClasses: globalThis.BASE_CLASS_TEMPLATES || {},
    srdSupplements: globalThis.ORCBREW_SRD_SUPPLEMENTS || {},
    supplementalDomainSpells: globalThis.SUPPLEMENTAL_DOMAIN_SPELLS || []
  };
  const worker = getCompendiumWorker();
  if (!worker) {
    return parseStructuredCompendiumFile(rawText, fileName, deps);
  }
  return new Promise((resolve, reject) => {
    const id = _nextId++;
    _pending.set(id, { resolve, reject });
    worker.postMessage({
      id,
      type: 'parsePack',
      rawText,
      fileName,
      baseClasses: deps.baseClasses,
      srdSupplements: deps.srdSupplements,
      supplementalDomainSpells: deps.supplementalDomainSpells
    });
  });
}
