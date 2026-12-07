// Personal Information, Enhanced Picture/PDF/Word Document Vault, and Mini Spotify-Style YouTube Music Player
(function () {
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const safeImg = (u) =>
    typeof u === 'string' && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(u) ? u : '';
  const safeDataUrl = (u) =>
    typeof u === 'string' && /^data:[a-z0-9.+_-]+\/[a-z0-9.+_-]+;base64,[A-Za-z0-9+/=]+$/i.test(u) ? u : '#';
  const safeRemoteThumb = (u) =>
    typeof u === 'string' && /^https:\/\/([a-z0-9-]+\.)?ytimg\.com\//i.test(u) ? u : '';

  const form = document.getElementById('profile-form');
  const photoInput = document.getElementById('profile-photo-input');
  const photoPreview = document.getElementById('profile-avatar-preview');
  const avatarTrigger = document.getElementById('profile-avatar-trigger');
  const removePhotoBtn = document.getElementById('profile-photo-remove');
  const vaultInput = document.getElementById('vault-files-input');
  const vaultDropzone = document.getElementById('vault-dropzone');
  const vaultList = document.getElementById('vault-list');
  const vaultSearch = document.getElementById('vault-search');
  const vaultStatus = document.getElementById('vault-status-msg');

  const previewModal = document.getElementById('vault-preview-modal');
  const previewBody = document.getElementById('vault-preview-body');
  const previewTitle = document.getElementById('vault-preview-title');
  const previewMeta = document.getElementById('vault-preview-meta');
  const previewDownload = document.getElementById('vault-preview-download');
  let activePreviewBlobUrl = null;

  let currentPhoto = '';
  let vaultFiles = [];
  let activeVaultFilter = 'all';

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function classifyFile(file) {
    const name = String(file.name || '').toLowerCase();
    const mime = String(file.mimeType || '').toLowerCase();
    if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) return 'image';
    if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
    if (mime.includes('word') || /\.(docx?|rtf)$/i.test(name)) return 'word';
    return 'other';
  }

  function updateHeroStats() {
    const fields = [
      document.getElementById('prof-fullname')?.value.trim(),
      document.getElementById('prof-role')?.value.trim(),
      document.getElementById('prof-department')?.value.trim(),
      document.getElementById('prof-employee-id')?.value.trim(),
      document.getElementById('prof-email')?.value.trim(),
      document.getElementById('prof-phone')?.value.trim(),
      currentPhoto ? 'photo' : '',
    ];
    const filled = fields.filter(Boolean).length;
    const pct = Math.round((filled / fields.length) * 100);
    const pctEl = document.getElementById('prof-completion-pct');
    if (pctEl) pctEl.textContent = `${pct}%`;

    const picCount = vaultFiles.filter((f) => classifyFile(f) === 'image').length;
    const docCount = vaultFiles.filter((f) => {
      const kind = classifyFile(f);
      return kind === 'pdf' || kind === 'word';
    }).length;
    const picEl = document.getElementById('vault-pic-count');
    const docEl = document.getElementById('vault-doc-count');
    if (picEl) picEl.textContent = String(picCount);
    if (docEl) docEl.textContent = String(docCount);
  }

  function syncAvatarDisplay() {
    const name = (document.getElementById('prof-fullname')?.value || '').trim();
    const role = (document.getElementById('prof-role')?.value || '').trim();
    const initials = (name || 'U')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0].toUpperCase())
      .join('');

    const dispName = document.getElementById('profile-display-name');
    const dispSub = document.getElementById('profile-display-sub');
    if (dispName) dispName.textContent = name || 'Add Your Name';
    if (dispSub) dispSub.textContent = role || 'Role / Job Title';

    if (photoPreview) {
      const safe = safeImg(currentPhoto);
      if (safe) {
        photoPreview.innerHTML = `<img src="${esc(safe)}" alt="Profile avatar" />`;
        if (removePhotoBtn) removePhotoBtn.hidden = false;
      } else {
        photoPreview.textContent = initials || 'U';
        if (removePhotoBtn) removePhotoBtn.hidden = true;
      }
    }

    const sbCircle = document.getElementById('sidebar-avatar-circle');
    const sbName = document.getElementById('sidebar-avatar-name');
    const sbRole = document.getElementById('sidebar-avatar-role');
    if (sbName) sbName.textContent = name || 'Your Profile';
    if (sbRole) sbRole.textContent = role || 'Personal Info & Vault';
    if (sbCircle) {
      const safe = safeImg(currentPhoto);
      if (safe) sbCircle.innerHTML = `<img src="${esc(safe)}" alt="Avatar" />`;
      else sbCircle.textContent = initials || 'U';
    }
    updateHeroStats();
  }

  async function loadProfile() {
    const res = await fetch('/api/profile');
    if (!res.ok) return;
    const p = await res.json();
    document.getElementById('prof-fullname').value = p.fullName || '';
    document.getElementById('prof-role').value = p.role || '';
    document.getElementById('prof-department').value = p.department || '';
    document.getElementById('prof-employee-id').value = p.employeeId || '';
    document.getElementById('prof-email').value = p.email || '';
    document.getElementById('prof-phone').value = p.phone || '';
    document.getElementById('prof-notes').value = p.notes || '';
    currentPhoto = p.photoDataUrl || '';
    const upd = document.getElementById('profile-updated-label');
    if (upd && p.updatedAt) upd.textContent = `Last saved: ${new Date(p.updatedAt).toLocaleString()}`;
    syncAvatarDisplay();
  }

  ['prof-fullname', 'prof-role', 'prof-department', 'prof-employee-id', 'prof-email', 'prof-phone'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', syncAvatarDisplay);
  });

  function renderVaultFiles() {
    if (!vaultList) return;
    const query = (vaultSearch?.value || '').trim().toLowerCase();
    const filtered = vaultFiles.filter((f) => {
      const kind = classifyFile(f);
      if (activeVaultFilter !== 'all' && kind !== activeVaultFilter) return false;
      if (query && !String(f.name || '').toLowerCase().includes(query)) return false;
      return true;
    });

    const countEl = document.getElementById('vault-count');
    if (countEl) {
      countEl.textContent = `${vaultFiles.length} stored item${vaultFiles.length === 1 ? '' : 's'}${
        filtered.length !== vaultFiles.length ? ` · showing ${filtered.length}` : ''
      }`;
    }

    if (!filtered.length) {
      vaultList.innerHTML = `<div class="vault-empty-msg">No matching files in this category yet. Upload pictures, PDFs, or Word documents above.</div>`;
      updateHeroStats();
      return;
    }

    vaultList.innerHTML = filtered
      .map((f) => {
        const kind = classifyFile(f);
        const badgeLabel = kind === 'image' ? 'PICTURE' : kind === 'pdf' ? 'PDF' : kind === 'word' ? 'WORD' : 'FILE';
        const badgeClass = `vault-badge-${kind}`;
        const thumbSrc = kind === 'image' ? safeImg(f.dataUrl) : '';
        const thumbHtml = thumbSrc
          ? `<img src="${esc(thumbSrc)}" alt="${esc(f.name)}" class="vault-thumb-img" />`
          : `<div class="vault-type-badge ${badgeClass}">${badgeLabel}</div>`;
        const canPreview = kind === 'image' || kind === 'pdf';
        const dateStr = f.uploadedAt ? new Date(f.uploadedAt).toLocaleDateString() : '';

        return `
          <div class="vault-file-card" data-file-id="${esc(f.id)}">
            <div class="vault-file-thumb">${thumbHtml}</div>
            <div class="vault-file-meta">
              <div class="vault-file-name" title="${esc(f.name)}">${esc(f.name)}</div>
              <div class="vault-file-sub tabular">${badgeLabel} · ${esc(formatBytes(f.size))}${dateStr ? ` · ${esc(dateStr)}` : ''}</div>
            </div>
            <div class="vault-file-actions">
              ${canPreview ? `<button type="button" class="btn-sm btn-lift" data-action="preview" data-id="${esc(f.id)}">Preview</button>` : ''}
              <a href="${esc(safeDataUrl(f.dataUrl))}" download="${esc(f.name)}" class="btn-sm btn-lift">Download</a>
              <button type="button" class="btn-sm vault-del-btn" data-action="delete" data-id="${esc(f.id)}" title="Delete file">✕</button>
            </div>
          </div>
        `;
      })
      .join('');
    updateHeroStats();
  }

  async function loadFiles() {
    const res = await fetch('/api/personal-files');
    if (!res.ok) return;
    vaultFiles = await res.json();
    renderVaultFiles();
  }

  async function uploadVaultFiles(fileList) {
    if (!fileList?.length) return;
    if (vaultStatus) {
      vaultStatus.hidden = false;
      vaultStatus.textContent = `Uploading ${fileList.length} file(s)...`;
    }
    const fd = new FormData();
    Array.from(fileList).forEach((f) => fd.append('files', f));
    try {
      const res = await fetch('/api/personal-files', { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      if (vaultStatus) {
        vaultStatus.textContent = `Uploaded ${fileList.length} file(s) to vault ✓`;
        setTimeout(() => {
          vaultStatus.hidden = true;
        }, 3000);
      }
      await loadFiles();
    } catch (err) {
      if (vaultStatus) {
        vaultStatus.hidden = false;
        vaultStatus.textContent = err.message || 'Upload failed';
      }
    }
  }

  function closePreviewModal() {
    if (previewModal) previewModal.hidden = true;
    if (previewBody) previewBody.innerHTML = '';
    if (activePreviewBlobUrl) {
      URL.revokeObjectURL(activePreviewBlobUrl);
      activePreviewBlobUrl = null;
    }
  }

  function openPreviewModal(file) {
    if (!previewModal || !previewBody) return;
    const kind = classifyFile(file);
    if (previewTitle) previewTitle.textContent = file.name || 'File Preview';
    if (previewMeta) previewMeta.textContent = `${formatBytes(file.size)} · ${file.mimeType || ''}`;
    if (previewDownload) {
      previewDownload.href = safeDataUrl(file.dataUrl);
      previewDownload.setAttribute('download', file.name || 'file');
    }
    if (activePreviewBlobUrl) {
      URL.revokeObjectURL(activePreviewBlobUrl);
      activePreviewBlobUrl = null;
    }

    if (kind === 'image') {
      const src = safeImg(file.dataUrl);
      previewBody.innerHTML = src
        ? `<img src="${esc(src)}" alt="${esc(file.name)}" class="vault-modal-img" />`
        : '<p class="muted-meta">Unsupported image preview.</p>';
    } else if (kind === 'pdf') {
      try {
        const b64 = String(file.dataUrl || '').split(',')[1] || '';
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: 'application/pdf' });
        activePreviewBlobUrl = URL.createObjectURL(blob);
        previewBody.innerHTML = `<iframe src="${esc(activePreviewBlobUrl)}" class="vault-modal-pdf" title="PDF preview"></iframe>`;
      } catch (e) {
        previewBody.innerHTML = '<p class="muted-meta">Unable to preview PDF inline; click Download above.</p>';
      }
    }
    previewModal.hidden = false;
  }

  document.getElementById('vault-preview-close')?.addEventListener('click', closePreviewModal);
  previewModal?.addEventListener('click', (e) => {
    if (e.target === previewModal) closePreviewModal();
  });

  document.getElementById('vault-filter-bar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.vault-filter-btn');
    if (!btn) return;
    activeVaultFilter = btn.getAttribute('data-vault-filter') || 'all';
    document.querySelectorAll('.vault-filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderVaultFiles();
  });

  vaultSearch?.addEventListener('input', renderVaultFiles);

  vaultList?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.getAttribute('data-id');
    const action = btn.getAttribute('data-action');
    const file = vaultFiles.find((f) => String(f.id) === String(id));
    if (!file) return;
    if (action === 'preview') {
      openPreviewModal(file);
    } else if (action === 'delete') {
      await fetch(`/api/personal-files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
      await loadFiles();
    }
  });

  document.getElementById('profile-photo-btn')?.addEventListener('click', () => photoInput?.click());
  avatarTrigger?.addEventListener('click', () => photoInput?.click());
  removePhotoBtn?.addEventListener('click', () => {
    currentPhoto = '';
    if (photoInput) photoInput.value = '';
    syncAvatarDisplay();
  });
  photoInput?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      currentPhoto = String(reader.result || '');
      syncAvatarDisplay();
    };
    reader.readAsDataURL(file);
  });

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: document.getElementById('prof-fullname').value,
        role: document.getElementById('prof-role').value,
        department: document.getElementById('prof-department').value,
        employeeId: document.getElementById('prof-employee-id').value,
        email: document.getElementById('prof-email').value,
        phone: document.getElementById('prof-phone').value,
        notes: document.getElementById('prof-notes').value,
        photoDataUrl: currentPhoto,
      }),
    });
    const saved = await res.json().catch(() => ({}));
    const notice = document.getElementById('profile-saved-notice');
    if (notice) {
      notice.hidden = false;
      setTimeout(() => {
        notice.hidden = true;
      }, 3200);
    }
    const upd = document.getElementById('profile-updated-label');
    if (upd && saved.updatedAt) upd.textContent = `Saved: ${new Date(saved.updatedAt).toLocaleString()}`;
    syncAvatarDisplay();
  });

  // Change Password inside Personal Information
  const cpwToggleBtn = document.getElementById('toggle-change-pw-btn');
  const cpwCloseBtn = document.getElementById('close-change-pw-btn');
  const cpwPanel = document.getElementById('change-pw-panel');
  const cpwSubmitBtn = document.getElementById('submit-change-pw-btn');
  const cpwCurrentEl = document.getElementById('cpw-current');
  const cpwNewEl = document.getElementById('cpw-new');
  const cpwConfirmEl = document.getElementById('cpw-confirm');
  const cpwErrEl = document.getElementById('change-pw-error');
  const cpwSuccessEl = document.getElementById('change-pw-success');

  function clearCpwErrors() {
    ['current', 'new', 'confirm'].forEach((k) => {
      document.getElementById(`field-cpw-${k}`)?.classList.remove('has-error');
      const err = document.getElementById(`err-cpw-${k}`);
      if (err) {
        err.hidden = true;
        err.textContent = '';
      }
    });
    if (cpwErrEl) cpwErrEl.hidden = true;
    if (cpwSuccessEl) cpwSuccessEl.hidden = true;
  }

  function setCpwError(key, msg) {
    document.getElementById(`field-cpw-${key}`)?.classList.add('has-error');
    const err = document.getElementById(`err-cpw-${key}`);
    if (err && msg) {
      err.textContent = msg;
      err.hidden = false;
    }
  }

  cpwToggleBtn?.addEventListener('click', () => {
    if (!cpwPanel) return;
    cpwPanel.hidden = !cpwPanel.hidden;
    clearCpwErrors();
    if (!cpwPanel.hidden) cpwCurrentEl?.focus();
  });
  cpwCloseBtn?.addEventListener('click', () => {
    if (cpwPanel) cpwPanel.hidden = true;
    clearCpwErrors();
  });

  cpwSubmitBtn?.addEventListener('click', async () => {
    clearCpwErrors();
    const cur = cpwCurrentEl?.value || '';
    const nxt = cpwNewEl?.value || '';
    const cfm = cpwConfirmEl?.value || '';

    let bad = false;
    if (!cur) {
      setCpwError('current', 'Enter your current password.');
      bad = true;
    }
    if (nxt.length < 8 || !/[A-Z]/.test(nxt) || !/[a-z]/.test(nxt) || !/[^A-Za-z0-9\s]/.test(nxt)) {
      setCpwError('new', 'Use 8+ chars with uppercase, lowercase, and a special character.');
      bad = true;
    }
    if (nxt !== cfm) {
      setCpwError('confirm', 'New passwords do not match.');
      bad = true;
    }
    if (bad) {
      if (cpwErrEl) {
        cpwErrEl.textContent = 'Please fix the highlighted password field(s).';
        cpwErrEl.hidden = false;
      }
      return;
    }

    cpwSubmitBtn.disabled = true;
    cpwSubmitBtn.textContent = 'Updating...';
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: cur, newPassword: nxt }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (cpwCurrentEl) cpwCurrentEl.value = '';
        if (cpwNewEl) cpwNewEl.value = '';
        if (cpwConfirmEl) cpwConfirmEl.value = '';
        if (cpwSuccessEl) {
          cpwSuccessEl.textContent = data.message || 'Password updated successfully!';
          cpwSuccessEl.hidden = false;
        }
      } else {
        const fields = Array.isArray(data.fields) ? data.fields : [];
        const map = data.fieldErrors || {};
        fields.forEach((f) => {
          if (f === 'currentPassword') setCpwError('current', map[f]);
          if (f === 'newPassword') setCpwError('new', map[f]);
        });
        if (cpwErrEl) {
          cpwErrEl.textContent = data.error || 'Could not change password.';
          cpwErrEl.hidden = false;
        }
      }
    } catch {
      if (cpwErrEl) {
        cpwErrEl.textContent = 'Could not reach server.';
        cpwErrEl.hidden = false;
      }
    }
    cpwSubmitBtn.disabled = false;
    cpwSubmitBtn.textContent = 'Update Password';
  });

  document.getElementById('vault-add-btn')?.addEventListener('click', () => vaultInput?.click());
  vaultDropzone?.addEventListener('click', () => vaultInput?.click());
  vaultDropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    vaultDropzone.classList.add('is-dragover');
  });
  vaultDropzone?.addEventListener('dragleave', () => {
    vaultDropzone.classList.remove('is-dragover');
  });
  vaultDropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    vaultDropzone.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.length) uploadVaultFiles(e.dataTransfer.files);
  });
  vaultInput?.addEventListener('change', (e) => {
    if (e.target.files?.length) uploadVaultFiles(e.target.files);
    e.target.value = '';
  });

  // =========================================================================
  // Mini Spotify-Style Focus Player with Calm Game Playlists + YouTube Search
  // =========================================================================
  const CALM_GAME_PLAYLISTS = {
    undertale: [
      { videoId: '0AQMAth2gio', title: 'Once Upon a Time', channel: 'Toby Fox · Undertale OST', duration: '1:28', thumbnailUrl: 'https://i.ytimg.com/vi/0AQMAth2gio/hqdefault.jpg', game: 'undertale' },
      { videoId: 'oHZDWwW6iXs', title: 'Ruins', channel: 'Toby Fox · Undertale OST', duration: '1:32', thumbnailUrl: 'https://i.ytimg.com/vi/oHZDWwW6iXs/hqdefault.jpg', game: 'undertale' },
      { videoId: 'qH5hM1ILuFQ', title: 'Fallen Down', channel: 'Toby Fox · Undertale OST', duration: '0:57', thumbnailUrl: 'https://i.ytimg.com/vi/qH5hM1ILuFQ/hqdefault.jpg', game: 'undertale' },
      { videoId: 'J_hJDitrh8M', title: 'Home', channel: 'Toby Fox · Undertale OST', duration: '2:03', thumbnailUrl: 'https://i.ytimg.com/vi/J_hJDitrh8M/hqdefault.jpg', game: 'undertale' },
      { videoId: 'BJEqdto_uGw', title: 'Snowy', channel: 'Toby Fox · Undertale OST', duration: '1:44', thumbnailUrl: 'https://i.ytimg.com/vi/BJEqdto_uGw/hqdefault.jpg', game: 'undertale' },
      { videoId: 'wvT8KrI1nvo', title: 'Uwa!! So Temperate', channel: 'Toby Fox · Undertale OST', duration: '0:56', thumbnailUrl: 'https://i.ytimg.com/vi/wvT8KrI1nvo/hqdefault.jpg', game: 'undertale' },
      { videoId: 'vYyLL9QstbI', title: 'Snowdin Town', channel: 'Toby Fox · Undertale OST', duration: '1:16', thumbnailUrl: 'https://i.ytimg.com/vi/vYyLL9QstbI/hqdefault.jpg', game: 'undertale' },
      { videoId: 'Zb52aE6IZuY', title: 'Waterfall', channel: 'Toby Fox · Undertale OST', duration: '2:06', thumbnailUrl: 'https://i.ytimg.com/vi/Zb52aE6IZuY/hqdefault.jpg', game: 'undertale' },
      { videoId: 'hGzkdQCvYz0', title: 'Quiet Water', channel: 'Toby Fox · Undertale OST', duration: '0:32', thumbnailUrl: 'https://i.ytimg.com/vi/hGzkdQCvYz0/hqdefault.jpg', game: 'undertale' },
      { videoId: 'rtb0N-JQ79k', title: 'Memory', channel: 'Toby Fox · Undertale OST', duration: '1:15', thumbnailUrl: 'https://i.ytimg.com/vi/rtb0N-JQ79k/hqdefault.jpg', game: 'undertale' },
      { videoId: 'X6f7RYLRTeQ', title: 'His Theme', channel: 'Toby Fox · Undertale OST', duration: '2:05', thumbnailUrl: 'https://i.ytimg.com/vi/X6f7RYLRTeQ/hqdefault.jpg', game: 'undertale' },
      { videoId: 'gLgUesz8444', title: 'An Ending', channel: 'Toby Fox · Undertale OST', duration: '3:28', thumbnailUrl: 'https://i.ytimg.com/vi/gLgUesz8444/hqdefault.jpg', game: 'undertale' },
      { videoId: 'a9-7h0NmMn8', title: 'Good Night', channel: 'Toby Fox · Undertale OST', duration: '0:31', thumbnailUrl: 'https://i.ytimg.com/vi/a9-7h0NmMn8/hqdefault.jpg', game: 'undertale' },
    ],
    deltarune: [
      { videoId: 'ymNgfwgh1TU', title: 'Field of Hopes and Dreams', channel: 'Toby Fox · Deltarune OST', duration: '2:41', thumbnailUrl: 'https://i.ytimg.com/vi/ymNgfwgh1TU/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'h2B5F8skpGE', title: 'Scarlet Forest', channel: 'Toby Fox · Deltarune OST', duration: '2:08', thumbnailUrl: 'https://i.ytimg.com/vi/h2B5F8skpGE/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'SWAQzCNeGWg', title: 'Quiet Autumn', channel: 'Toby Fox · Deltarune OST', duration: '0:49', thumbnailUrl: 'https://i.ytimg.com/vi/SWAQzCNeGWg/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'p8jCS2nSMmI', title: 'Empty Town', channel: 'Toby Fox · Deltarune OST', duration: '1:23', thumbnailUrl: 'https://i.ytimg.com/vi/p8jCS2nSMmI/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'snyWVFZBFBM', title: 'Darkness Falls', channel: 'Toby Fox · Deltarune OST', duration: '1:06', thumbnailUrl: 'https://i.ytimg.com/vi/snyWVFZBFBM/hqdefault.jpg', game: 'deltarune' },
      { videoId: '-TYEV4yG4eI', title: 'Lantern', channel: 'Toby Fox · Deltarune OST', duration: '1:08', thumbnailUrl: 'https://i.ytimg.com/vi/-TYEV4yG4eI/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'bYORCOOYc00', title: 'A Town Called Hometown', channel: 'Toby Fox · Deltarune OST', duration: '1:53', thumbnailUrl: 'https://i.ytimg.com/vi/bYORCOOYc00/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'ntHQOPH7CaU', title: 'You Can Always Come Home (Ch. 1)', channel: 'Toby Fox · Deltarune OST', duration: '1:40', thumbnailUrl: 'https://i.ytimg.com/vi/ntHQOPH7CaU/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'Bl-YMD6yePc', title: 'My Castle Town', channel: 'Toby Fox · Deltarune OST', duration: '2:07', thumbnailUrl: 'https://i.ytimg.com/vi/Bl-YMD6yePc/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'McOfpEEXnq0', title: 'Acid Tunnel of Love', channel: 'Toby Fox · Deltarune OST', duration: '1:30', thumbnailUrl: 'https://i.ytimg.com/vi/McOfpEEXnq0/hqdefault.jpg', game: 'deltarune' },
      { videoId: 'K_4zcC2ExaM', title: 'Chill Jailbreak Alarm to Study and Relax to', channel: 'Toby Fox · Deltarune OST', duration: '0:24', thumbnailUrl: 'https://i.ytimg.com/vi/K_4zcC2ExaM/hqdefault.jpg', game: 'deltarune' },
    ],
    minecraft: [
      { videoId: '5w3rRFWzjcM', title: 'Sweden', channel: 'C418 · Minecraft Volume Alpha', duration: '3:35', thumbnailUrl: 'https://i.ytimg.com/vi/5w3rRFWzjcM/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'lXoVugTertI', title: 'Subwoofer Lullaby', channel: 'C418 · Minecraft Volume Alpha', duration: '3:28', thumbnailUrl: 'https://i.ytimg.com/vi/lXoVugTertI/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'lq1vZxM-Iic', title: 'Wet Hands', channel: 'C418 · Minecraft Volume Alpha', duration: '1:30', thumbnailUrl: 'https://i.ytimg.com/vi/lq1vZxM-Iic/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'eMGRt0A9Yns', title: 'Mice on Venus', channel: 'C418 · Minecraft Volume Alpha', duration: '4:41', thumbnailUrl: 'https://i.ytimg.com/vi/eMGRt0A9Yns/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'SF0SohPjmiU', title: 'Living Mice', channel: 'C418 · Minecraft Volume Alpha', duration: '2:57', thumbnailUrl: 'https://i.ytimg.com/vi/SF0SohPjmiU/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'X9oPIMxTY5w', title: 'Haggstrom', channel: 'C418 · Minecraft Volume Alpha', duration: '3:24', thumbnailUrl: 'https://i.ytimg.com/vi/X9oPIMxTY5w/hqdefault.jpg', game: 'minecraft' },
      { videoId: '2j8im-7KS9Y', title: 'Dry Hands', channel: 'C418 · Minecraft Volume Alpha', duration: '1:08', thumbnailUrl: 'https://i.ytimg.com/vi/2j8im-7KS9Y/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'WfLOBeeLtuE', title: 'Danny', channel: 'C418 · Minecraft Volume Alpha', duration: '4:14', thumbnailUrl: 'https://i.ytimg.com/vi/WfLOBeeLtuE/hqdefault.jpg', game: 'minecraft' },
      { videoId: '91oBmfsz8JE', title: 'Clark', channel: 'C418 · Minecraft Volume Alpha', duration: '3:11', thumbnailUrl: 'https://i.ytimg.com/vi/91oBmfsz8JE/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'FTJMCeHnXvk', title: 'Moog City', channel: 'C418 · Minecraft Volume Alpha', duration: '2:40', thumbnailUrl: 'https://i.ytimg.com/vi/FTJMCeHnXvk/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'TY6KMrkgaH4', title: 'Aria Math', channel: 'C418 · Minecraft Volume Beta', duration: '5:10', thumbnailUrl: 'https://i.ytimg.com/vi/TY6KMrkgaH4/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'P_4l32i0Wcg', title: 'Haunt Muskie', channel: 'C418 · Minecraft Volume Beta', duration: '6:01', thumbnailUrl: 'https://i.ytimg.com/vi/P_4l32i0Wcg/hqdefault.jpg', game: 'minecraft' },
      { videoId: '_SeUeOvc98U', title: 'Biome Fest', channel: 'C418 · Minecraft Volume Beta', duration: '6:18', thumbnailUrl: 'https://i.ytimg.com/vi/_SeUeOvc98U/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'xxZnlKKjSFA', title: 'Taswell', channel: 'C418 · Minecraft Volume Beta', duration: '8:35', thumbnailUrl: 'https://i.ytimg.com/vi/xxZnlKKjSFA/hqdefault.jpg', game: 'minecraft' },
      { videoId: 'THsbkWsX5Yc', title: 'Dreiton', channel: 'C418 · Minecraft Volume Beta', duration: '8:17', thumbnailUrl: 'https://i.ytimg.com/vi/THsbkWsX5Yc/hqdefault.jpg', game: 'minecraft' },
    ],
  };

  const ytSearchForm = document.getElementById('yt-search-form');
  const ytSearchInput = document.getElementById('yt-search-input');
  const ytGamesList = document.getElementById('yt-games-list');
  const ytResultsList = document.getElementById('yt-results-list');
  const ytPlaylistList = document.getElementById('yt-playlist-list');
  const ytStatus = document.getElementById('yt-search-status');
  const ytHost = document.getElementById('yt-iframe-host');
  const ytPlaceholder = document.getElementById('yt-player-placeholder');
  const eqEl = document.getElementById('spotify-eq');

  let ytPlayer = null;
  let ytApiReady = false;
  let pendingVideoId = null;
  let activeMusicTab = 'games';
  let activeGameFilter = 'all';
  let searchResults = [];
  let savedTracks = [];
  let activeTrack = null;
  let isPlaying = false;
  let isMuted = false;
  let isShuffled = false;

  function getFilteredGameTracks() {
    if (activeGameFilter === 'undertale') return CALM_GAME_PLAYLISTS.undertale;
    if (activeGameFilter === 'deltarune') return CALM_GAME_PLAYLISTS.deltarune;
    if (activeGameFilter === 'minecraft') return CALM_GAME_PLAYLISTS.minecraft;
    return [
      ...CALM_GAME_PLAYLISTS.undertale,
      ...CALM_GAME_PLAYLISTS.deltarune,
      ...CALM_GAME_PLAYLISTS.minecraft,
    ];
  }

  function loadYouTubeIframeAPI() {
    if (window.YT && window.YT.Player) {
      ytApiReady = true;
      return;
    }
    if (document.getElementById('yt-iframe-api-script')) return;
    const tag = document.createElement('script');
    tag.id = 'yt-iframe-api-script';
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function () {
      if (typeof prevReady === 'function') prevReady();
      ytApiReady = true;
      if (pendingVideoId) mountOrLoadVideo(pendingVideoId);
    };
  }

  function updatePlayerChrome() {
    const playBtn = document.getElementById('spotify-play-btn');
    const muteBtn = document.getElementById('spotify-mute-btn');
    if (playBtn) playBtn.textContent = isPlaying ? '❚❚' : '▶';
    if (muteBtn) muteBtn.textContent = isMuted ? '🔇' : '🔊';
    if (eqEl) eqEl.classList.toggle('is-playing', isPlaying);
  }

  function mountOrLoadVideo(videoId) {
    if (!videoId || !ytHost || !ytPlaceholder) return;
    ytPlaceholder.hidden = true;
    ytHost.hidden = false;

    if (!ytApiReady || !window.YT || !window.YT.Player) {
      pendingVideoId = videoId;
      loadYouTubeIframeAPI();
      ytHost.innerHTML = `<iframe id="yt-embed-frame" src="https://www.youtube.com/embed/${encodeURIComponent(videoId)}?autoplay=1&enablejsapi=1&rel=0" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen title="YouTube Mini Player"></iframe>`;
      isPlaying = true;
      updatePlayerChrome();
      return;
    }

    pendingVideoId = null;
    if (ytPlayer && typeof ytPlayer.loadVideoById === 'function') {
      ytPlayer.loadVideoById(videoId);
      isPlaying = true;
      updatePlayerChrome();
      return;
    }

    ytHost.innerHTML = '<div id="yt-player-slot"></div>';
    ytPlayer = new window.YT.Player('yt-player-slot', {
      videoId,
      playerVars: { autoplay: 1, rel: 0, modestbranding: 1 },
      events: {
        onReady: (ev) => {
          const vol = Number(document.getElementById('spotify-volume')?.value || 80);
          ev.target.setVolume(vol);
          ev.target.playVideo();
          isPlaying = true;
          updatePlayerChrome();
        },
        onStateChange: (ev) => {
          isPlaying = ev.data === window.YT.PlayerState.PLAYING;
          updatePlayerChrome();
          if (ev.data === window.YT.PlayerState.ENDED) playAdjacentTrack(1);
        },
      },
    });
  }

  function playTrack(track) {
    if (!track || !track.videoId) return;
    activeTrack = track;
    const nowTitle = document.getElementById('spotify-now-title');
    const nowCh = document.getElementById('spotify-now-channel');
    const nowThumb = document.getElementById('spotify-now-thumb');
    const nowFallback = document.getElementById('spotify-now-fallback');
    const saveCurrentBtn = document.getElementById('spotify-save-current-btn');

    if (nowTitle) nowTitle.textContent = track.title || 'YouTube Track';
    if (nowCh) nowCh.textContent = `${track.channel || 'YouTube'}${track.duration ? ` · ${track.duration}` : ''}`;
    const thumb = safeRemoteThumb(track.thumbnailUrl) || `https://i.ytimg.com/vi/${encodeURIComponent(track.videoId)}/hqdefault.jpg`;
    if (nowThumb && nowFallback) {
      nowThumb.src = thumb;
      nowThumb.hidden = false;
      nowFallback.hidden = true;
    }
    if (saveCurrentBtn) saveCurrentBtn.hidden = false;

    mountOrLoadVideo(track.videoId);
    renderTrackLists();
  }

  function playAdjacentTrack(step) {
    const gamePool = getFilteredGameTracks();
    const pool =
      activeMusicTab === 'playlist' && savedTracks.length
        ? savedTracks
        : activeMusicTab === 'results' && searchResults.length
          ? searchResults
          : gamePool.length
            ? gamePool
            : savedTracks;
    if (!pool.length) return;
    if (isShuffled && pool.length > 1) {
      const choices = pool.filter((t) => !activeTrack || t.videoId !== activeTrack.videoId);
      const next = choices[Math.floor(Math.random() * choices.length)];
      if (next) playTrack(next);
      return;
    }
    const idx = activeTrack ? pool.findIndex((t) => t.videoId === activeTrack.videoId) : -1;
    const nextIdx = idx === -1 ? 0 : (idx + step + pool.length) % pool.length;
    playTrack(pool[nextIdx]);
  }

  function buildTrackRowHtml(t, isSavedView) {
    const isCurrent = activeTrack && activeTrack.videoId === t.videoId;
    const thumb = safeRemoteThumb(t.thumbnailUrl) || `https://i.ytimg.com/vi/${encodeURIComponent(t.videoId)}/hqdefault.jpg`;
    const isAlreadySaved = savedTracks.some((s) => s.videoId === t.videoId);

    return `
      <div class="spotify-track-row ${isCurrent ? 'is-playing' : ''}" data-video-id="${esc(t.videoId)}">
        <img src="${esc(thumb)}" alt="" class="spotify-row-thumb" />
        <div class="spotify-row-info">
          <div class="spotify-row-title">${esc(t.title)}</div>
          <div class="spotify-row-sub">${esc(t.channel || 'YouTube')}${t.duration ? ` · ${esc(t.duration)}` : ''}</div>
        </div>
        <div class="spotify-row-actions">
          <button type="button" class="spotify-mini-play" data-music-action="play" data-video-id="${esc(t.videoId)}" title="Play track">${isCurrent && isPlaying ? '❚❚' : '▶'}</button>
          ${
            isSavedView
              ? `<button type="button" class="spotify-mini-del" data-music-action="remove" data-id="${esc(t.id)}" title="Remove from playlist">✕</button>`
              : `<button type="button" class="spotify-mini-save" data-music-action="save" data-video-id="${esc(t.videoId)}" ${isAlreadySaved ? 'disabled' : ''}>${isAlreadySaved ? 'Saved' : '+ Save'}</button>`
          }
        </div>
      </div>
    `;
  }

  function renderTrackLists() {
    const gameTracks = getFilteredGameTracks();
    const gamesCountEl = document.getElementById('yt-games-count');
    const resCount = document.getElementById('yt-results-count');
    const plCount = document.getElementById('yt-playlist-count');
    const heroMusicCount = document.getElementById('music-track-count');
    if (gamesCountEl) gamesCountEl.textContent = String(CALM_GAME_PLAYLISTS.undertale.length + CALM_GAME_PLAYLISTS.deltarune.length + CALM_GAME_PLAYLISTS.minecraft.length);
    if (resCount) resCount.textContent = String(searchResults.length);
    if (plCount) plCount.textContent = String(savedTracks.length);
    if (heroMusicCount) heroMusicCount.textContent = String(savedTracks.length);

    if (ytGamesList) {
      ytGamesList.innerHTML = gameTracks.map((t) => buildTrackRowHtml(t, false)).join('');
    }
    if (ytResultsList) {
      ytResultsList.innerHTML = searchResults.length
        ? searchResults.map((t) => buildTrackRowHtml(t, false)).join('')
        : '<div class="spotify-list-empty">Search for any song, artist, or paste a YouTube link above to browse and play tracks.</div>';
    }
    if (ytPlaylistList) {
      ytPlaylistList.innerHTML = savedTracks.length
        ? savedTracks.map((t) => buildTrackRowHtml(t, true)).join('')
        : '<div class="spotify-list-empty">Your saved mini playlist is empty. Click "+ Save" on any track to keep it here.</div>';
    }
  }

  async function loadSavedPlaylist() {
    const res = await fetch('/api/music/tracks');
    if (!res.ok) return;
    savedTracks = await res.json();
    renderTrackLists();
  }

  async function saveTrackToPlaylist(track) {
    if (!track?.videoId) return;
    const res = await fetch('/api/music/tracks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(track),
    });
    if (res.ok) await loadSavedPlaylist();
  }

  async function searchYouTube(query) {
    const q = (query || '').trim();
    if (!q) return;
    switchMusicTab('results');
    if (ytStatus) {
      ytStatus.hidden = false;
      ytStatus.textContent = `Searching YouTube for "${q}"...`;
    }
    try {
      const res = await fetch(`/api/music/youtube-search?q=${encodeURIComponent(q)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'YouTube search failed');
      searchResults = data.results || [];
      if (ytStatus) {
        ytStatus.textContent = searchResults.length
          ? `Found ${searchResults.length} YouTube track(s)`
          : 'No tracks found. Try another search term or paste a direct YouTube URL.';
      }
      renderTrackLists();
    } catch (err) {
      if (ytStatus) {
        ytStatus.hidden = false;
        ytStatus.textContent = err.message || 'YouTube search unavailable.';
      }
    }
  }

  function switchMusicTab(tab) {
    activeMusicTab = tab;
    const isGames = tab === 'games';
    const isRes = tab === 'results';
    const isPl = tab === 'playlist';
    document.getElementById('music-tab-games')?.classList.toggle('active', isGames);
    document.getElementById('music-tab-results')?.classList.toggle('active', isRes);
    document.getElementById('music-tab-playlist')?.classList.toggle('active', isPl);
    const gameBar = document.getElementById('spotify-game-bar');
    if (gameBar) gameBar.hidden = !isGames;
    if (ytGamesList) ytGamesList.hidden = !isGames;
    if (ytResultsList) ytResultsList.hidden = !isRes;
    if (ytPlaylistList) ytPlaylistList.hidden = !isPl;
  }

  function setGameFilter(filterKey) {
    activeGameFilter = filterKey || 'all';
    document.querySelectorAll('#spotify-game-filters .spotify-pill-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-game-filter') === activeGameFilter);
    });
    document.querySelectorAll('#spotify-mood-chips .spotify-chip[data-game-chip]').forEach((chip) => {
      chip.classList.toggle('active', chip.getAttribute('data-game-chip') === activeGameFilter);
    });
    renderTrackLists();
  }

  document.getElementById('music-tab-games')?.addEventListener('click', () => switchMusicTab('games'));
  document.getElementById('music-tab-results')?.addEventListener('click', () => switchMusicTab('results'));
  document.getElementById('music-tab-playlist')?.addEventListener('click', () => switchMusicTab('playlist'));

  document.getElementById('spotify-game-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.spotify-pill-btn');
    if (!btn) return;
    setGameFilter(btn.getAttribute('data-game-filter') || 'all');
  });

  document.getElementById('spotify-save-all-games-btn')?.addEventListener('click', async () => {
    const pool = getFilteredGameTracks();
    const existing = new Set(savedTracks.map((s) => s.videoId));
    const additions = pool.filter((t) => !existing.has(t.videoId));
    for (const tr of additions) {
      await fetch('/api/music/tracks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tr),
      });
    }
    await loadSavedPlaylist();
    if (ytStatus) {
      ytStatus.hidden = false;
      ytStatus.textContent = `Saved ${pool.length} calm tracks to Saved Playlist ✓`;
    }
  });

  ytSearchForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    searchYouTube(ytSearchInput?.value);
  });

  document.getElementById('spotify-mood-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.spotify-chip');
    if (!chip) return;
    const gameChip = chip.getAttribute('data-game-chip');
    if (gameChip) {
      switchMusicTab('games');
      setGameFilter(gameChip);
      if (ytStatus) {
        ytStatus.hidden = false;
        ytStatus.textContent = `Loaded ${chip.textContent} soundtrack`;
      }
      return;
    }
    const q = chip.getAttribute('data-yt-query') || '';
    if (ytSearchInput) ytSearchInput.value = q;
    searchYouTube(q);
  });

  const allCalmTracks = [
    ...CALM_GAME_PLAYLISTS.undertale,
    ...CALM_GAME_PLAYLISTS.deltarune,
    ...CALM_GAME_PLAYLISTS.minecraft,
  ];

  [ytGamesList, ytResultsList, ytPlaylistList].forEach((listEl) => {
    listEl?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-music-action]');
      const row = e.target.closest('.spotify-track-row');
      const pool = [...allCalmTracks, ...searchResults, ...savedTracks];
      if (!btn && row) {
        const vid = row.getAttribute('data-video-id');
        const tr = pool.find((x) => x.videoId === vid);
        if (tr) playTrack(tr);
        return;
      }
      if (!btn) return;
      const action = btn.getAttribute('data-music-action');
      const vid = btn.getAttribute('data-video-id');
      if (action === 'play') {
        const tr = pool.find((x) => x.videoId === vid);
        if (tr) playTrack(tr);
      } else if (action === 'save') {
        const tr = [...allCalmTracks, ...searchResults].find((x) => x.videoId === vid);
        if (tr) await saveTrackToPlaylist(tr);
      } else if (action === 'remove') {
        const tid = btn.getAttribute('data-id');
        if (tid) {
          await fetch(`/api/music/tracks/${encodeURIComponent(tid)}`, { method: 'DELETE' });
          await loadSavedPlaylist();
        }
      }
    });
  });

  document.getElementById('spotify-save-current-btn')?.addEventListener('click', () => {
    if (activeTrack) saveTrackToPlaylist(activeTrack);
  });

  document.getElementById('spotify-play-btn')?.addEventListener('click', () => {
    if (!activeTrack) {
      playAdjacentTrack(0);
      return;
    }
    if (ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
      const state = ytPlayer.getPlayerState();
      if (state === window.YT?.PlayerState?.PLAYING) {
        ytPlayer.pauseVideo();
        isPlaying = false;
      } else {
        ytPlayer.playVideo();
        isPlaying = true;
      }
      updatePlayerChrome();
    } else {
      isPlaying = !isPlaying;
      updatePlayerChrome();
    }
  });

  document.getElementById('spotify-prev-btn')?.addEventListener('click', () => playAdjacentTrack(-1));
  document.getElementById('spotify-next-btn')?.addEventListener('click', () => playAdjacentTrack(1));
  document.getElementById('spotify-shuffle-btn')?.addEventListener('click', (e) => {
    isShuffled = !isShuffled;
    e.currentTarget.classList.toggle('is-active', isShuffled);
  });
  document.getElementById('spotify-mute-btn')?.addEventListener('click', () => {
    isMuted = !isMuted;
    if (ytPlayer && typeof ytPlayer.mute === 'function') {
      if (isMuted) ytPlayer.mute();
      else ytPlayer.unMute();
    }
    updatePlayerChrome();
  });
  document.getElementById('spotify-volume')?.addEventListener('input', (e) => {
    const vol = Number(e.target.value || 80);
    if (ytPlayer && typeof ytPlayer.setVolume === 'function') ytPlayer.setVolume(vol);
  });

  loadYouTubeIframeAPI();
  loadProfile();
  loadFiles();
  loadSavedPlaylist();
  renderTrackLists();
})();
