/**
 * Hesavi's Arcane Compendium - Supabase Auth & Cloud State Sync Engine
 * Offline-first, debounced auto-save, selective GZIP compression for Free-Tier preservation.
 */

const SUPABASE_URL = 'https://qtrggutoawglqaepfwiz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_3xHMBkJezS4Hpbfw88zwYQ_dyh9hypJ';

const SYNC_META_KEY = 'hesavi_sync_meta';
const CONFLICT_BACKUP_KEY = 'hesavi_conflict_backup';
const DEBOUNCE_DELAY_MS = 3000;
const PERIODIC_SYNC_MS = 60000;
const COMPRESSION_THRESHOLD_BYTES = 50 * 1024; // 50 KB

// Known state keys used across localStorage and IndexedDB
const SYNC_KEYS = {
  CHARACTERS: 'dnd5e_companion_characters_v1',
  HOMEBREW: 'dnd5e_companion_homebrew_v1',
  UPLOADED_BOOKS: 'dnd5e_companion_uploaded_books_v1',
  REMOVED_BOOKS: 'dnd5e_companion_removed_books_v1',
  THEME: 'dnd5e_companion_theme_v2',
  ROLL_LOG: 'dnd5e_companion_roll_log_v1'
};

// Transient or reconstructed keys excluded from cloud sync
const EXCLUDED_LOCAL_KEYS = new Set([
  SYNC_META_KEY,
  CONFLICT_BACKUP_KEY,
  'hesavi_static_srd_cache'
]);

// Initialize the Supabase Client via window.supabase (loaded via CDN)
const supabase = window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

// ============================================================================
// Native Browser GZIP Stream Helpers (Zero External Dependencies)
// ============================================================================

/**
 * Compresses a UTF-8 string using native CompressionStream('gzip') and encodes to Base64.
 */
async function compressStringGzip(rawString) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([rawString]).stream().pipeThrough(new CompressionStream('gzip'));
    const compressedBuffer = await new Response(stream).arrayBuffer();
    const bytes = new Uint8Array(compressedBuffer);
    
    // Chunked Base64 encoding to avoid call-stack size exhaustion on large payloads
    let binary = '';
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  } catch (err) {
    console.warn('[SyncManager] Compression failed, falling back to raw JSON:', err);
    return null;
  }
}

/**
 * Decodes a Base64 string and decompresses via native DecompressionStream('gzip').
 */
async function decompressStringGzip(base64String) {
  try {
    const binary = atob(base64String);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const decompressedBuffer = await new Response(stream).arrayBuffer();
    return new TextDecoder().decode(decompressedBuffer);
  } catch (err) {
    console.error('[SyncManager] Decompression failed:', err);
    throw err;
  }
}

// ============================================================================
// SyncManager Core Engine
// ============================================================================

