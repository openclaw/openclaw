// One head script initializes the theme before paint, then enhances server-rendered content.
export const REPORT_SCRIPT = `(() => {
  const root = document.documentElement;
  const query = matchMedia('(prefers-color-scheme: light)');
  const storedTheme = () => {
    try { const value = localStorage.getItem('theme'); return value === 'light' || value === 'dark' ? value : ''; } catch { return ''; }
  };
  const fragmentTheme = () => {
    const value = new URLSearchParams(location.hash.slice(1)).get('theme');
    return value === 'light' || value === 'dark' ? value : '';
  };
  root.dataset.theme = fragmentTheme() || storedTheme() || (query.matches ? 'light' : 'dark');
  document.addEventListener('DOMContentLoaded', () => {
    root.dataset.js = 'true';
    const applyTheme = (theme, persist) => {
      root.dataset.theme = theme;
      if (persist) {
        try { localStorage.setItem('theme', theme); } catch { /* Opaque-origin frames retain the theme through links instead. */ }
        history.replaceState(history.state, '', '#theme=' + theme);
      }
      // Opaque-origin frames cannot use storage; carry their choice through report links.
      const basePath = root.dataset.reportBasePath;
      for (const link of document.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href');
        const target = new URL(href, location.href);
        const internal = target.origin === location.origin &&
          (target.pathname === basePath || target.pathname.startsWith(basePath + '/'));
        if (internal || link.hasAttribute('data-report-open-window')) {
          link.setAttribute('href', href.split('#')[0] + '#theme=' + theme);
        }
      }
      for (const button of document.querySelectorAll('[data-theme-toggle]')) {
        button.setAttribute('aria-label', 'Switch to ' + (theme === 'light' ? 'dark' : 'light') + ' theme');
      }
    };
    applyTheme(root.dataset.theme, false);
    document.querySelector('[data-report-refresh]')?.addEventListener('click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const from = history.state?.reportFrom;
      if (from) {
        const fragment = new URLSearchParams(location.hash.slice(1));
        fragment.set('report-return', JSON.stringify({ from }));
        history.replaceState(history.state, '', '#' + fragment);
      }
      location.reload();
    });
    for (const link of document.querySelectorAll('[data-work-session-key]')) {
      link.addEventListener('click', event => {
        if (window.parent === window || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        // The authenticated host frame owns navigation; do not weaken its sandbox.
        window.parent.postMessage({type: 'openclaw-plugin-session-open', sessionKey: link.dataset.workSessionKey, ...(link.dataset.workSessionAgent ? {agentId: link.dataset.workSessionAgent} : {})}, location.origin);
      });
    }
    query.addEventListener('change', event => { if (!fragmentTheme() && !storedTheme()) applyTheme(event.matches ? 'light' : 'dark', false); });
    for (const button of document.querySelectorAll('[data-theme-toggle]')) {
      button.addEventListener('click', () => applyTheme(root.dataset.theme === 'light' ? 'dark' : 'light', true));
    }
    const relative = new Intl.RelativeTimeFormat('en', {numeric:'auto'});
    const units = [['year',31536000000],['month',2592000000],['week',604800000],['day',86400000],['hour',3600000],['minute',60000],['second',1000]];
    const refresh = () => {
      for (const node of document.querySelectorAll('[data-relative-time]')) {
        const diff = Date.parse(node.getAttribute('datetime')) - Date.now();
        if (!Number.isFinite(diff)) continue;
        const [unit, ms] = units.find(([unit, ms]) => Math.abs(diff) >= ms || unit === 'second');
        node.textContent = relative.format(Math.round(diff / ms), unit);
      }
      for (const node of document.querySelectorAll('[data-day-countdown]')) {
        const until = Date.parse(node.dataset.until);
        if (!Number.isFinite(until)) continue;
        const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60000));
        const remaining = minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : minutes + 'm';
        const close = new Date(until).toISOString().slice(11,16) + ' UTC';
        node.textContent = until <= Date.now() ? 'day closed at ' + close : 'closes in ' + remaining + ' (' + close + ')';
      }
    };
    refresh();
    setInterval(refresh, 60000);
    const nav = document.querySelector('.site-nav');
    const scrolled = () => { if (nav) nav.dataset.scrolled = window.scrollY > 0 ? 'true' : 'false'; };
    scrolled();
    window.addEventListener('scroll', scrolled, {passive:true});
    for (const button of document.querySelectorAll('[data-toggle]')) {
      const list = document.querySelector('[data-list="' + button.dataset.toggle + '"]');
      if (!list) continue;
      button.addEventListener('click', () => {
        const rows = [...list.querySelectorAll('[data-extra]')];
        const show = rows.some(row => row.hidden);
        for (const row of rows) row.hidden = !show;
        button.setAttribute('aria-expanded', String(show));
        button.textContent = show ? 'Show latest only' : 'Show all ' + list.querySelectorAll('.row').length;
      });
    }
    const filter = document.querySelector('[data-maintainer-filter]');
    const status = document.querySelector('[data-maintainer-filter-status]');
    const empty = document.querySelector('[data-maintainer-filter-empty]');
    if (filter) {
      const applyFilter = () => {
        const value = filter.value.trim().replace(/^@/, '').toLocaleLowerCase();
        const rows = [...document.querySelectorAll('[data-maintainer-search]')];
        for (const row of rows) row.hidden = !row.dataset.maintainerSearch.toLocaleLowerCase().includes(value);
        const shown = rows.filter(row => !row.hidden).length;
        if (status) status.textContent = shown + ' of ' + rows.length + ' members shown';
        if (empty) empty.hidden = shown > 0;
      };
      const params = new URLSearchParams(location.search);
      filter.value = params.get('person') || params.get('q') || '';
      filter.addEventListener('input', applyFilter);
      applyFilter();
    }
    const quiet = document.querySelector('[data-hide-inactive-toggle]');
    const syncQuiet = () => {
      if (quiet) root.dataset.peopleHideInactive = String(quiet.checked);
    };
    quiet?.addEventListener('change', () => {
      syncQuiet();
      const opener = history.state?.reportOpener;
      if (opener) history.replaceState({ ...history.state, reportOpener: { ...opener, quiet: quiet.checked } }, '');
    });

    const path = location.pathname + location.search;
    const hash = new URLSearchParams(location.hash.slice(1));
    const navigationType = performance.getEntriesByType('navigation')[0]?.type;
    let arriving;
    if (hash.has('report-return')) {
      try {
        if (navigationType === 'navigate' || navigationType === 'reload') arriving = JSON.parse(hash.get('report-return'));
      } catch {}
      history.replaceState({ ...history.state, reportFrom: arriving?.from }, '', '#theme=' + root.dataset.theme);
    }
    let restore = navigationType === 'navigate' ? arriving?.restore : undefined;
    window.addEventListener('pageshow', (event) => {
      const explicit = restore;
      restore = undefined;
      const opener = event.persisted || navigationType === 'back_forward' ? history.state?.reportOpener : undefined;
      requestAnimationFrame(() => {
        const target = explicit || opener;
        const link = target?.path === path ? document.getElementById(target.id) : null;
        if (quiet && link && typeof target.quiet === 'boolean') quiet.checked = target.quiet;
        syncQuiet();
        if (!link || !document.hasFocus() || document.activeElement !== document.body) return;
        if (explicit && Number.isFinite(target.y)) window.scrollTo(0, target.y);
        link.focus({ preventScroll: true });
      });
    });

    document.addEventListener('click', (event) => {
      const link = event.target.closest('a[data-report-nav]');
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const destination = new URL(link.href);
      const from = history.state?.reportFrom;
      let next;
      if (link.dataset.reportNav === 'open') {
        const opener = { path, id: link.id, y: scrollY, quiet: quiet?.checked, from };
        history.replaceState({ ...history.state, reportOpener: opener }, '');
        next = { from: opener };
      } else if (link.dataset.reportNav === 'page' && from) {
        next = { from };
      } else if (link.dataset.reportNav === 'return' && from?.path === destination.pathname + destination.search) {
        next = { from: from.from, restore: from };
      }
      if (next) {
        const fragment = new URLSearchParams(destination.hash.slice(1));
        fragment.set('report-return', JSON.stringify(next));
        destination.hash = fragment.toString();
        event.preventDefault();
        location.assign(destination.href);
      }
    });
  });
})();`;
