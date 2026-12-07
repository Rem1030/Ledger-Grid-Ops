// History, Batch-to-Batch Diff Comparison, Summary Graphs & Saved Graph Reports controller for Flask UI
(function () {
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = (n) => Number(n || 0).toLocaleString();

  let dashData = null;
  let graphReports = [];
  let activePeriod = 'all';
  let staticChart = null;
  let dynamicChart = null;

  function filterBatches(batches) {
    const q = (document.getElementById('history-search')?.value || '').trim().toLowerCase();
    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);
    const weekAgo = new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const monthAgo = new Date(now.getTime() - 30 * 86400000).toISOString().slice(0, 10);

    return (batches || []).filter((b) => {
      const d = String(b.uploadedAt || '').slice(0, 10);
      if (activePeriod === 'today' && d !== todayKey) return false;
      if (activePeriod === 'week' && d < weekAgo) return false;
      if (activePeriod === 'month' && d < monthAgo) return false;
      if (q && !String(b.fileName || '').toLowerCase().includes(q) && !String(b.sheetName || '').toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function renderBatchesTable() {
    const tbody = document.getElementById('recent-batches-body');
    const label = document.getElementById('history-period-label');
    const showAllBtn = document.getElementById('history-show-all-btn');
    if (!tbody || !dashData) return;

    const list = filterBatches(dashData.recentBatches || []);
    const periodNames = {
      all: 'Showing all confirmed uploads',
      today: 'Filtered: Uploaded Today',
      week: 'Filtered: Past 7 Days',
      month: 'Filtered: Past 30 Days',
    };
    if (label) label.textContent = `${periodNames[activePeriod] || periodNames.all} (${list.length} batch${list.length === 1 ? '' : 'es'})`;
    if (showAllBtn) showAllBtn.hidden = activePeriod === 'all';

    document.querySelectorAll('[data-history-period]').forEach((card) => {
      card.classList.toggle('is-highlighted', card.getAttribute('data-history-period') === activePeriod);
    });

    tbody.innerHTML = list.length
      ? list
          .map(
            (b) => `<tr>
              <td><strong>${esc(b.fileName)}</strong></td>
              <td>${esc(b.sheetName)}</td>
              <td class="num">${fmt(b.rowCount)}</td>
              <td class="num">${esc(b.columnCount)}</td>
              <td>${esc(String(b.uploadedAt || '').slice(0, 16).replace('T', ' '))}</td>
              <td class="num no-print">
                <a href="/reports?batch=${esc(b.id)}" class="btn-sm">Open</a>
                <button type="button" data-del-batch="${esc(b.id)}" class="btn-sm">Delete</button>
              </td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="6" class="empty-row">No confirmed workbooks match this filter yet.</td></tr>';

    tbody.querySelectorAll('[data-del-batch]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-del-batch');
        if (!id) return;
        await fetch(`/api/batches/${encodeURIComponent(id)}`, { method: 'DELETE' });
        loadHistory();
      });
    });
  }

  function renderDiffSection(batches) {
    const panel = document.getElementById('batch-diff-panel');
    const baseSel = document.getElementById('diff-baseline');
    const targSel = document.getElementById('diff-target');
    if (!panel || !baseSel || !targSel) return;
    if (!batches || batches.length < 2) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const opts = batches.map((b) => `<option value="${esc(b.id)}">${esc(b.fileName)} (${fmt(b.rowCount)} rows)</option>`).join('');
    const prevBase = baseSel.value;
    const prevTarg = targSel.value;
    baseSel.innerHTML = opts;
    targSel.innerHTML = opts;
    baseSel.value = batches.some((b) => String(b.id) === prevBase) ? prevBase : String(batches[1].id);
    targSel.value = batches.some((b) => String(b.id) === prevTarg) ? prevTarg : String(batches[0].id);
    runDiff();
  }

  async function runDiff() {
    const baseId = document.getElementById('diff-baseline')?.value;
    const targId = document.getElementById('diff-target')?.value;
    const kpiStrip = document.getElementById('diff-kpi-strip');
    const notifStrip = document.getElementById('diff-notif-strip');
    const wcBody = document.getElementById('diff-wc-body');
    if (!baseId || !targId || !kpiStrip || !wcBody) return;

    const res = await fetch(`/api/batches/diff?base=${encodeURIComponent(baseId)}&target=${encodeURIComponent(targId)}`);
    if (!res.ok) return;
    const d = await res.json();
    const sign = (n) => (n > 0 ? `+${fmt(n)}` : fmt(n));

    kpiStrip.innerHTML = `
      <div class="chip"><strong>Total Rows:</strong> ${fmt(d.baselineTotal)} → ${fmt(d.targetTotal)} (${sign(d.deltaTotal)})</div>
      <div class="chip"><strong>Closed:</strong> ${fmt(d.baselineClosed)} → ${fmt(d.targetClosed)} (${sign(d.deltaClosed)})</div>
      <div class="chip"><strong>Overdue:</strong> ${fmt(d.baselineOverdue)} → ${fmt(d.targetOverdue)} (${sign(d.deltaOverdue)})</div>
      <div class="chip"><strong>SLA %:</strong> ${d.baselineCompliancePct}% → ${d.targetCompliancePct}% (${d.deltaCompliancePct >= 0 ? '+' : ''}${d.deltaCompliancePct}%)</div>
    `;
    if (notifStrip) {
      if (d.hasNotificationIds) {
        notifStrip.hidden = false;
        notifStrip.innerHTML = `<span class="muted-meta tabular">Notification ID Diff: +${fmt(d.addedNotifications)} added · -${fmt(d.removedNotifications)} removed · ${fmt(d.newlyClosedCount)} newly closed · ${fmt(d.newlyOverdueCount)} newly overdue</span>`;
      } else {
        notifStrip.hidden = true;
      }
    }
    wcBody.innerHTML = (d.workCenterDiffs || []).length
      ? d.workCenterDiffs
          .map(
            (w) => `<tr>
              <td><strong>${esc(w.name)}</strong></td>
              <td class="num">${fmt(w.baselineTotal)}</td>
              <td class="num">${fmt(w.targetTotal)}</td>
              <td class="num">${sign(w.deltaTotal)}</td>
              <td class="num ${w.deltaOverdue > 0 ? 'status-overdue' : 'status-ontime'}">${sign(w.deltaOverdue)}</td>
              <td class="num">${w.targetCompliancePct}%</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="6" class="empty-row">No work center breakdown available.</td></tr>';
  }

  const historyLegendSpacingPlugin = {
    id: 'historyLegendSpacing',
    beforeInit(chart) {
      const legend = chart.legend;
      if (!legend || typeof legend.fit !== 'function') return;
      const origFit = legend.fit;
      legend.fit = function fitWithGap() {
        origFit.call(this);
        if (this.options && (this.options.position === 'top' || !this.options.position)) {
          this.height += 20;
        }
      };
    },
  };

  function renderStaticHistoryGraphs() {
    const sec = document.getElementById('history-graphs-section');
    const summaryEl = document.getElementById('history-all-summary');
    const staticCanvas = document.getElementById('history-static-chart');
    const batchSel = document.getElementById('history-graph-batch');
    if (!sec || !dashData) return;

    const batches = dashData.recentBatches || [];
    if (!batches.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const s = dashData.allSummary || {};
    if (summaryEl) {
      summaryEl.innerHTML = `<div class="chip-row"><span class="chip"><strong>Combined Confirmed Records:</strong> ${fmt(s.total)}</span><span class="chip"><strong>Closed:</strong> ${fmt(s.closed)}</span><span class="chip"><strong>On Time:</strong> ${fmt(s.onTime)}</span><span class="chip"><strong>Overdue:</strong> ${fmt(s.overdue)}</span></div>`;
    }

    if (staticCanvas && typeof Chart !== 'undefined') {
      if (staticChart) staticChart.destroy();
      const comps = (dashData.batchComparisons || []).slice().reverse();
      const isDark = document.documentElement.classList.contains('dark');
      const txt = isDark ? '#e4e4e7' : '#18181b';
      staticChart = new Chart(staticCanvas, {
        type: 'bar',
        data: {
          labels: comps.map((c) => c.name),
          datasets: [
            { label: 'On Time', data: comps.map((c) => c.onTime), backgroundColor: '#059669', borderRadius: 5 },
            { label: 'Overdue', data: comps.map((c) => c.overdue), backgroundColor: '#dc2626', borderRadius: 5 },
            { label: 'Open', data: comps.map((c) => c.open), backgroundColor: '#d97706', borderRadius: 5 },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          layout: { padding: { top: 20, right: 16, bottom: 10, left: 8 } },
          scales: {
            x: { stacked: true, ticks: { color: txt, font: { family: 'Roboto, sans-serif', size: 12 } } },
            y: { stacked: true, beginAtZero: true, ticks: { color: txt, font: { family: 'Roboto, sans-serif', size: 12 } } },
          },
          plugins: {
            legend: { align: 'start', labels: { color: txt, font: { family: 'Roboto, sans-serif', size: 12 }, padding: 20, usePointStyle: true } },
          },
        },
        plugins: [historyLegendSpacingPlugin],
      });
    }

    if (batchSel) {
      const prev = batchSel.value;
      batchSel.innerHTML = batches.map((b) => `<option value="${esc(b.id)}">${esc(b.fileName)}</option>`).join('');
      if (batches.some((b) => String(b.id) === prev)) batchSel.value = prev;
      renderDynamicHistoryGraph();
    }
  }

  async function renderDynamicHistoryGraph() {
    const batchId = document.getElementById('history-graph-batch')?.value;
    const yearSel = document.getElementById('history-graph-year');
    const typeSel = document.getElementById('history-graph-type');
    const granSel = document.getElementById('history-graph-granularity');
    const canvas = document.getElementById('history-dynamic-chart');
    if (!batchId || !canvas || typeof Chart === 'undefined') return;

    const yr = yearSel?.value || 'ALL';
    const res = await fetch(`/api/batches/${encodeURIComponent(batchId)}/analytics?year=${encodeURIComponent(yr)}`);
    if (!res.ok) return;
    const an = await res.json();

    if (yearSel) {
      const want = ['ALL', ...(an.availableYears || [])];
      if (Array.from(yearSel.options).map((o) => o.value).join('|') !== want.join('|')) {
        yearSel.innerHTML = '<option value="ALL">All Years</option>' + (an.availableYears || []).map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join('');
        yearSel.value = want.includes(yr) ? yr : 'ALL';
      }
    }

    const gran = granSel?.value || 'monthly';
    const series =
      gran === 'lastWeek'
        ? (an.dailySeries || []).slice(-7)
        : gran === 'lastMonth'
          ? (an.dailySeries || []).slice(-30)
          : an.monthlySeries || [];

    const isDark = document.documentElement.classList.contains('dark');
    const txt = isDark ? '#e4e4e7' : '#18181b';
    const cType = typeSel?.value || 'line';
    const makeGrad = (rgbaTop, rgbaBot) => (context) => {
      const area = context.chart.chartArea;
      if (!area) return rgbaTop;
      const g = context.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
      g.addColorStop(0, rgbaTop);
      g.addColorStop(1, rgbaBot);
      return g;
    };
    if (dynamicChart) dynamicChart.destroy();
    dynamicChart = new Chart(canvas, {
      type: cType,
      data: {
        labels: series.map((s) => s.label),
        datasets: [
          {
            label: 'Total Intake',
            data: series.map((s) => s.total),
            borderColor: '#4f46e5',
            backgroundColor: cType === 'line' ? makeGrad('rgba(79,70,229,0.28)', 'rgba(79,70,229,0.02)') : '#4f46e5',
            fill: cType === 'line',
            borderWidth: 3,
            tension: 0.35,
          },
          {
            label: 'Closed',
            data: series.map((s) => s.closed),
            borderColor: '#06b6d4',
            backgroundColor: cType === 'line' ? makeGrad('rgba(6,182,212,0.24)', 'rgba(6,182,212,0.02)') : '#06b6d4',
            fill: cType === 'line',
            borderWidth: 3,
            tension: 0.35,
          },
          {
            label: 'Overdue',
            data: series.map((s) => s.overdue),
            borderColor: '#dc2626',
            backgroundColor: cType === 'line' ? makeGrad('rgba(220,38,38,0.18)', 'rgba(220,38,38,0.02)') : '#dc2626',
            fill: cType === 'line',
            borderWidth: 3,
            tension: 0.35,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        layout: { padding: { top: 20, right: 16, bottom: 10, left: 8 } },
        scales: {
          x: { ticks: { color: txt, font: { family: 'Roboto, sans-serif', size: 12 } } },
          y: { beginAtZero: true, ticks: { color: txt, font: { family: 'Roboto, sans-serif', size: 12 } } },
        },
        plugins: {
          legend: { align: 'start', labels: { color: txt, font: { family: 'Roboto, sans-serif', size: 12 }, padding: 20, usePointStyle: true } },
        },
      },
      plugins: [historyLegendSpacingPlugin],
    });
  }

  async function loadHistory() {
    const [dashRes, grRes] = await Promise.all([fetch('/api/dashboard'), fetch('/api/graph-reports')]);
    dashData = dashRes.ok ? await dashRes.json() : null;
    graphReports = grRes.ok ? await grRes.json() : [];

    if (dashData) {
      document.getElementById('today-count').textContent = dashData.todayCount;
      document.getElementById('today-rows').textContent = `${fmt(dashData.todayRows)} rows`;
      document.getElementById('week-count').textContent = dashData.weekCount;
      document.getElementById('week-rows').textContent = `${fmt(dashData.weekRows)} rows`;
      document.getElementById('month-count').textContent = dashData.monthCount;
      document.getElementById('month-rows').textContent = `${fmt(dashData.monthRows)} rows`;

      renderBatchesTable();
      renderDiffSection(dashData.recentBatches || []);
      renderStaticHistoryGraphs();
    }

    const grBody = document.getElementById('saved-graph-reports-body');
    if (grBody) {
      grBody.innerHTML = graphReports.length
        ? graphReports
            .map(
              (r) => `<tr>
                <td><strong>${esc(r.title)}</strong></td>
                <td>${esc(r.batchName)}</td>
                <td>${esc(r.config?.fontFamily || 'Roboto')}</td>
                <td class="num">${esc(r.summarySnapshot?.slaCompliancePct ?? 0)}%</td>
                <td>${esc(String(r.createdAt || '').slice(0, 16).replace('T', ' '))}</td>
                <td class="num no-print">
                  <button type="button" data-apply-gr="${esc(r.id)}" class="btn-sm">Load Style</button>
                  <button type="button" data-del-gr="${esc(r.id)}" class="btn-sm">Delete</button>
                </td>
              </tr>`,
            )
            .join('')
        : '<tr><td colspan="6">No customized graph reports saved yet.</td></tr>';

      grBody.querySelectorAll('[data-apply-gr]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const rep = graphReports.find((x) => x.id === btn.getAttribute('data-apply-gr'));
          if (!rep) return;
          await fetch('/api/graph-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(rep.config),
          });
          window.location.href = rep.batchId ? `/reports?batch=${rep.batchId}` : '/reports';
        });
      });

      grBody.querySelectorAll('[data-del-gr]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await fetch(`/api/graph-reports/${encodeURIComponent(btn.getAttribute('data-del-gr'))}`, { method: 'DELETE' });
          loadHistory();
        });
      });
    }
  }

  document.querySelectorAll('[data-history-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-history-period') || 'all';
      activePeriod = activePeriod === target ? 'all' : target;
      renderBatchesTable();
    });
  });
  document.getElementById('history-show-all-btn')?.addEventListener('click', () => {
    activePeriod = 'all';
    renderBatchesTable();
  });
  document.getElementById('history-search')?.addEventListener('input', renderBatchesTable);
  document.getElementById('diff-baseline')?.addEventListener('change', runDiff);
  document.getElementById('diff-target')?.addEventListener('change', runDiff);
  document.getElementById('diff-swap-btn')?.addEventListener('click', () => {
    const b = document.getElementById('diff-baseline');
    const t = document.getElementById('diff-target');
    if (b && t) {
      const tmp = b.value;
      b.value = t.value;
      t.value = tmp;
      runDiff();
    }
  });
  ['history-graph-batch', 'history-graph-year', 'history-graph-type', 'history-graph-granularity'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', renderDynamicHistoryGraph);
  });

  loadHistory();
})();
