// Shared navigation guard, dark mode, printing loading overlay, 54-FAQ topic browser & conversational Gemini AI drawer for Flask UI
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

  // Surface any unacknowledged failed-login Gmail security alerts to the rightful owner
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
      msgSpan.textContent = `⚠ Account Security Notice: ${alerts[0].message}`;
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
      } catch (e) { /* ignore */ }
      document.documentElement.style.visibility = 'hidden';
      window.location.replace('/login');
    });
    footer.appendChild(out);
  }

  const FAQ_TOPICS = [
    { id: 'all', label: 'All System Topics (54 FAQs)' },
    { id: 'upload', label: '1. Excel Upload & Conversion Lock (9)' },
    { id: 'grid', label: '2. 500-Row Grid, A–AN Dropdown & Multi-Sort (9)' },
    { id: 'pivots', label: '3. Reconciled Pivot Tables & Custom Pivots (9)' },
    { id: 'graphs', label: '4. Graph Studio, Custom Charts & Colors (9)' },
    { id: 'exports', label: '5. PDF/Excel Printing, History & Batch Diff (9)' },
    { id: 'ai_seo', label: '6. Gemini AI, SEO Reports & Personal Vault (9)' },
  ];

  const SYSTEM_FAQS = [
    { t: 'upload', q: 'Why does Workspace open clean with zero rows when I first open the system?' },
    { t: 'upload', q: 'Which spreadsheet formats and maximum sizes are supported for upload?' },
    { t: 'upload', q: 'How does LedgerGrid choose which sheet to import in multi-tab workbooks?' },
    { t: 'upload', q: 'What is the Conversion Review Lock and why are History/Manual locked after upload?' },
    { t: 'upload', q: 'How do I accept the converted workbook and save it into History?' },
    { t: 'upload', q: 'What happens when I click Not Satisfied and discard an unconfirmed upload?' },
    { t: 'upload', q: 'Can LedgerGrid convert 13,000 to 126,000+ rows without crashing?' },
    { t: 'upload', q: 'How are Excel serial dates and 00000000 Due Dates normalized?' },
    { t: 'upload', q: 'What happens if I refresh the browser during an unconfirmed review?' },
    { t: 'grid', q: 'How do I switch Excel column sections using the Data Type dropdown?' },
    { t: 'grid', q: 'How do I page through 500 rows or jump straight to row 6500?' },
    { t: 'grid', q: 'How do I filter values using the Category Column dropdown?' },
    { t: 'grid', q: 'How does global search work across Notification, Description, and Equipment?' },
    { t: 'grid', q: 'How do Primary and Secondary Multi-Sort rules rank blank vs populated values?' },
    { t: 'grid', q: 'How can I inspect every single column of a specific record in one modal?' },
    { t: 'grid', q: 'How do the 4 KPI summary cards interact with grid filters?' },
    { t: 'grid', q: 'How do I clear all active column filters and sorting rules in one click?' },
    { t: 'grid', q: 'Does active column filtering update both the 500-row table and the graphs?' },
    { t: 'pivots', q: 'Which 4 reconciled operational pivot tables are pre-computed automatically?' },
    { t: 'pivots', q: 'How do the 5 pivot tables reconcile 100% with Active Report Rows?' },
    { t: 'pivots', q: 'How do I build my own Custom Pivot with any two Excel columns?' },
    { t: 'pivots', q: 'What metrics are supported inside the Custom Pivot Builder?' },
    { t: 'pivots', q: 'How does LedgerGrid handle pivot tables with more than 40 unique groups?' },
    { t: 'pivots', q: 'How are Row Total, % of Total, and Overdue % calculated?' },
    { t: 'pivots', q: 'Why do column headers use Other Columns when a field has over 8 values?' },
    { t: 'pivots', q: 'Are pivot summaries included inside exported PDF and Excel reports?' },
    { t: 'pivots', q: 'How is Closed vs Open status determined from Status 2 and Completion Date?' },
    { t: 'graphs', q: 'How do I change chart fonts, font size, data labels, and gridlines?' },
    { t: 'graphs', q: 'How do I customize chart colors or apply corporate palettes?' },
    { t: 'graphs', q: 'How do I teach AI company color memory like ABC is red and XYZ is black?' },
    { t: 'graphs', q: 'Where can I control legend placement (top, bottom, left, right) on charts?' },
    { t: 'graphs', q: 'How do I build a brand-new Custom Report Chart from any column and metric?' },
    { t: 'graphs', q: 'Can custom built charts apply remembered company brand colors automatically?' },
    { t: 'graphs', q: 'How do I switch time windows (Last Week, Last Month, 3M, 6M, Full Year) and year filters?' },
    { t: 'graphs', q: 'How do Save Style Defaults and Save Graph Report differ?' },
    { t: 'graphs', q: 'How do I download an individual chart or custom chart as PNG?' },
    { t: 'exports', q: 'How do I print a Filtered PDF vs Full Report PDF including all live charts?' },
    { t: 'exports', q: 'How do I print only my customized graphs and custom built charts to PDF?' },
    { t: 'exports', q: 'Why does the Printing loading modal appear while generating PDF or Excel files?' },
    { t: 'exports', q: 'How does LedgerGrid prevent the 32,767-character Excel cell export crash?' },
    { t: 'exports', q: 'Does the Excel export include summary pivots, trend series, and raw data sheets?' },
    { t: 'exports', q: 'How does History deduplicate identical confirmed workbooks?' },
    { t: 'exports', q: 'How do the Today, Past 7 Days, and Past 30 Days KPI cards filter History?' },
    { t: 'exports', q: 'How does Batch-to-Batch Diff Comparison detect SLA shifts and Notification ID changes?' },
    { t: 'exports', q: 'How do I reload a Saved Customized Graph Report from History into Workspace?' },
    { t: 'ai_seo', q: 'How does the Gemini AI System Helper converse about live workspace data?' },
    { t: 'ai_seo', q: 'Can the AI chatbot modify graph fonts, titles, and company colors through chat?' },
    { t: 'ai_seo', q: 'How do I use the Topic and 54-FAQ dropdowns in the AI drawer?' },
    { t: 'ai_seo', q: 'How can Gemini help write SEO titles, meta descriptions, and executive report summaries?' },
    { t: 'ai_seo', q: 'What SEO metadata tags are configured in the HTML head for search visibility?' },
    { t: 'ai_seo', q: 'How are long AI conversations managed so company color rules stay reliable?' },
    { t: 'ai_seo', q: 'How do I update my Personal Information photo, role, and department?' },
    { t: 'ai_seo', q: 'How do I store and download SOPs or Excel templates in the Personal Files Vault?' },
    { t: 'ai_seo', q: 'Does Dark Mode work consistently across tables, charts, modals, and the AI drawer?' },
  ];

  const trigger = document.getElementById('ai-helper-trigger');
  const drawer = document.getElementById('ai-helper-drawer');
  const closeBtn = document.getElementById('ai-helper-close');
  const form = document.getElementById('ai-helper-form');
  const input = document.getElementById('ai-helper-input');
  const msgList = document.getElementById('ai-helper-messages');
  const history = [];

  const chipsContainer = drawer?.querySelector('.ai-quick-chips');
  if (chipsContainer) {
    chipsContainer.style.display = 'flex';
    chipsContainer.style.flexDirection = 'column';
    chipsContainer.style.gap = '6px';
    chipsContainer.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.72rem; font-weight:600;">
        <span>System FAQ Topics (${SYSTEM_FAQS.length} Questions)</span>
        <span id="ai-faq-count" class="muted-meta" style="font-size:0.68rem;">${SYSTEM_FAQS.length} FAQs</span>
      </div>
      <select id="ai-faq-topic-select" class="form-input" style="height:30px; font-size:0.72rem; width:100%;">
        ${FAQ_TOPICS.map((tp) => `<option value="${tp.id}">${tp.label}</option>`).join('')}
      </select>
      <div style="display:flex; gap:6px; align-items:center;">
        <select id="ai-faq-question-select" class="form-input" style="height:30px; font-size:0.72rem; flex:1; min-width:0;"></select>
        <button type="button" id="ai-faq-ask-btn" class="btn-primary btn-sm-primary" style="height:30px; white-space:nowrap;">Ask FAQ</button>
      </div>
    `;

    const topicSel = document.getElementById('ai-faq-topic-select');
    const qSel = document.getElementById('ai-faq-question-select');
    const countLbl = document.getElementById('ai-faq-count');
    const askBtn = document.getElementById('ai-faq-ask-btn');

    function populateFaqs() {
      if (!topicSel || !qSel) return;
      const tid = topicSel.value;
      const list = tid === 'all' ? SYSTEM_FAQS : SYSTEM_FAQS.filter((f) => f.t === tid);
      if (countLbl) countLbl.textContent = `${list.length} of ${SYSTEM_FAQS.length} FAQs`;
      qSel.innerHTML = list
        .map((f, idx) => `<option value="${f.q.replace(/"/g, '&quot;')}">#${idx + 1}: ${f.q}</option>`)
        .join('');
    }
    populateFaqs();
    topicSel?.addEventListener('change', populateFaqs);
    askBtn?.addEventListener('click', () => {
      if (qSel?.value) sendAiPrompt(qSel.value);
    });
  }

  trigger?.addEventListener('click', () => {
    if (drawer) drawer.hidden = !drawer.hidden;
  });
  closeBtn?.addEventListener('click', () => {
    if (drawer) drawer.hidden = true;
  });

  let aiBusy = false;
  async function sendAiPrompt(promptText) {
    const text = (promptText || '').trim();
    if (!text || !msgList || aiBusy) return;
    aiBusy = true;

    const askBtnEl = document.getElementById('ai-faq-ask-btn');
    const sendBtnEl = form?.querySelector('button[type="submit"]');
    if (askBtnEl) askBtnEl.disabled = true;
    if (sendBtnEl) sendBtnEl.disabled = true;

    const uDiv = document.createElement('div');
    uDiv.className = 'ai-msg user';
    uDiv.textContent = text;
    msgList.appendChild(uDiv);
    history.push({ role: 'user', text });

    const bDiv = document.createElement('div');
    bDiv.className = 'ai-msg bot';
    bDiv.textContent = 'Thinking...';
    msgList.appendChild(bDiv);
    msgList.scrollTop = msgList.scrollHeight;

    try {
      const ctx = window.__LEDGERGRID_CONTEXT__ ? window.__LEDGERGRID_CONTEXT__() : document.title;
      const res = await fetch('/api/ai-helper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, history: history.slice(-12), appContext: ctx }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'AI service error');
      bDiv.textContent = data.reply || 'Done.';
      history.push({ role: 'model', text: bDiv.textContent });
      if (data.graphConfig && typeof window.__APPLY_GRAPH_CONFIG__ === 'function') {
        window.__APPLY_GRAPH_CONFIG__(data.graphConfig);
      }
    } catch (err) {
      bDiv.textContent = err?.message || 'Unable to contact AI helper right now.';
    } finally {
      aiBusy = false;
      if (askBtnEl) askBtnEl.disabled = false;
      if (sendBtnEl) sendBtnEl.disabled = false;
    }
    msgList.scrollTop = msgList.scrollHeight;
  }

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!input || aiBusy) return;
    const val = input.value;
    input.value = '';
    sendAiPrompt(val);
  });
})();
