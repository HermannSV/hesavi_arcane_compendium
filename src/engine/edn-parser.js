// Pure EDN (.orcbrew) & Structured Compendium Pack Parser (Worker-safe)

export function safeJsonParse(rawStr, fallback = null) {
  if (typeof rawStr !== 'string' || !rawStr.trim()) return fallback;
  try {
    return JSON.parse(rawStr);
  } catch (err) {
    console.warn('[Security/Validation] Malformed JSON rejected:', err);
    return fallback;
  }
}

export function isPlainObject(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj));
}

export function validateCompendiumPackDataSchema(data) {
  const clean = {
    classes: [], subclasses: [], races: [], subraces: [],
    backgrounds: [], feats: [], spells: [], items: [], options: [], monsters: []
  };
  if (!isPlainObject(data)) return { valid: false, data: clean };
  let hasValidArray = false;
  Object.keys(clean).forEach(k => {
    if (Array.isArray(data[k])) {
      hasValidArray = true;
      clean[k] = data[k].filter(item => isPlainObject(item) && typeof item.name === 'string' && item.name.trim().length > 0);
    }
  });
  return { valid: hasValidArray, data: clean };
}

export function validateSourcebookPackSchema(pack) {
  if (!isPlainObject(pack) || typeof pack.bookName !== 'string' || !pack.bookName.trim()) return null;
  const validatedData = validateCompendiumPackDataSchema(pack.data);
  if (!validatedData.valid) return null;
  return {
    bookName: normalizeSourcebookName(pack.bookName),
    fileType: typeof pack.fileType === 'string' ? pack.fileType : 'pack',
    fileName: typeof pack.fileName === 'string' ? pack.fileName : '',
    uploadedAt: typeof pack.uploadedAt === 'string' ? pack.uploadedAt : new Date().toISOString(),
    data: validatedData.data
  };
}

