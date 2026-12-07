// Authentication controller: 3-input Sign In, Create Account checklist, Forgot Password recovery,
// red section error bars, 3-failed-attempt Gmail security alerts, and BFCache password clearing.
(function () {
  if (localStorage.getItem('lg_dark_mode') === '1') document.documentElement.classList.add('dark');

  const USERNAME_RE = /^[A-Za-z][A-Za-z ._-]{2,49}$/;
  const GMAIL_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?@gmail\.com$/;

  const tabLogin = document.getElementById('tab-login');
  const tabRegister = document.getElementById('tab-register');
  const tabForgot = document.getElementById('tab-forgot');

  const loginForm = document.getElementById('login-form');
  const registerForm = document.getElementById('register-form');
  const forgotForm = document.getElementById('forgot-form');
  const alertBanner = document.getElementById('security-alert-banner');

  const loginUserEl = document.getElementById('login-username');
  const loginEmailEl = document.getElementById('login-email');
  const loginPassEl = document.getElementById('login-password');
  const loginErrEl = document.getElementById('login-error');
  const loginSuccessEl = document.getElementById('login-success');
  const loginBtn = document.getElementById('login-submit');
  const pwToggle = document.getElementById('pw-toggle');

  const regUserEl = document.getElementById('reg-username');
  const regEmailEl = document.getElementById('reg-email');
  const regPassEl = document.getElementById('reg-password');
  const regPass2El = document.getElementById('reg-password-confirm');
  const regErrEl = document.getElementById('register-error');
  const regBtn = document.getElementById('register-submit');
  const regPwToggle = document.getElementById('reg-pw-toggle');

  const forgotUserEl = document.getElementById('forgot-username');
  const forgotEmailEl = document.getElementById('forgot-email');
  const forgotStep2Wrap = document.getElementById('forgot-step2-wrap');
  const forgotCodeEl = document.getElementById('forgot-code');
  const forgotNewPwEl = document.getElementById('forgot-newpw');
  const forgotNewPw2El = document.getElementById('forgot-newpw2');
  const forgotErrEl = document.getElementById('forgot-error');
  const forgotSuccessEl = document.getElementById('forgot-success');
  const forgotInboxNoticeEl = document.getElementById('forgot-inbox-notice');
  const forgotResendBtn = document.getElementById('forgot-resend-btn');
  const forgotBtn = document.getElementById('forgot-submit');

  let forgotStep = 1;
  let cooldownTimer = null;

  // Clear cached sensitive inputs on browser Back/Forward cache restore
  window.addEventListener('pageshow', () => {
    if (loginPassEl) loginPassEl.value = '';
    if (regPassEl) regPassEl.value = '';
    if (regPass2El) regPass2El.value = '';
    if (forgotNewPwEl) forgotNewPwEl.value = '';
    if (forgotNewPw2El) forgotNewPw2El.value = '';
  });

  function switchTab(mode) {
    const isLogin = mode === 'login';
    const isReg = mode === 'register';
    const isForgot = mode === 'forgot';
    if (loginForm) loginForm.hidden = !isLogin;
    if (registerForm) registerForm.hidden = !isReg;
    if (forgotForm) forgotForm.hidden = !isForgot;
    tabLogin?.classList.toggle('active', isLogin);
    tabRegister?.classList.toggle('active', isReg);
    tabForgot?.classList.toggle('active', isForgot);
    tabLogin?.setAttribute('aria-selected', String(isLogin));
    tabRegister?.setAttribute('aria-selected', String(isReg));
    tabForgot?.setAttribute('aria-selected', String(isForgot));
    clearAllErrors();
    if (isLogin) loginUserEl?.focus();
    if (isReg) regUserEl?.focus();
    if (isForgot) forgotUserEl?.focus();
  }

  function clearAllErrors() {
    document.querySelectorAll('.form-field.has-error').forEach((el) => el.classList.remove('has-error'));
    document.querySelectorAll('.field-error-bar').forEach((el) => {
      el.hidden = true;
      el.textContent = '';
    });
    if (loginErrEl) loginErrEl.hidden = true;
    if (regErrEl) regErrEl.hidden = true;
    if (forgotErrEl) forgotErrEl.hidden = true;
  }

  function setFieldError(prefix, fieldKey, message) {
    const fieldMap = {
      username: `field-${prefix}-username`,
      email: `field-${prefix}-email`,
      password: `field-${prefix}-password`,
      password2: `field-${prefix}-password2`,
      code: `field-${prefix}-code`,
      newPassword: `field-${prefix}-newpw`,
      newPassword2: `field-${prefix}-newpw2`,
    };
    const errMap = {
      username: `err-${prefix}-username`,
      email: `err-${prefix}-email`,
      password: `err-${prefix}-password`,
      password2: `err-${prefix}-password2`,
      code: `err-${prefix}-code`,
      newPassword: `err-${prefix}-newpw`,
      newPassword2: `err-${prefix}-newpw2`,
    };
    const wrap = document.getElementById(fieldMap[fieldKey] || '');
    const err = document.getElementById(errMap[fieldKey] || '');
    if (wrap) wrap.classList.add('has-error');
    if (err && message) {
      err.textContent = message;
      err.hidden = false;
    }
  }

  function applyServerFieldErrors(prefix, data) {
    const fields = Array.isArray(data?.fields) ? data.fields : [];
    const map = data?.fieldErrors || {};
    fields.forEach((f) => setFieldError(prefix, f, map[f] || ''));
  }

  function checkStrongPassword(pw, username) {
    if (!pw || pw.length < 8) return 'Password must be at least 8 characters long.';
    if (pw.length > 128) return 'Password must be at most 128 characters.';
    if (!/[A-Z]/.test(pw)) return 'Include at least 1 uppercase letter (A–Z).';
    if (!/[a-z]/.test(pw)) return 'Include at least 1 lowercase letter (a–z).';
    if (!/[^A-Za-z0-9\s]/.test(pw)) return 'Include at least 1 special character (!@#$%^&*).';
    if (username && username.trim().length >= 3 && pw.toLowerCase().includes(username.trim().toLowerCase())) {
      return 'Password must not contain your username.';
    }
    return null;
  }

  function updateChecklist() {
    const u = (regUserEl?.value || '').trim();
    const em = (regEmailEl?.value || '').trim().toLowerCase();
    const pw = regPassEl?.value || '';
    const pw2 = regPass2El?.value || '';

    const setState = (id, ok, hasInput, label) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.remove('ok', 'bad');
      if (ok) {
        el.classList.add('ok');
        el.textContent = `✓ ${label}`;
      } else if (hasInput) {
        el.classList.add('bad');
        el.textContent = `✕ ${label}`;
      } else {
        el.textContent = `○ ${label}`;
      }
    };

    const hasDigits = /\d/.test(u);
    setState('chk-user-nodigit', u.length > 0 && !hasDigits, u.length > 0, 'Username: NO numbers (0–9) allowed');
    setState('chk-user-len', u.length >= 3 && u.length <= 50 && USERNAME_RE.test(u), u.length > 0, 'Username: 3 to 50 characters only');
    setState('chk-email-gmail', GMAIL_RE.test(em), em.length > 0, 'Email: Must be a valid @gmail.com account');
    setState('chk-pw-len', pw.length >= 8, pw.length > 0, 'Password: At least 8 characters long');
    setState('chk-pw-upper', /[A-Z]/.test(pw), pw.length > 0, 'Password: At least 1 uppercase letter (A–Z)');
    setState('chk-pw-lower', /[a-z]/.test(pw), pw.length > 0, 'Password: At least 1 lowercase letter (a–z)');
    setState('chk-pw-special', /[^A-Za-z0-9\s]/.test(pw), pw.length > 0, 'Password: At least 1 special character (!@#$...)');
    setState('chk-pw-match', pw.length >= 8 && pw === pw2, pw2.length > 0, 'Passwords match');
  }

  // Flag numbers in username immediately with red section highlight
  [
    { el: loginUserEl, prefix: 'login' },
    { el: regUserEl, prefix: 'reg' },
    { el: forgotUserEl, prefix: 'forgot' },
  ].forEach(({ el, prefix }) => {
    el?.addEventListener('input', () => {
      const val = el.value;
      if (/\d/.test(val)) {
        setFieldError(prefix, 'username', 'Numbers (0–9) are not allowed in username.');
      } else if (val.length > 50) {
        setFieldError(prefix, 'username', 'Username cannot exceed 50 characters.');
      } else {
        document.getElementById(`field-${prefix}-username`)?.classList.remove('has-error');
        const err = document.getElementById(`err-${prefix}-username`);
        if (err) err.hidden = true;
      }
      if (prefix === 'reg') updateChecklist();
    });
  });

  [regEmailEl, regPassEl, regPass2El].forEach((el) => el?.addEventListener('input', updateChecklist));
  updateChecklist();

  pwToggle?.addEventListener('click', () => {
    const show = loginPassEl.type === 'password';
    loginPassEl.type = show ? 'text' : 'password';
    pwToggle.textContent = show ? 'Hide' : 'Show';
  });
  regPwToggle?.addEventListener('click', () => {
    const show = regPassEl.type === 'password';
    regPassEl.type = show ? 'text' : 'password';
    regPwToggle.textContent = show ? 'Hide' : 'Show';
  });

  tabLogin?.addEventListener('click', () => switchTab('login'));
  tabRegister?.addEventListener('click', () => switchTab('register'));
  tabForgot?.addEventListener('click', () => switchTab('forgot'));
  document.getElementById('goto-register-btn')?.addEventListener('click', () => switchTab('register'));
  document.getElementById('goto-forgot-btn')?.addEventListener('click', () => switchTab('forgot'));
  document.getElementById('cancel-register-btn')?.addEventListener('click', () => switchTab('login'));
  document.getElementById('cancel-forgot-btn')?.addEventListener('click', () => switchTab('login'));

  function startCooldown(seconds) {
    clearInterval(cooldownTimer);
    let left = seconds;
    loginBtn.disabled = true;
    const tick = () => {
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

  // Sign In (3 inputs: Username + Gmail + Password)
  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAllErrors();
    if (loginSuccessEl) loginSuccessEl.hidden = true;

    const username = (loginUserEl.value || '').trim();
    const email = (loginEmailEl.value || '').trim().toLowerCase();
    const password = loginPassEl.value || '';

    let hasClientErr = false;
    if (/\d/.test(username) || !USERNAME_RE.test(username)) {
      setFieldError('login', 'username', 'Enter 3–50 characters with NO numbers (0–9).');
      hasClientErr = true;
    }
    if (!GMAIL_RE.test(email)) {
      setFieldError('login', 'email', 'Enter a valid @gmail.com recovery email.');
      hasClientErr = true;
    }
    if (!password) {
      setFieldError('login', 'password', 'Enter your password.');
      hasClientErr = true;
    }
    if (hasClientErr) {
      if (loginErrEl) {
        loginErrEl.textContent = 'Please fix the highlighted red section(s) below.';
        loginErrEl.hidden = false;
      }
      return;
    }

    loginBtn.disabled = true;
    loginBtn.textContent = 'Signing in…';
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, password }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        window.location.replace('/');
        return;
      }
      loginPassEl.value = '';
      applyServerFieldErrors('login', data);
      if (loginErrEl) {
        loginErrEl.textContent = data.error || 'Sign-in failed.';
        loginErrEl.hidden = false;
      }
      if (data.securityAlert?.triggered && alertBanner) {
        alertBanner.textContent = `⚠ ${data.securityAlert.message}`;
        alertBanner.hidden = false;
      }
      if (res.status === 429) {
        startCooldown(Math.min(900, Number(res.headers.get('Retry-After')) || 30));
        return;
      }
    } catch {
      if (loginErrEl) {
        loginErrEl.textContent = 'Could not reach the server. Check your connection and try again.';
        loginErrEl.hidden = false;
      }
    }
    loginBtn.disabled = false;
    loginBtn.textContent = 'Sign in';
  });

  // Create Account
  registerForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAllErrors();

    const username = (regUserEl.value || '').trim();
    const email = (regEmailEl.value || '').trim().toLowerCase();
    const password = regPassEl.value || '';
    const password2 = regPass2El.value || '';

    let bad = false;
    if (/\d/.test(username) || !USERNAME_RE.test(username)) {
      setFieldError('reg', 'username', 'Username must be 3–50 characters with NO numbers (0–9).');
      bad = true;
    }
    if (!GMAIL_RE.test(email)) {
      setFieldError('reg', 'email', 'Only valid @gmail.com addresses can be saved.');
      bad = true;
    }
    const pwErr = checkStrongPassword(password, username);
    if (pwErr) {
      setFieldError('reg', 'password', pwErr);
      bad = true;
    }
    if (password !== password2) {
      setFieldError('reg', 'password2', 'Passwords do not match.');
      bad = true;
    }
    if (bad) {
      if (regErrEl) {
        regErrEl.textContent = 'Please complete all account requirements highlighted in red.';
        regErrEl.hidden = false;
      }
      return;
    }

    regBtn.disabled = true;
    regBtn.textContent = 'Creating account…';
    try {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, password }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        window.location.replace('/');
        return;
      }
      applyServerFieldErrors('reg', data);
      if (regErrEl) {
        regErrEl.textContent = data.error || 'Could not create account.';
        regErrEl.hidden = false;
      }
    } catch {
      if (regErrEl) {
        regErrEl.textContent = 'Could not reach the server. Make sure Flask is running.';
        regErrEl.hidden = false;
      }
    }
    regBtn.disabled = false;
    regBtn.textContent = 'Create Account & Sign in';
  });

  function renderRecoveryInboxNotice(email, code) {
    if (!forgotInboxNoticeEl) return;
    forgotInboxNoticeEl.innerHTML = '';
    if (!code) {
      forgotInboxNoticeEl.hidden = true;
      return;
    }
    const textWrap = document.createElement('span');
    textWrap.textContent = `Gmail Recovery Inbox (${email}): Verification code `;
    const strong = document.createElement('strong');
    strong.textContent = code;
    textWrap.appendChild(strong);

    const fillBtn = document.createElement('button');
    fillBtn.type = 'button';
    fillBtn.className = 'btn-sm';
    fillBtn.textContent = 'Fill Code';
    fillBtn.addEventListener('click', () => {
      if (forgotCodeEl) forgotCodeEl.value = code;
      forgotNewPwEl?.focus();
    });

    forgotInboxNoticeEl.appendChild(textWrap);
    forgotInboxNoticeEl.appendChild(fillBtn);
    forgotInboxNoticeEl.hidden = false;
  }

  async function requestRecoveryCode(username, email) {
    if (forgotInboxNoticeEl) forgotInboxNoticeEl.hidden = true;
    forgotBtn.disabled = true;
    forgotBtn.textContent = 'Sending code…';
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        forgotStep = 2;
        if (forgotStep2Wrap) forgotStep2Wrap.hidden = false;
        forgotBtn.textContent = 'Verify & Reset Password';
        if (forgotSuccessEl) {
          forgotSuccessEl.textContent = data.message || `Verification code ready for ${data.maskedEmail || email}.`;
          forgotSuccessEl.hidden = false;
        }
        if (data.recoveryCode) {
          renderRecoveryInboxNotice(data.maskedEmail || email, data.recoveryCode);
        }
        forgotCodeEl?.focus();
        forgotBtn.disabled = false;
        return;
      }
      applyServerFieldErrors('forgot', data);
      if (forgotErrEl) {
        forgotErrEl.textContent = data.error || 'Could not start password recovery.';
        forgotErrEl.hidden = false;
      }
    } catch {
      if (forgotErrEl) {
        forgotErrEl.textContent = 'Could not reach the server.';
        forgotErrEl.hidden = false;
      }
    }
    forgotBtn.disabled = false;
    forgotBtn.textContent = forgotStep === 2 ? 'Verify & Reset Password' : 'Send Recovery Code';
  }

  forgotResendBtn?.addEventListener('click', () => {
    clearAllErrors();
    const username = (forgotUserEl.value || '').trim();
    const email = (forgotEmailEl.value || '').trim().toLowerCase();
    if (!/\d/.test(username) && USERNAME_RE.test(username) && GMAIL_RE.test(email)) {
      void requestRecoveryCode(username, email);
    } else if (forgotErrEl) {
      forgotErrEl.textContent = 'Enter a valid username and @gmail.com email first.';
      forgotErrEl.hidden = false;
    }
  });

  // Forgot Password (2 steps)
  forgotForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAllErrors();
    if (forgotSuccessEl) forgotSuccessEl.hidden = true;

    const username = (forgotUserEl.value || '').trim();
    const email = (forgotEmailEl.value || '').trim().toLowerCase();

    let bad = false;
    if (/\d/.test(username) || !USERNAME_RE.test(username)) {
      setFieldError('forgot', 'username', 'Enter your username (3–50 characters, no numbers).');
      bad = true;
    }
    if (!GMAIL_RE.test(email)) {
      setFieldError('forgot', 'email', 'Enter your registered @gmail.com address.');
      bad = true;
    }
    if (bad) {
      if (forgotErrEl) {
        forgotErrEl.textContent = 'Check the highlighted fields above.';
        forgotErrEl.hidden = false;
      }
      return;
    }

    if (forgotStep === 1) {
      await requestRecoveryCode(username, email);
      return;
    }

    // Step 2: Verify 6-digit code & update password
    const code = (forgotCodeEl.value || '').trim();
    const newPassword = forgotNewPwEl.value || '';
    const newPassword2 = forgotNewPw2El.value || '';

    let step2Bad = false;
    if (!/^\d{6}$/.test(code)) {
      setFieldError('forgot', 'code', 'Enter the 6-digit verification code.');
      step2Bad = true;
    }
    const npErr = checkStrongPassword(newPassword, username);
    if (npErr) {
      setFieldError('forgot', 'newPassword', npErr);
      step2Bad = true;
    }
    if (newPassword !== newPassword2) {
      setFieldError('forgot', 'newPassword2', 'New passwords do not match.');
      step2Bad = true;
    }
    if (step2Bad) {
      if (forgotErrEl) {
        forgotErrEl.textContent = 'Please fix the highlighted recovery field(s).';
        forgotErrEl.hidden = false;
      }
      return;
    }

    forgotBtn.disabled = true;
    forgotBtn.textContent = 'Updating password…';
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, code, newPassword }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        forgotStep = 1;
        if (forgotStep2Wrap) forgotStep2Wrap.hidden = true;
        if (forgotInboxNoticeEl) forgotInboxNoticeEl.hidden = true;
        forgotCodeEl.value = '';
        forgotNewPwEl.value = '';
        forgotNewPw2El.value = '';
        forgotBtn.textContent = 'Send Recovery Code';
        forgotBtn.disabled = false;
        switchTab('login');
        if (loginUserEl) loginUserEl.value = username;
        if (loginEmailEl) loginEmailEl.value = email;
        if (loginSuccessEl) {
          loginSuccessEl.textContent = data.message || 'Password updated! Sign in with your new password.';
          loginSuccessEl.hidden = false;
        }
        return;
      }
      applyServerFieldErrors('forgot', data);
      if (forgotErrEl) {
        forgotErrEl.textContent = data.error || 'Could not reset password.';
        forgotErrEl.hidden = false;
      }
    } catch {
      if (forgotErrEl) {
        forgotErrEl.textContent = 'Could not reach the server.';
        forgotErrEl.hidden = false;
      }
    }
    forgotBtn.disabled = false;
    forgotBtn.textContent = 'Verify & Reset Password';
  });
})();
