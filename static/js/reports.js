// Workspace controller: conversion review lock, dropdown-based Excel data categories & column sections,
// report search + cell search, header sorting, 500-row paging, pivots, spacious Roboto graphs & company colour memory.
(function () {
  const PAGE_SIZE = 500;
  let activeBatch = null;
  let batchesCache = [];
  let fullAnalytics = null;
  let graphConfig = null;
  let currentPivot = 'workcenter';
  let pendingNavHref = null;
  const charts = {};
  const ranges = { line: 'fullYear', weekly: 'lastMonth', sla: 'fullYear' };

  const state = {
    filters: {}, // { columnKey: [values] }
    sort: [], // [{ key, dir }] max 2
    page: 1,
    group: 'all', // selected Excel column section
    scope: 'ALL', // "Search in" column
    exact: false,
    columns: [],
    allColumns: [],
    rows: [],
    totalPages: 1,
    filteredRows: 0,
    totalRows: 0,
    jumpPos: 0,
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
    search: $('table-search'),
    panelSearch: $('panel-table-search'),
  };

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const escRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fmt = (n) => Number(n || 0).toLocaleString();

  function getSearchValue() {
    return (els.panelSearch?.value || els.search?.value || '').trim();
  }

  function setSearchValue(val) {
    if (els.search && els.search.value !== val) els.search.value = val;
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

  // ---------- query building ----------
  function buildFilterParams() {
    return new URLSearchParams({
      q: getSearchValue(),
      qcol: state.scope,
      qmode: state.exact ? 'exact' : 'contains',
      filters: Object.keys(state.filters).length ? JSON.stringify(state.filters) : '',
      sort1: state.sort[0]?.key || 'ROW_INDEX',
      dir1: state.sort[0]?.dir || 'asc',
      sort2: state.sort[1]?.key || 'NONE',
      dir2: state.sort[1]?.dir || 'asc',
    });
  }

  async function api(url, signal) {
    const res = await fetch(url, { signal });
    if (res.status === 401) {
      window.location.href = '/login';
      throw new Error('Signed out');
    }
    return res;
  }

  // ---------- init ----------
  async function init() {
    const cfgRes = await api('/api/graph-config');
    if (cfgRes.ok) graphConfig = await cfgRes.json();
    syncCustomizerInputs();

    const batchesRes = await api('/api/batches');
    batchesCache = batchesRes.ok ? await batchesRes.json() : [];
    populateBatchSelect(batchesCache);

    const openId = Number(new URLSearchParams(window.location.search).get('batch') || 0);
    const target = batchesCache.find((b) => b.id === openId);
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
    els.batchSelect.innerHTML = list
      .map((b) => `<option value="${esc(b.id)}">${esc(b.fileName)} (${fmt(b.rowCount)} rows)</option>`)
      .join('');
    if (activeBatch && list.some((b) => b.id === activeBatch.id)) {
      els.batchSelect.value = String(activeBatch.id);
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
    state.group = 'all';
    state.scope = 'ALL';
    state.exact = false;
    state.jumpPos = 0;
    setSearchValue('');
    const ex = $('find-exact');
    if (ex) ex.checked = false;
    if (els.yearFilter) els.yearFilter.value = 'ALL';
    closePopover();
  }

  async function loadBatch(batchMeta) {
    activeBatch = batchMeta;
    resetViewState();
    state.allColumns = batchMeta.columns || [];
    state.columns = state.allColumns;
    state.totalRows = batchMeta.rowCount || 0;
    if (els.empty) els.empty.hidden = true;
    if (els.populated) els.populated.hidden = false;
    if (els.banner) els.banner.hidden = Boolean(batchMeta.isConfirmed);
    if (els.batchSelect) els.batchSelect.value = String(batchMeta.id);
    renderColumnGroupDropdown();
    renderCategoryDropdown();
    populateFindScope();
    populateCustomPivotSelects();
    renderActiveFilters();
    await refreshAll();
  }

  let seqRows = 0;
  let seqAn = 0;
  let busy = 0;
  function beginBusy() {
    busy += 1;
    const st = $('grid-status');
    if (st) st.textContent = 'Updating…';
    $('segregated-table')?.setAttribute('aria-busy', 'true');
  }
  function endBusy() {
    busy = Math.max(0, busy - 1);
    if (!busy) $('segregated-table')?.setAttribute('aria-busy', 'false');
  }
  async function refreshAll() {
    const mr = ++seqRows;
    const ma = ++seqAn;
    beginBusy();
    try {
      await Promise.all([fetchRows(mr), fetchAnalytics(ma)]);
    } catch (e) {
      /* session ended or request failed */
    } finally {
      endBusy();
    }
  }

  // ---------- grid ----------
  async function fetchRows(mine) {
    if (!activeBatch) return;
    const qs = buildFilterParams();
    qs.set('category', state.group);
    qs.set('page', String(state.page));
    qs.set('page_size', String(PAGE_SIZE));
    const res = await api(`/api/batches/${activeBatch.id}/rows?${qs}`);
    if (!res.ok) return;
    const data = await res.json();
    if (mine !== undefined && mine !== seqRows) return;
    state.rows = data.rows;
    state.columns = data.columns;
    state.allColumns = data.allColumns;
    state.totalPages = data.totalPages;
    state.filteredRows = data.filteredRows;
    state.totalRows = data.totalRows;
    if (state.page > data.totalPages) {
      state.page = data.totalPages;
      return fetchRows(mine);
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

  function renderGrid(data) {
    const head = $('reports-head');
    const body = $('reports-body');
    if (!head || !body) return;
    const terms = searchTerms();
    const scope = state.scope;
    head.innerHTML =
      `<tr><th class="sortable" data-sort-key="ROW_INDEX" title="Sort by original Excel row">Row #${(state.sort[0]?.key === 'ROW_INDEX') ? sortMark('ROW_INDEX') : ''}</th>` +
      data.columns.map((c) => `<th class="sortable" data-sort-key="${esc(c.key)}" title="Click to sort · Shift+click for 2nd sort">${esc(c.label)}${sortMark(c.key)}</th>`).join('') +
      '</tr>';
    const offset = (data.page - 1) * data.pageSize;
    body.innerHTML = data.rows
      .map((r, i) => {
        const cells = data.columns
          .map((c) => {
            const raw = r.cells[c.key];
            const shown = raw === null || raw === undefined || raw === '' ? '—' : raw;
            const useHl = terms.length && (scope === 'ALL' || scope === c.key);
            return `<td>${useHl ? highlight(shown, terms) : esc(shown)}</td>`;
          })
          .join('');
        return `<tr data-ri="${i}" data-pos="${offset + i + 1}"><td class="num">${esc(r.rowIndex)}</td>${cells}</tr>`;
      })
      .join('');
    if (!data.rows.length) {
      body.innerHTML = `<tr><td colspan="${data.columns.length + 1}" class="empty-row">No rows match the current filters / search.</td></tr>`;
    }

    $('page-info').textContent = `Page ${data.page} / ${data.totalPages}`;
    $('prev-page').disabled = data.page <= 1;
    $('next-page').disabled = data.page >= data.totalPages;
    const first = data.filteredRows ? offset + 1 : 0;
    const last = offset + data.rows.length;
    $('grid-status').textContent =
      `Showing ${fmt(first)}–${fmt(last)} of ${fmt(data.filteredRows)} matching rows (${fmt(data.totalRows)} total)`;

    if (state.jumpPos) {
      const tr = body.querySelector(`tr[data-pos="${state.jumpPos}"]`);
      state.jumpPos = 0;
      if (tr) {
        tr.scrollIntoView({ block: 'center' });
        tr.classList.add('row-flash');
      }
    }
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
      : `Nothing found for “${q}” in ${where}. Check spelling, change column scope, or uncheck Exact match.`;
  }

  $('reports-head')?.addEventListener('click', (e) => {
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
        state.sort[0].dir = state.sort[0].dir === 'asc' ? 'desc' : 'asc';
      } else {
        state.sort[idx].dir = state.sort[idx].dir === 'asc' ? 'desc' : 'asc';
      }
    }
    state.page = 1;
    refreshRowsOnly();
  }

  async function refreshRowsOnly() {
    const mine = ++seqRows;
    beginBusy();
    try {
      await fetchRows(mine);
    } catch (e) {
      /* ignored */
    } finally {
      endBusy();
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
  $('jump-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = Math.floor(Number($('jump-row-input').value));
    if (!n || n < 1) return;
    const pos = Math.min(n, Math.max(1, state.filteredRows));
    state.page = Math.ceil(pos / PAGE_SIZE);
    state.jumpPos = pos;
    refreshRowsOnly();
  });

  // ---------- analytics, stat cards, pivots ----------
  async function fetchAnalytics(mine) {
    if (!activeBatch) return;
    const qs = buildFilterParams();
    qs.set('year', els.yearFilter?.value || 'ALL');
    const res = await api(`/api/batches/${activeBatch.id}/analytics?${qs}`);
    if (!res.ok) return;
    const an = await res.json();
    if (mine !== undefined && mine !== seqAn) return;
    fullAnalytics = an;
    populateYears(an.availableYears || []);
    updateStatCards(an);
    renderPivotTable();
    renderCharts();
  }

  function populateYears(years) {
    const sel = els.yearFilter;
    if (!sel) return;
    const want = ['ALL', ...years.map(String)];
    const have = Array.from(sel.options).map((o) => o.value);
    if (want.join('|') === have.join('|')) return;
    const keep = sel.value;
    sel.innerHTML = years.length
      ? '<option value="ALL">All Report Dates (100%)</option>' + years.map((y) => `<option value="${esc(y)}">Year ${esc(y)}</option>`).join('')
      : '<option value="ALL">All Report Dates (100%)</option>';
    sel.value = want.includes(keep) ? keep : 'ALL';
  }
  els.yearFilter?.addEventListener('change', () => {
    const mine = ++seqAn;
    fetchAnalytics(mine).catch(() => {});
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

  function updateStatCards(an) {
    const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
    $('stat-total-val').textContent = fmt(an.filteredRows);
    $('stat-total-meta').textContent = `of ${fmt(state.totalRows)} total rows`;
    $('stat-total-bar').style.width = `${pct(an.filteredRows, state.totalRows)}%`;
    const closedPct = pct(an.closedCount, an.filteredRows);
    $('stat-closed-val').textContent = fmt(an.closedCount);
    $('stat-closed-pct').textContent = `Closure Rate (${closedPct}%)`;
    $('stat-closed-bar').style.width = `${closedPct}%`;
    $('stat-open-meta').textContent = `${fmt(an.openCount)} open`;
    $('stat-ontime-val').textContent = fmt(an.onTimeCount);
    $('stat-overdue-meta').textContent = `${fmt(an.overdueCount)} overdue`;
    $('stat-sla-pct').textContent = `SLA Compliance (${an.slaCompliancePct}%)`;
    $('stat-sla-bar').style.width = `${an.slaCompliancePct}%`;
    $('stat-elapsed-val').textContent = `${an.avgElapsedDays}d`;
    $('stat-age-meta').textContent = `Avg request age: ${an.avgRequestAge}d`;
  }

  let customPivotData = null;
  async function fetchCustomPivot() {
    if (!activeBatch) return;
    const qs = new URLSearchParams({
      rowKey: $('custom-pivot-row')?.value || '',
      colKey: $('custom-pivot-col')?.value || '',
      metric: $('custom-pivot-metric')?.value || 'count',
    });
    const res = await api(`/api/batches/${activeBatch.id}/custom-pivot?${qs}`);
    if (res.ok) {
      customPivotData = await res.json();
      renderPivotTable();
    }
  }

  function renderPivotTable() {
    if (!fullAnalytics) return;
    const map = {
      workcenter: fullAnalytics.workCenterPivot,
      prioritySla: fullAnalytics.prioritySlaPivot,
      priorityAgeing: fullAnalytics.priorityAgeingPivot,
      planner: fullAnalytics.plannerCodingPivot,
      custom: customPivotData,
    };
    const p = map[currentPivot];
    const head = $('pivot-head');
    const body = $('pivot-body');
    const foot = $('pivot-foot');
    if (!p) {
      head.innerHTML = '';
      body.innerHTML = '<tr><td>Choose two columns above to build this pivot.</td></tr>';
      foot.innerHTML = '';
      return;
    }
    head.innerHTML = `<tr><th>${esc(p.rowLabel)}</th>${p.colValues.map((c) => `<th class="num">${esc(c)}</th>`).join('')}<th class="num">Total</th><th class="num">Overdue %</th></tr>`;
    body.innerHTML = p.rows
      .map(
        (r) =>
          `<tr><td><strong>${esc(r.rowValue)}</strong></td>${p.colValues
            .map((c) => `<td class="num">${esc(r.cells[c] ?? 0)}</td>`)
            .join('')}<td class="num"><strong>${esc(r.total)}</strong></td><td class="num">${esc(r.overdueRate)}%</td></tr>`,
      )
      .join('');
    foot.innerHTML = `<tr><th>Grand Total</th>${p.colValues.map((c) => `<th class="num">${esc(p.colTotals[c] ?? 0)}</th>`).join('')}<th class="num">${esc(p.grandTotal)}</th><th class="num">—</th></tr>`;
    $('pivot-meta').textContent = currentPivot === 'custom' ? 'Custom pivots use every row of the workbook' : 'Follows your active filters & search';
  }

  document.querySelectorAll('[data-pivot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentPivot = btn.getAttribute('data-pivot');
      document.querySelectorAll('[data-pivot]').forEach((b) => b.classList.toggle('active', b === btn));
      $('custom-pivot-builder').hidden = currentPivot !== 'custom';
      if (currentPivot === 'custom') fetchCustomPivot();
      else renderPivotTable();
    });
  });
  ['custom-pivot-row', 'custom-pivot-col', 'custom-pivot-metric'].forEach((id) => $(id)?.addEventListener('change', fetchCustomPivot));

  function populateCustomPivotSelects() {
    const cats = state.allColumns.filter((c) => !c.isDate && c.uniqueCount >= 1 && c.uniqueCount <= 200);
    const opts = cats.map((c) => `<option value="${esc(c.key)}">${esc(c.label)}</option>`).join('');
    const r = $('custom-pivot-row');
    const c = $('custom-pivot-col');
    if (r) r.innerHTML = opts;
    if (c) {
      c.innerHTML = opts;
      if (cats.length > 1) c.value = cats[1].key;
    }
    customPivotData = null;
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
        if (weekly.length) return weekly.slice(-13);
        return sliceMonthlyWindow(monthly, 3);
      }
      if (r === 'all') {
        return weekly.length ? weekly : monthly;
      }
      // fullYear
      return weekly.length ? weekly.slice(-52) : sliceMonthlyWindow(monthly, 12);
    }
    if (r === 'lastMonth') {
      if (daily.length) return sliceDailyWindow(daily, 30);
      if (weekly.length) return weekly.slice(-5);
      return monthly.slice(-2);
    }
    if (r === 'sixMonths') return sliceMonthlyWindow(monthly, 6);
    if (r === 'all') return monthly;
    // fullYear: latest 12 calendar months of the workbook (prevents 10-year carry-over backlog from crushing the active year)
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

  // =====================================================================
  //  DROPDOWN-BASED EXCEL DATA CATEGORIES & COLUMN SECTIONS
  // =====================================================================
  const PREFERRED = [/^area$/i, /work\s*ctr|workcenter/i, /priorit/i, /^status/i, /sla/i, /created\s*by/i, /planner/i, /coding/i, /company|client|vendor|contractor/i];

  function categoryColumns() {
    const cols = state.allColumns.filter((c) => !c.isDate && !c.isNumeric && c.uniqueCount >= 2 && c.uniqueCount <= 200);
    const rank = (c) => {
      const i = PREFERRED.findIndex((re) => re.test(c.label.trim()));
      return i === -1 ? 99 : i;
    };
    return cols.map((c, idx) => ({ c, idx })).sort((a, b) => rank(a.c) - rank(b.c) || a.idx - b.idx).map((x) => x.c);
  }

  function renderColumnGroupDropdown() {
    const sel = $('column-group-select');
    if (!sel) return;
    const groups = [];
    const groupCounts = {};
    state.allColumns.forEach((c) => {
      if (c.category) {
        groupCounts[c.category] = (groupCounts[c.category] || 0) + 1;
        if (!groups.some((g) => g.id === c.category)) {
          groups.push({ id: c.category, label: c.categoryLabel || c.category });
        }
      }
    });
    sel.innerHTML =
      `<option value="all">All Excel Columns (${state.allColumns.length} cols)</option>` +
      groups
        .map((g) => `<option value="${esc(g.id)}">${esc(g.label)} (${groupCounts[g.id]} cols)</option>`)
        .join('');
    sel.value = state.group || 'all';
  }

  $('column-group-select')?.addEventListener('change', (e) => {
    state.group = e.target.value || 'all';
    state.page = 1;
    refreshRowsOnly();
  });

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
    const prev = sel.value;
    sel.disabled = false;
    if (btn) btn.disabled = false;
    sel.innerHTML =
      '<option value="">Select a category column to filter…</option>' +
      cols
        .map((c) => {
          const active = state.filters[c.key];
          const mark = active ? `✓ [${active.length}/${c.uniqueCount}] ` : '';
          return `<option value="${esc(c.key)}">${mark}${esc(c.label)} (${c.uniqueCount} values)</option>`;
        })
        .join('');
    if (prev && cols.some((c) => c.key === prev)) sel.value = prev;
  }

  $('category-filter-select')?.addEventListener('change', () => {
    const key = $('category-filter-select')?.value;
    const anchor = $('btn-open-cat-popover') || $('category-filter-select');
    if (key) openPopover(key, anchor);
    else closePopover();
  });

  $('btn-open-cat-popover')?.addEventListener('click', () => {
    const sel = $('category-filter-select');
    if (!sel) return;
    if (!sel.value && sel.options.length > 1) {
      sel.value = sel.options[1].value;
    }
    if (sel.value) openPopover(sel.value, $('btn-open-cat-popover'));
  });

  function renderActiveFilters() {
    const box = $('active-filters');
    if (!box) return;
    const label = (k) => state.allColumns.find((c) => c.key === k)?.label || k;
    box.innerHTML = Object.entries(state.filters)
      .map(([k, vals]) => {
        const nice = vals.map((v) => (v === '__BLANK__' ? '(Blanks)' : v));
        const shown = nice.slice(0, 3).join(', ') + (nice.length > 3 ? ` +${nice.length - 3}` : '');
        return `<span class="chip"><strong>${esc(label(k))}:</strong> ${esc(shown)} <button type="button" class="chip-x" data-remove-filter="${esc(k)}" aria-label="Remove ${esc(label(k))} filter">✕</button></span>`;
      })
      .join('');
  }
  $('active-filters')?.addEventListener('click', (e) => {
    const x = e.target.closest('[data-remove-filter]');
    if (!x) return;
    delete state.filters[x.getAttribute('data-remove-filter')];
    afterFilterChange();
  });

  function afterFilterChange() {
    state.page = 1;
    renderCategoryDropdown();
    renderActiveFilters();
    refreshAll();
  }

  // ---- popover ----
  const pop = { key: null, items: [], selected: new Set(), btn: null, hadFilter: false };

  async function openPopover(key, btn) {
    if (!activeBatch) return;
    pop.key = key;
    pop.btn = btn;
    const meta = state.allColumns.find((c) => c.key === key);
    $('cat-pop-title').textContent = meta?.label || 'Category';
    $('cat-pop-search').value = '';
    $('cat-pop-list').innerHTML = '<div class="muted-meta" style="padding:10px;">Loading values…</div>';
    placePopover(btn);
    $('cat-popover').hidden = false;

    const qs = buildFilterParams();
    qs.set('key', key);
    const res = await api(`/api/batches/${activeBatch.id}/category-values?${qs}`);
    if (!res.ok) {
      $('cat-pop-list').innerHTML = '<div class="muted-meta" style="padding:10px;">Could not load values.</div>';
      return;
    }
    const data = await res.json();
    if (pop.key !== key) return;
    const existing = state.filters[key];
    pop.hadFilter = Boolean(existing);
    const known = new Set(data.values.map((v) => v.value));
    pop.items = [...data.values];
    (existing || []).forEach((v) => {
      if (!known.has(v)) pop.items.push({ value: v, label: v === '__BLANK__' ? '(Blanks)' : v, count: 0 });
    });
    pop.selected = new Set(existing ? existing : pop.items.map((v) => v.value));
    renderPopList();
  }

  function placePopover(btn) {
    const panel = $('cat-panel');
    const p = $('cat-popover');
    if (!panel || !p || !btn) return;
    const pr = panel.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    const width = 320;
    let left = br.left - pr.left;
    left = Math.max(8, Math.min(left, pr.width - width - 8));
    p.style.left = `${left}px`;
    p.style.top = `${br.bottom - pr.top + 8}px`;
  }

  function visibleItems() {
    const term = ($('cat-pop-search').value || '').trim().toLowerCase();
    return term ? pop.items.filter((i) => i.label.toLowerCase().includes(term)) : pop.items;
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
    $('cat-pop-count').textContent = `${pop.selected.size} of ${pop.items.length} selected`;
    $('cat-pop-apply').disabled = pop.selected.size === 0;
  }

  $('cat-pop-list')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-v-idx]');
    if (!cb) return;
    const item = pop.items[Number(cb.getAttribute('data-v-idx'))];
    if (!item) return;
    if (cb.checked) pop.selected.add(item.value);
    else pop.selected.delete(item.value);
    $('cat-pop-count').textContent = `${pop.selected.size} of ${pop.items.length} selected`;
    $('cat-pop-apply').disabled = pop.selected.size === 0;
  });
  $('cat-pop-search')?.addEventListener('input', renderPopList);
  $('cat-select-all')?.addEventListener('click', () => {
    visibleItems().forEach((i) => pop.selected.add(i.value));
    renderPopList();
  });
  $('cat-select-none')?.addEventListener('click', () => {
    visibleItems().forEach((i) => pop.selected.delete(i.value));
    renderPopList();
  });
  $('cat-pop-apply')?.addEventListener('click', () => {
    if (!pop.key || pop.selected.size === 0) return;
    if (pop.selected.size === pop.items.length && pop.items.every((i) => pop.selected.has(i.value)) && pop.items.every((i) => i.count > 0)) {
      delete state.filters[pop.key];
    } else {
      state.filters[pop.key] = Array.from(pop.selected);
    }
    closePopover();
    afterFilterChange();
  });
  $('cat-pop-reset')?.addEventListener('click', () => {
    if (!pop.key) return;
    delete state.filters[pop.key];
    closePopover();
    afterFilterChange();
  });
  $('cat-sort-asc')?.addEventListener('click', () => {
    state.sort = [{ key: pop.key, dir: 'asc' }];
    closePopover();
    state.page = 1;
    refreshRowsOnly();
  });
  $('cat-sort-desc')?.addEventListener('click', () => {
    state.sort = [{ key: pop.key, dir: 'desc' }];
    closePopover();
    state.page = 1;
    refreshRowsOnly();
  });
  function closePopover() {
    const p = $('cat-popover');
    if (p) p.hidden = true;
    pop.key = null;
  }
  $('cat-pop-close')?.addEventListener('click', closePopover);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closePopover();
      const rm = $('row-modal');
      if (rm) rm.hidden = true;
    }
  });
  document.addEventListener('click', (e) => {
    const p = $('cat-popover');
    if (!p || p.hidden) return;
    if (!p.contains(e.target) && !e.target.closest('#btn-open-cat-popover') && !e.target.closest('#category-filter-select')) {
      closePopover();
    }
  });

  // ---- find (search synced across topbar and explorer panel) ----
  function populateFindScope() {
    const sel = $('find-scope');
    if (!sel) return;
    sel.innerHTML = '<option value="ALL">All columns</option>' + state.allColumns.map((c) => `<option value="${esc(c.key)}">${esc(c.label)}</option>`).join('');
    sel.value = 'ALL';
  }
  let searchTimer = null;
  function onSearchChanged(sourceEl) {
    if (sourceEl) setSearchValue(sourceEl.value);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.page = 1;
      refreshAll();
    }, 350);
  }
  els.search?.addEventListener('input', () => onSearchChanged(els.search));
  els.panelSearch?.addEventListener('input', () => onSearchChanged(els.panelSearch));
  [els.search, els.panelSearch].forEach((inputEl) => {
    inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        setSearchValue(inputEl.value);
        clearTimeout(searchTimer);
        state.page = 1;
        refreshAll();
      }
    });
  });

  $('find-scope')?.addEventListener('change', (e) => {
    state.scope = e.target.value;
    if (getSearchValue()) onSearchChanged();
  });
  $('find-exact')?.addEventListener('change', (e) => {
    state.exact = e.target.checked;
    if (getSearchValue()) onSearchChanged();
  });
  $('btn-clear-all')?.addEventListener('click', () => {
    state.filters = {};
    state.sort = [];
    state.group = 'all';
    state.scope = 'ALL';
    state.exact = false;
    setSearchValue('');
    if ($('column-group-select')) $('column-group-select').value = 'all';
    if ($('category-filter-select')) $('category-filter-select').value = '';
    $('find-scope').value = 'ALL';
    $('find-exact').checked = false;
    afterFilterChange();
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

    const c1Meta = $('chart1-scope-meta');
    if (c1Meta) {
      c1Meta.textContent = monthly.length
        ? `${spanText(monthly)} · Intake: ${fmt(sumField(monthly, 'total'))} · Closed: ${fmt(sumField(monthly, 'closed'))}`
        : 'No date column values detected in active scope';
    }

    const weeklyType = graphConfig.chartTypes?.weeklyVolume || 'bar';
    const c3Meta = $('chart3-scope-meta');
    if (c3Meta) {
      c3Meta.textContent = weekly.length
        ? `${spanText(weekly)} · Intake: ${fmt(sumField(weekly, 'total'))} · Closed: ${fmt(sumField(weekly, 'closed'))} · Overdue: ${fmt(sumField(weekly, 'overdue'))}`
        : 'No date column values detected in active scope';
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
        ? `${spanText(slaSeries)} · On Time: ${fmt(slaOnSum)} · Overdue: ${fmt(slaOvSum)} · SLA: ${slaWinPct}%`
        : 'No date column values detected in active scope';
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

  function sendDirectUpload(blobOrFile, filename, isGzip) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload', true);
      xhr.withCredentials = true;
      if (isGzip) xhr.setRequestHeader('X-Compressed', 'gzip');

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          const p = 10 + (ev.loaded / ev.total) * 65;
          setUploadProgress(p, p >= 74 ? 'Parsing Raw Data sheet & classifying columns A–AN...' : `Uploading ${filename}...`);
        }
      };

      xhr.upload.onload = () => {
        setUploadProgress(82, 'Parsing Excel rows, pivots & analytics...');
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
          setUploadProgress(100, 'Conversion complete!');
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

  async function uploadWorkbookInChunks(file, initialChunkBytes = 2 * 1024 * 1024) {
    let chunkSize = initialChunkBytes;
    for (let attempt = 0; attempt < 2; attempt++) {
      const uploadId = makeUploadId();
      const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
      let hit413 = false;

      for (let i = 0; i < totalChunks; i++) {
        setUploadProgress(
          10 + ((i + 0.2) / totalChunks) * 68,
          `Uploading ${file.name} (part ${i + 1} of ${totalChunks})...`,
        );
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
        setUploadProgress(
          10 + ((i + 1) / totalChunks) * 68,
          i + 1 === totalChunks ? 'Finalizing workbook assembly...' : `Uploading ${file.name} (${i + 1}/${totalChunks})...`,
        );
      }

      if (hit413) continue;

      for (let workerRetry = 0; workerRetry < 2; workerRetry++) {
        setUploadProgress(84, 'Parsing Excel rows, pivots & analytics...');
        const completeRes = await fetch('/api/upload/complete', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId,
            fileName: file.name,
            totalChunks,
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
        setUploadProgress(100, 'Conversion complete!');
        return body;
      }
      throw new Error('Upload workers rotated before assembly finished. Please try uploading again.');
    }
    throw new Error('Upload failed (HTTP 413): Payload exceeds hosting gateway limit.');
  }

  async function handleFileUpload(file) {
    if (!file) return;
    const fb = $('upload-feedback');
    if (fb) {
      fb.hidden = true;
      fb.textContent = '';
    }

    const lower = (file.name || '').toLowerCase();
    if (lower.endsWith('.xls')) {
      if (fb) {
        fb.textContent = 'Legacy .xls binary format is not supported directly. Please save the workbook as .xlsx or .csv and upload again.';
        fb.hidden = false;
      }
      return;
    }
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xlsm') && !lower.endsWith('.csv')) {
      if (fb) {
        fb.textContent = 'Unsupported format. Please upload .xlsx, .xlsm, or .csv.';
        fb.hidden = false;
      }
      return;
    }
    if (file.size > 100 * 1024 * 1024) {
      if (fb) {
        fb.textContent = 'File exceeds the 100 MB maximum upload limit.';
        fb.hidden = false;
      }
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

      const batchesRes = await api(`/api/batches?include_id=${data.id}`);
      batchesCache = await batchesRes.json();
      if (els.batchSearch) els.batchSearch.value = '';
      populateBatchSelect(batchesCache);
      await loadBatch(data);
    } catch (err) {
      if (fb && err?.message !== 'Please sign in first.') {
        fb.textContent = err?.message || 'Unable to upload Excel workbook.';
        fb.hidden = false;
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

  async function confirmActiveBatch(goNext) {
    if (!activeBatch) return;
    await fetch(`/api/batches/${activeBatch.id}/confirm`, { method: 'POST' });
    activeBatch.isConfirmed = true;
    if (els.banner) els.banner.hidden = true;
    if (els.modal) els.modal.hidden = true;
    if (goNext && pendingNavHref) window.location.href = pendingNavHref;
  }

  async function rejectActiveBatch() {
    if (!activeBatch) return;
    await fetch(`/api/batches/${activeBatch.id}`, { method: 'DELETE' });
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

  $('btn-export-excel')?.addEventListener('click', () => {
    if (!activeBatch || !window.__DOWNLOAD_BLOB__) return;
    window.__DOWNLOAD_BLOB__(`/api/batches/${activeBatch.id}/export/excel`, `${activeBatch.fileName}_Full.xlsx`, 'Exporting Excel Workbook...');
  });
  $('btn-filtered-excel')?.addEventListener('click', () => {
    if (!activeBatch || !window.__DOWNLOAD_BLOB__) return;
    window.__DOWNLOAD_BLOB__(`/api/batches/${activeBatch.id}/export/excel?${buildFilterParams()}`, `${activeBatch.fileName}_Filtered.xlsx`, 'Exporting Filtered Excel...');
  });
  $('btn-export-pdf')?.addEventListener('click', () => {
    if (!activeBatch || !window.__DOWNLOAD_BLOB__) return;
    window.__DOWNLOAD_BLOB__(`/api/batches/${activeBatch.id}/export/pdf`, `${activeBatch.fileName}_Report.pdf`, 'Printing PDF Report...').catch((e) => alert(e.message));
  });
  $('btn-filtered-pdf')?.addEventListener('click', () => {
    if (!activeBatch || !window.__DOWNLOAD_BLOB__) return;
    window.__DOWNLOAD_BLOB__(`/api/batches/${activeBatch.id}/export/pdf?${buildFilterParams()}`, `${activeBatch.fileName}_Filtered.pdf`, 'Printing Filtered PDF...').catch((e) => alert(e.message));
  });

  document.getElementById('btn-export-graphs-pdf')?.addEventListener('click', async () => {
    if (!window.jspdf || !activeBatch) return;
    window.__SET_PRINTING__?.(true, 'Printing Custom Graphs PDF...', 'Capturing charts and company color legends — please wait...');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
      doc.setFontSize(14);
      doc.text(`LedgerGrid Custom Graphs — ${activeBatch.fileName}`, 32, 34);
      const canvases = [
        ...['chart-monthly-line', 'chart-workctr-bar', 'chart-weekly', 'chart-monthly-sla', 'chart-company-breakdown']
          .map((cid) => document.getElementById(cid))
          .filter(Boolean),
      ];
      canvases.forEach((c, idx) => {
        if (idx > 0 && idx % 2 === 0) doc.addPage();
        const y = idx % 2 === 0 ? 55 : 310;
        doc.addImage(c.toDataURL('image/png', 1.0), 'PNG', 32, y, 760, 230);
      });
      doc.save(`${activeBatch.fileName.replace(/\.[^.]+$/, '')}_Custom_Graphs.pdf`);
    } finally {
      window.__SET_PRINTING__?.(false);
    }
  });

  init();
})();
