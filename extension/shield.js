// ARGUS Incoming Comment Shield: scans visible comments on feeds (YouTube, Instagram, Reddit,
// X, demo pages) and blurs/collapses abusive or harassing replies on the viewer's screen, while
// tracking repeat harassers by handle.
(() => {
  if (window.__argusShieldLoaded) return;
  window.__argusShieldLoaded = true;
  if (document.querySelector('meta[name="argus-page"]')) return;

  const HOSTS = [
    [/(^|\.)youtube\.com$/, 'youtube'], [/(^|\.)reddit\.com$/, 'reddit'],
    [/(^|\.)instagram\.com$/, 'instagram'], [/(^|\.)(x|twitter)\.com$/, 'x'],
    [/(^|\.)facebook\.com$/, 'facebook'], [/(^|\.)linkedin\.com$/, 'linkedin'],
  ];
  const DEMO = /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? document.querySelector('meta[name="argus-demo-site"]')?.content : null;
  const SITE = window.__ARGUS_SITE || DEMO || (HOSTS.find(([re]) => re.test(location.hostname))?.[1] || 'web');

  let shieldOn = true;
  let siteOff = false;
  chrome.storage?.sync?.get(['shield', 'offSites']).then(v => {
    shieldOn = v.shield !== false;
    siteOff = (v.offSites || []).includes(location.hostname);
    if (shieldOn && !siteOff) scanSoon();
  }).catch(() => {});
  chrome.storage?.onChanged?.addListener(ch => {
    if (ch.shield) shieldOn = ch.shield.newValue !== false;
    if (ch.offSites) siteOff = (ch.offSites.newValue || []).includes(location.hostname);
    if (shieldOn && !siteOff) scanSoon();
  });

  const style = document.createElement('style');
  style.textContent = `
    .argus-shield-blur { filter: blur(6px); user-select: none; transition: filter .15s ease; }
    .argus-shield-bar { display: inline-flex; align-items: center; gap: 8px; margin: 4px 0; padding: 4px 10px;
      border-radius: 999px; background: #fef2f2; color: #991b1b; border: 1px solid #fecaca;
      font: 600 12px/1.3 'Segoe UI', system-ui, sans-serif; }
    .argus-shield-bar button { border: 1px solid #fca5a5; background: #fff; color: #991b1b; border-radius: 999px;
      padding: 2px 8px; font: 600 11.5px 'Segoe UI', system-ui, sans-serif; cursor: pointer; }
  `;
  document.documentElement.appendChild(style);

  const SELECTORS = '#comments .comment, ytd-comment-renderer, shreddit-comment, [data-argus-comment]';
  const scanned = new WeakSet();
  const inFlight = new WeakSet();
  let timer = 0;

  function extract(el) {
    if (el.matches('ytd-comment-renderer')) {
      const author = el.querySelector('#author-text')?.textContent?.trim() || '';
      const bodyEl = el.querySelector('#content-text');
      return { author, bodyEl, text: bodyEl?.innerText?.trim() || '' };
    }
    if (el.matches('shreddit-comment')) {
      const author = el.getAttribute('author') || '';
      const bodyEl = el.querySelector('[slot="comment"]');
      return { author, bodyEl, text: bodyEl?.innerText?.trim() || '' };
    }
    const author = el.querySelector('b, strong, [data-author]')?.textContent?.trim() || '';
    const bodyEl = el.querySelector('span, p, [data-text]') || el;
    const text = (bodyEl.innerText || bodyEl.textContent || '').trim();
    return { author, bodyEl, text };
  }

  function shieldItem(el, bodyEl, res) {
    if (!bodyEl || el.querySelector('.argus-shield-bar')) return;
    bodyEl.classList.add('argus-shield-blur');
    const bar = document.createElement('div');
    bar.className = 'argus-shield-bar';
    const detail = res.author_blocked
      ? 'Hidden · Repeat harasser blocked by ARGUS'
      : `Hidden by ARGUS (${res.label || 'Harassment'}${res.author_strikes ? ` · ${res.author_strikes}/3 strikes` : ''})`;
    const textSpan = document.createElement('span');
    textSpan.textContent = `🛡 ${detail}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Show';
    btn.addEventListener('click', () => {
      const hidden = bodyEl.classList.toggle('argus-shield-blur');
      btn.textContent = hidden ? 'Show' : 'Hide';
    });
    bar.append(textSpan, btn);
    bodyEl.parentNode.insertBefore(bar, bodyEl);
  }

  async function runScan() {
    if (!shieldOn || siteOff) return;
    const batch = [];
    const refs = new Map();
    let seq = 0;
    for (const el of document.querySelectorAll(SELECTORS)) {
      if (scanned.has(el) || inFlight.has(el)) continue;
      const { author, bodyEl, text } = extract(el);
      if (!text || text.length < 3 || /^(you|@you)$/i.test(author)) { scanned.add(el); continue; }
      const id = `c-${++seq}`;
      inFlight.add(el);
      batch.push({ id, author, text });
      refs.set(id, { el, bodyEl });
      if (batch.length >= 12) break;
    }
    if (!batch.length) return;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'scanIncoming', site: SITE, comments: batch });
      for (const res of reply?.results || []) {
        const ref = refs.get(res.id);
        if (!ref) continue;
        scanned.add(ref.el);
        inFlight.delete(ref.el);
        if (res.hide) shieldItem(ref.el, ref.bodyEl, res);
      }
    } catch {
      for (const { el } of refs.values()) inFlight.delete(el);
    }
    for (const { el } of refs.values()) { inFlight.delete(el); scanned.add(el); }
  }

  function scanSoon() {
    clearTimeout(timer);
    timer = setTimeout(runScan, 500);
  }

  new MutationObserver(() => { if (shieldOn && !siteOff) scanSoon(); })
    .observe(document.documentElement, { childList: true, subtree: true });
  scanSoon();
})();
