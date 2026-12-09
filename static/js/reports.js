// Workspace controller: conversion review lock, streamlined filter bars, unified search,
// Columns show/hide checklist, header sorting, numbered paging, spacious Roboto graphs & company colour memory.
(function () {
  const PAGE_SIZE = 500;
  let activeBatch = null;
  let batchesCache = [];
  let fullAnalytics = null;
  let graphConfig = null;
  let pendingNavHref = null;
  const charts = {};
  const ranges = { line: 'all', weekly: 'all', sla: 'all' };

  const state = {
    filters: {}, // { columnKey: [values] }
    sort: [], // [{ key, dir }] max 2
    page: 1,
    scope: 'ALL', // "Search in" column
    exact: false,
    year: 'ALL',
    chartPreset: 'all', // all | yesterday | lastMonth | lastYear | custom
    dateFrom: '',
    dateTo: '',
    customMonth: '',
    customYear: '',
    visibleCols: null, // null = all columns shown, array = explicit visible column keys
    columns: [],
    allColumns: [],
    rows: [],
    totalPages: 1,
    filteredRows: 0,
    totalRows: 0,
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    empty: $('workspace-empty'),
    populated: $('workspace-populated'),
    banner: $('pending-review-banner'),
    modal: $('conversion-confirm-modal'),
    modalFilename: $('confirm-modal-filename'),
    overlay: $('upload-overlay'),
    batchSelect: $('batch-select'),
    batchSearch: $('batch-search'),
    yearFilter: $('year-filter'),
    panelSearch: $('panel-table-search'),
  };

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const escRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fmt = (n) => Number(n || 0).toLocaleString();

  function getSearchValue() {
    return (els.panelSearch?.value || '').trim();
  }

  function setSearchValue(val) {
    if (els.panelSearch && els.panelSearch.value !== val) els.panelSearch.value = val;
  }

  function searchTerms() {
    const q = getSearchValue().toLowerCase();
    if (!q) return [];
    return state.exact ? [q] : q.split(/\s+/).filter(Boolean);
  }

  function highlight(text, terms) {
    const t = String(text ?? '');
    if (!terms.length || !t) return esc(t);
    const re = new RegExp('(' + terms.map(escRe).join('|') + ')', 'gi');
    return t.split(re).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
  }

  window.__LEDGERGRID_CONTEXT__ = () =>
    activeBatch
      ? `Workspace | File: ${activeBatch.fileName} | Rows: ${activeBatch.rowCount} | Confirmed: ${activeBatch.isConfirmed}`
      : 'Workspace (empty)';

  window.__APPLY_GRAPH_CONFIG__ = (cfg) => {
    graphConfig = cfg;
    syncCustomizerInputs();
    renderCharts();
  };

  // ---------- strict navigation lock while an unconfirmed upload is being reviewed ----------
  document.querySelectorAll('[data-guard-nav="true"]').forEach((link) => {
    link.addEventListener('click', (e) => {
      if (activeBatch && !activeBatch.isConfirmed && link.getAttribute('href') !== '/reports') {
        e.preventDefault();
        pendingNavHref = link.getAttribute('href');
        if (els.modalFilename) els.modalFilename.textContent = activeBatch.fileName;
        if (els.modal) els.modal.hidden = false;
      }
    });
  });

  window.addEventListener('beforeunload', (e) => {
    if (activeBatch && !activeBatch.isConfirmed) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // ---------- query building & request cancellation ----------
  const inflight = { rows: null, analytics: null, popover: null };
  function nextSignal(slot) {
    if (inflight[slot]) inflight[slot].abort();
    inflight[slot] = new AbortController();
    return inflight[slot].signal;
  }

  function visibleGridColumns() {
    if (!state.allColumns.length) return [];
    if (!Array.isArray(state.visibleCols)) return state.allColumns;
    const visSet = new Set(state.visibleCols);
    const matched = state.allColumns.filter((c) => visSet.has(c.key));
    return matched.length ? matched : state.allColumns;
  }

  function localIsoToday() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function hasActiveChartDateFilter() {
    return Boolean(
      (state.chartPreset && state.chartPreset !== 'all') ||
        state.dateFrom ||
        state.dateTo ||
        state.customMonth ||
        state.customYear,
    );
  }

  function formatChartDateLabel() {
    const months = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    if (state.dateFrom && state.dateTo) {
      return state.dateFrom === state.dateTo
        ? `Date: ${state.dateFrom}`
        : `Range: ${state.dateFrom} to ${state.dateTo}`;
    }
    if (state.dateFrom) return `From: ${state.dateFrom}`;
    if (state.dateTo) return `To: ${state.dateTo}`;
    if (state.customMonth && state.year && state.year !== 'ALL') {
      return `${months[Number(state.customMonth)] || state.customMonth} ${state.year}`;
    }
    if (state.customMonth && state.customYear) {
      return `${months[Number(state.customMonth)] || state.customMonth} ${state.customYear}`;
    }
    if (state.customMonth) return `Month: ${months[Number(state.customMonth)] || state.customMonth}`;
    if (state.customYear) return `Year: ${state.customYear}`;
    if (state.chartPreset === 'yesterday') return 'Yesterday';
    if (state.chartPreset === 'lastWeek') return 'Last Week';
    if (state.chartPreset === 'lastMonth') return 'Last Month';
    if (state.chartPreset === 'lastYear') return 'Last Year';
    return 'All Years';
  }

  function syncChartDateFilterUI() {
    const tabs = $('chart-preset-tabs');
    const activePreset = state.dateFrom || state.dateTo || state.customMonth || state.customYear ? 'custom' : (state.chartPreset || 'all');
    if (tabs) {
      tabs.querySelectorAll('[data-chart-preset]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-chart-preset') === activePreset);
      });
    }
    const df = $('chart-custom-date-from');
    const dt = $('chart-custom-date-to');
    const cm = $('chart-custom-month');
    const cy = $('chart-custom-year');
    if (df && df.value !== (state.dateFrom || '')) df.value = state.dateFrom || '';
    if (dt && dt.value !== (state.dateTo || '')) dt.value = state.dateTo || '';
    if (cm && cm.value !== (state.customMonth || '')) cm.value = state.customMonth || '';
    if (cy) {
      const wantY = state.customYear || (state.year && state.year !== 'ALL' ? state.year : '');
      if (wantY && !Array.from(cy.options).some((o) => o.value === wantY)) {
        const opt = document.createElement('option');
        opt.value = wantY;
        opt.textContent = wantY;
        cy.appendChild(opt);
      }
      if (cy.value !== wantY) cy.value = wantY;
    }
    const resetBtn = $('btn-reset-chart-date');
    if (resetBtn) resetBtn.hidden = !hasActiveChartDateFilter();
    const badge = $('chart-date-scope-badge');
    if (badge) {
      const scopeLabel = hasActiveChartDateFilter()
        ? formatChartDateLabel()
        : state.year && state.year !== 'ALL'
          ? `Year: ${state.year}`
          : 'All Years';
      badge.textContent = scopeLabel;
      badge.classList.toggle('is-active', hasActiveChartDateFilter() || (state.year && state.year !== 'ALL'));
    }
  }

  function buildFilterParams() {
    const exactSingle = state.dateFrom && state.dateFrom === state.dateTo ? state.dateFrom : '';
    return new URLSearchParams({
      q: getSearchValue(),
      qcol: state.scope,
      qmode: state.exact ? 'exact' : 'contains',
      year: state.year || 'ALL',
      chartPreset: state.chartPreset || 'all',
      dateFrom: state.dateFrom || '',
      dateTo: state.dateTo || '',
      customDate: exactSingle,
      customMonth: state.customMonth || '',
      customYear: state.customYear || '',
      refDate: localIsoToday(),
      filters: Object.keys(state.filters).length ? JSON.stringify(state.filters) : '',
      sort1: state.sort[0]?.key || 'ROW_INDEX',
      dir1: state.sort[0]?.dir || 'asc',
      sort2: state.sort[1]?.key || 'NONE',
      dir2: state.sort[1]?.dir || 'asc',
    });
  }

  function buildExportParams() {
    const qs = buildFilterParams();
    const visCols = visibleGridColumns();
    if (visCols.length && visCols.length < state.allColumns.length) {
      qs.set('cols', visCols.map((c) => c.key).join(','));
    }
    return qs;
  }

  async function api(url, optsOrSignal) {
    const opts =
      optsOrSignal && typeof AbortSignal !== 'undefined' && optsOrSignal instanceof AbortSignal
        ? { signal: optsOrSignal }
        : optsOrSignal && typeof optsOrSignal === 'object'
          ? { ...optsOrSignal }
          : {};
    opts.credentials = 'same-origin';
    opts.cache = 'no-store';
    const res = await fetch(url, opts);
    if (res.status === 401) {
      window.location.href = '/login';
      throw new Error('Signed out');
    }
    return res;
  }

  // ---------- persistent filter states & saved presets ----------
  const LS_BATCH_PREFIX = 'lg_batch_filter_';
  const LS_PRESETS_KEY = 'lg_filter_presets';
  let savedPresetsCache = [];
  let filterSaveTimer = null;
  let saveStateSeq = 0;

  function batchSigOf(batch) {
    if (!batch) return '';
    return `${String(batch.fileName || '').trim().toLowerCase()}|${String(batch.sheetName || '').trim().toLowerCase()}|${Number(batch.rowCount || 0)}`;
  }

  function showWorkspaceFeedback(msg, isSuccess = false) {
    const fb = $('upload-feedback');
    if (!fb) return;
    if (!msg) {
      fb.hidden = true;
      fb.textContent = '';
      fb.classList.remove('status-ontime');
      return;
    }
    fb.textContent = msg;
    fb.classList.toggle('status-ontime', Boolean(isSuccess));
    fb.hidden = false;
  }

  // ---------- IndexedDB + in-memory raw file cache for serverless worker recovery ----------
  const IDB_NAME = 'ledgergrid_batch_cache';
  const IDB_STORE = 'files';
  const memoryFileCache = new Map();
  const restorePromises = new Map();

  function openBatchCacheDb() {
    return new Promise((resolve) => {
      if (typeof window === 'undefined' || !window.indexedDB) return resolve(null);
      try {
        const req = window.indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function cacheBatchFile(id, batchMeta, file) {
    const numId = Number(id);
    if (!numId || !file) return;
    const memEntry = {
      id: numId,
      fileName: batchMeta.fileName || file.name,
      sheetName: batchMeta.sheetName || '',
      rowCount: Number(batchMeta.rowCount || 0),
      isConfirmed: Boolean(batchMeta.isConfirmed),
      file,
    };
    memoryFileCache.set(numId, memEntry);
    const db = await openBatchCacheDb();
    if (!db) return;
    let arrayBuffer = null;
    try {
      arrayBuffer = await file.arrayBuffer();
    } catch {
      arrayBuffer = null;
    }
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({
          id: numId,
          fileName: memEntry.fileName,
          sheetName: memEntry.sheetName,
          rowCount: memEntry.rowCount,
          isConfirmed: memEntry.isConfirmed,
          mimeType: file.type || 'application/octet-stream',
          arrayBuffer,
          savedAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async function getCachedBatchFile(id) {
    const numId = Number(id);
    if (!numId) return null;
    const mem = memoryFileCache.get(numId);
    if (mem && mem.file) return mem;
    const db = await openBatchCacheDb();
    if (!db) return null;
    const rec = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(numId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (!rec || !rec.arrayBuffer) return null;
    try {
      const file = new File([rec.arrayBuffer], rec.fileName || 'workbook.xlsx', {
        type: rec.mimeType || 'application/octet-stream',
      });
      const entry = {
        id: numId,
        fileName: rec.fileName,
        sheetName: rec.sheetName,
        rowCount: rec.rowCount,
        isConfirmed: Boolean(rec.isConfirmed),
        file,
      };
      memoryFileCache.set(numId, entry);
      return entry;
    } catch {
      return null;
    }
  }

  async function updateCachedBatchConfirmed(id, isConfirmed) {
    const numId = Number(id);
    if (!numId) return;
    const mem = memoryFileCache.get(numId);
    if (mem) mem.isConfirmed = Boolean(isConfirmed);
    const db = await openBatchCacheDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get(numId);
        req.onsuccess = () => {
          const rec = req.result;
          if (rec) {
            rec.isConfirmed = Boolean(isConfirmed);
            store.put(rec);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async function deleteCachedBatchFile(id) {
    const numId = Number(id);
    if (!numId) return;
    memoryFileCache.delete(numId);
    const db = await openBatchCacheDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(numId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function serializeWorkspaceFilterState() {
    return {
      batchSig: batchSigOf(activeBatch),
      filters: state.filters,
      sort: state.sort,
      group: 'all',
      scope: state.scope || 'ALL',
      exact: Boolean(state.exact),
      q: getSearchValue(),
      year: state.year || 'ALL',
      chartPreset: state.chartPreset || 'all',
      dateFrom: state.dateFrom || '',
      dateTo: state.dateTo || '',
      customMonth: state.customMonth || '',
      customYear: state.customYear || '',
      visibleCols: Array.isArray(state.visibleCols) ? [...state.visibleCols] : null,
    };
  }

  function setFilterSaveStatus(msg) {
    const el = $('filter-save-status');
    if (el) el.textContent = msg || '';
  }

  function saveActiveFilterState() {
    if (!activeBatch) return;
    const batchId = activeBatch.id;
    const mine = ++saveStateSeq;
    const payload = serializeWorkspaceFilterState();
    try {
      localStorage.setItem(`${LS_BATCH_PREFIX}${batchId}`, JSON.stringify(payload));
    } catch {
      /* ignore storage quota errors */
    }
    clearTimeout(filterSaveTimer);
    api(`/api/batches/${batchId}/filter-state`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: payload }),
    })
      .then((res) => {
        if (mine === saveStateSeq && res.ok) setFilterSaveStatus('Filters saved');
      })
      .catch(() => {});
  }

  async function clearSavedBatchFilterState(batchId) {
    if (!batchId) return;
    saveStateSeq += 1;
    clearTimeout(filterSaveTimer);
    try {
      localStorage.removeItem(`${LS_BATCH_PREFIX}${batchId}`);
    } catch {
      /* ignore */
    }
    setFilterSaveStatus('');
    await api(`/api/batches/${batchId}/filter-state`, { method: 'DELETE' }).catch(() => {});
  }

  function applySavedStateToWorkspace(saved) {
    if (!saved || typeof saved !== 'object') return false;
    const validCols = new Set(state.allColumns.map((c) => c.key));

    const nextFilters = {};
    if (saved.filters && typeof saved.filters === 'object') {
      for (const [k, vals] of Object.entries(saved.filters)) {
        if (validCols.has(k) && Array.isArray(vals) && vals.length) {
          nextFilters[k] = vals.map(String);
        }
      }
    }
    state.filters = nextFilters;

    const nextSort = [];
    if (Array.isArray(saved.sort)) {
      for (const s of saved.sort.slice(0, 2)) {
        if (s && s.key && (s.key === 'ROW_INDEX' || validCols.has(s.key))) {
          nextSort.push({ key: s.key, dir: s.dir === 'desc' ? 'desc' : 'asc' });
        }
      }
    }
    state.sort = nextSort;

    state.scope = saved.scope === 'ALL' || validCols.has(saved.scope) ? saved.scope : 'ALL';
    state.exact = Boolean(saved.exact);
    const savedYear = String(saved.year || 'ALL').trim();
    state.year = !savedYear || savedYear.toUpperCase() === 'ALL' ? 'ALL' : savedYear;
    const legacySingle = /^\d{4}-\d{2}-\d{2}$/.test(String(saved.customDate || '').trim()) ? String(saved.customDate).trim() : '';
    let df = /^\d{4}-\d{2}-\d{2}$/.test(String(saved.dateFrom || '').trim()) ? String(saved.dateFrom).trim() : '';
    let dt = /^\d{4}-\d{2}-\d{2}$/.test(String(saved.dateTo || '').trim()) ? String(saved.dateTo).trim() : '';
    if (!df && !dt && legacySingle) {
      df = legacySingle;
      dt = legacySingle;
    }
    if (df && dt && df > dt) [df, dt] = [dt, df];
    state.dateFrom = df;
    state.dateTo = dt;
    state.customMonth = /^(0[1-9]|1[0-2])$/.test(String(saved.customMonth || '').trim()) ? String(saved.customMonth).trim() : '';
    state.customYear = /^\d{4}$/.test(String(saved.customYear || '').trim()) ? String(saved.customYear).trim() : '';
    if (state.customYear && state.year === 'ALL' && !state.dateFrom && !state.dateTo) {
      state.year = state.customYear;
      state.customYear = '';
    }
    const allowedPresets = new Set(['all', 'yesterday', 'lastWeek', 'lastMonth', 'lastYear', 'custom']);
    const sp = String(saved.chartPreset || 'all').trim();
    if (state.dateFrom || state.dateTo || state.customMonth || state.customYear) {
      state.chartPreset = 'custom';
    } else {
      state.chartPreset = allowedPresets.has(sp) ? sp : 'all';
    }
    state.page = 1;

    if (Array.isArray(saved.visibleCols)) {
      const filteredVis = saved.visibleCols.filter((k) => validCols.has(k));
      if (!filteredVis.length || filteredVis.length >= state.allColumns.length) {
        state.visibleCols = null;
      } else {
        state.visibleCols = filteredVis;
      }
    } else {
      state.visibleCols = null;
    }

    setSearchValue(String(saved.q || ''));
    syncSearchSettingsUI();
    syncChartDateFilterUI();
    if (els.yearFilter) {
      if (state.year !== 'ALL' && !Array.from(els.yearFilter.options).some((o) => o.value === state.year)) {
        const opt = document.createElement('option');
        opt.value = state.year;
        opt.textContent = `Year ${state.year}`;
        els.yearFilter.appendChild(opt);
      }
      els.yearFilter.value = state.year;
    }

    const catSel = $('category-filter-select');
    if (catSel && catSel.value && !validCols.has(catSel.value)) catSel.value = '';
    return true;
  }

  async function restoreBatchFilterState(batchMeta) {
    const batchId = typeof batchMeta === 'object' ? batchMeta?.id : batchMeta;
    const expectedSig = typeof batchMeta === 'object' ? batchSigOf(batchMeta) : '';
    if (!batchId) return;
    let restored = null;
    try {
      const res = await api(`/api/batches/${batchId}/filter-state`);
      if (res.ok) {
        const body = await res.json();
        if (body && body.state) restored = body.state;
      }
    } catch {
      /* fallback to localStorage */
    }
    if (!restored) {
      try {
        const raw = localStorage.getItem(`${LS_BATCH_PREFIX}${batchId}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && (!expectedSig || parsed.batchSig === expectedSig)) {
            restored = parsed;
          }
        }
      } catch {
        restored = null;
      }
    }
    if (restored) {
      applySavedStateToWorkspace(restored);
      setFilterSaveStatus('Restored saved filters');
    } else {
      setFilterSaveStatus('');
    }
  }

  function renderSavedPresetsSelect() {
    const sel = $('saved-filter-select');
    const delBtn = $('btn-delete-saved-filter');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML =
      '<option value="">Saved Filters (Choose Preset)…</option>' +
      savedPresetsCache
        .map((p) => {
          const filterCount = Object.keys(p.state?.filters || {}).length;
          const extras = [];
          if (p.state?.year && p.state.year !== 'ALL') extras.push(p.state.year);
          if (p.state?.dateFrom || p.state?.dateTo) {
            extras.push(p.state.dateFrom && p.state.dateTo ? `${p.state.dateFrom}..${p.state.dateTo}` : (p.state.dateFrom || p.state.dateTo));
          } else if (p.state?.customDate) {
            extras.push(p.state.customDate);
          } else if (p.state?.customMonth || p.state?.customYear) {
            extras.push([p.state.customMonth, p.state.customYear].filter(Boolean).join('/'));
          } else if (p.state?.chartPreset && p.state.chartPreset !== 'all') {
            extras.push(p.state.chartPreset);
          }
          if (filterCount) extras.push(`${filterCount} col${filterCount === 1 ? '' : 's'}`);
          if (p.state?.q) extras.push('search');
          const tag = extras.length ? ` (${extras.join(', ')})` : '';
          return `<option value="${esc(p.id)}">${esc(p.name)}${esc(tag)}</option>`;
        })
        .join('');
    if (prev && savedPresetsCache.some((p) => p.id === prev)) {
      sel.value = prev;
    }
    if (delBtn) delBtn.hidden = !sel.value;
  }

  async function loadFilterPresets() {
    try {
      const res = await api('/api/filter-presets');
      if (res.ok) {
        savedPresetsCache = await res.json();
        try {
          localStorage.setItem(LS_PRESETS_KEY, JSON.stringify(savedPresetsCache));
        } catch {
          /* ignore */
        }
        renderSavedPresetsSelect();
        return;
      }
    } catch {
      /* fallback to localStorage */
    }
    try {
      const raw = localStorage.getItem(LS_PRESETS_KEY);
      savedPresetsCache = raw ? JSON.parse(raw) : [];
    } catch {
      savedPresetsCache = [];
    }
    renderSavedPresetsSelect();
  }

  // ---------- init ----------
  async function init() {
    const cfgRes = await api('/api/graph-config');
    if (cfgRes.ok) graphConfig = await cfgRes.json();
    syncCustomizerInputs();

    const [batchesRes] = await Promise.all([api('/api/batches'), loadFilterPresets()]);
    batchesCache = batchesRes.ok ? await batchesRes.json() : [];
    populateBatchSelect(batchesCache);

    const openId = Number(new URLSearchParams(window.location.search).get('batch') || 0);
    let target = batchesCache.find((b) => b.id === openId);
    if (!target && openId) {
      const cached = await getCachedBatchFile(openId);
      if (cached && cached.file) {
        const restored = await tryRestoreActiveBatch(openId);
        if (restored) target = restored;
      }
    }
    if (target) await loadBatch(target);
    else showEmptyState();
  }

  function showEmptyState() {
    activeBatch = null;
    if (els.empty) els.empty.hidden = false;
    if (els.populated) els.populated.hidden = true;
    if (els.banner) els.banner.hidden = true;
  }

  function populateBatchSelect(batches) {
    if (!els.batchSelect) return;
    const query = (els.batchSearch?.value || '').trim().toLowerCase();
    const list = query
      ? batches.filter((b) => b.fileName.toLowerCase().includes(query) || (b.sheetName || '').toLowerCase().includes(query))
      : batches;

    if (!list.length) {
      els.batchSelect.innerHTML = '<option value="">No matching reports found</option>';
      return;
    }
    const activeInList = activeBatch && list.some((b) => b.id === activeBatch.id);
    const promptOpt = query && !activeInList ? `<option value="">Select matching report (${list.length})…</option>` : '';
    els.batchSelect.innerHTML =
      promptOpt +
      list
        .map((b) => `<option value="${esc(b.id)}">${esc(b.fileName)} (${fmt(b.rowCount)} rows)</option>`)
        .join('');
    if (activeInList) {
      els.batchSelect.value = String(activeBatch.id);
    } else if (query) {
      els.batchSelect.value = '';
    }
  }

  els.batchSearch?.addEventListener('input', () => {
    populateBatchSelect(batchesCache);
  });
  els.batchSearch?.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const firstId = els.batchSelect?.value;
      const b = batchesCache.find((x) => String(x.id) === firstId);
      if (b && (!activeBatch || b.id !== activeBatch.id)) {
        if (activeBatch && !activeBatch.isConfirmed) {
          if (els.modalFilename) els.modalFilename.textContent = activeBatch.fileName;
          pendingNavHref = null;
          if (els.modal) els.modal.hidden = false;
          return;
        }
        await loadBatch(b);
      }
    }
  });

  function resetViewState() {
    state.filters = {};
    state.sort = [];
    state.page = 1;
    state.scope = 'ALL';
    state.exact = false;
    state.year = 'ALL';
    state.chartPreset = 'all';
    state.dateFrom = '';
    state.dateTo = '';
    state.customMonth = '';
    state.customYear = '';
    state.visibleCols = null;
    lastCategoryKey = '';
    setSearchValue('');
    syncSearchSettingsUI();
    syncChartDateFilterUI();
    if (els.yearFilter) {
      els.yearFilter.innerHTML = '<option value="ALL">All Years</option>';
      els.yearFilter.value = 'ALL';
    }
    if ($('chart-custom-year')) {
      $('chart-custom-year').innerHTML = '<option value="">All Years</option>';
      $('chart-custom-year').value = '';
    }
    if ($('category-filter-select')) $('category-filter-select').value = '';
    if ($('saved-filter-select')) $('saved-filter-select').value = '';
    if ($('btn-delete-saved-filter')) $('btn-delete-saved-filter').hidden = true;
    if ($('save-filter-form')) $('save-filter-form').hidden = true;
    setFilterSaveStatus('');
    closeAllPopovers();
  }

  async function loadBatch(batchMeta, options = {}) {
    activeBatch = batchMeta;
    showWorkspaceFeedback('');
    resetViewState();
    state.allColumns = batchMeta.columns || [];
    state.columns = state.allColumns;
    state.totalRows = batchMeta.rowCount || 0;
    if (els.empty) els.empty.hidden = true;
    if (els.populated) els.populated.hidden = false;
    if (els.banner) els.banner.hidden = Boolean(batchMeta.isConfirmed);
    if (els.batchSelect) els.batchSelect.value = String(batchMeta.id);
    if (batchMeta.id && window.history?.replaceState) {
      const targetUrl = `/reports?batch=${batchMeta.id}`;
      if (window.location.pathname + window.location.search !== targetUrl) {
        window.history.replaceState(null, '', targetUrl);
      }
    }
    populateFindScope();
    renderCategoryDropdown();
    renderColumnsButtonTag();
    if (!options.resetFilters) {
      await restoreBatchFilterState(batchMeta);
    } else {
      await clearSavedBatchFilterState(batchMeta.id);
    }
    syncSearchSettingsUI();
    renderCategoryDropdown();
    renderColumnsButtonTag();
    renderActiveFilters();
    renderSavedPresetsSelect();
    await refreshAll({
      loadingTitle: `Loading ${batchMeta.fileName || 'Workspace'}…`,
      loadingDetail: 'Computing KPI stat cards, data grid rows, and analytics charts…',
    });
  }

  let seqRows = 0;
  let seqAn = 0;
  let busy = 0;
  let filterOverlayCount = 0;
  let filterOverlayHideTimer = null;

  function describeFilterAction(opts = {}) {
    if (opts.loadingTitle || opts.loadingDetail) {
      return {
        title: opts.loadingTitle || 'Filtering Workspace…',
        detail: opts.loadingDetail || 'Updating KPI stat cards, data grid, and charts…',
      };
    }
    const yr = String(state.year || 'ALL').trim();
    if (yr && yr.toUpperCase() !== 'ALL') {
      return {
        title: `Filtering Year ${yr}…`,
        detail: `Loading KPI stat cards, data grid, and charts for Year ${yr}…`,
      };
    }
    if (hasActiveChartDateFilter()) {
      const label = formatChartDateLabel();
      return {
        title: `Filtering ${label}…`,
        detail: `Syncing KPI stat cards, Excel grid, and charts for ${label}…`,
      };
    }
    const activeCols = Object.keys(state.filters).length;
    const q = getSearchValue();
    if (activeCols || q) {
      return {
        title: 'Applying Workspace Filters…',
        detail: 'Updating KPI stat cards, data grid, and charts across All Years…',
      };
    }
    return {
      title: 'Loading All Years…',
      detail: 'Refreshing KPI stat cards, data grid, and charts for all years…',
    };
  }

  function beginBusy(opts = {}) {
    busy += 1;
    const st = $('grid-status');
    if (st) st.textContent = 'Updating…';
    $('segregated-table')?.setAttribute('aria-busy', 'true');
    if (opts.showOverlay) {
      filterOverlayCount += 1;
      clearTimeout(filterOverlayHideTimer);
      const copy = describeFilterAction(opts);
      const ov = $('filter-loading-overlay');
      const titleEl = $('filter-loading-title');
      const detailEl = $('filter-loading-detail');
      if (titleEl) titleEl.textContent = copy.title;
      if (detailEl) detailEl.textContent = copy.detail;
      if (ov) ov.hidden = false;
      return { showOverlay: true, startedAt: performance.now() };
    }
    return { showOverlay: false, startedAt: 0 };
  }

  function endBusy(token) {
    busy = Math.max(0, busy - 1);
    if (!busy) $('segregated-table')?.setAttribute('aria-busy', 'false');
    if (token && token.showOverlay) {
      filterOverlayCount = Math.max(0, filterOverlayCount - 1);
      if (filterOverlayCount === 0) {
        const elapsed = performance.now() - token.startedAt;
        const remaining = Math.max(0, 240 - elapsed);
        filterOverlayHideTimer = setTimeout(() => {
          if (filterOverlayCount === 0) {
            const ov = $('filter-loading-overlay');
            if (ov) ov.hidden = true;
          }
        }, remaining);
      }
    }
  }

  async function tryRestoreActiveBatch(batchId) {
    const numId = Number(batchId);
    if (!numId) return null;
    if (restorePromises.has(numId)) return restorePromises.get(numId);

    const p = (async () => {
      try {
        const cached = await getCachedBatchFile(numId);
        if (!cached || !cached.file) return null;
        const file = cached.file;
        const restoreOpts = {
          silent: true,
          restoreBatchId: numId,
          restoreConfirmed: Boolean(activeBatch?.isConfirmed || cached.isConfirmed),
        };
        const DIRECT_LIMIT_BYTES = 2.8 * 1024 * 1024;
        let restored = null;
        if (file.size <= DIRECT_LIMIT_BYTES) {
          try {
            restored = await sendDirectUpload(file, file.name, false, restoreOpts);
          } catch (err) {
            if (err?.status === 413) {
              restored = await uploadWorkbookInChunks(file, 1024 * 1024, restoreOpts);
            } else {
              throw err;
            }
          }
        } else {
          const gzBlob = await tryGzipCsvBlob(file);
          if (gzBlob && gzBlob.size <= DIRECT_LIMIT_BYTES) {
            try {
              restored = await sendDirectUpload(gzBlob, file.name, true, restoreOpts);
            } catch (err) {
              if (err?.status === 413) {
                restored = await uploadWorkbookInChunks(file, 1024 * 1024, restoreOpts);
              } else {
                throw err;
              }
            }
          } else {
            restored = await uploadWorkbookInChunks(file, 2 * 1024 * 1024, restoreOpts);
          }
        }
        if (restored) {
          if (!restored.isConfirmed && restoreOpts.restoreConfirmed) {
            await api(`/api/batches/${restored.id}/confirm`, { method: 'POST' }).catch(() => {});
            restored.isConfirmed = true;
          }
          batchesCache = [restored, ...batchesCache.filter((b) => b.id !== restored.id)];
          if (activeBatch && activeBatch.id === numId) {
            activeBatch = { ...activeBatch, ...restored };
            if (restored.id !== numId) {
              await cacheBatchFile(restored.id, restored, file);
              if (window.history?.replaceState) {
                window.history.replaceState(null, '', `/reports?batch=${restored.id}`);
              }
            }
          }
          populateBatchSelect(batchesCache);
        }
        return restored;
      } catch {
        return null;
      } finally {
        restorePromises.delete(numId);
      }
    })();

    restorePromises.set(numId, p);
    return p;
  }

  async function refreshAll(opts = {}) {
    const mr = ++seqRows;
    const ma = ++seqAn;
    const token = beginBusy({
      showOverlay: opts.showOverlay !== false,
      loadingTitle: opts.loadingTitle,
      loadingDetail: opts.loadingDetail,
    });
    try {
      await Promise.all([fetchRows(mr), fetchAnalytics(ma)]);
    } catch (e) {
      /* session ended, aborted, or request failed */
    } finally {
      endBusy(token);
    }
  }

  // ---------- grid ----------
  async function fetchRows(mine, retryAttempt = 0) {
    if (!activeBatch) return;
    const qs = buildFilterParams();
    qs.set('category', 'all');
    qs.set('page', String(state.page));
    qs.set('page_size', String(PAGE_SIZE));
    let res;
    try {
      res = await api(`/api/batches/${activeBatch.id}/rows?${qs}`, nextSignal('rows'));
    } catch (err) {
      if (err?.name === 'AbortError') return;
      throw err;
    }
    if (res.status === 404 && retryAttempt === 0) {
      const restored = await tryRestoreActiveBatch(activeBatch.id);
      if (restored) return fetchRows(mine, 1);
      if (mine !== undefined && mine !== seqRows) return;
      showWorkspaceFeedback('This uploaded workbook expired on the server worker after restart. Please re-upload your Excel file.');
      if ($('grid-status')) $('grid-status').textContent = 'Workbook expired on server — please re-upload.';
      return;
    }
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      if ($('grid-status')) $('grid-status').textContent = errBody.error || `Unable to load rows (HTTP ${res.status}).`;
      return;
    }
    const data = await res.json();
    if (mine !== undefined && mine !== seqRows) return;
    state.rows = data.rows;
    state.allColumns = data.allColumns || state.allColumns;
    state.columns = visibleGridColumns();
    state.totalPages = data.totalPages;
    state.filteredRows = data.filteredRows;
    state.totalRows = data.totalRows;
    if (state.page > data.totalPages) {
      state.page = data.totalPages;
      return fetchRows(mine, retryAttempt);
    }
    renderGrid(data);
    renderFindSummary(data);
  }

  function sortMark(key) {
    const i = state.sort.findIndex((s) => s.key === key);
    if (i === -1) return '';
    const arrow = state.sort[i].dir === 'asc' ? '▲' : '▼';
    return ` <span class="sort-mark">${arrow}${state.sort.length > 1 ? i + 1 : ''}</span>`;
  }

  function buildPageModel(current, total) {
    const maxPages = Math.max(1, Number(total || 1));
    const cur = Math.min(Math.max(1, Number(current || 1)), maxPages);
    if (maxPages <= 7) {
      return Array.from({ length: maxPages }, (_, idx) => idx + 1);
    }
    const items = [1];
    if (cur > 3) items.push('…');
    const start = Math.max(2, cur - 1);
    const end = Math.min(maxPages - 1, cur + 1);
    for (let p = start; p <= end; p += 1) items.push(p);
    if (cur < maxPages - 2) items.push('…');
    items.push(maxPages);
    return items;
  }

  function renderPagination(currentPage, totalPages) {
    const prevBtn = $('prev-page');
    const nextBtn = $('next-page');
    const numsEl = $('page-numbers');
    const total = Math.max(1, Number(totalPages || 1));
    const cur = Math.min(Math.max(1, Number(currentPage || 1)), total);
    if (prevBtn) prevBtn.disabled = cur <= 1;
    if (nextBtn) nextBtn.disabled = cur >= total;
    if (!numsEl) return;
    const items = buildPageModel(cur, total);
    numsEl.innerHTML = items
      .map((item) => {
        if (item === '…') return '<span class="page-ellipsis" aria-hidden="true">…</span>';
        const isCur = item === cur;
        return `<button type="button" class="page-btn${isCur ? ' active' : ''}" data-page="${item}"${isCur ? ' aria-current="page"' : ''}>${item}</button>`;
      })
      .join('');
  }

  function renderGridFromState() {
    state.columns = visibleGridColumns();
    renderGrid({
      columns: state.columns,
      rows: state.rows,
      page: state.page,
      pageSize: PAGE_SIZE,
      totalPages: state.totalPages,
      filteredRows: state.filteredRows,
      totalRows: state.totalRows,
    });
  }

  function syncHeaderFilterButtons() {
    const head = $('reports-head');
    if (!head) return;
    head.querySelectorAll('button[data-th-filter]').forEach((btn) => {
      const key = btn.getAttribute('data-th-filter');
      const isActive = Boolean(key && state.filters[key]?.length);
      btn.classList.toggle('is-active', isActive);
      const th = btn.closest('th');
      if (th) th.classList.toggle('has-col-filter', isActive);
    });
  }

  const NON_RECORD_DATE_COL_RE = /\b(date\s*today|today|due\s*date|sla\s*due|required\s*end|run\s*date|print\s*date)\b/i;

  function findFirstColByPatterns(columns, patterns) {
    for (const pat of patterns) {
      for (const c of columns) {
        if (pat.test(String(c.label || '').trim().toLowerCase())) return c;
      }
    }
    return null;
  }

  function resolveGridDateHelper(cols) {
    const dateCol =
      findFirstColByPatterns(cols, [
        /^notif\.?\s*date$/,
        /^notification\s*date$/,
        /created\s*(on|date|at)|date\s*created/,
        /^(report|order|posting|request|start|trans(action)?|entry|log|opened)\s*date$/,
        /^created$/,
        /^date$/,
        /^completn\.?\s*date$/,
        /completion\s*date|closed\s*date|finish.*date|end\s*date/,
      ]) ||
      cols.find((c) => c.isDate && !NON_RECORD_DATE_COL_RE.test(String(c.label || '')));
    const yearCol = findFirstColByPatterns(cols, [/^year$/, /^year2$/, /^fiscal\s*year$/]);
    const dateIdx = dateCol ? cols.findIndex((c) => c.key === dateCol.key) : -1;
    const yearIdx = yearCol ? cols.findIndex((c) => c.key === yearCol.key) : -1;
    const needsHelper = (dateIdx >= 4 || (dateIdx === -1 && yearIdx >= 4)) && Boolean(dateCol || yearCol);
    return needsHelper ? { dateCol, yearCol } : null;
  }

  function buildGridScopeLabel() {
    const parts = [];
    if (state.year && state.year !== 'ALL') parts.push(`Year ${state.year}`);
    if (hasActiveChartDateFilter()) parts.push(formatChartDateLabel());
    const colFilterCount = Object.values(state.filters || {}).filter((v) => Array.isArray(v) && v.length).length;
    if (colFilterCount) parts.push(`${colFilterCount} col filter${colFilterCount === 1 ? '' : 's'}`);
    if (getSearchValue()) parts.push(`Search: “${getSearchValue()}”`);
    return parts.join(' · ');
  }

  function renderGrid(data) {
    const head = $('reports-head');
    const body = $('reports-body');
    if (!head || !body) return;
    const cols = visibleGridColumns();
    state.columns = cols;
    const terms = searchTerms();
    const scope = state.scope;
    const dateHelper = resolveGridDateHelper(cols);
    const scopeLabel = buildGridScopeLabel();
    const gridTitle = $('grid-title');
    if (gridTitle) {
      gridTitle.textContent = scopeLabel ? `Data Grid · ${scopeLabel}` : 'Data Grid';
    }
    const helperTh = dateHelper
      ? `<th title="Record date summary (${esc([dateHelper.dateCol?.label, dateHelper.yearCol?.label].filter(Boolean).join(' / '))})">Record Date</th>`
      : '';
    head.innerHTML =
      `<tr><th class="sortable" data-sort-key="ROW_INDEX" title="Click to sort by Excel row">Row #${state.sort[0]?.key === 'ROW_INDEX' ? sortMark('ROW_INDEX') : ''}</th>${helperTh}` +
      cols
        .map((c) => {
          const isFiltered = Boolean(state.filters[c.key]?.length);
          return `<th class="sortable${isFiltered ? ' has-col-filter' : ''}" data-sort-key="${esc(c.key)}" title="Click header to sort · Click ▾ to filter column">${
            `<div class="th-inner"><span class="th-label">${esc(c.label)}${sortMark(c.key)}</span>` +
            `<button type="button" class="th-filter-btn${isFiltered ? ' is-active' : ''}" data-th-filter="${esc(c.key)}" title="Filter ${esc(c.label)}" aria-label="Filter ${esc(c.label)}">▾</button></div>`
          }</th>`;
        })
        .join('') +
      '</tr>';
    const offset = (data.page - 1) * (data.pageSize || PAGE_SIZE);
    body.innerHTML = data.rows
      .map((r, i) => {
        let helperTd = '';
        if (dateHelper) {
          const dRaw = dateHelper.dateCol ? r.cells[dateHelper.dateCol.key] : '';
          const yRaw = dateHelper.yearCol ? r.cells[dateHelper.yearCol.key] : '';
          const dStr = dRaw !== null && dRaw !== undefined && String(dRaw).trim() !== '' ? String(dRaw).trim() : '';
          const yStr = yRaw !== null && yRaw !== undefined && String(yRaw).trim() !== '' ? String(yRaw).trim() : '';
          let combined = dStr;
          if (yStr) {
            if (!dStr) combined = yStr;
            else if (!dStr.includes(yStr)) combined = `${dStr} · ${yStr}`;
          }
          helperTd = `<td class="tabular">${esc(combined || '—')}</td>`;
        }
        const cells = cols
          .map((c) => {
            const raw = r.cells[c.key];
            const shown = raw === null || raw === undefined || raw === '' ? '—' : raw;
            const useHl = terms.length && (scope === 'ALL' || scope === c.key);
            return `<td>${useHl ? highlight(shown, terms) : esc(shown)}</td>`;
          })
          .join('');
        return `<tr data-ri="${i}" data-pos="${offset + i + 1}"><td class="num">${esc(r.rowIndex)}</td>${helperTd}${cells}</tr>`;
      })
      .join('');
    if (!data.rows.length) {
      body.innerHTML = `<tr><td colspan="${cols.length + 1 + (dateHelper ? 1 : 0)}" class="empty-row">No rows match the current filters / search.</td></tr>`;
    }

    renderPagination(data.page, data.totalPages);
    const first = data.filteredRows ? offset + 1 : 0;
    const last = offset + data.rows.length;
    $('grid-status').textContent =
      `Showing ${fmt(first)}–${fmt(last)} of ${fmt(data.filteredRows)} matching rows (${fmt(data.totalRows)} total) · ${cols.length} of ${state.allColumns.length} columns${scopeLabel ? ` · ${scopeLabel}` : ''}`;
  }

  function renderFindSummary(data) {
    const box = $('find-summary');
    if (!box) return;
    const q = getSearchValue();
    if (!q) {
      box.textContent = '';
      return;
    }
    const where = state.scope === 'ALL' ? 'any column' : (state.allColumns.find((c) => c.key === state.scope)?.label || 'column');
    box.textContent = data.filteredRows
      ? `Found ${fmt(data.filteredRows)} row${data.filteredRows === 1 ? '' : 's'} containing “${q}” in ${where}${state.exact ? ' (exact match)' : ''}.`
      : `Nothing found for “${q}” in ${where}. Check spelling, adjust search scope, or turn off Exact match.`;
  }

  $('reports-head')?.addEventListener('click', (e) => {
    const filterBtn = e.target.closest('button[data-th-filter]');
    if (filterBtn) {
      e.stopPropagation();
      const colKey = filterBtn.getAttribute('data-th-filter');
      const catPop = $('cat-popover');
      if (catPop && !catPop.hidden && pop.mode === 'values' && pop.key === colKey && pop.btn === filterBtn) {
        closePopover();
      } else if (colKey) {
        openPopover(colKey, filterBtn);
      }
      return;
    }
    const th = e.target.closest('th[data-sort-key]');
    if (!th) return;
    toggleSort(th.getAttribute('data-sort-key'), e.shiftKey);
  });

  function toggleSort(key, additive) {
    if (!additive || state.sort.length === 0 || key === 'ROW_INDEX') {
      const cur = state.sort[0]?.key === key ? state.sort[0] : null;
      if (!cur) state.sort = [{ key, dir: 'asc' }];
      else if (cur.dir === 'asc') state.sort = [{ key, dir: 'desc' }];
      else state.sort = [];
    } else {
      const idx = state.sort.findIndex((s) => s.key === key);
      if (idx === -1) {
        if (state.sort.length < 2) state.sort.push({ key, dir: 'asc' });
      } else if (idx === 0 && state.sort.length === 1) {
        if (state.sort[0].dir === 'asc') state.sort[0].dir = 'desc';
        else state.sort = [];
      } else {
        if (state.sort[idx].dir === 'asc') state.sort[idx].dir = 'desc';
        else state.sort.splice(idx, 1);
      }
    }
    state.page = 1;
    saveActiveFilterState();
    refreshRowsOnly();
  }

  async function refreshRowsOnly() {
    const mine = ++seqRows;
    const token = beginBusy({ showOverlay: false });
    try {
      await fetchRows(mine);
    } catch (e) {
      /* ignored */
    } finally {
      endBusy(token);
    }
  }

  $('reports-body')?.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-ri]');
    if (!tr) return;
    const row = state.rows[Number(tr.getAttribute('data-ri'))];
    if (!row) return;
    const modal = $('row-modal');
    $('row-modal-title').textContent = `Row ${row.rowIndex} — all ${state.allColumns.length} columns`;
    $('row-modal-body').innerHTML = state.allColumns
      .map((c) => {
        const raw = row.cells[c.key];
        const shown = raw === null || raw === undefined || raw === '' ? '—' : raw;
        return `<div class="row-field"><div class="muted-meta">${esc(c.label)}</div><div>${esc(shown)}</div></div>`;
      })
      .join('');
    modal.hidden = false;
  });
  $('row-modal-close')?.addEventListener('click', () => ($('row-modal').hidden = true));
  $('row-modal')?.addEventListener('click', (e) => {
    if (e.target === $('row-modal')) $('row-modal').hidden = true;
  });

  $('prev-page')?.addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      refreshRowsOnly();
    }
  });
  $('next-page')?.addEventListener('click', () => {
    if (state.page < state.totalPages) {
      state.page += 1;
      refreshRowsOnly();
    }
  });
  $('page-numbers')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn) return;
    const target = Number(btn.getAttribute('data-page'));
    if (!target || target === state.page) return;
    state.page = target;
    refreshRowsOnly();
  });

  // ---------- analytics, stat cards, pivots ----------
  async function fetchAnalytics(mine, retryAttempt = 0) {
    if (!activeBatch) return;
    const qs = buildFilterParams();
    let res;
    try {
      res = await api(`/api/batches/${activeBatch.id}/analytics?${qs}`, nextSignal('analytics'));
    } catch (err) {
      if (err?.name === 'AbortError') return;
      throw err;
    }
    if (res.status === 404 && retryAttempt === 0) {
      const restored = await tryRestoreActiveBatch(activeBatch.id);
      if (restored) return fetchAnalytics(mine, 1);
      if (mine !== undefined && mine !== seqAn) return;
      showWorkspaceFeedback('This uploaded workbook is no longer in server memory after restart. Please re-upload your Excel file to recompute stats & All Years.');
      return;
    }
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      showWorkspaceFeedback(errBody.error || `Could not load analytics (HTTP ${res.status}).`);
      return;
    }
    const an = await res.json();
    if (mine !== undefined && mine !== seqAn) return;
    showWorkspaceFeedback('');
    fullAnalytics = an;
    if (Number.isFinite(an.totalRows) && an.totalRows > 0) {
      state.totalRows = an.totalRows;
    }
    populateYears(an.availableYears || []);
    updateStatCards(an);
    renderCharts();
  }

  function populateYears(years) {
    const cleanYears = (Array.isArray(years) ? years : []).map((y) => String(y).trim()).filter(Boolean);
    const sel = els.yearFilter;
    const rawPrev = String(state.year || 'ALL').trim() || 'ALL';
    const prevYear = rawPrev.toUpperCase() === 'ALL' ? 'ALL' : rawPrev;
    const want = ['ALL', ...cleanYears];
    const targetYear = want.includes(prevYear) ? prevYear : 'ALL';
    if (state.year !== targetYear) state.year = targetYear;

    if (sel) {
      const have = Array.from(sel.options).map((o) => o.value);
      if (want.join('|') !== have.join('|')) {
        sel.innerHTML = cleanYears.length
          ? '<option value="ALL">All Years</option>' + cleanYears.map((y) => `<option value="${esc(y)}">Year ${esc(y)}</option>`).join('')
          : '<option value="ALL">All Years</option>';
      }
      if (sel.value !== targetYear) sel.value = targetYear;
    }

    const customYrSel = $('chart-custom-year');
    if (customYrSel) {
      const cyWant = ['', ...cleanYears];
      const cyHave = Array.from(customYrSel.options).map((o) => o.value);
      if (cyWant.join('|') !== cyHave.join('|')) {
        customYrSel.innerHTML = '<option value="">All Years</option>' + cleanYears.map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join('');
      }
    }
    syncChartDateFilterUI();

    if (prevYear !== targetYear) {
      renderActiveFilters();
      saveActiveFilterState();
      refreshAll({
        loadingTitle: 'Loading All Years…',
        loadingDetail: 'Selected year had no rows in this workbook — showing All Years across stat cards, data grid, and charts…',
      });
    }
  }
  els.yearFilter?.addEventListener('change', () => {
    const raw = String(els.yearFilter?.value || 'ALL').trim();
    const nextYear = !raw || raw.toUpperCase() === 'ALL' ? 'ALL' : raw;
    state.year = nextYear;
    state.customYear = '';
    if (nextYear !== 'ALL') {
      state.dateFrom = '';
      state.dateTo = '';
      if (state.chartPreset === 'lastYear' || state.chartPreset === 'yesterday' || state.chartPreset === 'lastWeek' || state.chartPreset === 'lastMonth') {
        state.chartPreset = state.customMonth ? 'custom' : 'all';
      } else if (state.chartPreset === 'custom' && !state.customMonth) {
        state.chartPreset = 'all';
      }
    }
    state.page = 1;
    if ($('saved-filter-select')) $('saved-filter-select').value = '';
    if ($('btn-delete-saved-filter')) $('btn-delete-saved-filter').hidden = true;
    syncChartDateFilterUI();
    renderActiveFilters();
    saveActiveFilterState();
    refreshAll({
      loadingTitle: nextYear === 'ALL' ? 'Loading All Years…' : `Filtering Year ${nextYear}…`,
      loadingDetail:
        nextYear === 'ALL'
          ? 'Refreshing Location, Area, Status & Main Work Center cards, data grid, and charts for All Years…'
          : `Updating Location, Area, Status & Main Work Center cards, data grid, and charts for Year ${nextYear}…`,
    });
  });
  els.batchSelect?.addEventListener('change', async () => {
    const b = batchesCache.find((x) => String(x.id) === els.batchSelect.value);
    if (!b) return;
    if (activeBatch && !activeBatch.isConfirmed && b.id !== activeBatch.id) {
      els.batchSelect.value = String(activeBatch.id);
      if (els.modalFilename) els.modalFilename.textContent = activeBatch.fileName;
      pendingNavHref = null;
      if (els.modal) els.modal.hidden = false;
      return;
    }
    await loadBatch(b);
  });

  function renderDimensionStatCard(cardStat, ids, filteredRows, fallbackName) {
    const valEl = $(ids.val);
    const metaEl = $(ids.meta);
    const distinctEl = $(ids.distinct);
    const barEl = $(ids.bar);
    const listEl = $(ids.list);
    const total = Number(filteredRows || 0);
    if (!cardStat || !cardStat.found) {
      if (valEl) valEl.textContent = fmt(total);
      if (distinctEl) distinctEl.textContent = `No ${fallbackName} col`;
      if (metaEl) metaEl.textContent = `0 populated · ${fmt(total)} filtered rows`;
      if (barEl) barEl.style.width = '0%';
      if (listEl) listEl.innerHTML = `<li class="kpi-breakdown-empty">${total ? `${fmt(total)} filtered rows (${fallbackName} column not in sheet)` : 'No matching rows'}</li>`;
      return;
    }
    const popCount = Number(cardStat.populatedCount || 0);
    const distCount = Number(cardStat.distinctCount || 0);
    const blankCount = Number(cardStat.blankCount || 0);
    const covPct = total ? Math.min(100, Math.round((popCount / total) * 1000) / 10) : 0;
    if (valEl) valEl.textContent = fmt(popCount);
    if (distinctEl) distinctEl.textContent = `${fmt(distCount)} distinct`;
    if (metaEl) {
      metaEl.textContent = blankCount > 0
        ? `of ${fmt(total)} filtered rows (${fmt(blankCount)} blank)`
        : `of ${fmt(total)} filtered rows`;
    }
    if (barEl) barEl.style.width = `${covPct}%`;
    if (listEl) {
      const items = Array.isArray(cardStat.breakdown) ? cardStat.breakdown : [];
      listEl.innerHTML = items.length
        ? items
            .map(
              (b) => `<li class="kpi-breakdown-item" title="${esc(b.name)}: ${fmt(b.count)} (${b.pct}%)">` +
                `<span class="kpi-breakdown-name">${esc(b.name)}</span>` +
                `<span class="kpi-breakdown-count tabular">${fmt(b.count)} · ${b.pct}%</span>` +
                `</li>`,
            )
            .join('')
        : `<li class="kpi-breakdown-empty">${total ? 'No populated values in filter scope' : 'No matching rows'}</li>`;
    }
  }

  function updateStatCards(an) {
    const hs = an.headerStats || {};
    const filteredRows = Number(an.filteredRows || 0);
    renderDimensionStatCard(hs.location, {
      val: 'stat-loc-val',
      meta: 'stat-loc-meta',
      distinct: 'stat-loc-distinct',
      bar: 'stat-loc-bar',
      list: 'stat-loc-list',
    }, filteredRows, 'Location');
    renderDimensionStatCard(hs.area, {
      val: 'stat-area-val',
      meta: 'stat-area-meta',
      distinct: 'stat-area-distinct',
      bar: 'stat-area-bar',
      list: 'stat-area-list',
    }, filteredRows, 'Area');
    renderDimensionStatCard(hs.status, {
      val: 'stat-status-val',
      meta: 'stat-status-meta',
      distinct: 'stat-status-distinct',
      bar: 'stat-status-bar',
      list: 'stat-status-list',
    }, filteredRows, 'Status');
    renderDimensionStatCard(hs.mainWorkCenter, {
      val: 'stat-wc-val',
      meta: 'stat-wc-meta',
      distinct: 'stat-wc-distinct',
      bar: 'stat-wc-bar',
      list: 'stat-wc-list',
    }, filteredRows, 'Main Work Center');
  }

  function parseSeriesDayKey(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
  }

  function parseSeriesMonthIndex(key) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(key || ''));
    return m ? (+m[1]) * 12 + (+m[2] - 1) : null;
  }

  function sliceDailyWindow(daily, days) {
    if (!daily.length) return [];
    const lastMs = parseSeriesDayKey(daily[daily.length - 1].key);
    if (lastMs === null) return daily.slice(-days);
    const cutoff = lastMs - (days - 1) * 86400000;
    const inWin = daily.filter((d) => {
      const ms = parseSeriesDayKey(d.key);
      return ms !== null && ms >= cutoff;
    });
    if (inWin.length >= 2 || daily.length <= 2) return inWin;
    return daily.slice(-days);
  }

  function sliceMonthlyWindow(monthly, months) {
    if (!monthly.length) return [];
    const lastIdx = parseSeriesMonthIndex(monthly[monthly.length - 1].key);
    if (lastIdx === null) return monthly.slice(-months);
    const cutoff = lastIdx - (months - 1);
    const inWin = monthly.filter((m) => {
      const idx = parseSeriesMonthIndex(m.key);
      return idx !== null && idx >= cutoff;
    });
    if (inWin.length >= 2 || monthly.length <= 2) return inWin;
    return monthly.slice(-months);
  }

  function pickSeries(kind) {
    const an = fullAnalytics || {};
    const daily = an.dailySeries || [];
    const weekly = an.weeklySeries || [];
    const monthly = an.monthlySeries || [];
    const r = ranges[kind];
    const shortDailyWindow = daily.length > 0 && daily.length <= 45 && (monthly.length <= 1 || Boolean(state.dateFrom || state.dateTo));
    if (kind === 'weekly') {
      if (r === 'lastWeek') {
        if (daily.length) return sliceDailyWindow(daily, 7);
        if (weekly.length) return weekly.slice(-2);
        return monthly.slice(-3);
      }
      if (r === 'lastMonth') {
        if (daily.length) return sliceDailyWindow(daily, 30);
        if (weekly.length) return weekly.slice(-5);
        return monthly.slice(-3);
      }
      if (r === 'threeMonths') {
        if (shortDailyWindow) return daily;
        if (weekly.length) return weekly.slice(-13);
        return sliceMonthlyWindow(monthly, 3);
      }
      if (r === 'all') {
        if (shortDailyWindow) return daily;
        return weekly.length ? weekly : monthly;
      }
      // fullYear
      if (shortDailyWindow) return daily;
      return weekly.length ? weekly.slice(-52) : sliceMonthlyWindow(monthly, 12);
    }
    if (r === 'lastMonth') {
      if (daily.length) return sliceDailyWindow(daily, 30);
      if (weekly.length) return weekly.slice(-5);
      return monthly.slice(-2);
    }
    if (r === 'sixMonths') {
      if (shortDailyWindow) return daily;
      return sliceMonthlyWindow(monthly, 6);
    }
    if (r === 'all') {
      if (shortDailyWindow) return daily;
      return monthly;
    }
    // fullYear
    if (shortDailyWindow) return daily;
    return sliceMonthlyWindow(monthly, 12);
  }
  [['line-range-tabs', 'line'], ['weekly-range-tabs', 'weekly'], ['sla-range-tabs', 'sla']].forEach(([id, kind]) => {
    $(id)?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-range]');
      if (!btn) return;
      ranges[kind] = btn.getAttribute('data-range');
      $(id).querySelectorAll('.range-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderCharts();
    });
  });

  // Chart & Excel Date Filter Bar listeners (Presets + From-To Date Range / Month / Year)
  $('chart-preset-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chart-preset]');
    if (!btn) return;
    const preset = btn.getAttribute('data-chart-preset') || 'all';
    if (preset === 'custom') return;
    state.chartPreset = preset;
    state.dateFrom = '';
    state.dateTo = '';
    state.customMonth = '';
    state.customYear = '';
    if (preset !== 'all') {
      state.year = 'ALL';
      if (els.yearFilter) els.yearFilter.value = 'ALL';
    }
    syncChartDateFilterUI();
    afterFilterChange();
  });

  function onCustomDateRangeChange() {
    let fromVal = ($('chart-custom-date-from')?.value || '').trim();
    let toVal = ($('chart-custom-date-to')?.value || '').trim();
    if (fromVal && toVal && fromVal > toVal) {
      [fromVal, toVal] = [toVal, fromVal];
    }
    state.dateFrom = fromVal;
    state.dateTo = toVal;
    if (fromVal || toVal) {
      state.customMonth = '';
      state.customYear = '';
      state.chartPreset = 'custom';
      state.year = 'ALL';
      if (els.yearFilter) els.yearFilter.value = 'ALL';
    } else if (!state.customMonth && !state.customYear) {
      state.chartPreset = 'all';
    }
    syncChartDateFilterUI();
    afterFilterChange();
  }
  $('chart-custom-date-from')?.addEventListener('change', onCustomDateRangeChange);
  $('chart-custom-date-to')?.addEventListener('change', onCustomDateRangeChange);

  function onCustomMonthOrYearChange() {
    state.dateFrom = '';
    state.dateTo = '';
    state.customMonth = ($('chart-custom-month')?.value || '').trim();
    const cy = ($('chart-custom-year')?.value || '').trim();
    state.year = cy || 'ALL';
    state.customYear = '';
    if (els.yearFilter) els.yearFilter.value = state.year;
    state.chartPreset = state.customMonth ? 'custom' : 'all';
    syncChartDateFilterUI();
    afterFilterChange();
  }
  $('chart-custom-month')?.addEventListener('change', onCustomMonthOrYearChange);
  $('chart-custom-year')?.addEventListener('change', onCustomMonthOrYearChange);

  $('btn-reset-chart-date')?.addEventListener('click', () => {
    state.chartPreset = 'all';
    state.dateFrom = '';
    state.dateTo = '';
    state.customMonth = '';
    state.customYear = '';
    state.year = 'ALL';
    if (els.yearFilter) els.yearFilter.value = 'ALL';
    syncChartDateFilterUI();
    afterFilterChange();
  });

  document.querySelectorAll('.chart-date-cal-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const targetId = btn.getAttribute('data-cal-target');
      const input = targetId ? $(targetId) : null;
      if (!input) return;
      if (typeof input.showPicker === 'function') {
        try {
          input.showPicker();
          return;
        } catch {
          /* fallback to focus */
        }
      }
      input.focus();
      input.click();
    });
  });

  // =====================================================================
  //  FILTERS: TOP-8 CATEGORIES (+ MORE), COLUMNS CHECKLIST, SEARCH OPTIONS
  // =====================================================================
  const PREFERRED = [/^area$/i, /work\s*ctr|workcenter/i, /priorit/i, /^status/i, /sla/i, /created\s*by/i, /planner/i, /coding/i, /company|client|vendor|contractor/i];

  function categoryColumns() {
    const cols = state.allColumns.filter((c) => !c.isDate && c.uniqueCount >= 1);
    const rank = (c) => {
      const i = PREFERRED.findIndex((re) => re.test(c.label.trim()));
      if (i !== -1) return i;
      return c.isNumeric ? 200 : 99;
    };
    return cols.map((c, idx) => ({ c, idx })).sort((a, b) => rank(a.c) - rank(b.c) || a.idx - b.idx).map((x) => x.c);
  }

  let lastCategoryKey = '';

  function syncPopoverPanelLayer() {
    const panel = $('cat-panel');
    if (!panel) return;
    const anyOpen =
      ($('cat-popover') && !$('cat-popover').hidden) ||
      ($('columns-popover') && !$('columns-popover').hidden) ||
      ($('search-settings-popover') && !$('search-settings-popover').hidden);
    panel.classList.toggle('has-open-popover', Boolean(anyOpen));
  }

  function closeAllPopovers(except) {
    if (except !== 'cat') closePopover();
    if (except !== 'columns') closeColumnsPopover();
    if (except !== 'search') closeSearchSettingsPopover();
    syncPopoverPanelLayer();
  }

  function positionFloatingPopover(popoverEl, anchorEl, preferredWidth) {
    const panel = $('cat-panel');
    if (!popoverEl || !anchorEl) return;
    const br = anchorEl.getBoundingClientRect();
    const width = preferredWidth || popoverEl.offsetWidth || 320;
    const useFixed = Boolean(anchorEl.closest?.('[data-th-filter]') || anchorEl.closest?.('#reports-head'));
    if (useFixed) {
      popoverEl.classList.add('is-fixed');
      const left = Math.max(12, Math.min(br.left, Math.max(12, window.innerWidth - width - 12)));
      let top = br.bottom + 4;
      if (top + 380 > window.innerHeight && br.top > 380) {
        top = Math.max(12, br.top - 380);
      } else {
        top = Math.max(12, Math.min(top, Math.max(12, window.innerHeight - 360)));
      }
      popoverEl.style.left = `${left}px`;
      popoverEl.style.top = `${top}px`;
      return;
    }
    popoverEl.classList.remove('is-fixed');
    if (!panel) return;
    const pr = panel.getBoundingClientRect();
    let left = br.left - pr.left;
    left = Math.max(8, Math.min(left, Math.max(8, pr.width - width - 8)));
    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${br.bottom - pr.top + 8}px`;
  }

  // ---- Unified Columns Show/Hide Checklist ----
  function renderColumnsButtonTag() {
    const tag = $('columns-count-tag');
    if (!tag) return;
    const total = state.allColumns.length;
    const vis = visibleGridColumns().length;
    tag.textContent = vis < total ? `(${vis}/${total})` : `(${total})`;
  }

  function renderColumnsChecklist() {
    const listEl = $('columns-pop-list');
    const countEl = $('columns-pop-count');
    if (!listEl) return;
    const prevScroll = listEl.scrollTop;
    const term = ($('columns-pop-search')?.value || '').trim().toLowerCase();
    const visSet = Array.isArray(state.visibleCols)
      ? new Set(state.visibleCols)
      : new Set(state.allColumns.map((c) => c.key));

    const groups = [];
    const groupMap = new Map();
    state.allColumns.forEach((c) => {
      if (term && !c.label.toLowerCase().includes(term)) return;
      const gKey = c.category || 'other';
      const gLabel = c.categoryLabel || 'Columns';
      if (!groupMap.has(gKey)) {
        const entry = { id: gKey, label: gLabel, cols: [] };
        groupMap.set(gKey, entry);
        groups.push(entry);
      }
      groupMap.get(gKey).cols.push(c);
    });

    if (!groups.length) {
      listEl.innerHTML = '<div class="muted-meta" style="padding:10px;">No columns match.</div>';
    } else {
      listEl.innerHTML = groups
        .map(
          (g) =>
            `<div class="cols-group-heading">${esc(g.label)}</div>` +
            g.cols
              .map(
                (c) => `<label class="cat-pop-item"><input type="checkbox" data-col-key="${esc(c.key)}" ${visSet.has(c.key) ? 'checked' : ''} />
                  <span class="cat-pop-label">${esc(c.label)}</span></label>`,
              )
              .join(''),
        )
        .join('');
    }
    listEl.scrollTop = prevScroll;
    const visCount = visibleGridColumns().length;
    if (countEl) countEl.textContent = `${visCount} of ${state.allColumns.length} visible`;
  }

  function openColumnsPopover() {
    const p = $('columns-popover');
    const btn = $('btn-columns-picker');
    if (!p || !btn) return;
    closeAllPopovers('columns');
    if ($('columns-pop-search')) $('columns-pop-search').value = '';
    renderColumnsChecklist();
    positionFloatingPopover(p, btn, 350);
    p.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    syncPopoverPanelLayer();
  }

  function closeColumnsPopover() {
    const p = $('columns-popover');
    if (p) p.hidden = true;
    $('btn-columns-picker')?.setAttribute('aria-expanded', 'false');
    syncPopoverPanelLayer();
  }

  $('btn-columns-picker')?.addEventListener('click', () => {
    const p = $('columns-popover');
    if (p && !p.hidden) closeColumnsPopover();
    else openColumnsPopover();
  });
  $('columns-pop-close')?.addEventListener('click', closeColumnsPopover);
  $('columns-pop-search')?.addEventListener('input', renderColumnsChecklist);

  $('columns-pop-list')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-col-key]');
    if (!cb) return;
    const key = cb.getAttribute('data-col-key');
    const currentSet = Array.isArray(state.visibleCols)
      ? new Set(state.visibleCols)
      : new Set(state.allColumns.map((c) => c.key));

    if (cb.checked) {
      currentSet.add(key);
    } else {
      if (currentSet.size <= 1) {
        cb.checked = true;
        return;
      }
      currentSet.delete(key);
    }
    const ordered = state.allColumns.map((c) => c.key).filter((k) => currentSet.has(k));
    state.visibleCols = ordered.length >= state.allColumns.length ? null : ordered;
    renderColumnsButtonTag();
    renderColumnsChecklist();
    renderActiveFilters();
    renderGridFromState();
    saveActiveFilterState();
  });

  $('columns-show-all')?.addEventListener('click', () => {
    state.visibleCols = null;
    renderColumnsButtonTag();
    renderColumnsChecklist();
    renderActiveFilters();
    renderGridFromState();
    saveActiveFilterState();
  });

  // ---- Top-8 Category Filter + "More columns…" ----
  function renderCategoryDropdown() {
    const sel = $('category-filter-select');
    const btn = $('btn-open-cat-popover');
    if (!sel) return;
    const cols = categoryColumns();
    if (!cols.length) {
      sel.innerHTML = '<option value="">No category columns detected</option>';
      sel.disabled = true;
      if (btn) btn.disabled = true;
      return;
    }
    const top8 = cols.slice(0, 8);
    const rest = cols.slice(8);
    const openKey = !$('cat-popover')?.hidden && pop.mode === 'values' ? pop.key : '';
    sel.disabled = false;
    if (btn) btn.disabled = false;
    sel.innerHTML =
      '<option value="">Filter by category…</option>' +
      top8
        .map((c) => {
          const active = state.filters[c.key];
          const mark = active ? `✓ [${active.length}/${c.uniqueCount}] ` : '';
          return `<option value="${esc(c.key)}">${mark}${esc(c.label)} (${c.uniqueCount})</option>`;
        })
        .join('') +
      (rest.length ? `<option value="__MORE__">More columns… (${rest.length})</option>` : '');
    if (openKey && top8.some((c) => c.key === openKey)) {
      sel.value = openKey;
    } else {
      sel.value = '';
    }
  }

  $('category-filter-select')?.addEventListener('change', () => {
    const sel = $('category-filter-select');
    const val = sel?.value;
    const anchor = $('btn-open-cat-popover') || sel;
    if (!val) {
      closePopover();
    } else if (val === '__MORE__') {
      sel.value = '';
      openMoreColumnsPopover(anchor);
    } else {
      openPopover(val, anchor);
    }
  });

  $('btn-open-cat-popover')?.addEventListener('click', () => {
    const catPop = $('cat-popover');
    if (catPop && !catPop.hidden) {
      closePopover();
      return;
    }
    const sel = $('category-filter-select');
    const chosen =
      (sel?.value && sel.value !== '__MORE__' ? sel.value : '') ||
      (lastCategoryKey && state.allColumns.some((c) => c.key === lastCategoryKey) ? lastCategoryKey : '') ||
      categoryColumns()[0]?.key ||
      '';
    if (chosen) {
      if (sel && Array.from(sel.options).some((o) => o.value === chosen)) {
        sel.value = chosen;
      }
      openPopover(chosen, $('btn-open-cat-popover'));
    }
  });

  // ---- Active Filter Pills (Removable Chips) ----
  function renderActiveFilters() {
    const box = $('active-filters');
    if (!box) return;
    const label = (k) => state.allColumns.find((c) => c.key === k)?.label || k;
    const chips = [];
    if (state.year && state.year !== 'ALL') {
      chips.push(`<span class="chip"><strong>Year:</strong> ${esc(state.year)} <button type="button" class="chip-x" data-clear-year="true" aria-label="Remove year filter">✕</button></span>`);
    }
    if (hasActiveChartDateFilter()) {
      chips.push(`<span class="chip"><strong>Date Filter:</strong> ${esc(formatChartDateLabel())} <button type="button" class="chip-x" data-clear-chart-date="true" aria-label="Remove date filter">✕</button></span>`);
    }
    const q = getSearchValue();
    if (q) {
      const scopeName = state.scope === 'ALL' ? '' : `${label(state.scope)}`;
      const opts = [scopeName, state.exact ? 'Exact' : ''].filter(Boolean).join(', ');
      const prefix = opts ? `Search (${opts}):` : 'Search:';
      chips.push(`<span class="chip"><strong>${esc(prefix)}</strong> “${esc(q)}” <button type="button" class="chip-x" data-clear-search="true" aria-label="Remove search filter">✕</button></span>`);
    }
    Object.entries(state.filters).forEach(([k, vals]) => {
      const nice = vals.map((v) => (v === '__BLANK__' ? '(Blanks)' : v));
      const shown = nice.slice(0, 3).join(', ') + (nice.length > 3 ? ` +${nice.length - 3}` : '');
      chips.push(`<span class="chip chip-edit" data-edit-filter="${esc(k)}" title="Click to edit filter"><strong>${esc(label(k))}:</strong> ${esc(shown)} <button type="button" class="chip-x" data-remove-filter="${esc(k)}" aria-label="Remove ${esc(label(k))} filter">✕</button></span>`);
    });
    if (Array.isArray(state.visibleCols) && state.visibleCols.length < state.allColumns.length) {
      chips.push(`<span class="chip"><strong>Columns:</strong> ${state.visibleCols.length}/${state.allColumns.length} shown <button type="button" class="chip-x" data-reset-cols="true" aria-label="Show all columns">✕</button></span>`);
    }
    box.innerHTML = chips.join('');
    syncHeaderFilterButtons();
  }

  $('active-filters')?.addEventListener('click', (e) => {
    const yBtn = e.target.closest('[data-clear-year]');
    if (yBtn) {
      state.year = 'ALL';
      state.customYear = '';
      if (els.yearFilter) els.yearFilter.value = 'ALL';
      syncChartDateFilterUI();
      afterFilterChange({
        loadingTitle: 'Loading All Years…',
        loadingDetail: 'Restoring stat cards, data grid, and charts for All Years…',
      });
      return;
    }
    const cdBtn = e.target.closest('[data-clear-chart-date]');
    if (cdBtn) {
      state.chartPreset = 'all';
      state.dateFrom = '';
      state.dateTo = '';
      state.customMonth = '';
      state.customYear = '';
      syncChartDateFilterUI();
      afterFilterChange();
      return;
    }
    const sBtn = e.target.closest('[data-clear-search]');
    if (sBtn) {
      setSearchValue('');
      afterFilterChange();
      return;
    }
    const cBtn = e.target.closest('[data-reset-cols]');
    if (cBtn) {
      state.visibleCols = null;
      renderColumnsButtonTag();
      renderColumnsChecklist();
      renderActiveFilters();
      renderGridFromState();
      saveActiveFilterState();
      return;
    }
    const x = e.target.closest('[data-remove-filter]');
    if (x) {
      delete state.filters[x.getAttribute('data-remove-filter')];
      afterFilterChange();
      return;
    }
    const editChip = e.target.closest('[data-edit-filter]');
    if (editChip) {
      const colKey = editChip.getAttribute('data-edit-filter');
      if (colKey) {
        e.stopPropagation();
        openPopover(colKey, $('btn-open-cat-popover') || $('category-filter-select'));
      }
    }
  });

  function afterFilterChange(opts = {}) {
    state.page = 1;
    if ($('saved-filter-select')) $('saved-filter-select').value = '';
    if ($('btn-delete-saved-filter')) $('btn-delete-saved-filter').hidden = true;
    renderCategoryDropdown();
    renderActiveFilters();
    if (!opts.skipSave) saveActiveFilterState();
    refreshAll({ loadingTitle: opts.loadingTitle, loadingDetail: opts.loadingDetail });
  }

  // ---- Saved Filters Presets UI ----
  $('saved-filter-select')?.addEventListener('change', (e) => {
    const presetId = e.target.value;
    const delBtn = $('btn-delete-saved-filter');
    if (delBtn) delBtn.hidden = !presetId;
    if (!presetId) return;
    const preset = savedPresetsCache.find((p) => p.id === presetId);
    if (!preset) return;
    closeAllPopovers();
    applySavedStateToWorkspace(preset.state);
    renderCategoryDropdown();
    renderColumnsButtonTag();
    renderActiveFilters();
    saveActiveFilterState();
    setFilterSaveStatus(`Applied “${preset.name}”`);
    refreshAll();
  });

  $('btn-save-filter')?.addEventListener('click', () => {
    const form = $('save-filter-form');
    const inp = $('save-filter-name');
    if (!form || !inp) return;
    form.hidden = false;
    const selId = $('saved-filter-select')?.value;
    const existing = savedPresetsCache.find((p) => p.id === selId);
    if (existing) {
      inp.value = existing.name;
    } else {
      const colNames = Object.keys(state.filters)
        .map((k) => state.allColumns.find((c) => c.key === k)?.label || k)
        .slice(0, 2);
      const q = getSearchValue();
      const parts = [];
      if (state.year && state.year !== 'ALL') parts.push(state.year);
      if (hasActiveChartDateFilter()) parts.push(formatChartDateLabel());
      if (colNames.length) parts.push(colNames.join(' + '));
      if (q) parts.push(`"${q}"`);
      inp.value = parts.length ? parts.join(' · ') : `${activeBatch?.fileName || 'Workspace'} View`;
    }
    inp.focus();
    inp.select();
  });

  $('btn-cancel-save-filter')?.addEventListener('click', () => {
    const form = $('save-filter-form');
    if (form) form.hidden = true;
  });

  $('save-filter-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = $('save-filter-name');
    const name = (inp?.value || '').trim();
    if (!name || !activeBatch) return;
    const currentSelId = $('saved-filter-select')?.value;
    const existing = savedPresetsCache.find((p) => p.id === currentSelId && p.name.toLowerCase() === name.toLowerCase());
    const payload = {
      id: existing ? existing.id : undefined,
      name,
      batchId: activeBatch.id,
      state: serializeWorkspaceFilterState(),
    };
    try {
      const res = await api('/api/filter-presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const saved = await res.json();
        await loadFilterPresets();
        const sel = $('saved-filter-select');
        if (sel) sel.value = saved.id;
        if ($('btn-delete-saved-filter')) $('btn-delete-saved-filter').hidden = false;
        if ($('save-filter-form')) $('save-filter-form').hidden = true;
        saveActiveFilterState();
        setFilterSaveStatus(`Saved preset “${saved.name}”`);
      }
    } catch {
      setFilterSaveStatus('Could not save preset');
    }
  });

  $('btn-delete-saved-filter')?.addEventListener('click', async () => {
    const sel = $('saved-filter-select');
    const id = sel?.value;
    if (!id) return;
    await api(`/api/filter-presets/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    if (sel) sel.value = '';
    if ($('btn-delete-saved-filter')) $('btn-delete-saved-filter').hidden = true;
    await loadFilterPresets();
    setFilterSaveStatus('Deleted preset');
  });

  // ---- Category Value & More Columns Popover ----
  const pop = { mode: 'values', key: null, items: [], selected: new Set(), btn: null, hadFilter: false, didClear: false, truncated: false, distinct: 0 };

  function openMoreColumnsPopover(btn) {
    if (!activeBatch) return;
    closeAllPopovers('cat');
    pop.mode = 'columns';
    pop.key = null;
    pop.btn = btn;
    pop.didClear = false;
    const rest = categoryColumns().slice(8);
    $('cat-pop-title').textContent = `More Columns (${rest.length})`;
    $('cat-pop-search').value = '';
    $('cat-pop-search').placeholder = 'Search columns...';
    if ($('cat-pop-actions')) $('cat-pop-actions').hidden = true;
    if ($('cat-pop-foot')) $('cat-pop-foot').hidden = true;
    pop.items = rest;
    renderMoreColumnsList();
    positionFloatingPopover($('cat-popover'), btn, 320);
    $('cat-popover').hidden = false;
    syncPopoverPanelLayer();
  }

  function renderMoreColumnsList() {
    const term = ($('cat-pop-search').value || '').trim().toLowerCase();
    const list = term ? pop.items.filter((c) => c.label.toLowerCase().includes(term)) : pop.items;
    $('cat-pop-list').innerHTML = list.length
      ? list
          .map((c) => {
            const active = state.filters[c.key];
            const badge = active ? `<span class="cat-pop-active-tag">✓ ${active.length}</span>` : '';
            return `<button type="button" class="cat-pop-item cat-pop-col-pick" data-more-col="${esc(c.key)}">
              <span class="cat-pop-label">${esc(c.label)}</span>${badge}<span class="cat-pop-n tabular">${fmt(c.uniqueCount)}</span></button>`;
          })
          .join('')
      : '<div class="muted-meta" style="padding:10px;">No matching columns.</div>';
  }

  async function openPopover(key, btn, retryAttempt = 0) {
    if (!activeBatch) return;
    if (retryAttempt === 0) {
      closeAllPopovers('cat');
      lastCategoryKey = key;
      pop.mode = 'values';
      pop.key = key;
      pop.btn = btn;
      pop.didClear = false;
      const meta = state.allColumns.find((c) => c.key === key);
      $('cat-pop-title').textContent = meta?.label || 'Category';
      $('cat-pop-search').value = '';
      $('cat-pop-search').placeholder = 'Search values...';
      if ($('cat-pop-actions')) $('cat-pop-actions').hidden = false;
      if ($('cat-pop-foot')) $('cat-pop-foot').hidden = false;
      const clrColBtn = $('cat-clear-col');
      if (clrColBtn) clrColBtn.hidden = !state.filters[key]?.length;
      $('cat-pop-list').innerHTML = '<div class="muted-meta" style="padding:10px;">Loading values…</div>';
      positionFloatingPopover($('cat-popover'), btn, 320);
      $('cat-popover').hidden = false;
      syncPopoverPanelLayer();
    }

    const qs = buildFilterParams();
    qs.set('key', key);
    let res;
    try {
      res = await api(`/api/batches/${activeBatch.id}/category-values?${qs}`, nextSignal('popover'));
    } catch (err) {
      if (err?.name === 'AbortError') return;
      $('cat-pop-list').innerHTML = '<div class="muted-meta" style="padding:10px;">Could not load values.</div>';
      return;
    }
    if (res.status === 404 && retryAttempt === 0) {
      const restored = await tryRestoreActiveBatch(activeBatch.id);
      if (restored) return openPopover(key, btn, 1);
      $('cat-pop-list').innerHTML = '<div class="muted-meta" style="padding:10px;">Workbook expired on server — please re-upload.</div>';
      return;
    }
    if (!res.ok) {
      $('cat-pop-list').innerHTML = '<div class="muted-meta" style="padding:10px;">Could not load values.</div>';
      return;
    }
    const data = await res.json();
    if (pop.mode !== 'values' || pop.key !== key) return;
    const existing = state.filters[key];
    pop.hadFilter = Boolean(existing);
    pop.truncated = Boolean(data.truncated);
    pop.distinct = Number(data.distinct || data.values.length);
    const known = new Set(data.values.map((v) => v.value));
    pop.items = [...data.values];
    (existing || []).forEach((v) => {
      if (!known.has(v)) pop.items.push({ value: v, label: v === '__BLANK__' ? '(Blanks)' : v, count: 0 });
    });
    pop.selected = new Set(existing ? existing : pop.items.map((v) => v.value));
    renderPopList();
  }

  function visibleItems() {
    const term = ($('cat-pop-search').value || '').trim().toLowerCase();
    return term ? pop.items.filter((i) => i.label.toLowerCase().includes(term)) : pop.items;
  }

  function effectivePopSelection() {
    const term = ($('cat-pop-search')?.value || '').trim();
    const vis = visibleItems();
    if (term && !pop.didClear && !pop.hadFilter && vis.length < pop.items.length) {
      const visSet = new Set(vis.map((i) => i.value));
      const allHiddenStillChecked = pop.items.every((i) => visSet.has(i.value) || pop.selected.has(i.value));
      if (allHiddenStillChecked) {
        return vis.filter((i) => pop.selected.has(i.value)).map((i) => i.value);
      }
    }
    return Array.from(pop.selected);
  }

  function updatePopCount() {
    const eff = effectivePopSelection();
    const suffix = pop.truncated ? ` (top ${pop.items.length} of ${fmt(pop.distinct)})` : '';
    $('cat-pop-count').textContent = `${eff.length} of ${pop.items.length} selected${suffix}`;
    $('cat-pop-apply').disabled = eff.length === 0;
  }

  function renderPopList() {
    const items = visibleItems();
    $('cat-pop-list').innerHTML = items.length
      ? items
          .map(
            (i) => `<label class="cat-pop-item"><input type="checkbox" data-v-idx="${pop.items.indexOf(i)}" ${pop.selected.has(i.value) ? 'checked' : ''} />
              <span class="cat-pop-label">${esc(i.label)}</span><span class="cat-pop-n tabular">${fmt(i.count)}</span></label>`,
          )
          .join('')
      : '<div class="muted-meta" style="padding:10px;">No values match.</div>';
    updatePopCount();
  }

  $('cat-pop-list')?.addEventListener('click', (e) => {
    const colBtn = e.target.closest('button[data-more-col]');
    if (colBtn && pop.mode === 'columns') {
      const colKey = colBtn.getAttribute('data-more-col');
      if (colKey) openPopover(colKey, pop.btn || $('btn-open-cat-popover'));
    }
  });

  $('cat-pop-list')?.addEventListener('change', (e) => {
    if (pop.mode !== 'values') return;
    const cb = e.target.closest('input[data-v-idx]');
    if (!cb) return;
    const item = pop.items[Number(cb.getAttribute('data-v-idx'))];
    if (!item) return;
    if (cb.checked) pop.selected.add(item.value);
    else pop.selected.delete(item.value);
    updatePopCount();
  });
  $('cat-pop-search')?.addEventListener('input', () => {
    if (pop.mode === 'columns') renderMoreColumnsList();
    else renderPopList();
  });
  $('cat-select-all')?.addEventListener('click', () => {
    visibleItems().forEach((i) => pop.selected.add(i.value));
    renderPopList();
  });
  $('cat-select-none')?.addEventListener('click', () => {
    pop.selected.clear();
    pop.didClear = true;
    renderPopList();
  });
  $('cat-clear-col')?.addEventListener('click', () => {
    if (pop.mode !== 'values' || !pop.key) return;
    delete state.filters[pop.key];
    closePopover();
    afterFilterChange();
  });
  $('cat-pop-apply')?.addEventListener('click', () => {
    const chosen = effectivePopSelection();
    if (pop.mode !== 'values' || !pop.key || chosen.length === 0) return;
    const chosenSet = new Set(chosen);
    const allSelected =
      !pop.truncated &&
      chosenSet.size === pop.items.length &&
      pop.items.every((i) => chosenSet.has(i.value)) &&
      pop.items.every((i) => i.count > 0);
    if (allSelected) {
      delete state.filters[pop.key];
    } else {
      state.filters[pop.key] = chosen;
    }
    closePopover();
    afterFilterChange();
  });
  function closePopover() {
    const p = $('cat-popover');
    if (p) {
      p.hidden = true;
      p.classList.remove('is-fixed');
    }
    pop.key = null;
    pop.btn = null;
    const sel = $('category-filter-select');
    if (sel) sel.value = '';
    syncPopoverPanelLayer();
  }
  $('cat-pop-close')?.addEventListener('click', closePopover);

  // ---- Unified Search & Search Settings Popover ----
  function populateFindScope() {
    const sel = $('find-scope');
    if (!sel) return;
    sel.innerHTML =
      '<option value="ALL">All columns</option>' +
      state.allColumns.map((c) => `<option value="${esc(c.key)}">${esc(c.label)}</option>`).join('');
    sel.value = 'ALL';
  }

  function syncSearchSettingsUI() {
    const sel = $('find-scope');
    const exactCb = $('find-exact');
    const radioAll = $('scope-mode-all');
    const radioOne = $('scope-mode-one');
    const dot = $('search-settings-dot');
    const isOneCol = Boolean(state.scope && state.scope !== 'ALL');

    if (radioAll) radioAll.checked = !isOneCol;
    if (radioOne) radioOne.checked = isOneCol;
    if (sel) {
      sel.value = state.scope || 'ALL';
      sel.disabled = !isOneCol;
    }
    if (exactCb) exactCb.checked = Boolean(state.exact);
    if (dot) dot.hidden = !isOneCol && !state.exact;
  }

  function openSearchSettingsPopover() {
    const p = $('search-settings-popover');
    const btn = $('btn-search-settings');
    if (!p || !btn) return;
    closeAllPopovers('search');
    syncSearchSettingsUI();
    positionFloatingPopover(p, btn, 290);
    p.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    syncPopoverPanelLayer();
  }

  function closeSearchSettingsPopover() {
    const p = $('search-settings-popover');
    if (p) p.hidden = true;
    $('btn-search-settings')?.setAttribute('aria-expanded', 'false');
    syncPopoverPanelLayer();
  }

  $('btn-search-settings')?.addEventListener('click', () => {
    const p = $('search-settings-popover');
    if (p && !p.hidden) closeSearchSettingsPopover();
    else openSearchSettingsPopover();
  });
  $('search-settings-close')?.addEventListener('click', closeSearchSettingsPopover);

  $('scope-mode-all')?.addEventListener('change', () => {
    state.scope = 'ALL';
    syncSearchSettingsUI();
    renderActiveFilters();
    saveActiveFilterState();
    if (getSearchValue()) {
      clearTimeout(searchTimer);
      state.page = 1;
      refreshAll();
    }
  });

  $('scope-mode-one')?.addEventListener('change', () => {
    const sel = $('find-scope');
    if (sel && (!state.scope || state.scope === 'ALL') && state.allColumns.length) {
      state.scope = state.allColumns[0].key;
    }
    syncSearchSettingsUI();
    renderActiveFilters();
    saveActiveFilterState();
    if (getSearchValue()) {
      clearTimeout(searchTimer);
      state.page = 1;
      refreshAll();
    }
  });

  $('find-scope')?.addEventListener('change', (e) => {
    state.scope = e.target.value || 'ALL';
    syncSearchSettingsUI();
    renderActiveFilters();
    saveActiveFilterState();
    if (getSearchValue()) {
      clearTimeout(searchTimer);
      state.page = 1;
      refreshAll();
    }
  });

  $('find-exact')?.addEventListener('change', (e) => {
    state.exact = Boolean(e.target.checked);
    syncSearchSettingsUI();
    renderActiveFilters();
    saveActiveFilterState();
    if (getSearchValue()) {
      clearTimeout(searchTimer);
      state.page = 1;
      refreshAll();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllPopovers();
      const rm = $('row-modal');
      if (rm) rm.hidden = true;
    }
  });

  [
    ['cat-popover', 'cat'],
    ['columns-popover', 'columns'],
    ['search-settings-popover', 'search'],
  ].forEach(([id, tag]) => {
    $(id)?.addEventListener(
      'click',
      (e) => {
        e.__lgInsidePop = tag;
      },
      true,
    );
  });

  document.addEventListener('click', (e) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const target = e.target;
    const catPop = $('cat-popover');
    if (
      catPop &&
      !catPop.hidden &&
      e.__lgInsidePop !== 'cat' &&
      !path.includes(catPop) &&
      (!target || (!catPop.contains(target) && !target.closest?.('#btn-open-cat-popover') && !target.closest?.('#category-filter-select') && !target.closest?.('[data-th-filter]')))
    ) {
      closePopover();
    }
    const colPop = $('columns-popover');
    if (
      colPop &&
      !colPop.hidden &&
      e.__lgInsidePop !== 'columns' &&
      !path.includes(colPop) &&
      (!target || (!colPop.contains(target) && !target.closest?.('#btn-columns-picker')))
    ) {
      closeColumnsPopover();
    }
    const searchPop = $('search-settings-popover');
    if (
      searchPop &&
      !searchPop.hidden &&
      e.__lgInsidePop !== 'search' &&
      !path.includes(searchPop) &&
      (!target || (!searchPop.contains(target) && !target.closest?.('#btn-search-settings')))
    ) {
      closeSearchSettingsPopover();
    }
  });

  let searchTimer = null;
  function onSearchChanged() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.page = 1;
      renderActiveFilters();
      saveActiveFilterState();
      refreshAll();
    }, 320);
  }
  els.panelSearch?.addEventListener('input', onSearchChanged);
  els.panelSearch?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(searchTimer);
      state.page = 1;
      renderActiveFilters();
      saveActiveFilterState();
      refreshAll();
    }
  });

  $('btn-clear-all')?.addEventListener('click', () => {
    state.filters = {};
    state.sort = [];
    state.scope = 'ALL';
    state.exact = false;
    state.year = 'ALL';
    state.chartPreset = 'all';
    state.dateFrom = '';
    state.dateTo = '';
    state.customMonth = '';
    state.customYear = '';
    state.visibleCols = null;
    lastCategoryKey = '';
    setSearchValue('');
    syncSearchSettingsUI();
    syncChartDateFilterUI();
    if ($('category-filter-select')) $('category-filter-select').value = '';
    if (els.yearFilter) els.yearFilter.value = 'ALL';
    if ($('saved-filter-select')) $('saved-filter-select').value = '';
    if ($('btn-delete-saved-filter')) $('btn-delete-saved-filter').hidden = true;
    closeAllPopovers();
    renderColumnsButtonTag();
    clearSavedBatchFilterState(activeBatch?.id);
    afterFilterChange({
      skipSave: true,
      loadingTitle: 'Loading All Years…',
      loadingDetail: 'Cleared all filters and restored All Years across stat cards, data grid, and charts…',
    });
  });

  function resolveCompanyColor(name, fallbackIdx) {
    const rules = graphConfig?.companyColors || [];
    const low = String(name || '').trim().toLowerCase();
    for (const rule of rules) {
      const k = String(rule.company || '').trim().toLowerCase();
      if (k && (low === k || low.includes(k))) return rule.color;
    }
    const palette = ['#0284c7', '#059669', '#d97706', '#7c3aed', '#db2777', '#0d9488'];
    return palette[fallbackIdx % palette.length];
  }

  function hexToRgba(hex, alpha) {
    const clean = String(hex || '').replace('#', '').trim();
    if (clean.length === 3) {
      const r = parseInt(clean[0] + clean[0], 16);
      const g = parseInt(clean[1] + clean[1], 16);
      const b = parseInt(clean[2] + clean[2], 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    if (clean.length === 6) {
      const r = parseInt(clean.slice(0, 2), 16);
      const g = parseInt(clean.slice(2, 4), 16);
      const b = parseInt(clean.slice(4, 6), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
    return `rgba(79, 70, 229, ${alpha})`;
  }

  function makeVerticalAreaGradient(hex, topAlpha, bottomAlpha) {
    return (context) => {
      const chart = context.chart;
      const area = chart.chartArea;
      if (!area) return hexToRgba(hex, topAlpha);
      const grad = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
      grad.addColorStop(0, hexToRgba(hex, topAlpha));
      grad.addColorStop(0.65, hexToRgba(hex, topAlpha * 0.4));
      grad.addColorStop(1, hexToRgba(hex, bottomAlpha));
      return grad;
    };
  }

  const legendSpacingPlugin = {
    id: 'legendSpacing',
    beforeInit(chart) {
      const legend = chart.legend;
      if (!legend || typeof legend.fit !== 'function') return;
      const origFit = legend.fit;
      legend.fit = function fitWithExtraBottomGap() {
        origFit.call(this);
        if (this.options && this.options.position === 'top') {
          this.height += 22;
        } else if (this.options && this.options.position === 'bottom') {
          this.height += 14;
        }
      };
    },
  };

  function renderCharts() {
    if (!fullAnalytics || !graphConfig || typeof Chart === 'undefined') return;
    const isDark = document.documentElement.classList.contains('dark');
    const weight = Math.min(700, Math.max(400, Number(graphConfig.fontWeight) || 500));
    const lineWidth = Math.min(6, Math.max(1, Number(graphConfig.lineWidth) || 3));
    const textColor = isDark ? '#e4e4e7' : '#18181b';
    const mutedAxisColor = isDark ? '#a1a1aa' : '#475569';
    const gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
    const chosenFamily = graphConfig.fontFamily || 'Roboto';
    const font = {
      family: `"${chosenFamily}", "Roboto", system-ui, -apple-system, sans-serif`,
      size: Number(graphConfig.fontSize) || 13,
      weight,
    };
    const tickFont = {
      family: font.family,
      size: Math.max(11, (Number(graphConfig.fontSize) || 13) - 1),
      weight,
    };
    const colors = {
      ...graphConfig.chartColors,
      intake: String(graphConfig.chartColors?.intake || '').toLowerCase() === '#0f172a' ? '#4f46e5' : (graphConfig.chartColors?.intake || '#4f46e5'),
      closed: String(graphConfig.chartColors?.closed || '').toLowerCase() === '#0284c7' ? '#06b6d4' : (graphConfig.chartColors?.closed || '#06b6d4'),
    };

    const monthly = pickSeries('line');
    const weekly = pickSeries('weekly');
    const slaSeries = pickSeries('sla');
    const wc = fullAnalytics.workCenterBars || [];
    const comp = fullAnalytics.companyBreakdown || wc;

    const sharedTooltip = {
      backgroundColor: isDark ? '#18181b' : '#0f172a',
      titleColor: '#ffffff',
      bodyColor: '#e2e8f0',
      titleFont: { family: font.family, size: 13, weight: 700 },
      bodyFont: { family: font.family, size: 12, weight: 400 },
      padding: 12,
      cornerRadius: 8,
      titleMarginBottom: 6,
      bodySpacing: 5,
      usePointStyle: true,
    };

    const sharedLegend = {
      position: graphConfig.legendPosition || 'top',
      align: 'start',
      labels: {
        color: textColor,
        font,
        padding: 22,
        boxWidth: 10,
        boxHeight: 10,
        usePointStyle: true,
        pointStyle: 'circle',
      },
    };

    const baseScales = {
      x: {
        ticks: { color: mutedAxisColor, font: tickFont, padding: 10, maxRotation: 25, autoSkip: true, autoSkipPadding: 20 },
        grid: { display: false },
        border: { color: gridColor },
      },
      y: {
        beginAtZero: true,
        ticks: { color: mutedAxisColor, font: tickFont, padding: 10 },
        grid: { color: gridColor, tickLength: 6 },
        border: { display: false },
      },
    };

    const makeOrReplace = (id, cfg) => {
      if (charts[id]) charts[id].destroy();
      const canvas = document.getElementById(id);
      if (canvas) {
        cfg.options = {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          layout: { padding: { top: 20, right: 22, bottom: 14, left: 10 } },
          interaction: { mode: 'index', intersect: false },
          ...(cfg.options || {}),
        };
        cfg.plugins = [legendSpacingPlugin, ...(cfg.plugins || [])];
        charts[id] = new Chart(canvas, cfg);
      }
    };

    const monthlyType = graphConfig.chartTypes?.monthlyLine || 'line';
    const denseMonthly = monthly.length > 36;
    makeOrReplace('chart-monthly-line', {
      type: monthlyType,
      data: {
        labels: monthly.map((m) => m.label),
        datasets: [
          {
            label: 'Total Intake',
            data: monthly.map((m) => m.total),
            borderColor: colors.intake,
            backgroundColor: monthlyType === 'line' ? makeVerticalAreaGradient(colors.intake, isDark ? 0.34 : 0.28, 0.03) : hexToRgba(colors.intake, 0.85),
            fill: monthlyType === 'line',
            borderWidth: lineWidth,
            borderRadius: monthlyType === 'bar' ? 6 : 0,
            barPercentage: 0.65,
            categoryPercentage: 0.72,
            pointRadius: denseMonthly ? 2.5 : 4,
            pointHoverRadius: 6,
            pointBackgroundColor: colors.intake,
            pointBorderColor: isDark ? '#09090b' : '#ffffff',
            pointBorderWidth: 1.5,
            tension: 0.35,
          },
          {
            label: 'Closed',
            data: monthly.map((m) => m.closed),
            borderColor: colors.closed,
            backgroundColor: monthlyType === 'line' ? makeVerticalAreaGradient(colors.closed, isDark ? 0.3 : 0.24, 0.03) : hexToRgba(colors.closed, 0.85),
            fill: monthlyType === 'line',
            borderWidth: lineWidth,
            borderRadius: monthlyType === 'bar' ? 6 : 0,
            barPercentage: 0.65,
            categoryPercentage: 0.72,
            pointRadius: denseMonthly ? 2.5 : 4,
            pointHoverRadius: 6,
            pointBackgroundColor: colors.closed,
            pointBorderColor: isDark ? '#09090b' : '#ffffff',
            pointBorderWidth: 1.5,
            tension: 0.35,
          },
        ],
      },
      options: {
        scales: baseScales,
        plugins: { legend: sharedLegend, tooltip: sharedTooltip },
      },
    });

    makeOrReplace('chart-workctr-bar', {
      type: 'bar',
      data: {
        labels: wc.map((w) => w.name),
        datasets: [
          { label: 'On Time', data: wc.map((w) => w.onTime), backgroundColor: colors.onTime, stack: 's', borderRadius: 4, barPercentage: 0.66, categoryPercentage: 0.74 },
          { label: 'Overdue', data: wc.map((w) => w.overdue), backgroundColor: colors.overdue, stack: 's', borderRadius: 4, barPercentage: 0.66, categoryPercentage: 0.74 },
          { label: 'Open / Other', data: wc.map((w) => w.other), backgroundColor: colors.open, stack: 's', borderRadius: 4, barPercentage: 0.66, categoryPercentage: 0.74 },
        ],
      },
      options: {
        scales: {
          x: { ...baseScales.x, stacked: true },
          y: { ...baseScales.y, stacked: true },
        },
        plugins: { legend: sharedLegend, tooltip: sharedTooltip },
      },
    });

    const sumField = (arr, field) => arr.reduce((acc, item) => acc + Number(item[field] || 0), 0);
    const spanText = (arr, emptyMsg) =>
      arr.length ? (arr.length === 1 ? arr[0].label : `${arr[0].label} – ${arr[arr.length - 1].label}`) : emptyMsg;
    const undatedCount = Number(fullAnalytics.rowsWithoutDateCount || 0);
    const undatedNote = undatedCount > 0 ? ` (${fmt(undatedCount)} undated)` : '';
    const wcTotal = wc.reduce((acc, w) => acc + Number(w.total || 0), 0);
    const compTotal = comp.reduce((acc, c) => acc + Number(c.total || 0), 0);

    const c1Meta = $('chart1-scope-meta');
    if (c1Meta) {
      c1Meta.textContent = monthly.length
        ? `${spanText(monthly)} · Intake: ${fmt(sumField(monthly, 'total'))} · Closed: ${fmt(sumField(monthly, 'closed'))}${undatedNote}`
        : `No date values detected in ${fmt(fullAnalytics.filteredRows)} filtered rows`;
    }
    const c2Meta = $('chart2-scope-meta');
    if (c2Meta) {
      c2Meta.textContent = wc.length
        ? `Synced with ${fmt(wcTotal)} of ${fmt(fullAnalytics.filteredRows)} Excel rows (On Time + Overdue + Open)`
        : 'No Work Center / category rows in active scope';
    }

    const weeklyType = graphConfig.chartTypes?.weeklyVolume || 'bar';
    const c3Meta = $('chart3-scope-meta');
    if (c3Meta) {
      c3Meta.textContent = weekly.length
        ? `${spanText(weekly)} · Intake: ${fmt(sumField(weekly, 'total'))} · Closed: ${fmt(sumField(weekly, 'closed'))} · Overdue: ${fmt(sumField(weekly, 'overdue'))}${undatedNote}`
        : `No date values detected in ${fmt(fullAnalytics.filteredRows)} filtered rows`;
    }
    makeOrReplace('chart-weekly', {
      type: weeklyType,
      data: {
        labels: weekly.map((w) => w.label),
        datasets: [
          {
            label: 'Total Intake',
            data: weekly.map((w) => w.total),
            backgroundColor: weeklyType === 'line' ? makeVerticalAreaGradient(colors.intake, isDark ? 0.3 : 0.24, 0.03) : colors.intake,
            fill: weeklyType === 'line',
            borderColor: colors.intake,
            borderWidth: weeklyType === 'line' ? lineWidth : 0,
            borderRadius: weeklyType === 'bar' ? 6 : 0,
            barPercentage: 0.72,
            categoryPercentage: 0.78,
            pointRadius: weekly.length > 36 ? 2 : 3.5,
            pointHoverRadius: 6,
            tension: 0.35,
          },
          {
            label: 'Closed',
            data: weekly.map((w) => w.closed),
            backgroundColor: weeklyType === 'line' ? makeVerticalAreaGradient(colors.closed, isDark ? 0.26 : 0.2, 0.02) : colors.closed,
            fill: weeklyType === 'line',
            borderColor: colors.closed,
            borderWidth: weeklyType === 'line' ? lineWidth : 0,
            borderRadius: weeklyType === 'bar' ? 6 : 0,
            barPercentage: 0.72,
            categoryPercentage: 0.78,
            pointRadius: weekly.length > 36 ? 2 : 3.5,
            pointHoverRadius: 6,
            tension: 0.35,
          },
          {
            label: 'Overdue',
            data: weekly.map((w) => w.overdue),
            backgroundColor: weeklyType === 'line' ? makeVerticalAreaGradient(colors.overdue, isDark ? 0.24 : 0.18, 0.02) : colors.overdue,
            fill: weeklyType === 'line',
            borderColor: colors.overdue,
            borderWidth: weeklyType === 'line' ? lineWidth : 0,
            borderRadius: weeklyType === 'bar' ? 6 : 0,
            barPercentage: 0.72,
            categoryPercentage: 0.78,
            pointRadius: weekly.length > 36 ? 2 : 3.5,
            pointHoverRadius: 6,
            tension: 0.35,
          },
        ],
      },
      options: {
        scales: baseScales,
        plugins: { legend: sharedLegend, tooltip: sharedTooltip },
      },
    });

    const slaOnSum = sumField(slaSeries, 'onTime');
    const slaOvSum = sumField(slaSeries, 'overdue');
    const slaWinPct = slaOnSum + slaOvSum ? Math.round((slaOnSum / (slaOnSum + slaOvSum)) * 1000) / 10 : 0;
    const c4Meta = $('chart4-scope-meta');
    if (c4Meta) {
      c4Meta.textContent = slaSeries.length
        ? `${spanText(slaSeries)} · On Time: ${fmt(slaOnSum)} · Overdue: ${fmt(slaOvSum)} · SLA: ${slaWinPct}%${undatedNote}`
        : `No date values detected in ${fmt(fullAnalytics.filteredRows)} filtered rows`;
    }
    const c5Meta = $('chart5-scope-meta');
    if (c5Meta) {
      c5Meta.textContent = comp.length
        ? `Synced with ${fmt(compTotal)} of ${fmt(fullAnalytics.filteredRows)} Excel rows · AI brand colors`
        : 'Automatically applies remembered AI company brand colors';
    }
    makeOrReplace('chart-monthly-sla', {
      type: 'bar',
      data: {
        labels: slaSeries.map((m) => m.label),
        datasets: [
          {
            label: 'SLA %',
            type: 'line',
            data: slaSeries.map((m) => ((Number(m.onTime || 0) + Number(m.overdue || 0)) > 0 ? m.slaCompliancePct : null)),
            spanGaps: true,
            borderColor: colors.compliance,
            backgroundColor: makeVerticalAreaGradient(colors.compliance, isDark ? 0.22 : 0.14, 0.01),
            fill: true,
            borderWidth: lineWidth,
            pointRadius: slaSeries.length > 36 ? 2.5 : 4,
            pointHoverRadius: 6,
            tension: 0.35,
            yAxisID: 'y1',
          },
          {
            label: 'On Time',
            data: slaSeries.map((m) => m.onTime),
            backgroundColor: colors.onTime,
            borderRadius: 6,
            barPercentage: 0.72,
            categoryPercentage: 0.78,
            yAxisID: 'y',
          },
          {
            label: 'Overdue',
            data: slaSeries.map((m) => m.overdue),
            backgroundColor: colors.overdue,
            borderRadius: 6,
            barPercentage: 0.72,
            categoryPercentage: 0.78,
            yAxisID: 'y',
          },
        ],
      },
      options: {
        scales: {
          x: baseScales.x,
          y: baseScales.y,
          y1: {
            position: 'right',
            min: 0,
            max: 100,
            ticks: { color: mutedAxisColor, font: tickFont, padding: 10, callback: (v) => `${v}%` },
            grid: { drawOnChartArea: false },
            border: { display: false },
          },
        },
        plugins: {
          legend: sharedLegend,
          tooltip: {
            ...sharedTooltip,
            callbacks: {
              label(ctx) {
                if (ctx.raw === null || ctx.raw === undefined) return `${ctx.dataset.label}: N/A`;
                if (ctx.dataset.yAxisID === 'y1') return `${ctx.dataset.label}: ${ctx.raw}%`;
                return `${ctx.dataset.label}: ${Number(ctx.raw).toLocaleString()}`;
              },
            },
          },
        },
      },
    });

    const compType = graphConfig.chartTypes?.companyBreakdown || 'bar';
    makeOrReplace('chart-company-breakdown', {
      type: compType,
      data: {
        labels: comp.map((c) => c.name),
        datasets: [
          {
            label: 'Total Items (Brand Color & Icon Memory)',
            data: comp.map((c) => c.total),
            backgroundColor: comp.map((c, idx) => resolveCompanyColor(c.name, idx)),
            borderRadius: compType === 'bar' ? 6 : 0,
            barPercentage: 0.58,
            categoryPercentage: 0.72,
          },
        ],
      },
      options: {
        scales: compType === 'doughnut' ? undefined : baseScales,
        plugins: { legend: sharedLegend, tooltip: sharedTooltip },
      },
    });
  }

  function syncCustomizerInputs() {
    if (!graphConfig) return;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal('gc-font-family', graphConfig.fontFamily || 'Roboto');
    setVal('gc-font-size', graphConfig.fontSize || 13);
    setVal('gc-font-weight', String(graphConfig.fontWeight || '500'));
    setVal('gc-line-width', String(graphConfig.lineWidth || 3));
    setVal('gc-legend-pos', graphConfig.legendPosition || 'top');
    setVal('gc-color-intake', graphConfig.chartColors.intake);
    setVal('gc-color-closed', graphConfig.chartColors.closed);
    setVal('gc-color-ontime', graphConfig.chartColors.onTime);
    setVal('gc-color-overdue', graphConfig.chartColors.overdue);
    setVal('gc-color-open', graphConfig.chartColors.open);
    setVal('gc-color-compliance', graphConfig.chartColors.compliance);
    setVal('type-monthly-line', graphConfig.chartTypes?.monthlyLine || 'line');
    setVal('type-weekly-vol', graphConfig.chartTypes?.weeklyVolume || 'bar');
    setVal('type-company-breakdown', graphConfig.chartTypes?.companyBreakdown || 'bar');
  }

  function setUploadProgress(pct, msg) {
    const bar = $('upload-progress-bar');
    const pctEl = $('upload-progress-pct');
    const msgEl = $('upload-modal-message');
    const safePct = Math.max(5, Math.min(100, Math.round(pct)));
    if (bar) bar.style.width = `${safePct}%`;
    if (pctEl) pctEl.textContent = `${safePct}%`;
    if (msgEl && msg) msgEl.textContent = msg;
  }

  function makeUploadId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID().replace(/-/g, '');
    }
    return `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }

  async function tryGzipCsvBlob(file) {
    if (typeof window.CompressionStream !== 'function' || !/\.csv$/i.test(file.name)) return null;
    try {
      const compressedStream = file.stream().pipeThrough(new window.CompressionStream('gzip'));
      const buf = await new Response(compressedStream).arrayBuffer();
      return new Blob([buf], { type: 'application/gzip' });
    } catch {
      return null;
    }
  }

  function sendDirectUpload(blobOrFile, filename, isGzip, opts = {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload', true);
      xhr.withCredentials = true;
      if (isGzip) xhr.setRequestHeader('X-Compressed', 'gzip');
      if (opts.restoreBatchId) xhr.setRequestHeader('X-Restore-Batch-Id', String(opts.restoreBatchId));
      if (opts.restoreConfirmed !== undefined) xhr.setRequestHeader('X-Restore-Confirmed', opts.restoreConfirmed ? '1' : '0');

      xhr.upload.onprogress = (ev) => {
        if (!opts.silent && ev.lengthComputable && ev.total > 0) {
          const p = 10 + (ev.loaded / ev.total) * 65;
          setUploadProgress(p, p >= 74 ? 'Parsing Raw Data sheet & classifying columns A–AN...' : `Uploading ${filename}...`);
        }
      };

      xhr.upload.onload = () => {
        if (!opts.silent) setUploadProgress(82, 'Parsing Excel rows & analytics...');
      };

      xhr.onload = () => {
        if (xhr.status === 401) {
          window.location.href = '/login';
          reject(new Error('Please sign in first.'));
          return;
        }
        let body = {};
        try {
          body = JSON.parse(xhr.responseText || '{}');
        } catch {
          body = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          if (!opts.silent) setUploadProgress(100, 'Conversion complete!');
          resolve(body);
        } else {
          const err = new Error(
            body.error ||
              (xhr.status === 413
                ? 'Upload failed (HTTP 413): Payload exceeds gateway limit.'
                : `Upload failed (HTTP ${xhr.status}). Check file format (.xlsx, .xlsm, .csv).`),
          );
          err.status = xhr.status;
          reject(err);
        }
      };

      xhr.onerror = () => reject(new Error('Network error while uploading Excel file. Make sure the server is running.'));
      const fd = new FormData();
      fd.append('file', blobOrFile, filename);
      xhr.send(fd);
    });
  }

  async function sendOneChunk(uploadId, file, chunkIndex, totalChunks, chunkSize) {
    const start = chunkIndex * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const slice = file.slice(start, end);
    const res = await fetch('/api/upload/chunk', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Upload-Id': uploadId,
        'X-Chunk-Index': String(chunkIndex),
        'X-Total-Chunks': String(totalChunks),
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: slice,
    });
    if (res.status === 401) {
      window.location.href = '/login';
      throw new Error('Please sign in first.');
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const err = new Error(body.error || `Chunk upload failed (HTTP ${res.status}).`);
      err.status = res.status;
      throw err;
    }
  }

  async function uploadWorkbookInChunks(file, initialChunkBytes = 2 * 1024 * 1024, opts = {}) {
    let chunkSize = initialChunkBytes;
    for (let attempt = 0; attempt < 2; attempt++) {
      const uploadId = makeUploadId();
      const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
      let hit413 = false;

      for (let i = 0; i < totalChunks; i++) {
        if (!opts.silent) {
          setUploadProgress(
            10 + ((i + 0.2) / totalChunks) * 68,
            `Uploading ${file.name} (part ${i + 1} of ${totalChunks})...`,
          );
        }
        try {
          await sendOneChunk(uploadId, file, i, totalChunks, chunkSize);
        } catch (err) {
          if (err?.status === 413 && chunkSize > 750 * 1024) {
            chunkSize = 750 * 1024;
            hit413 = true;
            break;
          }
          throw err;
        }
        if (!opts.silent) {
          setUploadProgress(
            10 + ((i + 1) / totalChunks) * 68,
            i + 1 === totalChunks ? 'Finalizing workbook assembly...' : `Uploading ${file.name} (${i + 1}/${totalChunks})...`,
          );
        }
      }

      if (hit413) continue;

      for (let workerRetry = 0; workerRetry < 2; workerRetry++) {
        if (!opts.silent) setUploadProgress(84, 'Parsing Excel rows & analytics...');
        const completeHeaders = { 'Content-Type': 'application/json' };
        if (opts.restoreBatchId) completeHeaders['X-Restore-Batch-Id'] = String(opts.restoreBatchId);
        if (opts.restoreConfirmed !== undefined) completeHeaders['X-Restore-Confirmed'] = opts.restoreConfirmed ? '1' : '0';
        const completeRes = await fetch('/api/upload/complete', {
          method: 'POST',
          credentials: 'same-origin',
          headers: completeHeaders,
          body: JSON.stringify({
            uploadId,
            fileName: file.name,
            totalChunks,
            restoreBatchId: opts.restoreBatchId || undefined,
            restoreConfirmed: opts.restoreConfirmed || false,
          }),
        });
        if (completeRes.status === 401) {
          window.location.href = '/login';
          throw new Error('Please sign in first.');
        }
        const body = await completeRes.json().catch(() => ({}));
        if (completeRes.status === 409 && Array.isArray(body.missingChunks) && body.missingChunks.length) {
          for (const missingIdx of body.missingChunks) {
            await sendOneChunk(uploadId, file, missingIdx, totalChunks, chunkSize);
          }
          continue;
        }
        if (!completeRes.ok) {
          throw new Error(body.error || `Upload assembly failed (HTTP ${completeRes.status}).`);
        }
        if (!opts.silent) setUploadProgress(100, 'Conversion complete!');
        return body;
      }
      throw new Error('Upload workers rotated before assembly finished. Please try uploading again.');
    }
    throw new Error('Upload failed (HTTP 413): Payload exceeds hosting gateway limit.');
  }

  async function handleFileUpload(file) {
    if (!file) return;
    showWorkspaceFeedback('');

    const lower = (file.name || '').toLowerCase();
    if (lower.endsWith('.xls')) {
      showWorkspaceFeedback('Legacy .xls binary format is not supported directly. Please save the workbook as .xlsx or .csv and upload again.');
      return;
    }
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xlsm') && !lower.endsWith('.csv')) {
      showWorkspaceFeedback('Unsupported format. Please upload .xlsx, .xlsm, or .csv.');
      return;
    }
    if (file.size > 100 * 1024 * 1024) {
      showWorkspaceFeedback('File exceeds the 100 MB maximum upload limit.');
      return;
    }

    if (els.overlay) els.overlay.hidden = false;
    setUploadProgress(10, `Uploading ${file.name}...`);

    try {
      const DIRECT_LIMIT_BYTES = 2.8 * 1024 * 1024;
      let data = null;

      if (file.size <= DIRECT_LIMIT_BYTES) {
        try {
          data = await sendDirectUpload(file, file.name, false);
        } catch (err) {
          if (err?.status === 413) {
            data = await uploadWorkbookInChunks(file, 1024 * 1024);
          } else {
            throw err;
          }
        }
      } else {
        const gzBlob = await tryGzipCsvBlob(file);
        if (gzBlob && gzBlob.size <= DIRECT_LIMIT_BYTES) {
          try {
            data = await sendDirectUpload(gzBlob, file.name, true);
          } catch (err) {
            if (err?.status === 413) {
              data = await uploadWorkbookInChunks(file, 1024 * 1024);
            } else {
              throw err;
            }
          }
        } else {
          data = await uploadWorkbookInChunks(file, 2 * 1024 * 1024);
        }
      }

      await cacheBatchFile(data.id, data, file);
      const batchesRes = await api(`/api/batches?include_id=${data.id}`);
      const fetchedBatches = batchesRes.ok ? await batchesRes.json() : [];
      batchesCache = fetchedBatches.some((b) => b.id === data.id) ? fetchedBatches : [data, ...fetchedBatches];
      if (els.batchSearch) els.batchSearch.value = '';
      populateBatchSelect(batchesCache);
      await loadBatch(data, { resetFilters: true });
    } catch (err) {
      if (err?.message !== 'Please sign in first.') {
        showWorkspaceFeedback(err?.message || 'Unable to upload Excel workbook.');
      }
    } finally {
      if (els.overlay) els.overlay.hidden = true;
    }
  }

  $('excel-upload')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    handleFileUpload(file);
  });
  $('excel-upload-empty')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    handleFileUpload(file);
  });

  async function confirmActiveBatch(goNext, retryAttempt = 0) {
    if (!activeBatch) return;
    const res = await api(`/api/batches/${activeBatch.id}/confirm`, { method: 'POST' });
    if (res.status === 404 && retryAttempt === 0) {
      const restored = await tryRestoreActiveBatch(activeBatch.id);
      if (restored) return confirmActiveBatch(goNext, 1);
    }
    if (!res.ok) {
      showWorkspaceFeedback('Unable to confirm workbook on server. Please re-upload your Excel file.');
      return;
    }
    activeBatch.isConfirmed = true;
    await updateCachedBatchConfirmed(activeBatch.id, true);
    if (els.banner) els.banner.hidden = true;
    if (els.modal) els.modal.hidden = true;
    if (goNext && pendingNavHref) window.location.href = pendingNavHref;
  }

  async function rejectActiveBatch() {
    if (!activeBatch) return;
    const oldId = activeBatch.id;
    await api(`/api/batches/${oldId}`, { method: 'DELETE' }).catch(() => {});
    await deleteCachedBatchFile(oldId);
    await clearSavedBatchFilterState(oldId);
    if (window.history?.replaceState) {
      window.history.replaceState(null, '', '/reports');
    }
    if (els.modal) els.modal.hidden = true;
    showEmptyState();
    $('excel-upload')?.click();
  }

  $('btn-confirm-save')?.addEventListener('click', () => confirmActiveBatch(false));
  $('modal-btn-confirm-save')?.addEventListener('click', () => confirmActiveBatch(true));
  $('btn-reject-reupload')?.addEventListener('click', rejectActiveBatch);
  $('modal-btn-reject-reupload')?.addEventListener('click', rejectActiveBatch);
  $('modal-btn-keep-reviewing')?.addEventListener('click', () => {
    if (els.modal) els.modal.hidden = true;
    pendingNavHref = null;
  });

  $('btn-toggle-customizer')?.addEventListener('click', () => {
    const p = $('graph-customizer-panel');
    if (p) p.hidden = !p.hidden;
  });

  ['gc-font-family', 'gc-font-size', 'gc-font-weight', 'gc-line-width', 'gc-legend-pos', 'gc-color-intake', 'gc-color-closed', 'gc-color-ontime', 'gc-color-overdue', 'gc-color-open', 'gc-color-compliance', 'type-monthly-line', 'type-weekly-vol', 'type-company-breakdown'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => {
      if (!graphConfig) return;
      graphConfig.fontFamily = document.getElementById('gc-font-family').value;
      graphConfig.fontSize = Number(document.getElementById('gc-font-size').value) || 13;
      graphConfig.fontWeight = document.getElementById('gc-font-weight')?.value || '500';
      graphConfig.lineWidth = Number(document.getElementById('gc-line-width')?.value) || 3;
      graphConfig.legendPosition = document.getElementById('gc-legend-pos').value;
      graphConfig.chartColors = {
        intake: document.getElementById('gc-color-intake').value,
        closed: document.getElementById('gc-color-closed').value,
        onTime: document.getElementById('gc-color-ontime').value,
        overdue: document.getElementById('gc-color-overdue').value,
        open: document.getElementById('gc-color-open').value,
        compliance: document.getElementById('gc-color-compliance').value,
      };
      graphConfig.chartTypes = {
        monthlyLine: document.getElementById('type-monthly-line').value,
        weeklyVolume: document.getElementById('type-weekly-vol').value,
        companyBreakdown: document.getElementById('type-company-breakdown').value,
      };
      renderCharts();
    });
  });

  document.getElementById('btn-save-graph-style')?.addEventListener('click', async () => {
    if (!graphConfig) return;
    await fetch('/api/graph-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(graphConfig),
    });
  });

  document.getElementById('btn-save-graph-report')?.addEventListener('click', async () => {
    if (!activeBatch || !fullAnalytics) return;
    const title = prompt('Name this customized graph report:', `${activeBatch.fileName} — Custom Graphs`) || `${activeBatch.fileName} — Custom Graphs`;
    await fetch('/api/graph-reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchId: activeBatch.id,
        batchName: activeBatch.fileName,
        title,
        config: graphConfig,
        summarySnapshot: {
          totalRows: fullAnalytics.filteredRows,
          slaCompliancePct: fullAnalytics.slaCompliancePct,
        },
      }),
    });
  });

  function captureWorkspaceChartJpegs() {
    const isDark = document.documentElement.classList.contains('dark');
    const bgHex = isDark ? '#09090b' : '#ffffff';
    const specs = [
      { id: 'chart-monthly-line', title: $('title-monthly-line')?.textContent?.trim() || 'Intake & Closure Trend', wide: false },
      { id: 'chart-workctr-bar', title: 'Work Center SLA Split', wide: false },
      { id: 'chart-weekly', title: $('title-weekly-vol')?.textContent?.trim() || 'Weekly Volume', wide: false },
      { id: 'chart-monthly-sla', title: 'SLA Compliance (%) vs Volume', wide: false },
      { id: 'chart-company-breakdown', title: 'Company / Breakdown', wide: true },
    ];
    const captured = [];
    for (const spec of specs) {
      const src = $(spec.id);
      if (!src || !src.width || !src.height) continue;
      try {
        const tmp = document.createElement('canvas');
        tmp.width = src.width;
        tmp.height = src.height;
        const ctx = tmp.getContext('2d');
        if (!ctx) continue;
        ctx.fillStyle = bgHex;
        ctx.fillRect(0, 0, tmp.width, tmp.height);
        ctx.drawImage(src, 0, 0);
        const dataUrl = tmp.toDataURL('image/jpeg', 0.9);
        if (/^data:image\/jpeg;base64,/i.test(dataUrl)) {
          captured.push({ title: spec.title, wide: spec.wide, dataUrl });
        }
      } catch {
        /* ignore canvas capture errors */
      }
    }
    return captured;
  }

  async function triggerGridExport(kind, retryAttempt = 0) {
    if (!activeBatch) return;
    const qs = buildExportParams();
    const base = activeBatch.fileName.replace(/\.[^.]+$/, '');
    const isSubset =
      Boolean(getSearchValue()) ||
      (state.year && state.year !== 'ALL') ||
      hasActiveChartDateFilter() ||
      Object.keys(state.filters).length > 0 ||
      (Array.isArray(state.visibleCols) && state.visibleCols.length < state.allColumns.length);
    const suffix = isSubset ? 'Filtered_Report' : 'Full_Report';
    const filename = `${base}_${suffix}.${kind === 'xlsx' ? 'xlsx' : 'pdf'}`;

    if (kind === 'xlsx') {
      if (!window.__DOWNLOAD_BLOB__) return;
      const url = `/api/batches/${activeBatch.id}/export/excel?${qs}`;
      try {
        await window.__DOWNLOAD_BLOB__(url, filename, 'Exporting Filtered Excel Report...');
      } catch (e) {
        const msg = e?.message || '';
        if (retryAttempt === 0 && /batch not found|\(404\)/i.test(msg)) {
          const restored = await tryRestoreActiveBatch(activeBatch.id);
          if (restored) return triggerGridExport(kind, 1);
        }
        showWorkspaceFeedback(msg || 'Excel export failed.');
      }
      return;
    }

    const pdfUrl = `/api/batches/${activeBatch.id}/export/pdf?${qs}`;
    const chartImages = captureWorkspaceChartJpegs();
    window.__SET_PRINTING__?.(true, 'Exporting Filtered PDF Report...', 'Packaging Location, Area, Status & Work Center cards, charts, and filtered grid...');
    try {
      let res;
      try {
        res = await api(pdfUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chartImages }),
        });
      } catch (postErr) {
        res = await api(pdfUrl, { method: 'GET' });
      }
      if (res && (res.status === 413 || res.status === 403 || res.status === 405)) {
        res = await api(pdfUrl, { method: 'GET' });
      }
      if (res.status === 404 && retryAttempt === 0) {
        const restored = await tryRestoreActiveBatch(activeBatch.id);
        if (restored) {
          window.__SET_PRINTING__?.(false);
          return triggerGridExport('pdf', 1);
        }
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `PDF export failed (HTTP ${res.status}).`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch (e) {
      showWorkspaceFeedback(e?.message || 'PDF export failed.');
    } finally {
      window.__SET_PRINTING__?.(false);
    }
  }

  $('btn-export-excel')?.addEventListener('click', () => triggerGridExport('xlsx'));
  $('btn-filtered-excel')?.addEventListener('click', () => triggerGridExport('xlsx'));
  $('btn-export-pdf')?.addEventListener('click', () => triggerGridExport('pdf'));
  $('btn-filtered-pdf')?.addEventListener('click', () => triggerGridExport('pdf'));

  document.getElementById('btn-export-graphs-pdf')?.addEventListener('click', async () => {
    if (!window.jspdf || !activeBatch) return;
    window.__SET_PRINTING__?.(true, 'Printing Filtered Graphs PDF...', 'Capturing 4 Header Stat Cards, filtered charts, and legends...');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
      const hs = fullAnalytics?.headerStats || {};
      const filteredRows = Number(fullAnalytics?.filteredRows || 0);
      const scopeParts = [];
      if (state.year && state.year !== 'ALL') scopeParts.push(`Year: ${state.year}`);
      if (hasActiveChartDateFilter()) scopeParts.push(formatChartDateLabel());
      Object.entries(state.filters || {}).forEach(([k, vals]) => {
        if (!Array.isArray(vals) || !vals.length) return;
        const colLabel = state.allColumns.find((c) => c.key === k)?.label || k;
        scopeParts.push(`${colLabel}: ${vals.slice(0, 3).join(', ')}${vals.length > 3 ? ` +${vals.length - 3}` : ''}`);
      });
      if (getSearchValue()) scopeParts.push(`Search: "${getSearchValue()}"`);
      doc.setFontSize(14);
      doc.text(`LedgerGrid Filtered Report — ${activeBatch.fileName}`, 32, 30);
      doc.setFontSize(9);
      doc.text(`Filtered Rows: ${fmt(filteredRows)}${scopeParts.length ? ` | ${scopeParts.join(' · ')}` : ' | All Records'}`, 32, 46, { maxWidth: 760 });

      const cardSpecs = [
        ['Location', hs.location],
        ['Area', hs.area],
        ['Status', hs.status],
        ['Main Work Center', hs.mainWorkCenter],
      ];
      cardSpecs.forEach(([label, st], i) => {
        const cx = 32 + i * 195;
        doc.setDrawColor(210);
        doc.rect(cx, 56, 186, 66);
        doc.setFontSize(8.5);
        doc.text(`${label.toUpperCase()} (${fmt(st?.found ? st.populatedCount : filteredRows)})`, cx + 6, 70);
        doc.setFontSize(7.5);
        const topStr = st?.found && st.breakdown?.length
          ? st.breakdown.slice(0, 3).map((b) => `${b.name}: ${b.count} (${b.pct}%)`).join(' | ')
          : `${fmt(filteredRows)} filtered rows`;
        doc.text(topStr.slice(0, 120), cx + 6, 86, { maxWidth: 174 });
      });

      const isDark = document.documentElement.classList.contains('dark');
      const bgHex = isDark ? '#09090b' : '#ffffff';
      const canvases = [
        ...['chart-monthly-line', 'chart-workctr-bar', 'chart-weekly', 'chart-monthly-sla', 'chart-company-breakdown']
          .map((cid) => document.getElementById(cid))
          .filter(Boolean),
      ];
      canvases.forEach((c, idx) => {
        if (idx === 0) {
          const tmp = document.createElement('canvas');
          tmp.width = c.width;
          tmp.height = c.height;
          const ctx = tmp.getContext('2d');
          ctx.fillStyle = bgHex;
          ctx.fillRect(0, 0, tmp.width, tmp.height);
          ctx.drawImage(c, 0, 0);
          doc.addImage(tmp.toDataURL('image/jpeg', 0.92), 'JPEG', 32, 132, 760, 410);
          return;
        }
        const slotIdx = idx - 1;
        if (slotIdx % 2 === 0) doc.addPage();
        const y = slotIdx % 2 === 0 ? 48 : 308;
        const tmp = document.createElement('canvas');
        tmp.width = c.width;
        tmp.height = c.height;
        const ctx = tmp.getContext('2d');
        ctx.fillStyle = bgHex;
        ctx.fillRect(0, 0, tmp.width, tmp.height);
        ctx.drawImage(c, 0, 0);
        doc.addImage(tmp.toDataURL('image/jpeg', 0.92), 'JPEG', 32, y, 760, 235);
      });
      doc.save(`${activeBatch.fileName.replace(/\.[^.]+$/, '')}_Filtered_Graphs.pdf`);
    } finally {
      window.__SET_PRINTING__?.(false);
    }
  });

  init();
})();
