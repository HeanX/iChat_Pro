// The Android host only exposes this channel to the configured chat origin.
(() => {
  const channel = window.IChatNative;
  if (!channel) return;
  const pending = new Map();
  let sequence = 0;
  channel.onmessage = event => {
    const result = JSON.parse(event.data);
    const resolve = pending.get(result.id);
    if (resolve) resolve(result);
    else if (result.ok && result.value?.sourceToken) {
      void call('closeSource', { sourceToken: result.value.sourceToken });
    }
    else if (result.ok && result.value?.token) {
      // A document picker can outlive its JS timeout. Close its native stream
      // even though the original caller has already stopped waiting.
      void call('release', { token: result.value.token });
    }
  };
  function call(op, args = {}, signal) {
    return new Promise(resolve => {
      if (signal?.aborted) {
        resolve({ ok: false, code: 'aborted' });
        return;
      }
      const id = ++sequence;
      const finish = result => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        pending.delete(id);
        resolve(result);
      };
      const abort = () => finish({ ok: false, code: 'aborted' });
      const fail = () => finish({ ok: false, code: 'expired' });
      const timer = setTimeout(() => {
        fail();
        if (op === 'pickSource') void call('cancelSourcePick', { requestId: id });
      }, op === 'pickSaveTarget' || op === 'pickSource' ? 300000 : 60000);
      pending.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      try { channel.postMessage(JSON.stringify({ ...args, op, id })); }
      catch (_) { fail(); }
    });
  }
  window.iChatAndroid = {
    files: {
      ...Object.fromEntries(['pickSaveTarget', 'writeChunk', 'seal', 'release', 'pickSource', 'closeSource']
        .map(name => [name, args => call(name, args)])),
      readChunk: ({ sourceToken, offset }, signal) => call('readChunk', { sourceToken, offset }, signal),
    },
    permission: manual => call('permission', { manual }),
    notify: conversation => call('notify', { conversation }),
    listen(account, onClick) {
      const consume = async () => {
        const result = await call('ready', { account });
        if (result.ok && result.value > 0) await onClick({ conversationId: result.value });
      };
      window.addEventListener('ichat:notification-click', consume);
      void consume();
      void call('supportsOpen').then(result => {
        this.files.supportsOpen = result.ok && result.value === true;
      });
    }
  };
})();
