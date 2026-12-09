// Shared navigation guard, dark mode, printing loading overlay & event-driven Ready-Prompts AI drawer
(function () {
  const _fetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const res = await _fetch(...args);
    const target = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
    if (res.status === 401 && !target.includes('/api/auth/')) window.location.replace('/login');
    return res;
  };

  // Prevent Back-button / BFCache access after Sign out
  async function verifyActiveSession() {
    try {
      const res = await _fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) {
        document.documentElement.style.visibility = 'hidden';
        window.location.replace('/login');
        return false;
      }
      document.documentElement.style.visibility = '';
      return true;
    } catch {
      return false;
    }
  }

  window.addEventListener('pageshow', (event) => {
    const navEntries = performance.getEntriesByType ? performance.getEntriesByType('navigation') : [];
    const navType = navEntries.length ? navEntries[0].type : '';
    if (event.persisted || navType === 'back_forward') {
      document.documentElement.style.visibility = 'hidden';
      void verifyActiveSession();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void verifyActiveSession();
    }
  });

  const layout = document.getElementById('app-layout');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const themeToggle = document.getElementById('theme-toggle');

  if (localStorage.getItem('lg_dark_mode') === '1') {
    document.documentElement.classList.add('dark');
  }

  sidebarToggle?.addEventListener('click', () => {
    layout?.classList.toggle('sidebar-collapsed');
  });

  themeToggle?.addEventListener('click', () => {
    const isDark = document.documentElement.classList.toggle('dark');
    localStorage.setItem('lg_dark_mode', isDark ? '1' : '0');
  });

  let printOverlay = document.getElementById('printing-overlay');
  if (!printOverlay) {
    printOverlay = document.createElement('div');
    printOverlay.id = 'printing-overlay';
    printOverlay.className = 'upload-overlay no-print';
    printOverlay.hidden = true;
    printOverlay.innerHTML = `
      <div class="upload-modal">
        <div class="upload-spinner"></div>
        <h3 id="printing-modal-title">Printing Report...</h3>
        <p id="printing-modal-message" class="muted-meta" style="margin-top:6px;">Your report is currently printing — please wait...</p>
      </div>
    `;
    document.body.appendChild(printOverlay);
  }

  window.__SET_PRINTING__ = function (active, title, message) {
    if (!printOverlay) return;
    printOverlay.hidden = !active;
    const t = document.getElementById('printing-modal-title');
    const m = document.getElementById('printing-modal-message');
    if (t && title) t.textContent = title;
    if (m && message) m.textContent = message;
  };

  window.__DOWNLOAD_BLOB__ = async function (url, fallbackName, label) {
    window.__SET_PRINTING__(true, label || 'Exporting File...', 'Preparing report download — please wait...');
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const m = disp.match(/filename="?([^"]+)"?/i);
      const fname = m ? m[1] : fallbackName;
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1500);
    } finally {
      window.__SET_PRINTING__(false);
    }
  };

  fetch('/api/profile')
    .then((r) => (r.ok ? r.json() : null))
    .then((prof) => {
      if (!prof) return;
      const circle = document.getElementById('sidebar-avatar-circle');
      const nameEl = document.getElementById('sidebar-avatar-name');
      const roleEl = document.getElementById('sidebar-avatar-role');
      if (nameEl) nameEl.textContent = prof.fullName || 'Your Profile';
      if (roleEl) roleEl.textContent = prof.role || 'Personal Info & Vault';
      if (circle) {
        if (typeof prof.photoDataUrl === 'string' && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(prof.photoDataUrl)) {
          circle.textContent = '';
          const img = document.createElement('img');
          img.alt = 'Avatar';
          img.src = prof.photoDataUrl;
          circle.appendChild(img);
        } else {
          const initials = (prof.fullName || 'U').split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0].toUpperCase()).join('');
          circle.textContent = initials || 'U';
        }
      }
    })
    .catch(() => {});

  // Surface any unacknowledged security alerts
  fetch('/api/auth/security-alerts', { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : []))
    .then((alerts) => {
      if (!Array.isArray(alerts) || !alerts.length) return;
      const content = document.querySelector('.content');
      if (!content) return;
      const banner = document.createElement('div');
      banner.className = 'login-alert-banner no-print';
      banner.style.display = 'flex';
      banner.style.justifyContent = 'space-between';
      banner.style.alignItems = 'center';
      banner.style.gap = '12px';
      banner.style.flexWrap = 'wrap';
      const msgSpan = document.createElement('span');
      msgSpan.textContent = `Account Security Notice: ${alerts[0].message}`;
      const ackBtn = document.createElement('button');
      ackBtn.type = 'button';
      ackBtn.className = 'btn-sm';
      ackBtn.textContent = 'Dismiss Alert';
      ackBtn.addEventListener('click', async () => {
        try {
          await _fetch('/api/auth/security-alerts/clear', { method: 'POST', credentials: 'same-origin' });
        } catch { /* ignore */ }
        banner.remove();
      });
      banner.appendChild(msgSpan);
      banner.appendChild(ackBtn);
      content.prepend(banner);
    })
    .catch(() => {});

  const footer = document.querySelector('.sidebar-footer');
  if (footer) {
    const out = document.createElement('button');
    out.type = 'button';
    out.className = 'btn-secondary signout-btn';
    out.textContent = 'Sign out';
    out.addEventListener('click', async () => {
      try {
        await _fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', cache: 'no-store' });
      } catch { /* ignore */ }
      document.documentElement.style.visibility = 'hidden';
      window.location.replace('/login');
    });
    footer.appendChild(out);
  }

  // ===== Event-Driven Ready-Prompts AI Assistant (Left-Sidebar Triggered) =====
  const PROMPT_CATEGORIES = [
    { id: 'all', label: 'All' },
    { id: 'live', label: 'Live Data' },
    { id: 'brands', label: 'Brands & Charts' },
    { id: 'exports', label: 'PDF & Diff' },
    { id: 'guides', label: 'Guides' },
  ];

  const READY_PROMPTS = [
    {
      id: 'live_summary',
      cat: 'live',
      label: 'Summarize workspace & SLA health',
      prompt: 'Summarize my active workbooks, SLA compliance, and overdue backlog.',
    },
    {
      id: 'brand_rules_list',
      cat: 'brands',
      label: 'Show saved company colors & icons',
      prompt: 'List all saved company brand colors, icons, and logos.',
    },
    {
      id: 'auto_brand_abc',
      cat: 'brands',
      label: 'Save Company ABC (red + gear icon)',
      prompt: 'Save Company ABC with red #dc2626 and settings gear icon.',
    },
    {
      id: 'custom_charts_guide',
      cat: 'brands',
      label: 'How company icons auto-apply in charts',
      prompt: 'How do saved company icons, colors, and PNG logos apply in Custom Charts?',
    },
    {
      id: 'pdf_export_guide',
      cat: 'exports',
      label: 'Print complete PDF with all rows & columns',
      prompt: 'How do I print a complete PDF report with zero missing rows or columns?',
    },
    {
      id: 'batch_diff_guide',
      cat: 'exports',
      label: 'Compare two batches (Batch Diff)',
      prompt: 'How does Batch-to-Batch Diff Comparison track SLA and notification changes?',
    },
    {
      id: 'upload_guide',
      cat: 'guides',
      label: 'Upload & confirm 13k+ Excel rows',
      prompt: 'How do I upload, filter, and confirm large Excel workbooks in Workspace?',
    },
    {
      id: 'pivots_guide',
      cat: 'guides',
      label: 'Explain the 5 reconciled pivot tables',
      prompt: 'How do the 5 operational pivot tables reconcile with active report rows?',
    },
  ];

  const trigger = document.getElementById('ai-helper-trigger');
  const drawer = document.getElementById('ai-helper-drawer');
  const closeBtn = document.getElementById('ai-helper-close');
  const form = document.getElementById('ai-helper-form');
  const input = document.getElementById('ai-helper-input');
  const msgList = document.getElementById('ai-helper-messages');
  const history = [];
  let activePromptCat = 'all';
  let aiBusy = false;

  // Update drawer subtitle cleanly across all 5 templates
  const headSub = drawer?.querySelector('.ai-drawer-head div > div');
  if (headSub) headSub.textContent = 'Event-driven ready prompts & workspace guidance';

  const chipsContainer = drawer?.querySelector('.ai-quick-chips');
  if (chipsContainer) {
    chipsContainer.classList.add('ai-ready-panel');
    chipsContainer.innerHTML = `
      <div class="ai-ready-head">
        <span>Ready Prompts (Click to Run)</span>
        <span id="ai-prompt-count" class="ai-ready-count"></span>
      </div>
      <div id="ai-cat-tabs" class="ai-cat-tabs" role="tablist" aria-label="Prompt categories">
        ${PROMPT_CATEGORIES.map(
          (c) => `<button type="button" class="ai-cat-tab ${c.id === 'all' ? 'active' : ''}" data-ai-cat="${c.id}">${c.label}</button>`,
        ).join('')}
      </div>
      <div id="ai-ready-prompts-list" class="ai-ready-prompts"></div>
    `;

    const catTabsEl = document.getElementById('ai-cat-tabs');
    const promptListEl = document.getElementById('ai-ready-prompts-list');
    const countEl = document.getElementById('ai-prompt-count');

    function renderReadyPrompts() {
      if (!promptListEl) return;
      const list = activePromptCat === 'all' ? READY_PROMPTS : READY_PROMPTS.filter((p) => p.cat === activePromptCat);
      if (countEl) countEl.textContent = `${list.length} ready`;
      promptListEl.innerHTML = '';
      list.forEach((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ai-ready-btn';
        btn.setAttribute('data-prompt-id', item.id);
        btn.textContent = item.label;
        btn.addEventListener('click', () => {
          window.dispatchEvent(
            new CustomEvent('ledgergrid:ai:prompt', {
              detail: {
                promptId: item.id,
                message: item.prompt,
                label: item.label,
                source: 'ready_prompt',
              },
            }),
          );
        });
        promptListEl.appendChild(btn);
      });
    }

    catTabsEl?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ai-cat]');
      if (!btn) return;
      activePromptCat = btn.getAttribute('data-ai-cat') || 'all';
      catTabsEl.querySelectorAll('.ai-cat-tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderReadyPrompts();
    });

    renderReadyPrompts();
  }

  function setDrawerOpen(open) {
    if (!drawer) return;
    drawer.hidden = !open;
    drawer.classList.toggle('is-open', open);
    if (trigger) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      window.dispatchEvent(new CustomEvent('ledgergrid:ai:opened', { detail: { path: window.location.pathname } }));
    }
  }

  trigger?.addEventListener('click', () => {
    setDrawerOpen(Boolean(drawer?.hidden));
  });
  closeBtn?.addEventListener('click', () => setDrawerOpen(false));

  function appendActionButtons(container, actions) {
    if (!Array.isArray(actions) || !actions.length) return;
    const row = document.createElement('div');
    row.className = 'ai-msg-actions';
    actions.forEach((act) => {
      if (!act || !act.label) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-action-chip';
      btn.textContent = act.label;
      btn.addEventListener('click', () => {
        window.dispatchEvent(new CustomEvent('ledgergrid:ai:action', { detail: act }));
      });
      row.appendChild(btn);
    });
    container.appendChild(row);
  }

  // Event handler: execute suggested action chips inside bot replies
  window.addEventListener('ledgergrid:ai:action', (ev) => {
    const act = ev.detail || {};
    if (act.type === 'navigate' && typeof act.href === 'string' && act.href.startsWith('/')) {
      window.location.href = act.href;
    } else if (act.type === 'run_prompt' && act.promptId) {
      const found = READY_PROMPTS.find((p) => p.id === act.promptId);
      if (found) {
        window.dispatchEvent(
          new CustomEvent('ledgergrid:ai:prompt', {
            detail: { promptId: found.id, message: found.prompt, label: found.label, source: 'followup_action' },
          }),
        );
      }
    } else if (act.type === 'print_history_pdf') {
      const printBtn = document.getElementById('btn-print-history-pdf') || document.getElementById('btn-export-pdf');
      if (printBtn) {
        printBtn.click();
      } else {
        window.location.href = '/';
      }
    }
  });

  // Event handler: render response and broadcast graph config updates
  window.addEventListener('ledgergrid:ai:response', (ev) => {
    const { botBubble, data, error } = ev.detail || {};
    if (!botBubble) return;
    botBubble.classList.remove('is-typing');
    if (error) {
      botBubble.textContent = error;
      return;
    }
    const replyText = data?.reply || 'Done.';
    botBubble.textContent = '';
    const textDiv = document.createElement('div');
    textDiv.textContent = replyText;
    botBubble.appendChild(textDiv);

    if (Array.isArray(data?.actionsExecuted) && data.actionsExecuted.length) {
      const meta = document.createElement('div');
      meta.className = 'ai-msg-meta';
      meta.textContent = data.actionsExecuted.join(' · ');
      botBubble.appendChild(meta);
    }

    appendActionButtons(botBubble, data?.suggestedActions);
    history.push({ role: 'model', text: replyText });

    if (data?.graphConfig && typeof window.__APPLY_GRAPH_CONFIG__ === 'function') {
      window.__APPLY_GRAPH_CONFIG__(data.graphConfig);
    }
    if (msgList) msgList.scrollTop = msgList.scrollHeight;
  });

  // Event handler: handle prompt click or submit
  window.addEventListener('ledgergrid:ai:prompt', async (ev) => {
    const detail = ev.detail || {};
    const text = String(detail.message || '').trim();
    const promptId = String(detail.promptId || '').trim();
    if (!text || !msgList || aiBusy) return;

    aiBusy = true;
    const sendBtnEl = form?.querySelector('button[type="submit"]');
    const readyBtns = drawer?.querySelectorAll('.ai-ready-btn') || [];
    if (sendBtnEl) sendBtnEl.disabled = true;
    readyBtns.forEach((b) => { b.disabled = true; });

    const uDiv = document.createElement('div');
    uDiv.className = 'ai-msg user';
    uDiv.textContent = detail.label && detail.source === 'ready_prompt' ? detail.label : text;
    msgList.appendChild(uDiv);
    history.push({ role: 'user', text });

    const bDiv = document.createElement('div');
    bDiv.className = 'ai-msg bot is-typing';
    bDiv.textContent = 'Processing event…';
    msgList.appendChild(bDiv);
    msgList.scrollTop = msgList.scrollHeight;

    try {
      const ctx = window.__LEDGERGRID_CONTEXT__ ? window.__LEDGERGRID_CONTEXT__() : document.title;
      const res = await fetch('/api/ai-helper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, promptId, history: history.slice(-12), appContext: ctx }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'AI service error');
      window.dispatchEvent(new CustomEvent('ledgergrid:ai:response', { detail: { botBubble: bDiv, data } }));
    } catch (err) {
      window.dispatchEvent(
        new CustomEvent('ledgergrid:ai:response', {
          detail: { botBubble: bDiv, error: err?.message || 'Unable to contact AI helper right now.' },
        }),
      );
    } finally {
      aiBusy = false;
      if (sendBtnEl) sendBtnEl.disabled = false;
      readyBtns.forEach((b) => { b.disabled = false; });
      if (msgList) msgList.scrollTop = msgList.scrollHeight;
    }
  });

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!input || aiBusy) return;
    const val = input.value;
    input.value = '';
    window.dispatchEvent(
      new CustomEvent('ledgergrid:ai:prompt', {
        detail: { promptId: '', message: val, source: 'typed_input' },
      }),
    );
  });

  // ===== Main-System Cinematic Atmosphere, Staggered Reveals & Page Transitions =====
  if (layout) {
    const prefersReducedMotion = Boolean(
      window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
    const mainEl = layout.querySelector('.main');
    const topbarEl = layout.querySelector('.topbar');
    const contentEl = layout.querySelector('.content');

    document.body.classList.add('lg-main-cinema');

    // Clear leaving veil if user navigates back via browser history
    window.addEventListener('pageshow', () => {
      layout.classList.remove('lg-page-leaving');
    });

    // Topbar scroll glass state + slim reading progress hairline
    let scrollProgressBar = null;
    if (topbarEl) {
      scrollProgressBar = document.createElement('div');
      scrollProgressBar.className = 'lg-scroll-progress no-print';
      scrollProgressBar.setAttribute('aria-hidden', 'true');
      topbarEl.appendChild(scrollProgressBar);
    }

    let scrollRaf = 0;
    function syncTopbarCinema() {
      scrollRaf = 0;
      const y = window.scrollY || document.documentElement.scrollTop || 0;
      if (topbarEl) topbarEl.classList.toggle('is-scrolled', y > 8);
      if (scrollProgressBar) {
        const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        const pct = Math.min(1, Math.max(0, y / maxScroll));
        scrollProgressBar.style.transform = `scaleX(${pct.toFixed(4)})`;
      }
    }
    window.addEventListener(
      'scroll',
      () => {
        if (!scrollRaf) scrollRaf = requestAnimationFrame(syncTopbarCinema);
      },
      { passive: true },
    );
    syncTopbarCinema();

    // Inject subtle architectural atmosphere backdrop behind Workspace -> Personal Info
    let backdrop = document.getElementById('lg-cinema-backdrop');
    if (!backdrop && !prefersReducedMotion) {
      backdrop = document.createElement('div');
      backdrop.id = 'lg-cinema-backdrop';
      backdrop.className = 'lg-cinema-backdrop no-print';
      backdrop.setAttribute('aria-hidden', 'true');
      backdrop.innerHTML = `
        <canvas id="lg-cinema-canvas" class="lg-cinema-canvas"></canvas>
        <div class="lg-cinema-grid"></div>
        <div class="lg-cinema-beam lg-cinema-beam-a"></div>
        <div class="lg-cinema-beam lg-cinema-beam-b"></div>
      `;
      document.body.insertBefore(backdrop, document.body.firstChild);

      const cinemaCanvas = document.getElementById('lg-cinema-canvas');
      if (cinemaCanvas && cinemaCanvas.getContext) {
        const ctx = cinemaCanvas.getContext('2d');
        const DPR = Math.min(window.devicePixelRatio || 1, 2);
        let width = 0;
        let height = 0;
        let rafId = 0;
        let pointerX = 0.55;
        let pointerY = 0.35;
        let targetX = 0.55;
        let targetY = 0.35;

        const particles = Array.from({ length: 34 }, (_, idx) => ({
          x: ((idx * 173) % 100) / 100,
          y: ((idx * 293) % 100) / 100,
          vx: ((idx % 7) - 3) * 0.00014,
          vy: (((idx + 2) % 5) - 2) * 0.00012,
          radius: (idx % 3) + 0.9,
          alpha: 0.14 + (idx % 5) * 0.045,
        }));

        function resizeCinemaCanvas() {
          width = window.innerWidth;
          height = window.innerHeight;
          cinemaCanvas.width = Math.floor(width * DPR);
          cinemaCanvas.height = Math.floor(height * DPR);
          cinemaCanvas.style.width = `${width}px`;
          cinemaCanvas.style.height = `${height}px`;
          ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        }

        function drawCinemaFrame(now) {
          if (document.hidden) {
            rafId = 0;
            return;
          }
          const t = (now || 0) * 0.00038;
          const isDark = document.documentElement.classList.contains('dark');
          pointerX += (targetX - pointerX) * 0.045;
          pointerY += (targetY - pointerY) * 0.045;
          ctx.clearRect(0, 0, width, height);

          // Subtle architectural orbital arcs reacting gently to cursor & time
          const cx = width * (0.62 + (pointerX - 0.5) * 0.05);
          const cy = height * (0.42 + (pointerY - 0.5) * 0.05);
          const baseRadius = Math.min(width, height) * 0.38;

          for (let ring = 0; ring < 3; ring += 1) {
            const r = baseRadius + ring * 78;
            ctx.beginPath();
            ctx.arc(cx, cy, r, t * (ring % 2 === 0 ? 1 : -0.75) + ring, t * (ring % 2 === 0 ? 1 : -0.75) + ring + Math.PI * 1.15);
            ctx.strokeStyle = isDark
              ? `rgba(255, 255, 255, ${0.055 - ring * 0.012})`
              : `rgba(15, 23, 42, ${0.048 - ring * 0.01})`;
            ctx.lineWidth = 1;
            ctx.stroke();
          }

          // Ambient constellation particles & faint links
          for (let i = 0; i < particles.length; i += 1) {
            const p = particles[i];
            p.x += p.vx;
            p.y += p.vy;
            if (p.x < -0.04) p.x = 1.04;
            if (p.x > 1.04) p.x = -0.04;
            if (p.y < -0.04) p.y = 1.04;
            if (p.y > 1.04) p.y = -0.04;

            const px = p.x * width;
            const py = p.y * height;
            ctx.beginPath();
            ctx.arc(px, py, p.radius, 0, Math.PI * 2);
            ctx.fillStyle = isDark ? `rgba(244, 244, 245, ${p.alpha})` : `rgba(15, 23, 42, ${p.alpha * 0.62})`;
            ctx.fill();

            for (let j = i + 1; j < particles.length; j += 1) {
              const q = particles[j];
              const dx = px - q.x * width;
              const dy = py - q.y * height;
              const distSq = dx * dx + dy * dy;
              if (distSq < 21000) {
                const lineAlpha = (1 - distSq / 21000) * (isDark ? 0.065 : 0.042);
                ctx.beginPath();
                ctx.moveTo(px, py);
                ctx.lineTo(q.x * width, q.y * height);
                ctx.strokeStyle = isDark ? `rgba(255, 255, 255, ${lineAlpha})` : `rgba(15, 23, 42, ${lineAlpha})`;
                ctx.lineWidth = 0.8;
                ctx.stroke();
              }
            }
          }

          rafId = requestAnimationFrame(drawCinemaFrame);
        }

        resizeCinemaCanvas();
        window.addEventListener('resize', resizeCinemaCanvas, { passive: true });
        window.addEventListener(
          'pointermove',
          (e) => {
            if (!width || !height) return;
            targetX = e.clientX / width;
            targetY = e.clientY / height;
          },
          { passive: true },
        );
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && !rafId) {
            rafId = requestAnimationFrame(drawCinemaFrame);
          }
        });
        rafId = requestAnimationFrame(drawCinemaFrame);
      }
    }

    // Card radial spotlight sheen (--lg-mx / --lg-my) on hover without layout cost
    if (mainEl && !prefersReducedMotion) {
      let activeSpotEl = null;
      let spotRaf = 0;
      let lastPointerEv = null;

      function applyCardSpotlight() {
        spotRaf = 0;
        if (!lastPointerEv) return;
        const card = lastPointerEv.target?.closest?.('.card, .workflow-step, .profile-stat-pill');
        if (activeSpotEl && activeSpotEl !== card) {
          activeSpotEl.classList.remove('lg-spot-active');
        }
        if (!card || card.closest('.upload-overlay, .confirm-modal-overlay, .row-modal-overlay')) {
          activeSpotEl = null;
          return;
        }
        const rect = card.getBoundingClientRect();
        card.style.setProperty('--lg-mx', `${Math.round(lastPointerEv.clientX - rect.left)}px`);
        card.style.setProperty('--lg-my', `${Math.round(lastPointerEv.clientY - rect.top)}px`);
        card.classList.add('lg-spot-active');
        activeSpotEl = card;
      }

      mainEl.addEventListener(
        'pointermove',
        (e) => {
          lastPointerEv = e;
          if (!spotRaf) spotRaf = requestAnimationFrame(applyCardSpotlight);
        },
        { passive: true },
      );

      mainEl.addEventListener(
        'pointerleave',
        () => {
          if (activeSpotEl) {
            activeSpotEl.classList.remove('lg-spot-active');
            activeSpotEl = null;
          }
        },
        { passive: true },
      );
    }

    // Staggered Cinematic Scroll & Dynamic Reveal Choreography (Workspace -> Personal Info)
    if (contentEl && !prefersReducedMotion) {
      const observedSet = new WeakSet();
      let revealBatchIdx = 0;

      function revealElement(el, delayMs) {
        if (!el || el.classList.contains('lg-revealed')) return;
        el.style.setProperty('--lg-reveal-delay', `${Math.min(delayMs, 360)}ms`);
        el.classList.add('lg-reveal-ready', 'lg-revealed');
        el.classList.remove('lg-reveal-pending');
      }

      const io =
        'IntersectionObserver' in window
          ? new IntersectionObserver(
              (entries) => {
                let stagger = 0;
                entries.forEach((entry) => {
                  if (!entry.isIntersecting) return;
                  const target = entry.target;
                  if (!target.hidden) {
                    revealElement(target, stagger * 55);
                    stagger += 1;
                  }
                  io.unobserve(target);
                });
              },
              { threshold: 0.04, rootMargin: '0px 0px 40px 0px' },
            )
          : null;

      function scanCinemaTargets(root) {
        if (!root) return;
        const candidates = root.querySelectorAll(
          '.content > div:not(.upload-overlay):not(.feedback):not(.workspace-stack):not(#history-graphs-section), .content > section, .content > form, .workspace-stack > .card, .workspace-results-region > .card, .workspace-stack > .pending-review-banner, #history-graphs-section > .history-summary-banner, .kpi-grid > .card, .stat-cards-grid > .card, .charts-grid > .card, .profile-grid > .card, .manual-grid > .card, .workflow-strip > .workflow-step',
        );
        const vh = window.innerHeight || 900;
        candidates.forEach((el) => {
          if (observedSet.has(el) || el.hidden || el.closest('[hidden]')) return;
          observedSet.add(el);
          el.classList.add('lg-cinema-target');

          const rect = el.getBoundingClientRect();
          if (rect.top < vh * 0.98 || !io) {
            revealElement(el, revealBatchIdx * 55);
            revealBatchIdx = (revealBatchIdx + 1) % 6;
          } else {
            el.classList.add('lg-reveal-pending');
            io.observe(el);
          }
        });
      }

      scanCinemaTargets(document);

      // Re-scan when pages reveal async panels (#workspace-populated, #batch-diff-panel, #saved-custom-charts-grid, etc.)
      let moTimer = 0;
      const mo = new MutationObserver(() => {
        if (moTimer) return;
        moTimer = requestAnimationFrame(() => {
          moTimer = 0;
          revealBatchIdx = 0;
          scanCinemaTargets(document);
          syncTopbarCinema();
        });
      });
      mo.observe(contentEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden'],
      });
    }

    // Smooth cinematic cross-page navigation (runs on window bubble so reports.js conversion lock still wins)
    window.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = e.target?.closest?.('a[href]');
      if (!anchor) return;
      if (anchor.hasAttribute('download') || anchor.target === '_blank') return;
      const href = anchor.getAttribute('href') || '';
      if (!href.startsWith('/') || href.startsWith('//') || href === window.location.pathname) return;
      if (prefersReducedMotion) return;

      e.preventDefault();
      layout.classList.add('lg-page-leaving');
      setTimeout(() => {
        window.location.href = href;
      }, 170);
    });
  }
})();

