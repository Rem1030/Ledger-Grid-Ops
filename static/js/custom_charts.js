// Pure Vanilla JS controller for the 4-Step Custom Charts Studio & Company Brand Memory
(function () {
  const PALETTE = ['#dc2626', '#0284c7', '#059669', '#d97706', '#7c3aed', '#18181b', '#db2777', '#0d9488'];

  const ICON_PATHS = {
    settings: [
      'M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
      'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
    ],
    building: ['M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z', 'M10 6h4', 'M10 10h4', 'M10 14h4'],
    factory: ['M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z'],
    shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z', 'm9 12 2 2 4-4'],
    zap: ['M13 2 3 14h9l-1 8 10-12h-9l1-8z'],
    wrench: ['M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'],
    truck: ['M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2', 'M15 18H9'],
    star: ['m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z'],
    flame: ['M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0'],
    award: ['M12 8m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0', 'M15.477 12.89 17 22l-5-3-5 3 1.523-9.11'],
    briefcase: ['M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16', 'M4 6h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z'],
    crown: ['m2 4 3 12h14l3-12-6 7-4-7-4 7-6-7zm3 16h14'],
    cpu: ['M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z', 'M9 9h6v6H9Z'],
    globe: ['M12 12m-10 0a10 10 0 1 0 20 0a10 10 0 1 0-20 0', 'M2 12h20'],
    target: ['M12 12m-10 0a10 10 0 1 0 20 0a10 10 0 1 0-20 0', 'M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0'],
  };

  let editingChartId = null;
  let chartType = 'bar';
  let variables = [];
  let entries = [];
  let pendingLogoDataUrl = '';
  let pendingRuleLogoDataUrl = '';
  let savedCharts = [];
  let graphConfig = { companyColors: [] };
  let previewChart = null;
  const galleryCharts = {};
  const logoImageCache = new Map();

  window.__LEDGERGRID_CONTEXT__ = () =>
    `Custom Charts Studio | Saved Custom Charts: ${savedCharts.length} | Active Builder Variables: ${variables.length}, Points: ${entries.length}`;

  window.__APPLY_GRAPH_CONFIG__ = (cfg) => {
    graphConfig = cfg || { companyColors: [] };
    syncBuilderVariablesWithRules();
    renderCompanyRules();
    renderRememberedQuickButtons();
    renderVariables();
    renderPreview();
    renderGallery();
  };

  function showNotice(text) {
    const el = document.getElementById('cc-studio-notice');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    setTimeout(() => { el.hidden = true; }, 3500);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function findCompanyRule(name) {
    const rules = graphConfig?.companyColors || [];
    const target = String(name || '').trim().toLowerCase();
    if (!target) return null;
    const exact = rules.find((r) => String(r.company || '').trim().toLowerCase() === target);
    if (exact) return exact;
    return (
      rules.find((r) => {
        const rc = String(r.company || '').trim().toLowerCase();
        return rc.length >= 2 && (target.includes(rc) || rc.includes(target));
      }) || null
    );
  }

  function syncBuilderVariablesWithRules() {
    variables = variables.map((v) => {
      const rule = findCompanyRule(v.name);
      if (!rule) return v;
      return {
        ...v,
        color: rule.color || v.color,
        icon: rule.icon || v.icon,
        iconDataUrl: rule.iconDataUrl || v.iconDataUrl || '',
      };
    });
  }

  function renderIconSvgHtml(iconId, color = 'currentColor') {
    const paths = ICON_PATHS[iconId] || ICON_PATHS.building;
    const pathMarkup = paths.map((d) => `<path d="${escapeHtml(d)}"/>`).join('');
    return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="${escapeHtml(color)}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">${pathMarkup}</svg>`;
  }

  function getCachedLogoImage(dataUrl, chart) {
    if (!dataUrl || !/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(dataUrl)) return null;
    let entry = logoImageCache.get(dataUrl);
    if (!entry) {
      const img = new Image();
      entry = { img, ready: false };
      img.onload = () => {
        entry.ready = true;
        try { chart?.draw(); } catch { /* ignore */ }
      };
      img.src = dataUrl;
      logoImageCache.set(dataUrl, entry);
    }
    return entry.ready ? entry.img : null;
  }

  function formatPointLabel(entry) {
    const parts = [];
    if (!entry.skipDate && entry.year && entry.month && entry.day) {
      parts.push(`${entry.year}-${String(entry.month).padStart(2, '0')}-${String(entry.day).padStart(2, '0')}`);
    }
    if (!entry.skipCompany && entry.companyName) {
      parts.push(entry.companyName);
    }
    if (parts.length) return parts.join(' · ');
    return entry.label || `Point (${entry.value})`;
  }

  function resolvePointBrand(specVariables, ent, idx) {
    const varMap = new Map((specVariables || []).map((v) => [v.id, v]));
    const v = ent && ent.variableId ? varMap.get(ent.variableId) : null;
    const companyName = ((v && v.name) || (ent && (ent.companyName || ent.label)) || `#${idx + 1}`).trim();
    const rule = findCompanyRule(companyName);
    return {
      companyName,
      color: (rule && rule.color) || (v && v.color) || PALETTE[idx % PALETTE.length],
      iconId: (rule && rule.icon) || (v && v.icon) || 'building',
      iconDataUrl: (rule && rule.iconDataUrl) || (v && v.iconDataUrl) || '',
    };
  }

  function makeIconPlugin(specVariables, specEntries) {
    return {
      id: 'customChartVariableIcons',
      afterDatasetsDraw(chart) {
        const ctx = chart.ctx;
        const meta = chart.getDatasetMeta(0);
        const ds = chart.data.datasets[0];
        if (!meta || meta.hidden || !ds) return;
        const isPie = meta.type === 'pie' || meta.type === 'doughnut';
        const isHoriz = (chart.options && chart.options.indexAxis) === 'y';
        const dark = document.documentElement.classList.contains('dark');
        const textColor = dark ? '#f4f4f5' : '#09090b';
        const halo = dark ? 'rgba(9,9,11,0.9)' : 'rgba(255,255,255,0.95)';
        const badgeR = 11;

        ctx.save();
        meta.data.forEach((el, idx) => {
          const ent = specEntries[idx];
          const { companyName, color, iconId, iconDataUrl } = resolvePointBrand(specVariables, ent, idx);
          const valText = Number(ds.data[idx] || 0).toLocaleString();
          const logoImg = getCachedLogoImage(iconDataUrl, chart);

          const drawCircleIcon = (cx, cy) => {
            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, badgeR, 0, Math.PI * 2);
            ctx.fillStyle = color;
            ctx.fill();
            ctx.lineWidth = 1.75;
            ctx.strokeStyle = dark ? '#09090b' : '#ffffff';
            ctx.stroke();
            if (logoImg) {
              ctx.save();
              ctx.beginPath();
              ctx.arc(cx, cy, badgeR - 2, 0, Math.PI * 2);
              ctx.clip();
              ctx.drawImage(logoImg, cx - (badgeR - 2), cy - (badgeR - 2), (badgeR - 2) * 2, (badgeR - 2) * 2);
              ctx.restore();
            } else {
              const paths = ICON_PATHS[iconId] || ICON_PATHS.building;
              ctx.translate(cx - 5.5, cy - 5.5);
              ctx.scale(11 / 24, 11 / 24);
              ctx.strokeStyle = '#ffffff';
              ctx.lineWidth = 2.2;
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';
              paths.forEach((d) => ctx.stroke(new Path2D(d)));
            }
            ctx.restore();
          };

          if (isPie) {
            const p = el.getProps(['x', 'y', 'startAngle', 'endAngle', 'innerRadius', 'outerRadius'], true);
            if (p.endAngle - p.startAngle < 0.28) return;
            const a = (p.startAngle + p.endAngle) / 2;
            const r = (p.innerRadius + p.outerRadius) / 2;
            const px = p.x + Math.cos(a) * r;
            const py = p.y + Math.sin(a) * r;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.lineJoin = 'round';
            ctx.lineWidth = 3;
            ctx.strokeStyle = 'rgba(9,9,11,0.65)';
            ctx.fillStyle = '#ffffff';
            ctx.font = '700 10px "Roboto", sans-serif';
            ctx.strokeText(companyName.slice(0, 14), px, py - 18);
            ctx.fillText(companyName.slice(0, 14), px, py - 18);
            ctx.font = '700 12px "Roboto", sans-serif';
            ctx.strokeText(valText, px, py - 4);
            ctx.fillText(valText, px, py - 4);
            drawCircleIcon(px, py + 13);
            return;
          }

          const pos = el.tooltipPosition(true);
          if (!pos || pos.x === null || pos.y === null) return;
          ctx.lineJoin = 'round';
          ctx.lineWidth = 3.2;
          ctx.strokeStyle = halo;
          ctx.fillStyle = textColor;
          ctx.textAlign = 'center';

          if (isHoriz) {
            const drawX = Math.min(chart.width - 48, pos.x + 28);
            ctx.font = '700 10px "Roboto", sans-serif';
            ctx.textBaseline = 'bottom';
            ctx.strokeText(companyName.slice(0, 12), drawX, pos.y - 10);
            ctx.fillText(companyName.slice(0, 12), drawX, pos.y - 10);
            ctx.font = '700 12px "Roboto", sans-serif';
            ctx.textBaseline = 'middle';
            ctx.strokeText(valText, drawX, pos.y);
            ctx.fillText(valText, drawX, pos.y);
            drawCircleIcon(drawX, Math.min(chart.height - badgeR - 4, pos.y + 15));
            return;
          }

          const iconY = Math.max(44, pos.y - badgeR - 4);
          const valY = iconY - badgeR - 4;
          const nameY = valY - 14;
          ctx.textBaseline = 'bottom';
          ctx.font = '700 10px "Roboto", sans-serif';
          ctx.strokeText(companyName.slice(0, 16), pos.x, nameY);
          ctx.fillText(companyName.slice(0, 16), pos.x, nameY);
          ctx.font = '700 12px "Roboto", sans-serif';
          ctx.strokeText(valText, pos.x, valY);
          ctx.fillText(valText, pos.x, valY);
          drawCircleIcon(pos.x, iconY);
        });
        ctx.restore();
      },
    };
  }

  const customLegendSpacingPlugin = {
    id: 'customLegendSpacing',
    beforeInit(chart) {
      const legend = chart.legend;
      if (!legend || typeof legend.fit !== 'function') return;
      const origFit = legend.fit;
      legend.fit = function fitWithGap() {
        origFit.call(this);
        if (this.options && this.options.position === 'top') this.height += 18;
      };
    },
  };

  function renderChartToCanvas(canvas, spec, existingInstance) {
    if (existingInstance) existingInstance.destroy();
    const textColor = document.documentElement.classList.contains('dark') ? '#f4f4f5' : '#09090b';
    const gridColor = document.documentElement.classList.contains('dark') ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.12)';
    const pts = spec.entries || [];
    const labels = pts.map((e) => formatPointLabel(e));
    const values = pts.map((e) => Number(e.value) || 0);
    const colors = pts.map((e, i) => resolvePointBrand(spec.variables || [], e, i).color);
    const isHoriz = spec.chartType === 'horizontalBar';
    const cType = isHoriz ? 'bar' : spec.chartType || 'bar';
    const isPie = cType === 'pie' || cType === 'doughnut';

    return new Chart(canvas, {
      type: cType,
      data: {
        labels,
        datasets: [
          {
            label: spec.reportName || 'Custom Data',
            data: values,
            backgroundColor: colors,
            borderColor: cType === 'line' ? (colors[0] || '#4f46e5') : colors,
            borderWidth: cType === 'line' ? 3 : 1.5,
            pointRadius: cType === 'line' ? 5 : undefined,
            pointBackgroundColor: colors,
            tension: 0.25,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        indexAxis: isHoriz ? 'y' : 'x',
        layout: { padding: { top: isPie ? 20 : 66, right: isHoriz ? 92 : 16, bottom: 8 } },
        scales: isPie
          ? undefined
          : {
              x: { ticks: { color: textColor, font: { family: 'Roboto, sans-serif' } }, grid: { color: gridColor } },
              y: { beginAtZero: true, ticks: { color: textColor, font: { family: 'Roboto, sans-serif' } }, grid: { color: gridColor } },
            },
        plugins: {
          legend: { display: isPie, labels: { color: textColor, padding: 18, usePointStyle: true, font: { family: 'Roboto, sans-serif' } } },
        },
      },
      plugins: [customLegendSpacingPlugin, makeIconPlugin(spec.variables || [], pts)],
    });
  }

  function renderPreview() {
    const title = document.getElementById('cm-report-name')?.value.trim() || 'Live Custom Chart Preview';
    const notes = document.getElementById('cm-report-notes')?.value.trim() || '';
    const tEl = document.getElementById('cm-preview-title');
    const sEl = document.getElementById('cm-preview-sub');
    if (tEl) tEl.textContent = title;
    if (sEl) sEl.textContent = notes || `${entries.length} point(s) · ${variables.length} variable(s)`;
    const canvas = document.getElementById('cm-preview-canvas');
    if (canvas) {
      previewChart = renderChartToCanvas(canvas, { reportName: title, chartType, variables, entries }, previewChart);
    }
    const leg = document.getElementById('cm-preview-legend');
    if (leg) {
      leg.innerHTML = variables
        .map((v) => {
          const rule = findCompanyRule(v.name);
          const col = (rule && rule.color) || v.color;
          const ic = (rule && rule.icon) || v.icon || 'building';
          return `<span class="var-badge"><span class="var-dot" style="background:${escapeHtml(col)};"></span>${renderIconSvgHtml(ic, col)}${escapeHtml(v.name)} (${escapeHtml(ic)})</span>`;
        })
        .join('');
    }
  }

  function renderVariables() {
    const box = document.getElementById('cm-var-list');
    const sel = document.getElementById('cm-entry-var');
    if (box) {
      box.innerHTML = variables
        .map((v) => {
          const rule = findCompanyRule(v.name);
          const col = (rule && rule.color) || v.color;
          const ic = (rule && rule.icon) || v.icon || 'building';
          return `<span class="var-badge"><span class="var-dot" style="background:${escapeHtml(col)};"></span>${renderIconSvgHtml(ic, col)}${escapeHtml(v.name)} · ${escapeHtml(ic)} <button type="button" data-del-var="${escapeHtml(v.id)}" style="border:none;background:none;cursor:pointer;color:inherit;">✕</button></span>`;
        })
        .join('');
      box.querySelectorAll('[data-del-var]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-del-var');
          variables = variables.filter((v) => v.id !== id);
          renderVariables();
          renderPreview();
        });
      });
    }
    if (sel) {
      sel.innerHTML = variables.length
        ? variables.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)} (${escapeHtml(v.icon || 'building')} · ${escapeHtml(v.color)})</option>`).join('')
        : '<option value="">No variable added yet</option>';
    }
  }

  function renderEntries() {
    const box = document.getElementById('cm-entries-list');
    if (!box) return;
    box.innerHTML = entries
      .map(
        (e, i) =>
          `<span class="var-badge">#${i + 1} ${escapeHtml(formatPointLabel(e))} = <strong>${escapeHtml(e.value)}</strong> <button type="button" data-del-ent="${escapeHtml(e.id)}" style="border:none;background:none;cursor:pointer;color:inherit;">✕</button></span>`,
      )
      .join('');
    box.querySelectorAll('[data-del-ent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-del-ent');
        entries = entries.filter((x) => x.id !== id);
        renderEntries();
        renderPreview();
      });
    });
  }

  function applyCompanyRuleToChart(r) {
    if (!r) return;
    const existing = variables.find((v) => v.name.toLowerCase() === String(r.company || '').toLowerCase());
    let targetId;
    if (existing) {
      existing.color = r.color;
      existing.icon = r.icon || 'settings';
      existing.iconDataUrl = r.iconDataUrl || '';
      targetId = existing.id;
    } else {
      targetId = `var_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      variables.push({
        id: targetId,
        name: r.company,
        color: r.color,
        icon: r.icon || 'settings',
        iconDataUrl: r.iconDataUrl || '',
      });
    }
    renderVariables();
    const sel = document.getElementById('cm-entry-var');
    if (sel) sel.value = targetId;
    const skipComp = document.getElementById('cm-skip-company');
    if (skipComp && skipComp.checked) {
      skipComp.checked = false;
      const wrap = document.getElementById('cm-company-select-wrap');
      if (wrap) wrap.hidden = false;
    }
    renderPreview();
    showNotice(`Applied saved brand rule for "${r.company}" (${r.icon || 'building'}, ${r.color})`);
  }

  function renderRememberedQuickButtons() {
    const box = document.getElementById('cm-remembered-quick');
    const rules = graphConfig?.companyColors || [];
    if (!box) return;
    if (!rules.length) {
      box.textContent = 'Tip: Save a Company Brand Rule below (or keep the auto-save box checked above) to reuse colors & icons in one click.';
      return;
    }
    box.innerHTML = `Instant use saved companies: ${rules
      .map(
        (r) =>
          `<button type="button" class="btn-sm" data-quick-rule="${escapeHtml(r.id)}" style="margin:2px; display:inline-flex; align-items:center; gap:5px;"><span class="var-dot" style="background:${escapeHtml(r.color)};"></span>${renderIconSvgHtml(r.icon || 'building', r.color)}<span>+ Use ${escapeHtml(r.company)}</span></button>`,
      )
      .join(' ')}`;
    box.querySelectorAll('[data-quick-rule]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const r = rules.find((x) => x.id === btn.getAttribute('data-quick-rule'));
        applyCompanyRuleToChart(r);
      });
    });
  }

  function renderCompanyRules() {
    const box = document.getElementById('cc-rules-list');
    if (!box) return;
    const rules = graphConfig?.companyColors || [];
    box.innerHTML = rules
      .map(
        (r) =>
          `<span class="var-badge"><span class="var-dot" style="background:${escapeHtml(r.color)};"></span>${renderIconSvgHtml(r.icon || 'building', r.color)}<strong>${escapeHtml(r.company)}</strong> <span class="muted-meta">(${escapeHtml(r.icon || 'building')} · ${escapeHtml(r.color)})</span> <button type="button" class="btn-sm" data-use-cc="${escapeHtml(r.id)}" style="padding:2px 7px; font-size:0.68rem;">+ Use</button> <button type="button" data-del-cc="${escapeHtml(r.id)}" style="border:none;background:none;cursor:pointer;color:inherit;" aria-label="Delete rule">✕</button></span>`,
      )
      .join('');
    box.querySelectorAll('[data-use-cc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const r = rules.find((x) => x.id === btn.getAttribute('data-use-cc'));
        applyCompanyRuleToChart(r);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
    box.querySelectorAll('[data-del-cc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await fetch(`/api/company-colors/${encodeURIComponent(btn.getAttribute('data-del-cc'))}`, { method: 'DELETE' });
        if (res.ok) {
          graphConfig = await res.json();
          renderCompanyRules();
          renderRememberedQuickButtons();
          renderVariables();
          renderPreview();
        }
      });
    });
  }

  function renderGallery() {
    const grid = document.getElementById('saved-custom-charts-grid');
    if (!grid) return;
    const q = (document.getElementById('custom-charts-search')?.value || '').trim().toLowerCase();
    const list = q
      ? savedCharts.filter(
          (c) =>
            c.reportName.toLowerCase().includes(q) ||
            (c.variables || []).some((v) => v.name.toLowerCase().includes(q)),
        )
      : savedCharts;

    if (!list.length) {
      grid.innerHTML = '<div class="card"><p class="subtitle">No saved custom charts yet. Complete Steps 1–4 above and click Save Custom Chart.</p></div>';
      return;
    }

    grid.innerHTML = list
      .map(
        (c) => `
      <div class="card chart-card">
        <div class="chart-card-head">
          <div>
            <h3>${escapeHtml(c.reportName)}</h3>
            <p class="muted-meta">${escapeHtml(c.chartType)} · ${(c.entries || []).length} points · ${escapeHtml(c.notes || '')}</p>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn-sm" data-edit-cmc="${escapeHtml(c.id)}">Edit / Add More</button>
            <button type="button" class="btn-sm" data-png-cmc="${escapeHtml(c.id)}">PNG</button>
            <button type="button" class="btn-sm" data-del-cmc="${escapeHtml(c.id)}" style="color:var(--rose);">Delete</button>
          </div>
        </div>
        <div style="position:relative; height:280px;">
          <canvas id="saved-cmc-canvas-${escapeHtml(c.id)}" data-saved-custom-canvas="1"></canvas>
        </div>
      </div>
    `,
      )
      .join('');

    list.forEach((c) => {
      const canvas = document.getElementById(`saved-cmc-canvas-${c.id}`);
      if (canvas) {
        galleryCharts[c.id] = renderChartToCanvas(canvas, c, galleryCharts[c.id]);
      }
    });

    grid.querySelectorAll('[data-edit-cmc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = savedCharts.find((x) => x.id === btn.getAttribute('data-edit-cmc'));
        if (!c) return;
        editingChartId = c.id;
        chartType = c.chartType || 'bar';
        variables = JSON.parse(JSON.stringify(c.variables || []));
        syncBuilderVariablesWithRules();
        entries = JSON.parse(JSON.stringify(c.entries || []));
        document.getElementById('cm-report-name').value = c.reportName || '';
        document.getElementById('cm-report-notes').value = c.notes || '';
        document.querySelectorAll('#cm-type-grid [data-chart-type]').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-chart-type') === chartType);
        });
        renderVariables();
        renderEntries();
        renderPreview();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    grid.querySelectorAll('[data-png-cmc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-png-cmc');
        const c = savedCharts.find((x) => x.id === id);
        const canvas = document.getElementById(`saved-cmc-canvas-${id}`);
        if (!canvas || !c) return;
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png', 1.0);
        a.download = `${c.reportName.replace(/[^a-z0-9._-]+/gi, '_')}.png`;
        a.click();
      });
    });

    grid.querySelectorAll('[data-del-cmc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-del-cmc');
        await fetch(`/api/custom-charts/${encodeURIComponent(id)}`, { method: 'DELETE' });
        savedCharts = savedCharts.filter((x) => x.id !== id);
        renderGallery();
        showNotice('Deleted custom chart.');
      });
    });
  }

  document.querySelectorAll('#cm-type-grid [data-chart-type]').forEach((btn) => {
    btn.addEventListener('click', () => {
      chartType = btn.getAttribute('data-chart-type') || 'bar';
      document.querySelectorAll('#cm-type-grid [data-chart-type]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderPreview();
    });
  });

  document.getElementById('cm-report-name')?.addEventListener('input', renderPreview);
  document.getElementById('cm-report-notes')?.addEventListener('input', renderPreview);

  // Auto-apply saved company color + icon as soon as user types its name in Step 3
  document.getElementById('cm-var-name')?.addEventListener('input', (e) => {
    const val = e.target.value.trim();
    const hint = document.getElementById('cm-rule-match-hint');
    const rule = findCompanyRule(val);
    if (rule) {
      const colEl = document.getElementById('cm-var-color');
      const iconEl = document.getElementById('cm-var-icon');
      if (colEl) colEl.value = rule.color;
      if (iconEl && Array.from(iconEl.options).some((o) => o.value === rule.icon)) {
        iconEl.value = rule.icon;
      }
      if (rule.iconDataUrl) pendingLogoDataUrl = rule.iconDataUrl;
      if (hint) {
        hint.textContent = `Auto-applied saved rule for "${rule.company}" (${rule.icon || 'building'} · ${rule.color})`;
        hint.hidden = false;
      }
    } else if (hint) {
      hint.hidden = true;
    }
  });

  document.getElementById('cm-var-logo')?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { pendingLogoDataUrl = String(reader.result || ''); };
    reader.readAsDataURL(f);
  });

  document.getElementById('cc-logo-input')?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { pendingRuleLogoDataUrl = String(reader.result || ''); };
    reader.readAsDataURL(f);
  });

  document.getElementById('cm-add-var-btn')?.addEventListener('click', async () => {
    const nameEl = document.getElementById('cm-var-name');
    const name = nameEl?.value.trim();
    if (!name) return;
    const matched = findCompanyRule(name);
    const color = document.getElementById('cm-var-color')?.value || matched?.color || PALETTE[variables.length % PALETTE.length];
    const icon = document.getElementById('cm-var-icon')?.value || matched?.icon || 'settings';
    const iconDataUrl = pendingLogoDataUrl || matched?.iconDataUrl || '';
    const newId = `var_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const existing = variables.find((v) => v.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      existing.color = color;
      existing.icon = icon;
      existing.iconDataUrl = iconDataUrl;
    } else {
      variables.push({ id: newId, name, color, icon, iconDataUrl });
    }

    if (document.getElementById('cm-save-rule-chk')?.checked) {
      const res = await fetch('/api/company-colors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ company: name, color, icon, iconDataUrl }),
      });
      if (res.ok) {
        graphConfig = await res.json();
        renderCompanyRules();
        renderRememberedQuickButtons();
      }
    }

    pendingLogoDataUrl = '';
    nameEl.value = '';
    const hint = document.getElementById('cm-rule-match-hint');
    if (hint) hint.hidden = true;
    renderVariables();
    const sel = document.getElementById('cm-entry-var');
    if (sel) sel.value = existing ? existing.id : newId;
    renderPreview();
  });

  document.getElementById('cm-skip-date')?.addEventListener('change', (e) => {
    const wrap = document.getElementById('cm-date-fields-wrap');
    if (wrap) wrap.hidden = Boolean(e.target.checked);
  });
  document.getElementById('cm-skip-company')?.addEventListener('change', (e) => {
    const wrap = document.getElementById('cm-company-select-wrap');
    if (wrap) wrap.hidden = Boolean(e.target.checked);
  });

  document.getElementById('cm-add-entry-btn')?.addEventListener('click', () => {
    const skipDate = Boolean(document.getElementById('cm-skip-date')?.checked);
    const skipCompany = Boolean(document.getElementById('cm-skip-company')?.checked);
    const valStr = document.getElementById('cm-entry-value')?.value;
    const value = Number(valStr);
    if (!valStr || Number.isNaN(value)) return;
    const varId = skipCompany ? '' : (document.getElementById('cm-entry-var')?.value || '');
    const matchedVar = variables.find((v) => v.id === varId);
    const entry = {
      id: `ent_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      skipDate,
      skipCompany,
      month: skipDate ? undefined : document.getElementById('cm-entry-month')?.value,
      day: skipDate ? undefined : Number(document.getElementById('cm-entry-day')?.value) || 1,
      year: skipDate ? undefined : Number(document.getElementById('cm-entry-year')?.value) || 2026,
      variableId: matchedVar ? matchedVar.id : undefined,
      companyName: matchedVar ? matchedVar.name : undefined,
      value,
      label: document.getElementById('cm-entry-label')?.value.trim() || undefined,
    };
    entries.push(entry);
    document.getElementById('cm-entry-value').value = '';
    document.getElementById('cm-entry-label').value = '';
    renderEntries();
    renderPreview();
  });

  document.getElementById('cm-save-chart-btn')?.addEventListener('click', async () => {
    const reportName = document.getElementById('cm-report-name')?.value.trim();
    if (!reportName) {
      showNotice('Please enter Step 2 Report Name before saving.');
      return;
    }
    const payload = {
      id: editingChartId || undefined,
      chartType,
      reportName,
      notes: document.getElementById('cm-report-notes')?.value.trim() || '',
      variables,
      entries,
    };
    const url = editingChartId ? `/api/custom-charts/${encodeURIComponent(editingChartId)}` : '/api/custom-charts';
    const res = await fetch(url, {
      method: editingChartId ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const saved = await res.json();
      editingChartId = null;
      const idx = savedCharts.findIndex((c) => c.id === saved.id);
      if (idx >= 0) savedCharts[idx] = saved;
      else savedCharts.unshift(saved);
      renderGallery();
      showNotice(`Saved "${saved.reportName}"!`);
    }
  });

  document.getElementById('btn-reset-builder')?.addEventListener('click', () => {
    editingChartId = null;
    chartType = 'bar';
    variables = [];
    entries = [];
    document.getElementById('cm-report-name').value = '';
    document.getElementById('cm-report-notes').value = '';
    renderVariables();
    renderEntries();
    renderPreview();
  });

  document.getElementById('cc-add-btn')?.addEventListener('click', async () => {
    const company = document.getElementById('cc-name-input')?.value.trim();
    const color = document.getElementById('cc-color-input')?.value;
    const icon = document.getElementById('cc-icon-input')?.value || 'settings';
    if (!company || !color) return;
    const res = await fetch('/api/company-colors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company, color, icon, iconDataUrl: pendingRuleLogoDataUrl }),
    });
    if (res.ok) {
      graphConfig = await res.json();
      pendingRuleLogoDataUrl = '';
      document.getElementById('cc-name-input').value = '';
      syncBuilderVariablesWithRules();
      renderCompanyRules();
      renderRememberedQuickButtons();
      renderVariables();
      renderPreview();
      renderGallery();
      showNotice(`Saved "${company}" (${icon}, ${color}) for future charts!`);
    }
  });

  document.getElementById('cm-open-ai-btn')?.addEventListener('click', () => {
    document.getElementById('ai-helper-trigger')?.click();
  });

  document.getElementById('cm-download-preview-png')?.addEventListener('click', () => {
    const canvas = document.getElementById('cm-preview-canvas');
    if (!canvas) return;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png', 1.0);
    a.download = `${(document.getElementById('cm-report-name')?.value.trim() || 'custom_chart').replace(/[^a-z0-9._-]+/gi, '_')}.png`;
    a.click();
  });

  document.getElementById('btn-export-all-custom-pdf')?.addEventListener('click', async () => {
    if (!window.jspdf) return;
    window.__SET_PRINTING__?.(true, 'Printing Custom Charts PDF...', 'Preparing saved custom charts — please wait...');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
      doc.setFontSize(15);
      doc.text('LedgerGrid Operations — Saved Custom Charts', 32, 34);
      const canvases = Array.from(document.querySelectorAll('[data-saved-custom-canvas="1"]'));
      canvases.forEach((c, idx) => {
        if (idx > 0 && idx % 2 === 0) doc.addPage();
        const y = idx % 2 === 0 ? 55 : 310;
        doc.addImage(c.toDataURL('image/png', 1.0), 'PNG', 32, y, 760, 230);
      });
      doc.save('LedgerGrid_Custom_Charts.pdf');
    } finally {
      window.__SET_PRINTING__?.(false);
    }
  });

  document.getElementById('custom-charts-search')?.addEventListener('input', renderGallery);

  async function init() {
    const [cfgRes, ccRes] = await Promise.all([fetch('/api/graph-config'), fetch('/api/custom-charts')]);
    if (cfgRes.ok) graphConfig = await cfgRes.json();
    if (ccRes.ok) savedCharts = await ccRes.json();
    renderCompanyRules();
    renderRememberedQuickButtons();
    renderVariables();
    renderEntries();
    renderPreview();
    renderGallery();
  }

  init();
})();
