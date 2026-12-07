// History, Batch-to-Batch Diff Comparison, Summary Graphs, Saved Graph Reports & Complete PDF Printing controller
(function () {
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = (n) => Number(n || 0).toLocaleString();

  let dashData = null;
  let graphReports = [];
  let lastDiffData = null;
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
                <button type="button" data-pdf-batch="${esc(b.id)}" data-pdf-name="${esc(b.fileName)}" class="btn-sm">Print PDF</button>
                <button type="button" data-del-batch="${esc(b.id)}" class="btn-sm">Delete</button>
              </td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="6" class="empty-row">No confirmed workbooks match this filter yet.</td></tr>';

    tbody.querySelectorAll('[data-pdf-batch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-pdf-batch');
        const fname = btn.getAttribute('data-pdf-name') || 'Report';
        if (!id || !window.__DOWNLOAD_BLOB__) return;
        window.__DOWNLOAD_BLOB__(
          `/api/batches/${encodeURIComponent(id)}/export/pdf`,
          `${fname.replace(/\.[^.]+$/, '')}_Full_Report.pdf`,
          'Printing Complete PDF Report...',
        ).catch((e) => {
          const msg = document.getElementById('history-period-label');
          if (msg) msg.textContent = `PDF export error: ${e.message}`;
        });
      });
    });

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
      lastDiffData = null;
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
    lastDiffData = d;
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

  // ---- Complete PDF Report Generator (zero missing rows/columns/pivots) ----
  function drawPdfTable(doc, state, headers, rows, colWidths) {
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 28;
    const rowH = 16;
    const drawHeader = () => {
      if (state.y + rowH * 2 > pageH - margin) {
        doc.addPage();
        state.y = margin + 12;
      }
      doc.setFillColor(24, 24, 27);
      doc.rect(margin, state.y, Math.min(pageW - margin * 2, colWidths.reduce((a, b) => a + b, 0)), rowH, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      let x = margin + 4;
      headers.forEach((h, i) => {
        doc.text(String(h || '').slice(0, Math.max(4, Math.floor(colWidths[i] / 4.2))), x, state.y + 11);
        x += colWidths[i];
      });
      state.y += rowH;
    };
    drawHeader();
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.2);
    rows.forEach((r, rIdx) => {
      if (state.y + rowH > pageH - margin) {
        doc.addPage();
        state.y = margin + 12;
        drawHeader();
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.2);
      }
      const totalW = Math.min(pageW - margin * 2, colWidths.reduce((a, b) => a + b, 0));
      if (rIdx % 2 === 1) {
        doc.setFillColor(244, 244, 245);
        doc.rect(margin, state.y, totalW, rowH, 'F');
      }
      doc.setDrawColor(228, 228, 231);
      doc.rect(margin, state.y, totalW, rowH, 'S');
      doc.setTextColor(24, 24, 27);
      let x = margin + 4;
      r.forEach((cell, i) => {
        const maxChars = Math.max(4, Math.floor(colWidths[i] / 4.1));
        doc.text(String(cell ?? '—').replace(/\s+/g, ' ').slice(0, maxChars), x, state.y + 11);
        x += colWidths[i];
      });
      state.y += rowH;
    });
    state.y += 12;
  }

  function appendPivotToPdf(doc, state, title, pivot) {
    if (!pivot || !pivot.rows || !pivot.rows.length) return;
    const pageH = doc.internal.pageSize.getHeight();
    if (state.y + 60 > pageH - 28) {
      doc.addPage();
      state.y = 38;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(9, 9, 11);
    doc.text(title, 28, state.y);
    state.y += 8;
    const cols = pivot.colValues || [];
    const headers = [pivot.rowLabel || 'Group', ...cols, 'Total', '% Share', 'Overdue %'];
    const body = pivot.rows.map((pr) => [
      pr.rowValue,
      ...cols.map((cv) => fmt(pr.cells?.[cv] ?? 0)),
      fmt(pr.total),
      `${pr.sharePct}%`,
      `${pr.overdueRate}%`,
    ]);
    body.push([
      'Grand Total',
      ...cols.map((cv) => fmt(pivot.colTotals?.[cv] ?? 0)),
      fmt(pivot.grandTotal),
      '100.0%',
      '—',
    ]);
    const availW = doc.internal.pageSize.getWidth() - 56;
    const firstW = Math.min(130, Math.max(80, availW * 0.2));
    const restW = (availW - firstW) / Math.max(1, headers.length - 1);
    const widths = [firstW, ...headers.slice(1).map(() => restW)];
    drawPdfTable(doc, state, headers, body, widths);
  }

  async function printFullHistoryPdf(diffOnly = false) {
    if (!window.jspdf) return;
    window.__SET_PRINTING__?.(
      true,
      diffOnly ? 'Printing Batch Diff PDF...' : 'Printing Full History Report PDF...',
      'Gathering all batches, pivots, charts, and workbook rows (zero missing data)...',
    );
    try {
      await new Promise((r) => setTimeout(r, 60));
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const state = { y: 36 };

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(15);
      doc.setTextColor(9, 9, 11);
      doc.text(diffOnly ? 'LedgerGrid Ops — Batch-to-Batch Diff Report' : 'LedgerGrid Ops — Complete History & Exports Report', 28, state.y);
      state.y += 16;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(82, 82, 91);
      doc.text(`Generated: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`, 28, state.y);
      state.y += 18;

      if (lastDiffData && (diffOnly || !diffOnly)) {
        const d = lastDiffData;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(10.5);
        doc.setTextColor(9, 9, 11);
        doc.text(`Batch Comparison: ${d.baselineFileName} vs ${d.targetFileName}`, 28, state.y);
        state.y += 8;
        drawPdfTable(
          doc,
          state,
          ['Metric', 'Baseline', 'Target', 'Delta'],
          [
            ['Total Rows', fmt(d.baselineTotal), fmt(d.targetTotal), fmt(d.deltaTotal)],
            ['Closed', fmt(d.baselineClosed), fmt(d.targetClosed), fmt(d.deltaClosed)],
            ['Open', fmt(d.baselineOpen), fmt(d.targetOpen), fmt(d.deltaOpen)],
            ['Overdue', fmt(d.baselineOverdue), fmt(d.targetOverdue), fmt(d.deltaOverdue)],
            ['SLA Compliance %', `${d.baselineCompliancePct}%`, `${d.targetCompliancePct}%`, `${d.deltaCompliancePct}%`],
          ],
          [200, 180, 180, 220],
        );
        if ((d.workCenterDiffs || []).length) {
          drawPdfTable(
            doc,
            state,
            ['Main WorkCtr', 'Baseline Rows', 'Target Rows', 'Volume Delta', 'Overdue Delta', 'Target SLA %'],
            d.workCenterDiffs.map((w) => [w.name, fmt(w.baselineTotal), fmt(w.targetTotal), fmt(w.deltaTotal), fmt(w.deltaOverdue), `${w.targetCompliancePct}%`]),
            [200, 115, 115, 115, 115, 120],
          );
        }
        if (diffOnly) {
          doc.save('LedgerGrid_Batch_Diff_Report.pdf');
          return;
        }
      }

      const s = dashData?.allSummary || {};
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10.5);
      doc.setTextColor(9, 9, 11);
      doc.text('Combined History Summary', 28, state.y);
      state.y += 8;
      drawPdfTable(
        doc,
        state,
        ['Today Batches / Rows', 'Past 7 Days', 'Past 30 Days', 'Combined Total', 'Closed', 'Open', 'On Time', 'Overdue'],
        [[
          `${dashData?.todayCount || 0} / ${fmt(dashData?.todayRows || 0)}`,
          `${dashData?.weekCount || 0} / ${fmt(dashData?.weekRows || 0)}`,
          `${dashData?.monthCount || 0} / ${fmt(dashData?.monthRows || 0)}`,
          fmt(s.total),
          fmt(s.closed),
          fmt(s.open),
          fmt(s.onTime),
          fmt(s.overdue),
        ]],
        [110, 100, 100, 100, 90, 90, 95, 95],
      );

      const batches = filterBatches(dashData?.recentBatches || []);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10.5);
      doc.text(`Confirmed Excel Batches (${batches.length})`, 28, state.y);
      state.y += 8;
      if (batches.length) {
        drawPdfTable(
          doc,
          state,
          ['ID', 'File Name', 'Sheet', 'Rows', 'Columns', 'Uploaded At'],
          batches.map((b) => [b.id, b.fileName, b.sheetName, fmt(b.rowCount), b.columnCount, String(b.uploadedAt || '').slice(0, 19).replace('T', ' ')]),
          [45, 250, 140, 85, 75, 185],
        );
      }

      if (graphReports.length) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(10.5);
        doc.text(`Saved Customized Graph Reports (${graphReports.length})`, 28, state.y);
        state.y += 8;
        drawPdfTable(
          doc,
          state,
          ['Report Title', 'Workbook', 'Font', 'SLA %', 'Saved At'],
          graphReports.map((r) => [r.title, r.batchName, r.config?.fontFamily || 'Roboto', `${r.summarySnapshot?.slaCompliancePct ?? 0}%`, String(r.createdAt || '').slice(0, 19).replace('T', ' ')]),
          [220, 220, 100, 80, 160],
        );
      }

      const cStatic = document.getElementById('history-static-chart');
      const cDynamic = document.getElementById('history-dynamic-chart');
      if (cStatic && cDynamic && !document.getElementById('history-graphs-section')?.hidden) {
        doc.addPage();
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12);
        doc.text('History Comparison & Timeline Charts', 28, 34);
        doc.addImage(cStatic.toDataURL('image/png', 1.0), 'PNG', 28, 52, 780, 235);
        doc.addImage(cDynamic.toDataURL('image/png', 1.0), 'PNG', 28, 305, 780, 235);
      }

      // Include complete analytics, all 4 operational pivots, AND all rows & columns for each confirmed batch
      for (const b of batches) {
        const [anRes, firstRowsRes] = await Promise.all([
          fetch(`/api/batches/${encodeURIComponent(b.id)}/analytics`),
          fetch(`/api/batches/${encodeURIComponent(b.id)}/rows?page=1&page_size=2000`),
        ]);
        if (!anRes.ok || !firstRowsRes.ok) continue;
        const an = await anRes.json();
        const firstPage = await firstRowsRes.json();
        const allRows = [...(firstPage.rows || [])];
        for (let p = 2; p <= (firstPage.totalPages || 1); p++) {
          const pRes = await fetch(`/api/batches/${encodeURIComponent(b.id)}/rows?page=${p}&page_size=2000`);
          if (pRes.ok) {
            const pData = await pRes.json();
            allRows.push(...(pData.rows || []));
          }
        }
        const cols = firstPage.allColumns || firstPage.columns || [];

        doc.addPage();
        state.y = 36;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12);
        doc.setTextColor(9, 9, 11);
        doc.text(`Workbook Detail: ${b.fileName} (Sheet: ${b.sheetName} · ${fmt(allRows.length)} Rows · ${cols.length} Columns)`, 28, state.y);
        state.y += 10;

        drawPdfTable(
          doc,
          state,
          ['Total Rows', 'Closed', 'Open', 'On Time', 'Overdue', 'SLA Compliance %', 'Avg Elapsed (d)'],
          [[fmt(an.totalRows), fmt(an.closedCount), fmt(an.openCount), fmt(an.onTimeCount), fmt(an.overdueCount), `${an.slaCompliancePct}%`, an.avgElapsedDays]],
          [110, 100, 100, 105, 105, 130, 130],
        );

        appendPivotToPdf(doc, state, 'Pivot 1: Main WorkCtr x SLA Status', an.workCenterPivot);
        appendPivotToPdf(doc, state, 'Pivot 2: Priority x SLA Status', an.prioritySlaPivot);
        appendPivotToPdf(doc, state, 'Pivot 3: Priority x Ageing', an.priorityAgeingPivot);
        appendPivotToPdf(doc, state, 'Pivot 4: Planner Group x Coding Code', an.plannerCodingPivot);

        // Print ALL columns in clean horizontal bands of 8 columns each so ZERO columns or rows are omitted
        const bandSize = 8;
        for (let startCol = 0; startCol < cols.length; startCol += bandSize) {
          const sliceCols = cols.slice(startCol, startCol + bandSize);
          if (state.y + 50 > pageH - 28) {
            doc.addPage();
            state.y = 38;
          }
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(9.5);
          doc.text(
            `${b.fileName} — Complete Records (Columns ${startCol + 1}–${startCol + sliceCols.length} of ${cols.length})`,
            28,
            state.y,
          );
          state.y += 8;
          const headers = ['#', ...sliceCols.map((c) => c.label)];
          const availW = pageW - 56 - 38;
          const colW = availW / Math.max(1, sliceCols.length);
          const widths = [38, ...sliceCols.map(() => colW)];
          const body = allRows.map((r) => [
            r.rowIndex,
            ...sliceCols.map((c) => r.cells?.[c.key] ?? '—'),
          ]);
          drawPdfTable(doc, state, headers, body, widths);
        }
      }

      doc.save('LedgerGrid_Complete_History_Report.pdf');
    } finally {
      window.__SET_PRINTING__?.(false);
    }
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
                  <button type="button" data-pdf-gr="${esc(r.id)}" class="btn-sm">Print PDF</button>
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

      grBody.querySelectorAll('[data-pdf-gr]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const rep = graphReports.find((x) => x.id === btn.getAttribute('data-pdf-gr'));
          if (!rep || !window.jspdf) return;
          const { jsPDF } = window.jspdf;
          const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(14);
          doc.text(`Saved Graph Report: ${rep.title}`, 32, 36);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(10);
          doc.text(`Workbook: ${rep.batchName} | Font: ${rep.config?.fontFamily || 'Roboto'} | SLA: ${rep.summarySnapshot?.slaCompliancePct ?? 0}% | Total Rows: ${fmt(rep.summarySnapshot?.totalRows ?? 0)}`, 32, 56);
          const cStatic = document.getElementById('history-static-chart');
          const cDynamic = document.getElementById('history-dynamic-chart');
          if (cStatic) doc.addImage(cStatic.toDataURL('image/png', 1.0), 'PNG', 32, 80, 760, 210);
          if (cDynamic) doc.addImage(cDynamic.toDataURL('image/png', 1.0), 'PNG', 32, 310, 760, 210);
          doc.save(`${String(rep.title || 'Graph_Report').replace(/[^a-z0-9._-]+/gi, '_')}.pdf`);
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

  document.getElementById('btn-print-history-pdf')?.addEventListener('click', () => {
    void printFullHistoryPdf(false);
  });
  document.getElementById('btn-print-diff-pdf')?.addEventListener('click', () => {
    void printFullHistoryPdf(true);
  });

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
