(() => {
  const panel = document.getElementById('scan-panel');
  const loginForm = document.getElementById('login-form');
  const image = document.getElementById('qr-login-image');
  const status = document.getElementById('qr-login-status');
  const code = document.getElementById('qr-login-code');
  const refresh = document.getElementById('qr-login-refresh');
  const rememberMe = document.getElementById('qr-remember-me');
  const waitingMessage = '等待手机确认，二维码两分钟内有效。';
  const pageExpired = new Error('登录页面已失效，请重新加载页面。');
  let controller;
  let timer;

  function clearImage() {
    image.hidden = true;
    image.removeAttribute('src');
    code.hidden = true;
  }

  function stop() {
    window.clearTimeout(timer);
    controller?.abort();
    controller = null;
  }

  function showExpired() {
    stop();
    clearImage();
    status.textContent = '二维码已失效，请刷新后重新扫描。';
  }

  async function post(url, fields, signal) {
    const response = await fetch(url, {
      method: 'POST',
      mode: 'same-origin',
      headers: { 'X-CSRFToken': loginForm.elements.csrfmiddlewaretoken.value },
      body: new URLSearchParams({ next: loginForm.elements.next.value, ...fields }),
      signal,
    });
    if (response.status === 403) throw pageExpired;
    if (!response.ok && response.status !== 410) throw new Error('QR login request failed');
    return response.json();
  }

  function schedule(challenge, active) {
    if (active.signal.aborted) return;
    const timeLeft = challenge.expiresAt - Date.now();
    if (timeLeft <= 0) {
      showExpired();
      return;
    }
    timer = window.setTimeout(() => poll(challenge, active), Math.min(timeLeft, 1500));
  }

  async function poll(challenge, active) {
    if (Date.now() >= challenge.expiresAt) {
      showExpired();
      return;
    }

    try {
      const result = await post(panel.dataset.qrStatus, {
        token: challenge.token,
        remember_me: rememberMe.checked ? '1' : '0',
      }, active.signal);
      if (active.signal.aborted) return;

      if (result.status === 'authenticated') {
        stop();
        window.location.assign(result.redirect);
        return;
      }
      if (result.status === 'expired') {
        showExpired();
        return;
      }
      status.textContent = waitingMessage;
    } catch (error) {
      if (active.signal.aborted) return;
      status.textContent = error === pageExpired
        ? error.message
        : '连接暂时中断，正在重试。';
    }

    schedule(challenge, active);
  }

  async function start() {
    stop();
    clearImage();
    const active = new AbortController();
    controller = active;
    refresh.disabled = true;
    status.textContent = '正在生成二维码…';
    try {
      const result = await post(panel.dataset.qrStart, {}, active.signal);
      if (active.signal.aborted) return;
      if (result.status === 'authenticated') {
        window.location.assign(result.redirect);
        return;
      }
      image.src = result.image;
      image.hidden = false;
      code.querySelector('strong').textContent = result.code;
      code.hidden = false;
      status.textContent = waitingMessage;
      schedule({
        token: result.token,
        expiresAt: Date.now() + result.expires_in * 1000,
      }, active);
    } catch (error) {
      if (active.signal.aborted) return;
      status.textContent = error === pageExpired
        ? error.message
        : '二维码生成失败，请刷新重试。';
    } finally {
      if (!active.signal.aborted) refresh.disabled = false;
    }
  }

  refresh.addEventListener('click', start);
  window.iChatQrLogin = {
    setActive(isActive) {
      if (isActive) {
        start();
      } else {
        stop();
        clearImage();
      }
    },
  };
})();
