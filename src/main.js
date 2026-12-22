import './styles/app.css';
import './legacy/compendium-app.js';

// PWA Service Worker Registration (active on HTTPS / GitHub Pages and localhost)
if (
  'serviceWorker' in navigator &&
  (window.location.protocol === 'https:' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then((registration) => {
        registration.addEventListener('updatefound', () => {
          const installingWorker = registration.installing;
          if (!installingWorker) return;
          installingWorker.addEventListener('statechange', () => {
            if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
              if (typeof globalThis.showStatusToast === 'function') {
                globalThis.showStatusToast('New app version cached for offline use. Refresh to update.');
              }
            }
          });
        });
      })
      .catch((err) => {
        console.warn('Service Worker registration skipped:', err);
      });
  });
}
