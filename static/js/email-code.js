document.querySelectorAll('[data-email-code-url]').forEach((button) => {
  let cooldownTimer = null;

  function startCooldown(seconds) {
    let remaining = seconds;
    button.disabled = true;
    button.textContent = `${remaining}s 后重发`;
    window.clearInterval(cooldownTimer);
    cooldownTimer = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        window.clearInterval(cooldownTimer);
        cooldownTimer = null;
        button.disabled = false;
        button.textContent = '重新发送';
      } else {
        button.textContent = `${remaining}s 后重发`;
      }
    }, 1000);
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
