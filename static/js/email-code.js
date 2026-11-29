document.querySelectorAll('[data-email-code-url]').forEach((button) => {
  button.addEventListener('click', async () => {
    const form = button.form;
    const email = form.elements.namedItem('email');
    if (email && !email.reportValidity()) return;

    const status = form.querySelector('[data-email-code-status]');
    const payload = new URLSearchParams({
      csrfmiddlewaretoken: form.elements.namedItem('csrfmiddlewaretoken').value,
    });
    if (email) payload.set('email', email.value.trim());

    button.disabled = true;
    status.hidden = false;
    status.textContent = '正在发送验证码…';
    try {
      const response = await fetch(button.dataset.emailCodeUrl, {
        method: 'POST',
        body: payload,
        credentials: 'same-origin',
      });
      const result = await response.json();
      status.textContent = result.message || '暂时无法发送验证码，请稍后重试。';
      if (response.ok) form.elements.namedItem('code').focus();
    } catch {
      status.textContent = '暂时无法发送验证码，请稍后重试。';
    } finally {
      button.disabled = false;
    }
  });
});
