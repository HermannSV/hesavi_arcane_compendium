/**
 * Hesavi's Arcane Compendium - Supabase Realtime & Cloud Sync Engine
 * Exposes window.SyncManager for automatic dirty tracking, auth, and state sync.
 */

// Configure your Supabase project credentials or supply them dynamically via localStorage / env
const SUPABASE_CONFIG = {
  url: localStorage.getItem('hesavi_supabase_url') || 'https://qtrggutoawglqaepfwiz.supabase.co',
  anonKey: localStorage.getItem('hesavi_supabase_anon_key') || 'sb_publishable_3xHMBkJezS4Hpbfw88zwYQ_dyh9hypJ'
};

class HesaviSyncManager {
  constructor() {
    this.client = null;
    this.user = null;
    this.isDirty = false;
    this.syncTimeout = null;
    this.statusEl = null;
    this.authBtnEl = null;
    this.modalEl = null;
    this.alertEl = null;
    this.formEl = null;

    this.init();
  }

  init() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this.bindDom());
    } else {
      this.bindDom();
    }
  }

  bindDom() {
    this.statusEl = document.getElementById('hesavi-sync-status');
    this.authBtnEl = document.getElementById('hesavi-auth-btn');
    this.modalEl = document.getElementById('hesavi-auth-modal');
    this.alertEl = document.getElementById('auth-modal-alert');
    this.formEl = document.getElementById('hesavi-login-form');

    if (this.authBtnEl) {
      this.authBtnEl.onclick = () => {
        if (this.user) {
          this.signOut();
        } else {
          this.toggleAuthModal(true);
        }
      };
    }

    if (this.statusEl) {
      this.statusEl.onclick = () => {
        if (!this.user) {
          this.toggleAuthModal(true);
        } else {
          this.syncNow();
        }
      };
    }

    if (this.formEl) {
      this.formEl.onsubmit = (e) => {
        e.preventDefault();
        this.handleSignIn();
      };
    }

    const magicBtn = document.getElementById('btn-auth-magic-link');
    if (magicBtn) {
      magicBtn.onclick = () => this.handleMagicLink();
    }

    this.initSupabaseClient();
  }

  initSupabaseClient() {
    const sb = window.supabase;
    if (!sb || !SUPABASE_CONFIG.url || !SUPABASE_CONFIG.anonKey) {
      this.updateStatusBadge('offline', 'Cloud: Standby');
      return;
    }

    try {
      this.client = sb.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey);
      this.checkSession();
    } catch (err) {
      console.warn('Supabase initialization deferred:', err);
      this.updateStatusBadge('error', 'Cloud: Error');
    }
  }

  async checkSession() {
    if (!this.client) return;
    try {
      const { data: { session } } = await this.client.auth.getSession();
      if (session && session.user) {
        this.setUser(session.user);
      } else {
        this.setUser(null);
      }

      this.client.auth.onAuthStateChange((_event, session) => {
        this.setUser(session ? session.user : null);
      });
    } catch (err) {
      console.warn('Session check failed:', err);
    }
  }

  setUser(user) {
    this.user = user;
    if (user) {
      const displayEmail = user.email ? user.email.split('@')[0] : 'Hero';
      if (this.authBtnEl) {
        this.authBtnEl.textContent = `Sign Out (${displayEmail})`;
      }
      this.updateStatusBadge('synced', 'Synced');
      this.pullRemoteChanges();
    } else {
      if (this.authBtnEl) {
        this.authBtnEl.textContent = 'Sign In';
      }
      this.updateStatusBadge('offline', 'Offline');
    }
  }

  toggleAuthModal(open) {
    if (!this.modalEl) this.modalEl = document.getElementById('hesavi-auth-modal');
    if (!this.modalEl) return;
    const shouldOpen = open === undefined ? this.modalEl.classList.contains('hidden') : open;
    this.modalEl.classList.toggle('hidden', !shouldOpen);
    if (!shouldOpen && this.alertEl) {
      this.alertEl.classList.add('hidden');
    }
  }

  showAlert(message, isError = true) {
    if (!this.alertEl) this.alertEl = document.getElementById('auth-modal-alert');
    if (!this.alertEl) return;
    this.alertEl.textContent = message;
    this.alertEl.className = `mx-5 mt-4 p-2.5 rounded-lg border text-xs ${
      isError ? 'bg-rose-950/80 border-rose-500 text-rose-200' : 'bg-emerald-950/80 border-emerald-500 text-emerald-200'
    }`;
    this.alertEl.classList.remove('hidden');
  }

  async handleSignIn() {
    const emailEl = document.getElementById('auth-email');
    const pwdEl = document.getElementById('auth-password');
    const email = emailEl ? emailEl.value.trim() : '';
    const password = pwdEl ? pwdEl.value : '';

    if (!email || !password) {
      this.showAlert('Please enter both email and password.');
      return;
    }

    if (!this.client) {
      this.showAlert('Supabase project not connected yet. Configure your project URL in Settings or local config.');
      return;
    }

    try {
      const { error } = await this.client.auth.signInWithPassword({ email, password });
      if (error) {
        this.showAlert(error.message || 'Authentication failed.');
      } else {
        this.showAlert('Signed in successfully!', false);
        setTimeout(() => this.toggleAuthModal(false), 500);
      }
    } catch (err) {
      this.showAlert(err.message || 'An unexpected error occurred.');
    }
  }

  async handleMagicLink() {
    const emailEl = document.getElementById('auth-email');
    const email = emailEl ? emailEl.value.trim() : '';
    if (!email) {
      this.showAlert('Please enter your email to receive a magic link.');
      return;
    }

    if (!this.client) {
      this.showAlert('Supabase project not connected yet. Configure your project URL in Settings or local config.');
      return;
    }

    try {
      const { error } = await this.client.auth.signInWithOtp({ email });
      if (error) {
        this.showAlert(error.message);
      } else {
        this.showAlert('Magic login link dispatched to your inbox!', false);
      }
    } catch (err) {
      this.showAlert(err.message || 'Failed to dispatch magic link.');
    }
  }

  async signOut() {
    if (this.client) {
      await this.client.auth.signOut().catch(() => {});
    }
    this.setUser(null);
    if (typeof showStatusToast === 'function') {
      showStatusToast('Signed out from cloud session.');
    }
  }

  markDirty() {
    this.isDirty = true;
    this.updateStatusBadge('saving', 'Saving...');
    if (this.syncTimeout) clearTimeout(this.syncTimeout);
    // Debounced automatic auto-save (1.5 seconds)
    this.syncTimeout = setTimeout(() => {
      this.syncNow();
    }, 1500);
  }

  async syncNow() {
    if (!this.user || !this.client) {
      this.isDirty = false;
      this.updateStatusBadge('offline', this.user ? 'Synced' : 'Local Only');
      return;
    }

    try {
      this.updateStatusBadge('saving', 'Syncing...');
      const payload = typeof buildFullSyncPayloadObject === 'function'
        ? buildFullSyncPayloadObject()
        : { characters: (window.state && window.state.characters) || [] };

      const { error } = await this.client
        .from('hesavi_user_data')
        .upsert({
          user_id: this.user.id,
          payload,
          updated_at: new Date().toISOString()
        });

      if (error) throw error;
      this.isDirty = false;
      this.updateStatusBadge('synced', 'Synced');
    } catch (err) {
      console.warn('Sync failed:', err);
      this.updateStatusBadge('error', 'Sync Failed');
    }
  }

  async pullRemoteChanges() {
    if (!this.user || !this.client) return;
    try {
      const { data, error } = await this.client
        .from('hesavi_user_data')
        .select('payload, updated_at')
        .eq('user_id', this.user.id)
        .single();

      if (error && error.code !== 'PGRST116') throw error;
      if (data && data.payload) {
        if (typeof importCharactersFromJsonString === 'function') {
          importCharactersFromJsonString(JSON.stringify(data.payload), 'merge');
        }
      }
      this.updateStatusBadge('synced', 'Synced');
    } catch (err) {
      console.warn('Pull remote changes failed:', err);
    }
  }

  updateStatusBadge(stateType, labelText) {
    if (!this.statusEl) this.statusEl = document.getElementById('hesavi-sync-status');
    if (!this.statusEl) return;

    this.statusEl.textContent = labelText;
    if (stateType === 'synced') {
      this.statusEl.className = 'px-2 py-0.5 rounded-full text-[10px] font-semibold border border-emerald-500/60 bg-emerald-950/40 text-emerald-300 inline-flex items-center justify-center text-center leading-tight';
    } else if (stateType === 'saving') {
      this.statusEl.className = 'px-2 py-0.5 rounded-full text-[10px] font-semibold border border-amber-500/60 bg-amber-950/40 text-amber-300 animate-pulse inline-flex items-center justify-center text-center leading-tight';
    } else if (stateType === 'error') {
      this.statusEl.className = 'px-2 py-0.5 rounded-full text-[10px] font-semibold border border-rose-500/60 bg-rose-950/40 text-rose-300 inline-flex items-center justify-center text-center leading-tight';
    } else {
      this.statusEl.className = 'px-2 py-0.5 rounded-full text-[10px] font-semibold border border-slate-600 bg-slate-800/40 text-slate-400 inline-flex items-center justify-center text-center leading-tight';
    }
  }
}

// Instantiate and expose globally
window.SyncManager = new HesaviSyncManager();
export default window.SyncManager;
