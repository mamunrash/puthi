/* ════════════════════════════════════════════════════════════════════════
   PUTHI — CORE MODULE (v2)
   IndexedDB store, shared state, event bus, navigation, command palette.
   ══════════════════════════════════════════════════════════════════════ */

(function (global) {
  'use strict';

  const DB_NAME = 'puthi-db';
  const DB_VERSION = 1;
  const STORE_PROJECTS = 'projects';
  const STORE_FOLIOS = 'folios';
  const STORE_SETTINGS = 'settings';

  let _db = null;
  let _activeProjectId = null;
  const _listeners = {};

  function on(event, handler) { (_listeners[event] = _listeners[event] || []).push(handler); }
  function off(event, handler) {
    if (!_listeners[event]) return;
    _listeners[event] = _listeners[event].filter(h => h !== handler);
  }
  function emit(event, payload) {
    (_listeners[event] || []).forEach(h => { try { h(payload); } catch (e) {} });
    try { localStorage.setItem('puthi-event', JSON.stringify({ event, payload, t: Date.now() })); } catch (e) {}
  }
  window.addEventListener('storage', (e) => {
    if (e.key !== 'puthi-event' || !e.newValue) return;
    try {
      const { event, payload } = JSON.parse(e.newValue);
      (_listeners[event] || []).forEach(h => { try { h(payload); } catch (e) {} });
    } catch (e) {}
  });

  function openDB() {
    return new Promise((resolve, reject) => {
      if (_db) return resolve(_db);
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          const s = db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
          s.createIndex('updated', 'updated');
          s.createIndex('name', 'name');
        }
        if (!db.objectStoreNames.contains(STORE_FOLIOS)) {
          const s = db.createObjectStore(STORE_FOLIOS, { keyPath: 'id' });
          s.createIndex('projectId', 'projectId');
        }
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => { _db = req.result; resolve(_db); };
      req.onerror = () => reject(req.error);
    });
  }
  function tx(stores, mode) { return openDB().then(db => db.transaction(stores, mode)); }
  function asPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function newId(prefix) { return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
  function now() { return new Date().toISOString(); }

  /* PROJECTS */
  async function listProjects() {
    const t = await tx(STORE_PROJECTS, 'readonly');
    const ps = await asPromise(t.objectStore(STORE_PROJECTS).getAll());
    return ps.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  }
  async function getProject(id) {
    if (!id) return null;
    const t = await tx(STORE_PROJECTS, 'readonly');
    return asPromise(t.objectStore(STORE_PROJECTS).get(id));
  }
  async function saveProject(p) {
    if (!p.id) p.id = newId('proj');
    if (!p.created) p.created = now();
    p.updated = now();
    const t = await tx(STORE_PROJECTS, 'readwrite');
    await asPromise(t.objectStore(STORE_PROJECTS).put(p));
    emit('project:saved', p);
    return p;
  }
  async function deleteProject(id) {
    const folios = await listFolios(id);
    const t = await tx([STORE_PROJECTS, STORE_FOLIOS], 'readwrite');
    folios.forEach(f => t.objectStore(STORE_FOLIOS).delete(f.id));
    t.objectStore(STORE_PROJECTS).delete(id);
    await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
    if (_activeProjectId === id) await setActiveProject(null);
    emit('project:deleted', { id });
  }
  async function getActiveProjectId() {
    if (_activeProjectId) return _activeProjectId;
    const t = await tx(STORE_SETTINGS, 'readonly');
    const r = await asPromise(t.objectStore(STORE_SETTINGS).get('activeProject'));
    _activeProjectId = r ? r.value : null;
    return _activeProjectId;
  }
  async function setActiveProject(id) {
    _activeProjectId = id;
    const t = await tx(STORE_SETTINGS, 'readwrite');
    await asPromise(t.objectStore(STORE_SETTINGS).put({ key: 'activeProject', value: id }));
    emit('project:active', { id });
  }
  async function getActiveProject() { const id = await getActiveProjectId(); return id ? getProject(id) : null; }

  /* FOLIOS */
  async function listFolios(projectId) {
    const t = await tx(STORE_FOLIOS, 'readonly');
    const all = await asPromise(t.objectStore(STORE_FOLIOS).index('projectId').getAll(projectId));
    return all.sort((a, b) => (a.order || 0) - (b.order || 0));
  }
  async function getFolio(id) { const t = await tx(STORE_FOLIOS, 'readonly'); return asPromise(t.objectStore(STORE_FOLIOS).get(id)); }
  async function saveFolio(f) {
    if (!f.id) f.id = newId('folio');
    f.updated = now();
    const t = await tx(STORE_FOLIOS, 'readwrite');
    await asPromise(t.objectStore(STORE_FOLIOS).put(f));
    emit('folio:saved', f);
    return f;
  }
  async function deleteFolio(id) {
    const t = await tx(STORE_FOLIOS, 'readwrite');
    await asPromise(t.objectStore(STORE_FOLIOS).delete(id));
    emit('folio:deleted', { id });
  }
  async function addFolios(projectId, files) {
    const existing = await listFolios(projectId);
    let order = existing.length;
    const created = [];
    for (const file of files) {
      const folio = {
        id: newId('folio'), projectId, order: order++,
        name: file.name || `Folio ${order}`,
        imageBlob: file, regions: [], created: now(), updated: now()
      };
      await saveFolio(folio); created.push(folio);
    }
    const p = await getProject(projectId);
    if (p) await saveProject(p);
    return created;
  }

  /* SETTINGS */
  async function getSetting(key, fallback) {
    const t = await tx(STORE_SETTINGS, 'readonly');
    const r = await asPromise(t.objectStore(STORE_SETTINGS).get(key));
    return r ? r.value : fallback;
  }
  async function setSetting(key, value) {
    const t = await tx(STORE_SETTINGS, 'readwrite');
    await asPromise(t.objectStore(STORE_SETTINGS).put({ key, value }));
    emit('setting:changed', { key, value });
  }

  /* TAGS (configurable colors) */
  const DEFAULT_TAGS = [
    { key: 'normal',    label: 'Normal',         description: 'Standard readable text',           color: '#16A34A' },
    { key: 'error',     label: 'Spelling Error', description: 'Non-standard or corrupt spelling', color: '#DC2626' },
    { key: 'lacuna',    label: 'Lacuna',         description: 'Missing or illegible text',        color: '#CA8A04' },
    { key: 'emend',     label: 'Emendation',     description: 'Editorial correction proposed',    color: '#2563EB' },
    { key: 'abbrev',    label: 'Abbreviation',   description: 'Abbreviated form with expansion',  color: '#7C3AED' },
    { key: 'proper',    label: 'Proper Noun',    description: 'Person, place, deity name',        color: '#DB2777' },
    { key: 'uncertain', label: 'Uncertain',      description: 'Transcription not confident',      color: '#71717A' }
  ];
  async function getTags() {
    const s = await getSetting('tags');
    return s && Array.isArray(s) && s.length ? s : DEFAULT_TAGS;
  }
  async function setTags(tags) { await setSetting('tags', tags); }

  /* TERMS (region types, scripts, confidence labels) */
  const DEFAULT_TERMS = {
    region_types: [
      { key: 'word', label: 'Word' }, { key: 'line', label: 'Line' },
      { key: 'paragraph', label: 'Paragraph' }, { key: 'margin_note', label: 'Margin Note' },
      { key: 'illustration', label: 'Illustration' }, { key: 'colophon', label: 'Colophon' }
    ],
    scripts: [
      { key: 'bengali', label: 'Bengali' }, { key: 'devanagari', label: 'Devanagari' },
      { key: 'arabic', label: 'Arabic / Persian' }, { key: 'sylheti', label: 'Sylheti Nagri' },
      { key: 'other', label: 'Other' }
    ],
    confidence: [
      { key: 'high', label: 'High' }, { key: 'medium', label: 'Medium' }, { key: 'low', label: 'Low' }
    ]
  };
  async function getTerms() {
    const s = await getSetting('terms');
    if (!s) return DEFAULT_TERMS;
    return {
      region_types: s.region_types && s.region_types.length ? s.region_types : DEFAULT_TERMS.region_types,
      scripts:      s.scripts      && s.scripts.length      ? s.scripts      : DEFAULT_TERMS.scripts,
      confidence:   s.confidence   && s.confidence.length   ? s.confidence   : DEFAULT_TERMS.confidence
    };
  }
  async function setTerms(terms) { await setSetting('terms', terms); }

  /* DISPLAY */
  const DEFAULT_DISPLAY = {
    overlayTextByDefault: false, showLabelsByDefault: true, autoSwitchToSelect: true,
    panelLayout: 'right',
    highlighterOpacity: 0.18,
    highlighterRadius: 4,
    highlighterUseTagColor: true,
    highlighterFillColor: '#D4A017',
    highlighterOutlineColor: '#D4A017',
    highlighterOutlineWidth: 1.5
  };
  async function getDisplay() { const s = await getSetting('display'); return { ...DEFAULT_DISPLAY, ...(s || {}) }; }
  async function setDisplay(d) { await setSetting('display', d); }

  /* Normalize region: ensure `tags` is always an array (handles legacy single-tag) */
  function normalizeRegion(r) {
    if (!Array.isArray(r.tags)) r.tags = r.tag ? [r.tag] : ['normal'];
    if (!r.tags.length) r.tags = ['normal'];
    return r;
  }
  function regionColor(region, tags) {
    const list = Array.isArray(region.tags) ? region.tags : (region.tag ? [region.tag] : ['normal']);
    if (!list.length) return '#71717A';
    const t = tags.find(t => t.key === list[0]);
    return t?.color || '#71717A';
  }
  function regionAllColors(region, tags) {
    const list = Array.isArray(region.tags) ? region.tags : (region.tag ? [region.tag] : ['normal']);
    return list.map(key => {
      const t = tags.find(t => t.key === key);
      return t?.color || '#71717A';
    });
  }

  function hexToRgba(hex, alpha) {
    const m = hex.replace('#', '');
    const r = parseInt(m.slice(0, 2), 16) || 0;
    const g = parseInt(m.slice(2, 4), 16) || 0;
    const b = parseInt(m.slice(4, 6), 16) || 0;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y,     x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x,     y + h, rr);
    ctx.arcTo(x,     y + h, x,     y,     rr);
    ctx.arcTo(x,     y,     x + w, y,     rr);
    ctx.closePath();
  }

  function formatDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso); const n = new Date();
    const diff = (n - d) / 1000;
    if (diff < 60) return 'Just now';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    if (diff < 86400 * 7) return Math.floor(diff / 86400) + 'd ago';
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function tagClass(tag) { return 'tag-' + (tag || 'uncertain'); }
  async function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  function ensureToastStack() {
    let s = document.querySelector('.toast-stack');
    if (!s) { s = document.createElement('div'); s.className = 'toast-stack'; document.body.appendChild(s); }
    return s;
  }
  function toast(message, options) {
    const opts = options || {};
    const stack = ensureToastStack();
    const el = document.createElement('div');
    el.className = 'toast' + (opts.type ? ' toast-' + opts.type : '');
    el.textContent = message;
    stack.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, opts.duration || 2800);
  }

  const NAV_ITEMS = [
    { href: 'home.html', label: 'Home' },
    { href: 'projects.html', label: 'Projects' },
    { href: 'editor.html', label: 'Editor' },
    { href: 'data.html', label: 'Data Panel' },
    { href: 'settings.html', label: 'Settings' }
  ];
  function buildNav(active) {
    return `<nav class="nav">
      <a class="nav-brand" href="home.html" aria-label="Puthi home">
        <img src="logo.svg" alt="" class="brand-logo">
        <span>Puthi</span>
      </a>
      <div class="nav-links">
        ${NAV_ITEMS.map(i => `<a class="nav-link${i.href === active ? ' active' : ''}" href="${i.href}">${i.label}</a>`).join('')}
      </div>
      <div class="nav-right">
        <button class="icon-btn" id="cmdOpen" title="Command palette (Ctrl/⌘ K)" aria-label="Command palette">
          <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        </button>
        <a class="btn btn-primary btn-sm" href="editor.html">Open editor</a>
      </div>
    </nav>`;
  }
  function mountNav(active) {
    const slot = document.getElementById('nav-slot');
    if (slot) slot.outerHTML = buildNav(active);
    initCommandPalette();
  }

  function buildFooter() {
    return `<footer class="footer">
      <div class="container footer-inner">
        <div class="footer-brand">
          <img src="logo.svg" alt="" class="footer-logo">
          <div>
            <div class="footer-name">Puthi</div>
            <div class="footer-tag">Manuscript Annotation Platform · Free to use</div>
          </div>
        </div>
        <nav class="footer-links">
          <a href="about.html">About</a>
          <a href="help.html">Help</a>
          <a href="settings.html">Settings</a>
          <a href="mailto:mamunbd@juniv.edu">Contact</a>
        </nav>
        <div class="footer-meta">v0.2 · Offline-first</div>
      </div>
    </footer>`;
  }
  function mountFooter() {
    const slot = document.getElementById('footer-slot');
    if (slot) slot.outerHTML = buildFooter();
  }

  function initCommandPalette() {
    if (document.getElementById('cmdOverlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'cmdOverlay'; overlay.className = 'cmd-overlay';
    overlay.innerHTML = `<div class="cmd-palette" role="dialog" aria-label="Command palette">
      <div class="cmd-input-wrap">
        <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input class="cmd-input" id="cmdInput" placeholder="Type a command or search..." autocomplete="off">
      </div>
      <div class="cmd-results" id="cmdResults"></div>
    </div>`;
    document.body.appendChild(overlay);

    const commands = [
      { label: 'Go to Home', icon: 'home', action: () => location.href = 'home.html', shortcut: 'g h' },
      { label: 'Go to Projects', icon: 'folder', action: () => location.href = 'projects.html', shortcut: 'g p' },
      { label: 'Open Editor', icon: 'edit', action: () => location.href = 'editor.html', shortcut: 'g e' },
      { label: 'Go to Data Panel', icon: 'database', action: () => location.href = 'data.html', shortcut: 'g d' },
      { label: 'Open Settings', icon: 'cog', action: () => location.href = 'settings.html', shortcut: 'g s' },
      { label: 'Help', icon: 'help', action: () => location.href = 'help.html' },
      { label: 'About', icon: 'info', action: () => location.href = 'about.html' },
      { label: 'New Project', icon: 'plus', action: () => location.href = 'projects.html?new=1' }
    ];
    const iconSvg = {
      home: '<svg viewBox="0 0 24 24"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
      folder: '<svg viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
      database: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5"/></svg>',
      edit: '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
      cog: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
      help: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
      info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
      plus: '<svg viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>'
    };
    const input = overlay.querySelector('#cmdInput');
    const results = overlay.querySelector('#cmdResults');
    let selectedIdx = 0;
    function renderResults() {
      const q = input.value.toLowerCase();
      const filtered = commands.filter(c => c.label.toLowerCase().includes(q));
      results.innerHTML = filtered.map((c, i) => `<div class="cmd-item${i === selectedIdx ? ' selected' : ''}" data-idx="${i}">${iconSvg[c.icon] || ''}<span>${c.label}</span>${c.shortcut ? `<kbd>${c.shortcut}</kbd>` : ''}</div>`).join('') || '<div class="empty" style="padding:24px"><p class="text-muted text-sm">No commands match</p></div>';
      results.querySelectorAll('.cmd-item').forEach(el => el.addEventListener('click', () => filtered[+el.dataset.idx].action()));
      window._cmdFiltered = filtered;
    }
    function openCmd() { overlay.classList.add('open'); input.value = ''; selectedIdx = 0; renderResults(); setTimeout(() => input.focus(), 50); }
    function closeCmd() { overlay.classList.remove('open'); }
    input.addEventListener('input', () => { selectedIdx = 0; renderResults(); });
    input.addEventListener('keydown', (e) => {
      const filt = window._cmdFiltered || [];
      if (e.key === 'ArrowDown') { selectedIdx = Math.min(selectedIdx + 1, filt.length - 1); renderResults(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { selectedIdx = Math.max(selectedIdx - 1, 0); renderResults(); e.preventDefault(); }
      else if (e.key === 'Enter') { if (filt[selectedIdx]) filt[selectedIdx].action(); }
      else if (e.key === 'Escape') closeCmd();
    });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCmd(); });
    document.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); openCmd(); } });
    document.getElementById('cmdOpen')?.addEventListener('click', openCmd);
    Puthi._openCmd = openCmd;
  }

  global.Puthi = {
    on, off, emit,
    listProjects, getProject, saveProject, deleteProject,
    getActiveProject, getActiveProjectId, setActiveProject,
    listFolios, getFolio, saveFolio, deleteFolio, addFolios,
    getSetting, setSetting,
    getTags, setTags, DEFAULT_TAGS,
    getTerms, setTerms, DEFAULT_TERMS,
    getDisplay, setDisplay, DEFAULT_DISPLAY,
    newId, now, formatDate, tagClass, blobToDataURL,
    normalizeRegion, regionColor, regionAllColors, hexToRgba, roundRect,
    toast,
    mountNav, mountFooter
  };
})(window);