export function normalizeSourcebookName(s) {
  let clean = String(s || 'Core Rules').replace(/\s*\(SRD\)/i, '').trim();
  if (/^player'?s?\s+handbook(?:\s*\/\s*d&d\s*5e\s*items|\s*5e)?$/i.test(clean)) return "Player's Handbook";
  if (/^dungeon\s+master'?s?\s+guide$/i.test(clean) || clean === "D&D 5e Items (DMG)") return "Dungeon Master's Guide";
  if (/^monster\s+manual$/i.test(clean)) return "Monster Manual";
  if (/^tasha'?s?\s+cauldron\s+of\s+everything$/i.test(clean)) return "Tasha's Cauldron of Everything";
  if (/^xanathar'?s?\s+guide\s+to\s+everything$/i.test(clean)) return "Xanathar's Guide to Everything";
  if (clean.startsWith("Sword Coast Adventurer")) return "Sword Coast Adventurer's Guide";
  if (clean === "Eberron / Tasha's Cauldron of Everything") return "Eberron - Rising from the Last War";
  return clean || 'Core Rules';
}

export const EDN_ABILITY_MAP = {
  'str': 'STR', 'dex': 'DEX', 'con': 'CON',
  'int': 'INT', 'wis': 'WIS', 'cha': 'CHA',
  ':orcpub.dnd.e5.character/str': 'STR',
  ':orcpub.dnd.e5.character/dex': 'DEX',
  ':orcpub.dnd.e5.character/con': 'CON',
  ':orcpub.dnd.e5.character/int': 'INT',
  ':orcpub.dnd.e5.character/wis': 'WIS',
  ':orcpub.dnd.e5.character/cha': 'CHA'
};

export const EDN_SKILL_NAMES = {
  'acrobatics': 'Acrobatics',
  'animal-handling': 'Animal Handling',
  'arcana': 'Arcana',
  'athletics': 'Athletics',
  'deception': 'Deception',
  'history': 'History',
  'insight': 'Insight',
  'intimidation': 'Intimidation',
  'investigation': 'Investigation',
  'medicine': 'Medicine',
  'nature': 'Nature',
  'perception': 'Perception',
  'performance': 'Performance',
  'persuasion': 'Persuasion',
  'religion': 'Religion',
  'sleight-of-hand': 'Sleight of Hand',
  'stealth': 'Stealth',
  'survival': 'Survival'
};

export function cleanEdnKey(k) {
  if (!k) return '';
  let s = String(k).trim();
  if (s.startsWith(':')) s = s.slice(1);
  if (s.includes('/')) s = s.split('/').pop();
  return s.replace(/^-+|-+$/g, '');
}

export function titleFromEdnKey(k) {
  const s = cleanEdnKey(k).replace(/-/g, ' ');
  const minor = new Set(['of', 'the', 'and', 'in', 'to', 'a', 'for', 'with', 'on']);
  return s.split(/\s+/).filter(Boolean).map((w, idx) => {
    if (idx > 0 && minor.has(w.toLowerCase())) return w.toLowerCase();
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ');
}

export function makeCompendiumSlug(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || ('entry-' + Date.now());
}

export function parseEdnStructure(text) {
  const cleanText = String(text || '').replace(/^\uFEFF/, '');
  const tokenRe = /\s*(?:("(?:\\.|[^"\\])*")|(;[^\n]*)|(\#\{|\{|\}|\[|\]|\(|\))|([^\s,\{\}\[\]\(\)\"#;]+))/g;
  const tokens = [];
  let m;
  while ((m = tokenRe.exec(cleanText)) !== null) {
    if (m[2]) continue;
    tokens.push(m[1] || m[3] || m[4]);
  }
  let idx = 0;
  function parse() {
    if (idx >= tokens.length) return null;
    const t = tokens[idx++];
    if (t === '{') {
      const obj = {};
      while (idx < tokens.length && tokens[idx] !== '}') {
        const k = parse();
        const v = (idx < tokens.length && tokens[idx] !== '}') ? parse() : null;
        if (k !== null && k !== undefined) obj[String(k)] = v;
      }
      if (idx < tokens.length) idx++;
      return obj;
    } else if (t === '#{' || t === '[' || t === '(') {
      const close = t === '#{' ? '}' : (t === '[' ? ']' : ')');
      const arr = [];
      while (idx < tokens.length && tokens[idx] !== close) {
        arr.push(parse());
      }
      if (idx < tokens.length) idx++;
      return arr;
    } else if (t.startsWith('"')) {
      try {
        return JSON.parse(t);
      } catch (e) {
        return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n');
      }
    } else if (/^-?\d+$/.test(t)) {
      return parseInt(t, 10);
    } else if (/^-?\d+\.\d+$/.test(t)) {
      return parseFloat(t);
    } else if (t === 'true') {
      return true;
    } else if (t === 'false') {
      return false;
    } else if (t === 'nil') {
      return null;
    }
    return t;
  }
  return parse();
}

export function inferSpellSaveOrAttackFromDesc(desc) {
  if (!desc) return 'Utility';
  const d = String(desc).toLowerCase();
  const saveMatch = d.match(/(strength|dexterity|constitution|intelligence|wisdom|charisma)\s+saving\s+throw/);
  if (saveMatch) {
    const map = { strength: 'STR', dexterity: 'DEX', constitution: 'CON', intelligence: 'INT', wisdom: 'WIS', charisma: 'CHA' };
    return `${map[saveMatch[1]]} Save`;
  }
  if (d.includes('ranged spell attack') || d.includes('melee spell attack') || d.includes('spell attack')) {
    return 'Spell Attack';
  }
  if (d.includes('regains') && d.includes('hit points')) {
    return 'Healing';
  }
  return 'Utility';
}

export function inferSpellEffectSummaryFromDesc(desc, level) {
  if (!desc) return level === 0 ? 'Utility' : 'Effect';
  const d = String(desc).toLowerCase();
  const dmgMatch = d.match(/(\d+d\d+(?:\s*[+\-]\s*\d+)?)\s+(acid|bludgeoning|cold|fire|force|lightning|necrotic|piercing|poison|psychic|radiant|slashing|thunder)/);
  if (dmgMatch) {
    const dtype = dmgMatch[2].charAt(0).toUpperCase() + dmgMatch[2].slice(1);
    return `${dmgMatch[1].replace(/\s+/g, '')} ${dtype}`;
  }
  const healMatch = d.match(/regains?\s+(?:hit points equal to\s+)?(\d+d\d+(?:\s*\+\s*\d+)?)/);
  if (healMatch) {
    return `${healMatch[1].replace(/\s+/g, '')} Heal`;
  }
  if (d.includes('charmed')) return 'Charmed';
  if (d.includes('frightened')) return 'Frightened';
  if (d.includes('paralyzed')) return 'Paralyzed';
  if (d.includes('restrained')) return 'Restrained';
  if (d.includes('invisible')) return 'Invisible';
  if (d.includes('teleport')) return 'Teleport';
  return 'Utility / Effect';
}

export function createEmptyNormalizedPackData() {
  return {
    classes: [],
    subclasses: [],
    races: [],
    subraces: [],
    backgrounds: [],
    feats: [],
    spells: [],
    items: [],
    options: [],
    monsters: []
  };
}

export function countNormalizedPackEntries(data) {
  if (!data) return 0;
  let total = 0;
  ['classes', 'subclasses', 'races', 'subraces', 'backgrounds', 'feats', 'spells', 'items', 'options', 'monsters'].forEach(k => {
    if (Array.isArray(data[k])) total += data[k].length;
    if (k === 'classes' && Array.isArray(data.classes)) {
      data.classes.forEach(c => { if (Array.isArray(c.subclasses)) total += c.subclasses.length; });
    }
    if (k === 'races' && Array.isArray(data.races)) {
      data.races.forEach(r => { if (Array.isArray(r.subraces)) total += r.subraces.length; });
    }
  });
  return total;
}

export function extractEdnProfList(raw, kind) {
  const entries = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' ? Object.entries(raw).filter(([, v]) => Boolean(v)).map(([k]) => k) : []);
  const armorLabels = { light: 'Light Armor', medium: 'Medium Armor', heavy: 'Heavy Armor', shields: 'Shields', shield: 'Shields' };
  const weaponLabels = { simple: 'Simple Weapons', martial: 'Martial Weapons', firearms: 'Firearms (Optional)' };
  const out = [];
  entries.forEach(item => {
    const k = cleanEdnKey(item);
    if (!k) return;
    let label = null;
    if (kind === 'armor' && armorLabels[k]) label = armorLabels[k];
    else if (kind === 'weapon' && weaponLabels[k]) label = weaponLabels[k];
    else label = String(item).startsWith(':') ? titleFromEdnKey(k) : String(item).trim();
    if (label && !out.includes(label)) out.push(label);
  });
  return out;
}

export function convertEdnBookCategoriesToPacks(bookTitle, catsObj, fileName, deps = {}) {
  const BASE_CLASS_TEMPLATES = deps.baseClasses || globalThis.BASE_CLASS_TEMPLATES || {};
  const ORCBREW_SRD_SUPPLEMENTS = deps.srdSupplements || globalThis.ORCBREW_SRD_SUPPLEMENTS || {};
  const SUPPLEMENTAL_DOMAIN_SPELLS = deps.supplementalDomainSpells || globalThis.SUPPLEMENTAL_DOMAIN_SPELLS || [];
  const packsByBook = {};
  const ensureBookPack = (bName) => {
    const cleanB = normalizeSourcebookName(bName || bookTitle || 'Imported Sourcebook');
    if (!packsByBook[cleanB]) {
      packsByBook[cleanB] = {
        bookName: cleanB,
        fileType: 'pack',
        fileName: fileName || '',
        uploadedAt: new Date().toISOString(),
        data: createEmptyNormalizedPackData()
      };
    }
    return packsByBook[cleanB].data;
  };

  if (!catsObj || typeof catsObj !== 'object') return [];

  // 1. Classes
  const ednClasses = catsObj[':orcpub.dnd.e5/classes'] || catsObj['classes'];
  if (ednClasses && typeof ednClasses === 'object' && !Array.isArray(ednClasses)) {
    Object.entries(ednClasses).forEach(([ckRaw, cv]) => {
      if (!cv || typeof cv !== 'object') return;
      const ck = cleanEdnKey(cv[':key'] || ckRaw);
      if (ck === 'sorcerer-divine-soul') return;
      const src = normalizeSourcebookName(cv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const traits = [];
      (cv[':traits'] || []).forEach(t => {
        if (t && typeof t === 'object' && (t[':name'] || t[':description'])) {
          traits.push({
            level: parseInt(t[':level'] || 1, 10) || 1,
            name: String(t[':name'] || 'Class Feature'),
            description: String(t[':description'] || '')
          });
        }
      });
      traits.sort((a, b) => a.level - b.level);
      const baseTmpl = (typeof BASE_CLASS_TEMPLATES !== 'undefined' && BASE_CLASS_TEMPLATES[ck]) ? BASE_CLASS_TEMPLATES[ck] : null;
      const hitDie = parseInt(cv[':hit-die'] || (baseTmpl ? baseTmpl.hitDie : 8), 10) || 8;
      let spellcasting = baseTmpl ? baseTmpl.spellcasting : null;
      if (!spellcasting && cv[':spellcasting'] && typeof cv[':spellcasting'] === 'object') {
        const scAb = EDN_ABILITY_MAP[cv[':spellcasting'][':ability']] || 'INT';
        const factor = parseInt(cv[':spellcasting'][':level-factor'] || 1, 10) || 1;
        spellcasting = {
          ability: scAb,
          progression: factor === 1 ? 'full' : (factor === 2 ? 'half' : 'third'),
          cantripsBase: 2,
          ritual: true,
          prepared: true
        };
      }
      const parsedArmor = extractEdnProfList(cv[':armor-proficiencies'] || cv[':armor-profs'], 'armor');
      const parsedWeapons = extractEdnProfList(cv[':weapon-proficiencies'] || cv[':weapon-profs'], 'weapon');
      const parsedTools = extractEdnProfList(cv[':tool-proficiencies'] || cv[':tool-profs'], 'tool');
      const rawSaves = cv[':saving-throws'] || cv[':saves'];
      const parsedSaves = Array.isArray(rawSaves)
        ? rawSaves.map(s => EDN_ABILITY_MAP[s] || EDN_ABILITY_MAP[cleanEdnKey(s)]).filter(Boolean)
        : [];
      target.classes.push({
        key: ck,
        name: String(cv[':name'] || (baseTmpl ? baseTmpl.name : titleFromEdnKey(ck))).trim(),
        source: src,
        hitDie,
        primaryAbility: baseTmpl ? baseTmpl.primaryAbility : (parsedSaves[0] || 'STR'),
        saves: parsedSaves.length > 0 ? parsedSaves : (baseTmpl ? baseTmpl.saves : ['CON', 'INT']),
        armorProfs: parsedArmor.length > 0 ? parsedArmor : (baseTmpl ? baseTmpl.armorProfs : []),
        weaponProfs: parsedWeapons.length > 0 ? parsedWeapons : (baseTmpl ? baseTmpl.weaponProfs : ['Simple Weapons']),
        toolProfs: parsedTools.length > 0 ? parsedTools : (baseTmpl ? baseTmpl.toolProfs : []),
        skillChoices: baseTmpl ? baseTmpl.skillChoices : { choose: 2, options: ['Arcana', 'History', 'Investigation', 'Perception'] },
        subclassLevel: parseInt(cv[':subclass-level'] || (baseTmpl ? baseTmpl.subclassLevel : 3), 10) || 3,
        subclassTitle: String(cv[':subclass-title'] || (baseTmpl ? baseTmpl.subclassTitle : 'Specialist')),
        spellcasting,
        startingEquipment: baseTmpl ? baseTmpl.startingEquipment : [],
        startingGold: baseTmpl ? baseTmpl.startingGold : 100,
        attacksPerAction: baseTmpl ? baseTmpl.attacksPerAction : { '1': 1 },
        features: traits.length > 0 ? traits : (baseTmpl ? baseTmpl.features : []),
        subclasses: []
      });
    });
  }

  // 2. Subclasses
  const ednSubclasses = catsObj[':orcpub.dnd.e5/subclasses'] || catsObj['subclasses'];
  if (ednSubclasses && typeof ednSubclasses === 'object' && !Array.isArray(ednSubclasses)) {
    Object.entries(ednSubclasses).forEach(([sckRaw, scv]) => {
      if (!scv || typeof scv !== 'object') return;
      let parentClass = cleanEdnKey(scv[':class'] || 'wizard');
      if (parentClass === 'sorcerer-divine-soul') parentClass = 'sorcerer';
      const src = normalizeSourcebookName(scv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const scName = String(scv[':name'] || titleFromEdnKey(sckRaw)).trim();
      const defaultLvl = 3;
      const features = [];
      (scv[':traits'] || []).forEach(t => {
        if (t && typeof t === 'object' && (t[':name'] || t[':description'])) {
          features.push({
            level: parseInt(t[':level'] || defaultLvl, 10) || defaultLvl,
            name: String(t[':name'] || scName),
            description: String(t[':description'] || '')
          });
        }
      });
      features.sort((a, b) => a.level - b.level);
      target.subclasses.push({
        key: cleanEdnKey(scv[':key'] || sckRaw),
        name: scName,
        classKey: parentClass,
        source: src,
        features
      });
    });
  }

  // 3. Races
  const ednRaces = catsObj[':orcpub.dnd.e5/races'] || catsObj['races'];
  if (ednRaces && typeof ednRaces === 'object' && !Array.isArray(ednRaces)) {
    Object.entries(ednRaces).forEach(([rkRaw, rv]) => {
      if (!rv || typeof rv !== 'object') return;
      const rk = cleanEdnKey(rv[':key'] || rkRaw);
      const src = normalizeSourcebookName(rv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const ab = {};
      if (rv[':abilities'] && typeof rv[':abilities'] === 'object') {
        Object.entries(rv[':abilities']).forEach(([ak, av]) => {
          const mapped = EDN_ABILITY_MAP[ak] || EDN_ABILITY_MAP[cleanEdnKey(ak)];
          if (mapped && typeof av === 'number') ab[mapped] = av;
        });
      }
      const langs = Array.isArray(rv[':languages']) ? rv[':languages'].map(x => String(x)).filter(Boolean) : ['Common'];
      const traits = [];
      (rv[':traits'] || []).forEach(t => {
        if (t && typeof t === 'object' && (t[':name'] || t[':description'])) {
          traits.push({
            name: String(t[':name'] || 'Trait'),
            description: String(t[':description'] || '')
          });
        }
      });
      const rawSize = cleanEdnKey(rv[':size'] || 'Medium');
      target.races.push({
        key: rk,
        name: String(rv[':name'] || titleFromEdnKey(rk)).trim(),
        source: src,
        size: rawSize ? (rawSize.charAt(0).toUpperCase() + rawSize.slice(1)) : 'Medium',
        speed: parseInt(rv[':speed'] || 30, 10) || 30,
        darkvision: parseInt(rv[':darkvision'] || 0, 10) || 0,
        abilityBonuses: ab,
        languages: langs.length ? langs : ['Common'],
        proficiencies: {},
        resistances: [],
        traits,
        subraces: []
      });
    });
  }

  // 4. Subraces
  const ednSubraces = catsObj[':orcpub.dnd.e5/subraces'] || catsObj['subraces'];
  if (ednSubraces && typeof ednSubraces === 'object' && !Array.isArray(ednSubraces)) {
    Object.entries(ednSubraces).forEach(([srkRaw, srv]) => {
      if (!srv || typeof srv !== 'object') return;
      const parentRace = cleanEdnKey(srv[':race'] || 'human');
      const src = normalizeSourcebookName(srv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const srName = String(srv[':name'] || titleFromEdnKey(srkRaw)).trim();
      const ab = {};
      if (srv[':abilities'] && typeof srv[':abilities'] === 'object') {
        Object.entries(srv[':abilities']).forEach(([ak, av]) => {
          const mapped = EDN_ABILITY_MAP[ak] || EDN_ABILITY_MAP[cleanEdnKey(ak)];
          if (mapped && typeof av === 'number') ab[mapped] = av;
        });
      }
      const traits = [];
      (srv[':traits'] || []).forEach(t => {
        if (t && typeof t === 'object' && (t[':name'] || t[':description'])) {
          traits.push({
            name: String(t[':name'] || srName),
            description: String(t[':description'] || '')
          });
        }
      });
      target.subraces.push({
        key: cleanEdnKey(srv[':key'] || srkRaw),
        name: srName,
        raceKey: parentRace,
        source: src,
        abilityBonuses: ab,
        traits
      });
    });
  }

  // 5. Backgrounds
  const ednBgs = catsObj[':orcpub.dnd.e5/backgrounds'] || catsObj['backgrounds'];
  if (ednBgs && typeof ednBgs === 'object' && !Array.isArray(ednBgs)) {
    Object.entries(ednBgs).forEach(([bgkRaw, bgv]) => {
      if (!bgv || typeof bgv !== 'object') return;
      const bgName = String(bgv[':name'] || titleFromEdnKey(bgkRaw)).trim();
      const src = normalizeSourcebookName(bgv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const skills = [];
      const profs = bgv[':profs'] || {};
      if (profs[':skill'] && typeof profs[':skill'] === 'object') {
        Object.keys(profs[':skill']).forEach(sk => {
          const cleanSk = cleanEdnKey(sk);
          if (EDN_SKILL_NAMES[cleanSk]) skills.push(EDN_SKILL_NAMES[cleanSk]);
        });
      }
      let gp = 10;
      if (bgv[':treasure'] && typeof bgv[':treasure'] === 'object') {
        gp = parseInt(bgv[':treasure'][':gp'] || 10, 10) || 10;
      }
      const eq = [];
      if (bgv[':equipment'] && typeof bgv[':equipment'] === 'object') {
        Object.entries(bgv[':equipment']).forEach(([ek, ev]) => {
          eq.push(titleFromEdnKey(ek) + (typeof ev === 'number' && ev > 1 ? ` (x${ev})` : ''));
        });
      }
      let desc = String(bgv[':help'] || '');
      (bgv[':traits'] || []).forEach(t => {
        if (t && typeof t === 'object' && t[':description']) {
          desc += `\n\n${t[':name'] || 'Feature'}: ${t[':description']}`;
        }
      });
      target.backgrounds.push({
        key: cleanEdnKey(bgv[':key'] || bgkRaw),
        name: bgName,
        source: src,
        skills,
        gp,
        equipment: eq,
        description: desc.trim() || `Background from ${src}. Grants proficiency in ${skills.length ? skills.join(', ') : 'selected skills'}.`
      });
    });
  }

  // 6. Feats
  const ednFeats = catsObj[':orcpub.dnd.e5/feats'] || catsObj['feats'];
  if (ednFeats && typeof ednFeats === 'object' && !Array.isArray(ednFeats)) {
    Object.entries(ednFeats).forEach(([ftkRaw, ftv]) => {
      if (!ftv || typeof ftv !== 'object') return;
      const ftName = String(ftv[':name'] || titleFromEdnKey(ftkRaw)).trim();
      const src = normalizeSourcebookName(ftv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const inc = [];
      (ftv[':ability-increases'] || []).forEach(a => {
        const mapped = EDN_ABILITY_MAP[a] || EDN_ABILITY_MAP[cleanEdnKey(a)];
        if (mapped) inc.push(mapped);
      });
      target.feats.push({
        key: cleanEdnKey(ftv[':key'] || ftkRaw),
        name: ftName,
        source: src,
        abilityIncreases: inc,
        prereqs: inc.length ? `+1 ${inc.join('/')}` : 'See description',
        description: String(ftv[':description'] || '')
      });
    });
  }

  // 7. Spells
  const ednSpells = catsObj[':orcpub.dnd.e5/spells'] || catsObj['spells'];
  if (ednSpells && typeof ednSpells === 'object' && !Array.isArray(ednSpells)) {
    Object.entries(ednSpells).forEach(([spkRaw, spv]) => {
      if (!spv || typeof spv !== 'object') return;
      const spName = String(spv[':name'] || titleFromEdnKey(spkRaw)).trim();
      const src = normalizeSourcebookName(spv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const lvl = parseInt(spv[':level'] || 0, 10) || 0;
      const rawSchool = cleanEdnKey(spv[':school'] || 'Evocation');
      const school = rawSchool ? (rawSchool.charAt(0).toUpperCase() + rawSchool.slice(1)) : 'Evocation';
      const ctime = String(spv[':casting-time'] || '1 Action');
      const rng = String(spv[':range'] || '60 ft.');
      const dur = String(spv[':duration'] || 'Instantaneous');
      const conc = dur.toLowerCase().includes('concentration');
      const rit = Boolean(spv[':ritual']);
      const comps = [];
      const compObj = spv[':components'] || {};
      if (compObj && typeof compObj === 'object') {
        if (compObj[':verbal']) comps.push('V');
        if (compObj[':somatic']) comps.push('S');
        if (compObj[':material']) comps.push('M');
      }
      const clsList = [];
      const sl = spv[':spell-lists'] || {};
      if (sl && typeof sl === 'object') {
        Object.entries(sl).forEach(([ck, cv]) => {
          if (cv) {
            const cClean = cleanEdnKey(ck);
            if (cClean) clsList.push(cClean.charAt(0).toUpperCase() + cClean.slice(1));
          }
        });
      }
      if (clsList.length === 0) clsList.push('Wizard', 'Sorcerer', 'Warlock');
      const desc = String(spv[':description'] || '');
      target.spells.push({
        key: cleanEdnKey(spv[':key'] || spkRaw),
        name: spName,
        level: lvl,
        school,
        castingTime: ctime,
        range: rng,
        components: comps.length ? comps.join(', ') : 'V, S',
        duration: dur,
        ritual: rit,
        concentration: conc,
        classes: clsList.sort(),
        saveOrAttack: inferSpellSaveOrAttackFromDesc(desc),
        effect: inferSpellEffectSummaryFromDesc(desc, lvl),
        source: src,
        description: desc
      });
    });
  }

  // 8. Invocations & Selections
  const ednInvs = catsObj[':orcpub.dnd.e5/invocations'] || catsObj['invocations'];
  if (ednInvs && typeof ednInvs === 'object' && !Array.isArray(ednInvs)) {
    Object.entries(ednInvs).forEach(([ikRaw, iv]) => {
      if (!iv || typeof iv !== 'object' || !iv[':name']) return;
      const src = normalizeSourcebookName(iv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      target.options.push({
        key: cleanEdnKey(iv[':key'] || ikRaw),
        name: String(iv[':name']).trim(),
        category: 'Eldritch Invocation',
        source: src,
        description: String(iv[':description'] || '')
      });
    });
  }

  const ednSels = catsObj[':orcpub.dnd.e5/selections'] || catsObj['selections'];
  if (ednSels && typeof ednSels === 'object' && !Array.isArray(ednSels)) {
    Object.entries(ednSels).forEach(([skRaw, sv]) => {
      if (!sv || typeof sv !== 'object' || !sv[':name']) return;
      const selCat = String(sv[':name']).trim();
      const src = normalizeSourcebookName(sv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      (sv[':options'] || []).forEach(opt => {
        if (opt && typeof opt === 'object' && opt[':name']) {
          const onm = `${selCat}: ${opt[':name']}`;
          target.options.push({
            key: makeCompendiumSlug(onm),
            name: onm,
            category: selCat,
            source: src,
            description: String(opt[':description'] || '')
          });
        }
      });
    });
  }

  // 9. Monsters
  const ednMons = catsObj[':orcpub.dnd.e5/monsters'] || catsObj['monsters'];
  if (ednMons && typeof ednMons === 'object' && !Array.isArray(ednMons)) {
    Object.entries(ednMons).forEach(([mkRaw, mv]) => {
      if (!mv || typeof mv !== 'object') return;
      const mName = String(mv[':name'] || titleFromEdnKey(mkRaw)).trim();
      const src = normalizeSourcebookName(mv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      let hpStr = '10 (2d8)';
      const hpObj = mv[':hit-points'];
      if (hpObj && typeof hpObj === 'object') {
        const dc = parseInt(hpObj[':die-count'] || 1, 10) || 1;
        const d = parseInt(hpObj[':die'] || 8, 10) || 8;
        const mod = parseInt(hpObj[':modifier'] || 0, 10) || 0;
        const avg = Math.floor(dc * ((d + 1) / 2.0) + mod);
        hpStr = `${avg} (${dc}d${d}${mod > 0 ? '+' + mod : (mod < 0 ? mod : '')})`;
      } else if (hpObj) {
        hpStr = String(hpObj);
      }
      const traits = [];
      (mv[':traits'] || []).forEach(t => {
        if (t && typeof t === 'object' && (t[':name'] || t[':description'])) {
          traits.push({
            name: String(t[':name'] || 'Trait'),
            description: String(t[':description'] || '')
          });
        }
      });
      (mv[':actions'] || []).forEach(t => {
        if (t && typeof t === 'object' && (t[':name'] || t[':description'])) {
          traits.push({
            name: String(t[':name'] || 'Action'),
            description: String(t[':description'] || '')
          });
        }
      });
      const rawSize = cleanEdnKey(mv[':size'] || 'Medium');
      const rawType = cleanEdnKey(mv[':type'] || 'Monstrosity');
      target.monsters.push({
        name: mName,
        size: rawSize ? (rawSize.charAt(0).toUpperCase() + rawSize.slice(1)) : 'Medium',
        type: rawType ? (rawType.charAt(0).toUpperCase() + rawType.slice(1)) : 'Monstrosity',
        alignment: String(mv[':alignment'] || 'unaligned'),
        ac: parseInt(mv[':armor-class'] || 12, 10) || 12,
        hp: hpStr,
        speed: String(mv[':speed'] || '30 ft.'),
        str: parseInt(mv[':str'] || 10, 10) || 10,
        dex: parseInt(mv[':dex'] || 10, 10) || 10,
        con: parseInt(mv[':con'] || 10, 10) || 10,
        int: parseInt(mv[':int'] || 10, 10) || 10,
        wis: parseInt(mv[':wis'] || 10, 10) || 10,
        cha: parseInt(mv[':cha'] || 10, 10) || 10,
        cr: String(mv[':challenge'] !== undefined && mv[':challenge'] !== null ? mv[':challenge'] : '1'),
        source: src,
        traits
      });
    });
  }

  // 10. Weapons, Armor, Gear & Magic Items (parse all categories independently)
  const addEdnEquipmentBucket = (bucket, kind) => {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return;
    Object.entries(bucket).forEach(([ikRaw, iv]) => {
      if (!iv || typeof iv !== 'object') return;
      const iName = String(iv[':name'] || titleFromEdnKey(ikRaw)).trim();
      const src = normalizeSourcebookName(iv[':option-pack'] || bookTitle);
      const target = ensureBookPack(src);
      const key = cleanEdnKey(iv[':key'] || ikRaw);
      const weight = parseFloat(iv[':weight'] || 1.0) || 1.0;
      const desc = String(iv[':description'] || '');

      if (kind === 'weapon') {
        const wType = cleanEdnKey(iv[':type'] || '');
        const isMartial = wType === 'martial' || Boolean(iv[':martial?']);
        const isRanged = Boolean(iv[':ranged?']) && !Boolean(iv[':melee?']);
        const subType = `${isMartial ? 'Martial' : 'Simple'} ${isRanged ? 'Ranged' : 'Melee'}`;
        const dieCnt = parseInt(iv[':damage-die-count'] || 1, 10) || 1;
        const dieSz = parseInt(iv[':damage-die'] || 0, 10);
        const damage = iv[':damage'] ? String(iv[':damage']) : (dieSz > 0 ? `${dieCnt}d${dieSz}` : '1d6');
        const damageType = iv[':damage-type'] ? titleFromEdnKey(cleanEdnKey(iv[':damage-type'])) : 'Slashing';
        const propFlags = [
          [':finesse?', 'Finesse'], [':light?', 'Light'], [':heavy?', 'Heavy'],
          [':two-handed?', 'Two-Handed'], [':versatile?', 'Versatile'], [':reach?', 'Reach'],
          [':thrown?', 'Thrown'], [':ammunition?', 'Ammunition'], [':loading?', 'Loading']
        ];
        const props = Array.isArray(iv[':properties'])
          ? iv[':properties'].map(p => titleFromEdnKey(cleanEdnKey(p)))
          : propFlags.filter(([flag]) => Boolean(iv[flag])).map(([, label]) => label);
        const rngObj = iv[':range'];
        const range = (rngObj && typeof rngObj === 'object' && rngObj[':min'])
          ? `${rngObj[':min']}/${rngObj[':max'] || rngObj[':min']} ft.`
          : String(iv[':range'] || (isRanged ? '80/320 ft.' : '5 ft.'));
        target.items.push({
          key, name: iName, category: 'Weapon', subType, rarity: String(iv[':rarity'] || 'Mundane'),
          attunement: false, cost: String(iv[':cost'] || '1 gp'), weight, damage, damageType,
          properties: props, range, source: src,
          description: desc || `${subType} Weapon. Damage: ${damage} ${damageType}.${props.length ? ' Properties: ' + props.join(', ') + '.' : ''}`
        });
      } else if (kind === 'armor') {
        const aType = cleanEdnKey(iv[':type'] || '');
        const subTypeMap = { light: 'Light Armor', medium: 'Medium Armor', heavy: 'Heavy Armor', shield: 'Shield' };
        const subType = subTypeMap[aType] || String(iv[':sub-type'] || 'Armor');
        const baseAc = parseInt(iv[':base-ac'] || iv[':ac'] || 11, 10) || 11;
        const dexCap = iv[':max-dex-mod'] !== undefined ? Number(iv[':max-dex-mod']) : (aType === 'medium' ? 2 : (aType === 'heavy' ? 0 : null));
        const strReq = parseInt(iv[':min-str'] || iv[':str-req'] || 0, 10) || 0;
        const stealthDisadv = Boolean(iv[':stealth-disadvantage?'] || iv[':stealth-disadvantage']);
        target.items.push({
          key, name: iName, category: 'Armor', subType, rarity: String(iv[':rarity'] || 'Mundane'),
          attunement: false, cost: String(iv[':cost'] || '10 gp'), weight, baseAc, dexCap, strReq,
          stealthDisadv, source: src,
          description: desc || `${subType}. Base AC: ${baseAc}${stealthDisadv ? '. Stealth Disadvantage.' : ''}`
        });
      } else {
        const isMagic = kind === 'magic';
        target.items.push({
          key, name: iName,
          category: String(iv[':category'] || (isMagic ? 'Magic Item' : 'Gear & Tools')),
          subType: String(iv[':type'] || iv[':sub-type'] || (isMagic ? 'Wondrous Item' : 'Adventuring Gear')),
          rarity: String(iv[':rarity'] || (isMagic ? 'Uncommon' : 'Mundane')),
          attunement: Boolean(iv[':attunement'] || iv[':requires-attunement?']),
          cost: String(iv[':cost'] || (isMagic ? 'Uncommon' : '1 gp')),
          weight, source: src, description: desc
        });
      }
    });
  };
  addEdnEquipmentBucket(catsObj[':orcpub.dnd.e5/weapons'] || catsObj['weapons'], 'weapon');
  addEdnEquipmentBucket(catsObj[':orcpub.dnd.e5/armor'] || catsObj['armor'], 'armor');
  addEdnEquipmentBucket(catsObj[':orcpub.dnd.e5/items'] || catsObj['items'], 'gear');
  addEdnEquipmentBucket(catsObj[':orcpub.dnd.e5/magic-items'] || catsObj['magic-items'], 'magic');

  // Enrich standard core books with their SRD base entries that .orcbrew packs omit by default
  Object.values(packsByBook).forEach(pack => {
    const bName = normalizeSourcebookName(pack.bookName);
    const d = pack.data;
    const supp = (typeof ORCBREW_SRD_SUPPLEMENTS !== 'undefined' && ORCBREW_SRD_SUPPLEMENTS[bName]) ? ORCBREW_SRD_SUPPLEMENTS[bName] : null;

    if (bName === "Player's Handbook") {
      // Ensure all 12 core PHB parent classes are included in the pack so total counts and class lists are complete
      const phbClassKeys = ['barbarian', 'bard', 'cleric', 'druid', 'fighter', 'monk', 'paladin', 'ranger', 'rogue', 'sorcerer', 'warlock', 'wizard'];
      phbClassKeys.forEach(ck => {
        if (!d.classes.some(c => c.key === ck) && BASE_CLASS_TEMPLATES[ck]) {
          const tmpl = JSON.parse(JSON.stringify(BASE_CLASS_TEMPLATES[ck]));
          tmpl.source = "Player's Handbook";
          tmpl.subclasses = [];
          d.classes.push(tmpl);
        }
      });
      // Also include SUPPLEMENTAL_DOMAIN_SPELLS if present
      if (typeof SUPPLEMENTAL_DOMAIN_SPELLS !== 'undefined' && Array.isArray(SUPPLEMENTAL_DOMAIN_SPELLS)) {
        SUPPLEMENTAL_DOMAIN_SPELLS.forEach(sp => {
          if (!d.spells.some(x => x.key === sp.key || x.name.toLowerCase() === sp.name.toLowerCase())) {
            d.spells.push(Object.assign({}, JSON.parse(JSON.stringify(sp)), { source: "Player's Handbook" }));
          }
        });
      }
    }

    if (supp) {
      (supp.subclasses || []).forEach(sc => {
        if (!d.subclasses.some(x => x.key === sc.key || (x.classKey === sc.classKey && x.name.toLowerCase() === sc.name.toLowerCase()))) {
          d.subclasses.push(JSON.parse(JSON.stringify(sc)));
        }
      });
      (supp.races || []).forEach(r => {
        if (!d.races.some(x => x.key === r.key || x.name.toLowerCase() === r.name.toLowerCase())) {
          d.races.push(JSON.parse(JSON.stringify(r)));
        }
      });
      (supp.subraces || []).forEach(sr => {
        if (!d.subraces.some(x => x.key === sr.key || (x.raceKey === sr.raceKey && x.name.toLowerCase() === sr.name.toLowerCase()))) {
          d.subraces.push(JSON.parse(JSON.stringify(sr)));
        }
      });
      (supp.backgrounds || []).forEach(b => {
        if (!d.backgrounds.some(x => x.key === b.key || x.name.toLowerCase() === b.name.toLowerCase())) {
          d.backgrounds.push(JSON.parse(JSON.stringify(b)));
        }
      });
      (supp.feats || []).forEach(f => {
        if (!d.feats.some(x => x.key === f.key || x.name.toLowerCase() === f.name.toLowerCase())) {
          d.feats.push(JSON.parse(JSON.stringify(f)));
        }
      });
      (supp.spells || []).forEach(sp => {
        if (!d.spells.some(x => x.key === sp.key || x.name.toLowerCase() === sp.name.toLowerCase())) {
          d.spells.push(JSON.parse(JSON.stringify(sp)));
        }
      });
      (supp.items || []).forEach(it => {
        if (!d.items.some(x => x.key === it.key || x.name.toLowerCase() === it.name.toLowerCase())) {
          d.items.push(JSON.parse(JSON.stringify(it)));
        }
      });
      (supp.monsters || []).forEach(m => {
        if (!d.monsters.some(x => x.name.toLowerCase() === m.name.toLowerCase())) {
          d.monsters.push(JSON.parse(JSON.stringify(m)));
        }
      });
    }
  });

  return Object.values(packsByBook);
}

export function parseStructuredCompendiumFile(text, fileName, deps = {}) {
  const defaultBookTitle = String(fileName || 'Uploaded Pack')
    .replace(/\.(orcbrew|json|edn|txt)$/i, '')
    .replace(/[_]+/g, ' ')
    .trim() || 'Uploaded Pack';

  const trimmed = String(text || '').trim();
  if (!trimmed) return [];

  // Priority 1 Action 3: Defensive JSON parsing & schema validation for uploaded books
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsedJson = safeJsonParse(trimmed, null);
    if (isPlainObject(parsedJson)) {
      const validated = validateCompendiumPackDataSchema(parsedJson);
      if (validated.valid) {
        return [{
          bookName: normalizeSourcebookName(parsedJson.bookName || parsedJson.source || defaultBookTitle),
          fileType: 'pack',
          fileName: String(fileName || ''),
          uploadedAt: new Date().toISOString(),
          data: validated.data
        }];
      }
      // Also support full sync bundle containing uploadedSourcebooks array
      if (Array.isArray(parsedJson.uploadedSourcebooks)) {
        return parsedJson.uploadedSourcebooks.map(validateSourcebookPackSchema).filter(Boolean);
      }
    }
  }

  const parsedEdn = parseEdnStructure(trimmed);
  if (!parsedEdn || typeof parsedEdn !== 'object') return [];

  const topKeys = Object.keys(parsedEdn);
  const isSingleBookEdn = topKeys.some(k => k.startsWith(':orcpub.dnd.e5/'));
  if (isSingleBookEdn) {
    return convertEdnBookCategoriesToPacks(defaultBookTitle, parsedEdn, fileName, deps);
  }

  // Multi-book bundle (e.g. MegaPak where top-level keys are book titles)
  let allPacks = [];
  Object.entries(parsedEdn).forEach(([bookKey, catsObj]) => {
    if (catsObj && typeof catsObj === 'object' && !Array.isArray(catsObj)) {
      const subPacks = convertEdnBookCategoriesToPacks(bookKey, catsObj, fileName, deps);
      allPacks = allPacks.concat(subPacks);
    }
  });
  return allPacks;
}
