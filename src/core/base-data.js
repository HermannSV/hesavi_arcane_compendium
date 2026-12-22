const CACHE_KEY = 'hesavi_base_srd_cache_v1';

/**
 * Loads the externalized static SRD / template JSON packs once, caches them
 * in IndexedDB (when provided), and populates globalThis bindings so the
 * legacy engine and Web Worker share identical data without bloating JS boot.
 */
export async function loadBaseSrdData({ baseUrl = './data/', idb = null, fetchImpl = globalThis.fetch } = {}) {
  if (
    globalThis.BASE_CLASS_TEMPLATES &&
    Object.keys(globalThis.BASE_CLASS_TEMPLATES).length > 0 &&
    globalThis.BASE_RACE_TEMPLATES &&
    globalThis.ORCBREW_SRD_SUPPLEMENTS &&
    Object.keys(globalThis.ORCBREW_SRD_SUPPLEMENTS).length > 0
  ) {
    return {
      baseClasses: globalThis.BASE_CLASS_TEMPLATES,
      baseRaces: globalThis.BASE_RACE_TEMPLATES,
      srdSupplements: globalThis.ORCBREW_SRD_SUPPLEMENTS
    };
  }

  let data = null;
  if (idb && typeof idb.get === 'function') {
    try {
      const cached = await idb.get(CACHE_KEY);
      if (cached && cached.v === 1 && cached.baseClasses && cached.baseRaces && cached.srdSupplements) {
        data = cached;
      }
    } catch (_) {}
  }

  if (!data) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('Fetch unavailable and base SRD data not preloaded.');
    }
    const prefix = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    const [classesResp, racesResp, suppResp] = await Promise.all([
      fetchImpl(`${prefix}base-classes.json`),
      fetchImpl(`${prefix}base-races.json`),
      fetchImpl(`${prefix}srd-supplements.json`)
    ]);
    if (!classesResp.ok || !racesResp.ok || !suppResp.ok) {
      throw new Error('Failed to load base compendium data JSON files.');
    }
    const [baseClasses, baseRaces, srdSupplements] = await Promise.all([
      classesResp.json(),
      racesResp.json(),
      suppResp.json()
    ]);
    data = { v: 1, baseClasses, baseRaces, srdSupplements };
    if (idb && typeof idb.set === 'function') {
      try {
        await idb.set(CACHE_KEY, data);
      } catch (_) {}
    }
  }

  globalThis.BASE_CLASS_TEMPLATES = data.baseClasses;
  globalThis.BASE_RACE_TEMPLATES = data.baseRaces;
  globalThis.ORCBREW_SRD_SUPPLEMENTS = data.srdSupplements;
  return {
    baseClasses: data.baseClasses,
    baseRaces: data.baseRaces,
    srdSupplements: data.srdSupplements
  };
}
