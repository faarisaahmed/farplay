// Lets Farplay be added to a phone's home screen, where it opens full screen like an app: registers the small service
// worker (sw.js) that makes that possible and, on phones and tablets, offers to install (Android: an Install button;
// iPhone and iPad: Share › Add to Home Screen). Loaded by every page; no imports, no state beyond "not now".
(() => {
  'use strict';
  const DISMISSED = 'farplay.install.dismissed.v1';
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* not remembered */ } },
  };
  let embedded = true;
  try { embedded = window.top !== window; } catch { /* a cross-origin parent */ }

  let deferred = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferred = e;
    showInstall();
  });
  window.addEventListener('appinstalled', () => { deferred = null; document.getElementById('farplayInstall')?.remove(); });

  if ('serviceWorker' in navigator && location.protocol === 'https:' && !embedded) {
    navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => { /* still a website */ });
  }

  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ios = () => /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function showInstall() {
    if (embedded || standalone() || store.get(DISMISSED) || document.getElementById('farplayInstall')) return;
    if (!matchMedia('(pointer: coarse)').matches) return; // phones and tablets
    const canPrompt = !!deferred;
    if (!canPrompt && !ios()) return;
    const header = document.querySelector('header.site');
    if (!header) return;
    const box = document.createElement('aside');
    box.id = 'farplayInstall';
    box.className = 'install-offer';
    box.setAttribute('aria-label', 'Keep Farplay handy');
    const icon = document.createElement('img');
    icon.src = 'img/app-192.png';
    icon.alt = '';
    icon.width = icon.height = 40;
    const text = document.createElement('div');
    const title = document.createElement('b');
    title.textContent = 'Keep Farplay next to your games';
    const how = document.createElement('span');
    how.textContent = canPrompt ? 'It gets its own icon, and the browser bars disappear.'
      : 'Open the Share menu and pick "Add to Home Screen": its own icon, and no browser bars.';
    text.append(title, how);
    box.append(icon, text);
    if (canPrompt) {
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'btn primary small';
      go.textContent = 'Add it';
      go.addEventListener('click', async () => {
        const prompt = deferred;
        deferred = null;
        if (!prompt) return;
        prompt.prompt();
        try { await prompt.userChoice; } catch { /* closed */ }
        box.remove();
      });
      box.append(go);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.setAttribute('aria-label', 'Not now');
    close.textContent = '×';
    close.addEventListener('click', () => { store.set(DISMISSED, '1'); box.remove(); });
    box.append(close);
    header.after(box);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showInstall, { once: true });
  else showInstall();
})();
