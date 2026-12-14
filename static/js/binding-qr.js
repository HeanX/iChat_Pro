// Pairing QR data stays on this device. Only parse our versioned six-digit format.
(() => {
  const prefix = 'ichat:bind:1:';
  let generation = 0, stream, timer, startupTimer, video;
  let resumeScan = null, paused = false;
  function stop() {
    resumeScan = null;
    paused = false;
    generation++;
    clearTimeout(timer);
    clearTimeout(startupTimer);
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (video) {
      video.srcObject = null;
      video.hidden = true;
    }
  }

  function draw(canvas, digits) {
    const qr = window.qrcode(0, 'M');
    qr.addData(prefix + digits);
    qr.make();
    const n = qr.getModuleCount();
    canvas.width = canvas.height = (n + 8) * 8;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#102440';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (qr.isDark(y, x)) ctx.fillRect((x + 4) * 8, (y + 4) * 8, 8, 8);
    }
  }

  async function scan(target, accept, failed) {
    stop();
    resumeScan = () => scan(target, accept, failed);
    video = target;
    const current = generation;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    function fail() {
      if (generation !== current) return;
      stop();
      failed();
    }
    function tick() {
      if (generation !== current) return;
      if (!stream.getVideoTracks().some(track => track.readyState === 'live')) return fail();
      try {
        if (video.readyState >= 2 && video.videoWidth) {
          const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = video.videoWidth * scale;
          canvas.height = video.videoHeight * scale;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const data = window.jsQR(frame.data, frame.width, frame.height)?.data;
          if (data?.startsWith(prefix) && /^\d{6}$/.test(data.slice(prefix.length))) {
            stop();
            accept(data.slice(prefix.length));
            return;
          }
        }
        timer = setTimeout(tick, 180);
      } catch { fail(); }
    }
    try {
      startupTimer = setTimeout(fail, 20000);
      const camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      if (generation !== current) return camera.getTracks().forEach(track => track.stop());
      stream = camera;
      for (const track of stream.getVideoTracks()) track.addEventListener('ended', fail, { once: true });
      video.srcObject = stream;
      video.hidden = false;
      await video.play();
      if (generation !== current) return;
      clearTimeout(startupTimer);
      tick();
    } catch { fail(); }
  }
  function pause() {
    if (!resumeScan || paused) return;
    const resume = resumeScan;
    stop();
    resumeScan = resume;
    paused = true;
  }
  function resume() {
    if (paused && !document.hidden && resumeScan) void resumeScan();
  }
  document.addEventListener('visibilitychange', () => document.hidden ? pause() : resume());
  window.addEventListener('pagehide', event => event.persisted ? pause() : stop());
  window.addEventListener('pageshow', resume);
  window.iChatBindingQR = { draw, scan, stop };
})();
