// Hardened single-user password-only controller + cinematic backdrop animation:
// - Uses a closure-scoped shadow password buffer so real password characters are never
//   stored in the DOM input value (cannot be revealed via Inspect / type="text"),
//   clears memory on unload/BFCache, and blocks copy/cut/drag inspection.
// - Renders a smooth, reduced-motion-aware Canvas orbital light-grid on login.
(function () {
  if (localStorage.getItem('lg_dark_mode') === '1') document.documentElement.classList.add('dark');

  const MASK_CHAR = '•';
  const loginForm = document.getElementById('login-form');
  const loginPassEl = document.getElementById('login-password');
  const fieldPassEl = document.getElementById('field-login-password');
  const errPassEl = document.getElementById('err-login-password');
  const loginErrEl = document.getElementById('login-error');
  const loginBtn = document.getElementById('login-submit');
  const loginCardEl = document.getElementById('login-card');
  const lockEmblemEl = document.getElementById('login-lock-emblem');

  let realPassword = '';
  let cooldownTimer = null;
  let pulseTimer = null;

  function triggerEmblemPulse() {
    if (!lockEmblemEl) return;
    lockEmblemEl.classList.remove('is-pulsing');
    void lockEmblemEl.offsetWidth;
    lockEmblemEl.classList.add('is-pulsing');
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => lockEmblemEl.classList.remove('is-pulsing'), 260);
  }

  function wipePasswordMemory() {
    realPassword = '';
    if (loginPassEl) loginPassEl.value = '';
  }

  function syncMaskedDisplay(caretPos) {
    if (!loginPassEl) return;
    const masked = MASK_CHAR.repeat(realPassword.length);
    if (loginPassEl.value !== masked) {
      loginPassEl.value = masked;
    }
    const pos = Math.max(0, Math.min(realPassword.length, Number.isFinite(caretPos) ? caretPos : realPassword.length));
    try {
      loginPassEl.setSelectionRange(pos, pos);
    } catch {
      // ignore selection errors when unfocused
    }
    triggerEmblemPulse();
  }

  function spliceRealPassword(start, end, inserted) {
    const s = Math.max(0, Math.min(realPassword.length, start ?? realPassword.length));
    const e = Math.max(s, Math.min(realPassword.length, end ?? s));
    const next = realPassword.slice(0, s) + inserted + realPassword.slice(e);
    if (next.length > 128) return s + inserted.length;
    realPassword = next;
    return s + inserted.length;
  }

  window.addEventListener('pageshow', wipePasswordMemory);
  window.addEventListener('pagehide', wipePasswordMemory);
  window.addEventListener('beforeunload', wipePasswordMemory);

  function clearErrors() {
    if (fieldPassEl) fieldPassEl.classList.remove('has-error');
    if (errPassEl) {
      errPassEl.hidden = true;
      errPassEl.textContent = '';
    }
    if (loginErrEl) {
      loginErrEl.hidden = true;
      loginErrEl.textContent = '';
    }
  }

  function showPasswordError(bannerMsg, fieldMsg) {
    if (fieldPassEl) fieldPassEl.classList.add('has-error');
    if (errPassEl && fieldMsg) {
      errPassEl.textContent = fieldMsg;
      errPassEl.hidden = false;
    }
    if (loginErrEl && bannerMsg) {
      loginErrEl.textContent = bannerMsg;
      loginErrEl.hidden = false;
    }
  }

  if (loginPassEl) {
    ['copy', 'cut', 'dragstart', 'drop', 'contextmenu'].forEach((evt) => {
      loginPassEl.addEventListener(evt, (e) => e.preventDefault());
    });

    loginPassEl.addEventListener('paste', (e) => {
      e.preventDefault();
      clearErrors();
      const pasted = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      if (!pasted) return;
      const start = loginPassEl.selectionStart ?? realPassword.length;
      const end = loginPassEl.selectionEnd ?? start;
      const caret = spliceRealPassword(start, end, pasted);
      syncMaskedDisplay(caret);
    });

    loginPassEl.addEventListener('beforeinput', (e) => {
      clearErrors();
      const start = loginPassEl.selectionStart ?? realPassword.length;
      const end = loginPassEl.selectionEnd ?? start;
      if (e.inputType === 'insertText' && typeof e.data === 'string') {
        e.preventDefault();
        const caret = spliceRealPassword(start, end, e.data);
        syncMaskedDisplay(caret);
      } else if (e.inputType === 'deleteContentBackward') {
        e.preventDefault();
        const delStart = start === end ? Math.max(0, start - 1) : start;
        const caret = spliceRealPassword(delStart, end, '');
        syncMaskedDisplay(caret);
      } else if (e.inputType === 'deleteContentForward') {
        e.preventDefault();
        const delEnd = start === end ? Math.min(realPassword.length, end + 1) : end;
        const caret = spliceRealPassword(start, delEnd, '');
        syncMaskedDisplay(caret);
      } else if (e.inputType === 'deleteWordBackward' || e.inputType === 'deleteSoftLineBackward') {
        e.preventDefault();
        const caret = spliceRealPassword(0, end, '');
        syncMaskedDisplay(caret);
      }
    });

    loginPassEl.addEventListener('input', () => {
      clearErrors();
      const rawVal = loginPassEl.value || '';
      if (rawVal === MASK_CHAR.repeat(realPassword.length)) return;
      if (rawVal.length === 0) {
        realPassword = '';
        syncMaskedDisplay(0);
        return;
      }
      let idx = 0;
      while (idx < rawVal.length && rawVal[idx] === MASK_CHAR) idx++;
      let tailMask = 0;
      while (
        rawVal.length - 1 - tailMask >= idx &&
        rawVal[rawVal.length - 1 - tailMask] === MASK_CHAR
      ) {
        tailMask++;
      }
      const inserted = rawVal.slice(idx, rawVal.length - tailMask).replace(new RegExp(MASK_CHAR, 'g'), '');
      if (inserted) {
        const keepRight = tailMask > 0 ? realPassword.slice(realPassword.length - tailMask) : '';
        const keepLeft = realPassword.slice(0, idx);
        realPassword = (keepLeft + inserted + keepRight).slice(0, 128);
        syncMaskedDisplay(idx + inserted.length);
      } else if (rawVal.length < realPassword.length) {
        realPassword = realPassword.slice(0, rawVal.length);
        syncMaskedDisplay(rawVal.length);
      } else {
        syncMaskedDisplay(realPassword.length);
      }
    });
  }

  function startCooldown(seconds) {
    clearInterval(cooldownTimer);
    let left = seconds;
    if (loginBtn) loginBtn.disabled = true;
    const tick = () => {
      if (!loginBtn) return;
      if (left <= 0) {
        clearInterval(cooldownTimer);
        loginBtn.disabled = false;
        loginBtn.textContent = 'Sign in';
        return;
      }
      loginBtn.textContent = `Try again in ${left}s`;
      left -= 1;
    };
    tick();
    cooldownTimer = setInterval(tick, 1000);
  }

  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearErrors();

    const password = realPassword;
    if (!password) {
      showPasswordError('Enter your password to sign in.', 'Password is required.');
      loginPassEl?.focus();
      return;
    }

    if (loginBtn) {
      loginBtn.disabled = true;
      loginBtn.textContent = 'Verifying…';
    }

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        wipePasswordMemory();
        if (loginBtn) loginBtn.textContent = 'Access Granted';
        if (loginCardEl) loginCardEl.classList.add('is-unlocking');
        document.body.classList.add('login-unlocking');
        setTimeout(() => window.location.replace('/'), 260);
        return;
      }
      wipePasswordMemory();
      const fieldMsg = data?.fieldErrors?.password || data?.error || 'Incorrect password.';
      showPasswordError(data?.error || 'Sign-in failed.', fieldMsg);
      if (res.status === 429) {
        startCooldown(Math.min(900, Number(res.headers.get('Retry-After')) || 30));
        return;
      }
      loginPassEl?.focus();
    } catch {
      wipePasswordMemory();
      showPasswordError('Could not reach the server. Check your connection and try again.');
    }

    if (loginBtn) {
      loginBtn.disabled = false;
      loginBtn.textContent = 'Sign in';
    }
  });

  // ---- Cinematic Orbital Light-Field Canvas Backdrop ----
  const canvas = document.getElementById('login-cinema-canvas');
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (canvas && !reducedMotion) {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      let width = 0;
      let height = 0;
      let pointerX = 0.5;
      let pointerY = 0.5;
      let smoothX = 0.5;
      let smoothY = 0.5;
      let animId = 0;

      const nodes = Array.from({ length: 42 }, (_, i) => ({
        x: Math.random(),
        y: Math.random(),
        vx: (Math.random() - 0.5) * 0.00024,
        vy: (Math.random() - 0.5) * 0.00024,
        radius: 1 + (i % 3) * 0.65,
        depth: 0.35 + (i % 5) * 0.16,
      }));

      function resizeCanvas() {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        width = window.innerWidth;
        height = window.innerHeight;
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      window.addEventListener('resize', resizeCanvas, { passive: true });
      window.addEventListener(
        'mousemove',
        (ev) => {
          pointerX = ev.clientX / Math.max(1, width);
          pointerY = ev.clientY / Math.max(1, height);
        },
        { passive: true },
      );

      resizeCanvas();

      function renderFrame(ts) {
        const t = ts * 0.00025;
        smoothX += (pointerX - smoothX) * 0.04;
        smoothY += (pointerY - smoothY) * 0.04;
        const parallaxX = (smoothX - 0.5) * 48;
        const parallaxY = (smoothY - 0.5) * 32;

        ctx.clearRect(0, 0, width, height);

        // Flowing architectural light ribbons
        for (let r = 0; r < 3; r++) {
          ctx.beginPath();
          const baseY = height * (0.28 + r * 0.22);
          for (let x = -40; x <= width + 40; x += 36) {
            const norm = x / Math.max(1, width);
            const wave =
              Math.sin(norm * 4.2 + t * (1.2 + r * 0.3) + r) * (28 + r * 12) +
              Math.cos(norm * 2.1 - t * 0.8) * 18;
            const py = baseY + wave + parallaxY * (0.18 + r * 0.08);
            if (x === -40) ctx.moveTo(x, py);
            else ctx.lineTo(x, py);
          }
          ctx.strokeStyle = `rgba(255, 255, 255, ${0.065 - r * 0.015})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        // Depth-layered constellation nodes & hairline links
        const pts = nodes.map((n) => {
          n.x += n.vx;
          n.y += n.vy;
          if (n.x < -0.05) n.x = 1.05;
          if (n.x > 1.05) n.x = -0.05;
          if (n.y < -0.05) n.y = 1.05;
          if (n.y > 1.05) n.y = -0.05;
          return {
            px: n.x * width + parallaxX * n.depth,
            py: n.y * height + parallaxY * n.depth,
            r: n.radius,
            alpha: 0.16 + n.depth * 0.38,
          };
        });

        for (let i = 0; i < pts.length; i++) {
          const a = pts[i];
          for (let j = i + 1; j < pts.length; j++) {
            const b = pts[j];
            const dx = a.px - b.px;
            const dy = a.py - b.py;
            const dist = Math.hypot(dx, dy);
            if (dist < 175) {
              const alpha = (1 - dist / 175) * 0.12;
              ctx.beginPath();
              ctx.moveTo(a.px, a.py);
              ctx.lineTo(b.px, b.py);
              ctx.strokeStyle = `rgba(228, 228, 231, ${alpha.toFixed(3)})`;
              ctx.lineWidth = 0.75;
              ctx.stroke();
            }
          }
          ctx.beginPath();
          ctx.arc(a.px, a.py, a.r, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(250, 250, 250, ${a.alpha.toFixed(3)})`;
          ctx.fill();
        }

        animId = window.requestAnimationFrame(renderFrame);
      }

      animId = window.requestAnimationFrame(renderFrame);
      window.addEventListener('pagehide', () => window.cancelAnimationFrame(animId));
    }
  }
})();
