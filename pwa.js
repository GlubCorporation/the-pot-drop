// Loaded on every page: installing the site as an app, and one-time notices.

// Installing: registers the service worker (sw.js) and shows the header's
// Install button when the browser can install the site. iPhones and iPads
// can't be asked from a page, so there the button explains how (Share, then
// Add to Home Screen).
(() => {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  const button = document.getElementById('install-app');
  if (!button) return;
  const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPads report as Macs
  let prompt = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // our button instead of the browser's own banner
    prompt = e;
    button.hidden = installed();
  });
  window.addEventListener('appinstalled', () => { button.hidden = true; });
  if (ios && !installed()) button.hidden = false;

  button.addEventListener('click', async () => {
    if (prompt) {
      prompt.prompt();
      const { outcome } = await prompt.userChoice;
      prompt = null;
      if (outcome === 'accepted') button.hidden = true;
      return;
    }
    if (!ios) return;
    let tip = document.getElementById('install-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.id = 'install-tip';
      tip.className = 'install-tip';
      tip.setAttribute('role', 'status');
      tip.innerHTML = 'To install: tap <strong>Share</strong> <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M6 11v9h12v-9"/></svg> in Safari, then <strong>Add to Home Screen</strong>.';
      document.body.append(tip);
    }
    tip.hidden = false;
    clearTimeout(tip.timer);
    tip.timer = setTimeout(() => { tip.hidden = true; }, 8000);
  });
})();

// One-time notices, under the header. Each shows until it's closed, or until
// the visitor goes where it points, and then never again in that browser.
// To announce something new, give the notice a new id.
(() => {
  const KEY = 'potdrop.notices'; // ids of the notices already seen
  const notice = {
    id: 'board-open',
    title: 'New: the message board.',
    text: 'Talk deals, stores and drops with other shoppers. No account needed, just pick a name.',
    action: 'Open the board',
    href: 'board.html',
    icon: '<path d="M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5z"/>',
  };

  // The published copy only has a board once publishing gives it the address.
  const root = document.documentElement;
  if (root.hasAttribute('data-static') && !root.hasAttribute('data-board')) return;

  let seen;
  try {
    seen = JSON.parse(localStorage.getItem(KEY) ?? '[]');
  } catch {
    return; // no way to remember a close, so don't show something that can't stay closed
  }
  if (!Array.isArray(seen)) seen = [];
  if (seen.includes(notice.id)) return;
  const markSeen = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify([...new Set([...seen, notice.id])]));
    } catch { /* it shows again next visit */ }
  };

  // Already on the page it points to: that counts as seeing it.
  if (location.pathname.endsWith(`/${notice.href}`)) return markSeen();
  const header = document.querySelector('.topbar');
  if (!header) return;

  const box = document.createElement('aside');
  box.className = 'site-notice';
  box.setAttribute('aria-label', 'Announcement');
  box.innerHTML = `<div class="site-notice-inner">
    <span class="site-notice-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${notice.icon}</svg></span>
    <p class="site-notice-text"><strong></strong> <span></span></p>
    <a class="btn site-notice-go"></a>
    <button type="button" class="site-notice-close" aria-label="Close this notice" title="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
  </div>`;
  box.querySelector('strong').textContent = notice.title;
  box.querySelector('.site-notice-text span').textContent = notice.text;
  const go = box.querySelector('.site-notice-go');
  go.textContent = notice.action;
  go.href = notice.href;
  go.addEventListener('click', markSeen);
  box.querySelector('.site-notice-close').addEventListener('click', () => {
    markSeen();
    box.remove();
  });
  header.after(box);
})();
