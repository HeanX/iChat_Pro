(() => {
  const panel = document.getElementById('scan-panel');
  const loginForm = document.getElementById('login-form');
  const qrFrame = panel?.querySelector('.login-qr-frame');
  const image = document.getElementById('qr-login-image');
  const status = document.getElementById('qr-login-status');
  const code = document.getElementById('qr-login-code');
  const refresh = document.getElementById('qr-login-refresh');
  const rememberMe = document.getElementById('qr-remember-me');
  const waitingMessage = '等待手机确认，二维码两分钟内有效。';
  const pageExpired = new Error('登录页面已失效，请重新加载页面。');

  let controller = null;
  let timer = null;
  let isActiveTab = false;
  let isStarting = false;
  let pendingAutoRefresh = false;
  let lastIssuedAt = 0;
  let currentExpiresAt = 0;
  let rapidAutoRefreshCount = 0;

  function hasDisplayedQr() {
    return !image.hidden && Boolean(image.getAttribute('src'));
  }

  function setStale(stale) {
    qrFrame?.classList.toggle('is-stale', stale);
  }

  function clearImage() {
    setStale(false);
    image.hidden = true;
    image.removeAttribute('src');
    code.hidden = true;
  }

  function setRefreshing(loading) {
    refresh.disabled = loading;
    refresh.classList.toggle('is-loading', loading);
  }

  function stop() {
    window.clearTimeout(timer);
    timer = null;
    controller?.abort();
    controller = null;
    isStarting = false;
    setRefreshing(false);
  }

  function handleExpiry() {
    if (!isActiveTab) {
      stop();
      return;
    }
    if (document.hidden) {
      stop();
      pendingAutoRefresh = true;
      return;
    }

    const elapsed = Date.now() - lastIssuedAt;
    if (elapsed < 5000) {
      rapidAutoRefreshCount += 1;
    } else {
      rapidAutoRefreshCount = 0;
    }

    if (rapidAutoRefreshCount >= 3) {
      currentExpiresAt = 0;
      pendingAutoRefresh = false;
      stop();
      setStale(true);
      status.textContent = '二维码自动刷新受限，请点击刷新二维码重试。';
      return;
    }

    start({ auto: true });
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
      handleExpiry();
      return;
    }
    timer = window.setTimeout(() => poll(challenge, active), Math.min(timeLeft, 1500));
  }

  async function poll(challenge, active) {
    if (Date.now() >= challenge.expiresAt) {
      handleExpiry();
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
        handleExpiry();
        return;
      }
      status.textContent = waitingMessage;
    } catch (error) {
      if (active.signal.aborted) return;
      if (error === pageExpired) {
        currentExpiresAt = 0;
        pendingAutoRefresh = false;
        stop();
        clearImage();
        status.textContent = error.message;
        return;
      }
      status.textContent = '连接暂时中断，正在重试。';
    }

    schedule(challenge, active);
  }

  async function start(options = {}) {
    const isAuto = Boolean(options.auto);
    if (!isAuto) {
      rapidAutoRefreshCount = 0;
    }
    pendingAutoRefresh = false;
    currentExpiresAt = 0;

    const keepCurrentQr = hasDisplayedQr();
    stop();
    if (!keepCurrentQr) {
      clearImage();
      status.textContent = '正在生成二维码…';
    }

    const active = new AbortController();
    controller = active;
    isStarting = true;
    setRefreshing(true);

    try {
      const result = await post(panel.dataset.qrStart, {}, active.signal);
      if (active.signal.aborted) return;
      if (result.status === 'authenticated') {
        window.location.assign(result.redirect);
        return;
      }

      // Swap QR image and 6-digit verification code atomically without hiding either.
      setStale(false);
      image.src = result.image;
      image.hidden = false;
      code.querySelector('strong').textContent = result.code;
      code.hidden = false;
      status.textContent = waitingMessage;
      lastIssuedAt = Date.now();
      const ttlSeconds = Number(result.expires_in);
      currentExpiresAt = lastIssuedAt + (Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 120) * 1000;

      schedule({
        token: result.token,
        expiresAt: currentExpiresAt,
      }, active);
    } catch (error) {
      if (active.signal.aborted) return;
      currentExpiresAt = 0;
      if (error === pageExpired) {
        clearImage();
        status.textContent = error.message;
      } else {
        if (hasDisplayedQr()) setStale(true);
        status.textContent = isAuto
          ? '二维码已失效，自动刷新失败，请点击刷新二维码重试。'
          : '二维码刷新失败，请点击刷新二维码重试。';
      }
    } finally {
      if (!active.signal.aborted) {
        isStarting = false;
        setRefreshing(false);
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !isActiveTab || isStarting) return;
    if (pendingAutoRefresh || (currentExpiresAt > 0 && Date.now() >= currentExpiresAt)) {
      start({ auto: true });
    }
  });

  refresh.addEventListener('click', () => start({ auto: false }));
  window.iChatQrLogin = {
    setActive(isActive) {
      isActiveTab = Boolean(isActive);
      if (isActiveTab) {
        start({ auto: false });
      } else {
        pendingAutoRefresh = false;
        currentExpiresAt = 0;
        stop();
        clearImage();
      }
    },
  };
})();