export const SyncManager = {
  supabase,
  user: null,
  isSyncing: false,
  debounceTimer: null,
  periodicTimer: null,

  getMeta() {
    try {
      return JSON.parse(localStorage.getItem(SYNC_META_KEY)) || { lastSyncedAt: null, isDirty: false };
    } catch {
      return { lastSyncedAt: null, isDirty: false };
    }
  },

  setMeta(updates) {
    const current = this.getMeta();
    localStorage.setItem(SYNC_META_KEY, JSON.stringify({ ...current, ...updates }));
  },

  /**
   * Bundles application state across IndexedDB and localStorage into a compact payload.
   */
  async buildCloudPayload() {
    const rawState = {};

    // 1. Gather primary datasets from IndexedDB if available, otherwise from in-memory state or localStorage
    try {
      if (typeof idbStorage !== 'undefined') {
        const idbChars = await idbStorage.get(SYNC_KEYS.CHARACTERS);
        rawState[SYNC_KEYS.CHARACTERS] = idbChars || (typeof state !== 'undefined' ? state.characters : []);

        const idbBooks = await idbStorage.getAll(idbStorage.BOOK_STORE);
        if (Array.isArray(idbBooks) && idbBooks.length > 0) {
          rawState[SYNC_KEYS.UPLOADED_BOOKS] = idbBooks;
        } else {
          const directBooks = await idbStorage.get(SYNC_KEYS.UPLOADED_BOOKS);
          rawState[SYNC_KEYS.UPLOADED_BOOKS] = directBooks || (typeof state !== 'undefined' ? state.uploadedSourcebooks : []);
        }
      }
    } catch (err) {
      console.warn('[SyncManager] Error reading from IndexedDB:', err);
    }

    // 2. Fall back to window.state / localStorage for all sync keys
    Object.values(SYNC_KEYS).forEach((key) => {
      if (rawState[key] !== undefined) return;

      const rawVal = localStorage.getItem(key);
      if (rawVal !== null) {
        try {
          rawState[key] = JSON.parse(rawVal);
        } catch {
          rawState[key] = rawVal;
        }
      } else if (typeof state !== 'undefined') {
        if (key === SYNC_KEYS.CHARACTERS) rawState[key] = state.characters;
        if (key === SYNC_KEYS.HOMEBREW) rawState[key] = state.homebrew;
        if (key === SYNC_KEYS.UPLOADED_BOOKS) rawState[key] = state.uploadedSourcebooks;
        if (key === SYNC_KEYS.REMOVED_BOOKS) rawState[key] = state.removedSourcebooks;
        if (key === SYNC_KEYS.THEME) rawState[key] = state.theme;
        if (key === SYNC_KEYS.ROLL_LOG) rawState[key] = state.rollLog;
      }
    });

    // 3. Collect miscellaneous custom localStorage preferences (excluding internal and Supabase tokens)
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || EXCLUDED_LOCAL_KEYS.has(key) || key.startsWith('sb-') || Object.values(SYNC_KEYS).includes(key)) {
        continue;
      }
      const rawVal = localStorage.getItem(key);
      try {
        rawState[key] = JSON.parse(rawVal);
      } catch {
        rawState[key] = rawVal;
      }
    }

    // 4. Compress with native GZIP if payload exceeds 50 KB
    const serialized = JSON.stringify(rawState);
    if (serialized.length > COMPRESSION_THRESHOLD_BYTES) {
      const compressed = await compressStringGzip(serialized);
      if (compressed) {
        return {
          _compressed: true,
          encoding: 'gzip-base64',
          originalBytes: serialized.length,
          compressedBytes: compressed.length,
          payload: compressed
        };
      }
    }

    return { _compressed: false, payload: rawState };
  },

  /**
   * Unpacks remote cloud state and hydrates IndexedDB, localStorage, and running UI.
   */
  async applyRemoteAppState(compendiumData) {
    if (!compendiumData || typeof compendiumData !== 'object') return;

    let stateObj = compendiumData;
    if (compendiumData._compressed && compendiumData.encoding === 'gzip-base64') {
      const jsonStr = await decompressStringGzip(compendiumData.payload);
      stateObj = JSON.parse(jsonStr);
    } else if (compendiumData._compressed === false && compendiumData.payload) {
      stateObj = compendiumData.payload;
    }

    // 1. Write characters to IndexedDB & state
    if (stateObj[SYNC_KEYS.CHARACTERS] && Array.isArray(stateObj[SYNC_KEYS.CHARACTERS])) {
      if (typeof state !== 'undefined') state.characters = stateObj[SYNC_KEYS.CHARACTERS];
      if (typeof idbStorage !== 'undefined') {
        await idbStorage.set(SYNC_KEYS.CHARACTERS, stateObj[SYNC_KEYS.CHARACTERS]);
        await idbStorage.clear(idbStorage.CHAR_STORE);
        for (const ch of stateObj[SYNC_KEYS.CHARACTERS]) {
          if (ch && ch.id) await idbStorage.set(ch.id, ch, idbStorage.CHAR_STORE);
        }
      }
    }

    // 2. Write uploaded sourcebooks to IndexedDB & state
    if (stateObj[SYNC_KEYS.UPLOADED_BOOKS] && Array.isArray(stateObj[SYNC_KEYS.UPLOADED_BOOKS])) {
      if (typeof state !== 'undefined') state.uploadedSourcebooks = stateObj[SYNC_KEYS.UPLOADED_BOOKS];
      if (typeof idbStorage !== 'undefined') {
        await idbStorage.set(SYNC_KEYS.UPLOADED_BOOKS, stateObj[SYNC_KEYS.UPLOADED_BOOKS]);
        for (const book of stateObj[SYNC_KEYS.UPLOADED_BOOKS]) {
          const bookKey = book.bookKey || (book.bookName ? book.bookName.toLowerCase().replace(/[^a-z0-9]/g, '-') : null);
          if (bookKey) await idbStorage.set(bookKey, book, idbStorage.BOOK_STORE);
        }
      }
    }

    // 3. Hydrate remaining state keys to localStorage and memory
    Object.entries(stateObj).forEach(([key, value]) => {
      if (EXCLUDED_LOCAL_KEYS.has(key) || key.startsWith('sb-')) return;

      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      try {
        localStorage.setItem(key, serialized);
      } catch (err) {
        console.warn(`[SyncManager] localStorage quota exceeded for key ${key}`);
      }

      if (typeof state !== 'undefined') {
        if (key === SYNC_KEYS.HOMEBREW && typeof value === 'object') state.homebrew = value;
        if (key === SYNC_KEYS.REMOVED_BOOKS && Array.isArray(value)) state.removedSourcebooks = value;
        if (key === SYNC_KEYS.THEME && typeof value === 'object') state.theme = value;
        if (key === SYNC_KEYS.ROLL_LOG && Array.isArray(value)) state.rollLog = value;
      }
    });

    // 4. Rebuild compendium DB and re-render UI
    if (typeof rebuildActiveDatabase === 'function') {
      try { await rebuildActiveDatabase(); } catch (e) { console.warn(e); }
    }
    if (typeof applyTheme === 'function' && typeof state !== 'undefined' && state.theme) {
      try { applyTheme(state.theme); } catch (e) { console.warn(e); }
    }
    if (typeof updateGameLogBadge === 'function') {
      try { updateGameLogBadge(); } catch (e) { console.warn(e); }
    }
    if (typeof renderApp === 'function') {
      try { renderApp(); } catch (e) { console.warn(e); }
    }

    window.dispatchEvent(new CustomEvent('hesavi:state-hydrated', { detail: stateObj }));
  },

  async init() {
    if (!this.supabase) {
      console.warn('[SyncManager] Supabase JS SDK not loaded. Operating in offline-only mode.');
      this.updateStatusUI('offline');
      return;
    }

    this.bindLifecycleEvents();
    this.bindUIEvents();

    try {
      const { data: { session } } = await this.supabase.auth.getSession();
      await this.handleSession(session);

      this.supabase.auth.onAuthStateChange((_event, session) => {
        this.handleSession(session);
      });
    } catch (err) {
      console.error('[SyncManager] Init failed:', err);
      this.updateStatusUI('error');
    }
  },

  async handleSession(session) {
    this.user = session?.user || null;
    const authBtn = document.getElementById('hesavi-auth-btn');

    if (!this.user) {
      this.stopPeriodicSync();
      this.updateStatusUI('unauthenticated');
      if (authBtn) {
        authBtn.textContent = 'Sign In';
        authBtn.classList.remove('text-rose-400');
        authBtn.classList.add('text-amber-400');
      }
      return;
    }

    if (authBtn) {
      authBtn.textContent = 'Sign Out';
      authBtn.classList.remove('text-amber-400');
      authBtn.classList.add('text-rose-400');
    }

    this.toggleAuthModal(false);
    await this.reconcileStateOnLoad();
    this.startPeriodicSync();
  },

  async signIn(email, password) {
    if (!this.supabase) throw new Error('Supabase not loaded');
    const { data, error } = await this.supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data;
  },

  async sendMagicLink(email) {
    if (!this.supabase) throw new Error('Supabase not loaded');
    const { data, error } = await this.supabase.auth.signInWithOtp({
      email,
      options: {
        shouldCreateUser: false, // Strict invite-only validation on client side
        emailRedirectTo: window.location.origin + window.location.pathname
      }
    });
    if (error) throw error;
    return data;
  },

  async signOut() {
    if (!this.supabase) return;
    if (this.getMeta().isDirty && navigator.onLine) {
      try {
        await this.pushToCloud(true);
      } catch (e) {
        console.warn('[SyncManager] Flush before signout failed:', e);
      }
    }
    await this.supabase.auth.signOut();
  },

  markDirty() {
    this.setMeta({ isDirty: true });
    this.updateStatusUI(navigator.onLine ? 'dirty' : 'offline');

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.pushToCloud();
    }, DEBOUNCE_DELAY_MS);
  },

  async reconcileStateOnLoad() {
    if (!this.user || !navigator.onLine || !this.supabase) {
      this.updateStatusUI('offline');
      return;
    }

    this.updateStatusUI('syncing');
    try {
      const { data, error } = await this.supabase
        .from('user_compendiums')
        .select('compendium_data, updated_at')
        .eq('user_id', this.user.id)
        .maybeSingle();

      if (error) throw error;

      const meta = this.getMeta();

      // Cloud row does not exist yet for new user -> push initial local state
      if (!data) {
        await this.pushToCloud(true);
        return;
      }

      const remoteTime = new Date(data.updated_at).getTime();
      const localTime = meta.lastSyncedAt ? new Date(meta.lastSyncedAt).getTime() : 0;

      if (meta.isDirty) {
        // Local has unsaved mutations; backup remote row to conflict key and push local
        localStorage.setItem(CONFLICT_BACKUP_KEY, JSON.stringify(data.compendium_data));
        await this.pushToCloud(true);
      } else if (remoteTime > localTime) {
        // Remote is newer; pull down and apply
        await this.applyRemoteAppState(data.compendium_data);
        this.setMeta({ lastSyncedAt: data.updated_at, isDirty: false });
        this.updateStatusUI('synced');
      } else {
        this.updateStatusUI('synced');
      }
    } catch (err) {
      console.error('[SyncManager] Reconcile error:', err);
      this.updateStatusUI('error');
    }
  },

  async pushToCloud(force = false) {
    const meta = this.getMeta();
    if (!this.supabase || !this.user || this.isSyncing || (!meta.isDirty && !force)) return;
    if (!navigator.onLine) {
      this.updateStatusUI('offline');
      return;
    }

    this.isSyncing = true;
    this.updateStatusUI('syncing');

    try {
      const cloudPayload = await this.buildCloudPayload();
      const { data, error } = await this.supabase
        .from('user_compendiums')
        .upsert(
          {
            user_id: this.user.id,
            compendium_data: cloudPayload,
            schema_version: 1
          },
          { onConflict: 'user_id' }
        )
        .select('updated_at')
        .single();

      if (error) throw error;

      this.setMeta({
        lastSyncedAt: data.updated_at,
        isDirty: false
      });
      this.updateStatusUI('synced');
    } catch (err) {
      console.error('[SyncManager] Push error:', err);
      this.updateStatusUI('error');
    } finally {
      this.isSyncing = false;
    }
  },

  startPeriodicSync() {
    this.stopPeriodicSync();
    this.periodicTimer = setInterval(() => {
      if (this.getMeta().isDirty && navigator.onLine) {
        this.pushToCloud();
      }
    }, PERIODIC_SYNC_MS);
  },

  stopPeriodicSync() {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  },

  bindLifecycleEvents() {
    window.addEventListener('online', () => {
      if (this.getMeta().isDirty) {
        this.pushToCloud();
      } else {
        this.reconcileStateOnLoad();
      }
    });

    window.addEventListener('offline', () => {
      this.updateStatusUI('offline');
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && this.getMeta().isDirty && navigator.onLine) {
        this.pushToCloud();
      }
    });
  },

  bindUIEvents() {
    const statusBtn = document.getElementById('hesavi-sync-status');
    if (statusBtn) {
      statusBtn.addEventListener('click', () => {
        if (!this.user) {
          this.toggleAuthModal(true);
        } else {
          this.pushToCloud(true);
        }
      });
    }

    const authBtn = document.getElementById('hesavi-auth-btn');
    if (authBtn) {
      authBtn.addEventListener('click', () => {
        if (this.user) {
          if (confirm('Sign out of cloud synchronization? Your local changes will remain on this device.')) {
            this.signOut();
          }
        } else {
          this.toggleAuthModal(true);
        }
      });
    }

    const loginForm = document.getElementById('hesavi-login-form');
    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = document.getElementById('auth-email').value.trim();
        const password = document.getElementById('auth-password').value;
        const alertEl = document.getElementById('auth-modal-alert');
        const submitBtn = document.getElementById('btn-auth-signin');

        alertEl.classList.add('hidden');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Verifying...';

        try {
          await this.signIn(email, password);
          this.toggleAuthModal(false);
          loginForm.reset();
        } catch (err) {
          alertEl.textContent = err.message || 'Login failed. Please verify credentials.';
          alertEl.classList.remove('hidden');
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Sign In';
        }
      });
    }

    const magicBtn = document.getElementById('btn-auth-magic-link');
    if (magicBtn) {
      magicBtn.addEventListener('click', async () => {
        const email = document.getElementById('auth-email').value.trim();
        const alertEl = document.getElementById('auth-modal-alert');
        if (!email) {
          alertEl.textContent = 'Please enter your email above before requesting a Magic Link.';
          alertEl.classList.remove('hidden');
          return;
        }

        alertEl.classList.add('hidden');
        magicBtn.disabled = true;
        magicBtn.textContent = 'Sending Magic Link...';

        try {
          await this.sendMagicLink(email);
          alertEl.className = 'text-xs rounded-lg p-2.5 bg-emerald-950/80 border border-emerald-500 text-emerald-300';
          alertEl.textContent = 'Magic link sent! Check your email to sign in.';
          alertEl.classList.remove('hidden');
        } catch (err) {
          alertEl.className = 'text-xs rounded-lg p-2.5 bg-rose-950/80 border border-rose-500 text-rose-300';
          alertEl.textContent = err.message || 'Could not send magic link.';
          alertEl.classList.remove('hidden');
        } finally {
          magicBtn.disabled = false;
          magicBtn.textContent = 'Send Magic Link';
        }
      });
    }
  },

  toggleAuthModal(show) {
    const modal = document.getElementById('hesavi-auth-modal');
    if (modal) {
      modal.classList.toggle('hidden', !show);
      if (show) {
        const emailField = document.getElementById('auth-email');
        if (emailField) emailField.focus();
      }
    }
  },

  updateStatusUI(status) {
    const el = document.getElementById('hesavi-sync-status');
    if (!el) return;

    const styles = {
      synced: 'text-emerald-400 border-emerald-500/40 bg-emerald-950/30',
      dirty: 'text-amber-400 border-amber-500/40 bg-amber-950/30',
      syncing: 'text-sky-400 border-sky-500/40 bg-sky-950/30 animate-pulse',
      offline: 'text-slate-400 border-slate-600 bg-slate-800/40',
      error: 'text-rose-400 border-rose-500/50 bg-rose-950/40',
      unauthenticated: 'text-amber-300 border-amber-500/50 bg-amber-950/30'
    };

    const labels = {
      synced: 'Cloud Synced',
      dirty: 'Unsaved Changes',
      syncing: 'Syncing...',
      offline: 'Offline (Local)',
      error: 'Sync Error \u21BB',
      unauthenticated: 'Sign In'
    };

    el.className = `px-2 py-0.5 rounded-full text-[10px] font-semibold border transition-colors cursor-pointer ${styles[status] || styles.offline}`;
    el.textContent = labels[status] || status;
    el.dataset.status = status;
  }
};

window.SyncManager = SyncManager;

// Auto-initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => SyncManager.init());
} else {
  SyncManager.init();
}
