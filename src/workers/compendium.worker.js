import { parseStructuredCompendiumFile } from '../engine/edn-parser.js';

self.addEventListener('message', (event) => {
  const msg = event && event.data;
  if (!msg || msg.type !== 'parsePack') return;
  const { id, rawText, fileName, baseClasses, srdSupplements, supplementalDomainSpells } = msg;
  try {
    const packs = parseStructuredCompendiumFile(rawText, fileName, {
      baseClasses: baseClasses || {},
      srdSupplements: srdSupplements || {},
      supplementalDomainSpells: supplementalDomainSpells || []
    });
    self.postMessage({ id, ok: true, packs });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
});
