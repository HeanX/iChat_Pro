document.querySelectorAll('[data-email-code-url]').forEach((button) => {
  let cooldownTimer = null;
  const storageKey = `ichat_email_code_cd:${button.dataset.emailCodeUrl || ''}`;

  function saveCooldownDeadline(deadlineMs) {
    try {
      if (deadlineMs > Date.now()) {
        window.sessionStorage.setItem(storageKey, String(deadlineMs));
      } else {
        window.sessionStorage.removeItem(storageKey);
      }
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }

  function readRemainingCooldown() {
    try {
      const raw = Number(window.sessionStorage.getItem(storageKey) || '0');
      if (!Number.isFinite(raw) || raw <= Date.now()) {
        window.sessionStorage.removeItem(storageKey);
        return 0;
      }
      return Math.ceil((raw - Date.now()) / 1000);
    } catch {
      return 0;
    }
  }

  function startCooldown(seconds, persist = true) {
    let remaining = Math.max(1, Math.ceil(seconds));
    if (persist) {
      saveCooldownDeadline(Date.now() + remaining * 1000);
    }
    button.disabled = true;
    button.textContent = `${remaining}s 后重发`;
    window.clearInterval(cooldownTimer);
    cooldownTimer = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        window.clearInterval(cooldownTimer);
        cooldownTimer = null;
        saveCooldownDeadline(0);
        button.disabled = false;
        button.textContent = '重新发送';
      } else {
        button.textContent = `${remaining}s 后重发`;
      }
    }, 1000);
  }

  const savedRemaining = readRemainingCooldown();
  if (savedRemaining > 0) {
    startCooldown(savedRemaining, false);
  }

  button.addEventListener('click', async () => {
    const form = button.form;
    const email = form.elements.namedItem('email');
    if (email && !email.reportValidity()) return;

    const status = form.querySelector('[data-email-code-status]');
    const payload = new URLSearchParams({
      csrfmiddlewaretoken: form.elements.namedItem('csrfmiddlewaretoken').value,
    });
    if (email) payload.set('email', email.value.trim());

    const defaultLabel = button.textContent.trim() || '发送验证码';
    button.disabled = true;
    button.textContent = '发送中…';
    status.hidden = false;
    status.classList.remove('is-success', 'is-error');
    status.textContent = '正在发送验证码…';

    let sentOk = false;
    try {
      const response = await fetch(button.dataset.emailCodeUrl, {
        method: 'POST',
        body: payload,
        credentials: 'same-origin',
      });
      const result = await response.json();
      status.textContent = result.message || '暂时无法发送验证码，请稍后重试。';
      if (response.ok) {
        sentOk = true;
        status.classList.add('is-success');
        startCooldown(60);
        form.elements.namedItem('code')?.focus();
      } else {
        status.classList.add('is-error');
      }
    } catch {
      status.classList.add('is-error');
      status.textContent = '暂时无法发送验证码，请稍后重试。';
    } finally {
      if (!sentOk) {
        button.disabled = false;
        button.textContent = defaultLabel;
      }
    }
  });
});
