// Message Bubbles, File Cards & Image Viewer Component (extracted from static/js/chat.js)

// ============================================================================
// Message group meta & bubble rendering
// ============================================================================

function getMessageGroupMetaNew(msgs, index, conv) {
  const msg = msgs[index];
  if (!msg || msg.isSystem) return { isConsecutive: false, isFirstInGroup: true, isLastInGroup: true };
  const prev = msgs[index - 1];
  const next = msgs[index + 1];
  const key = msg.isSelf ? "self" : (msg.sender || "peer");
  const prevKey = prev && !prev.isSystem ? (prev.isSelf ? "self" : (prev.sender || "peer")) : null;
  const nextKey = next && !next.isSystem ? (next.isSelf ? "self" : (next.sender || "peer")) : null;
  return {
    isConsecutive: Boolean(prevKey && prevKey === key),
    isFirstInGroup: !prevKey || prevKey !== key,
    isLastInGroup: !nextKey || nextKey !== key,
  };
}

function loadFileImagePreview(cacheKey, fileId, convType, algorithm) {
  const cached = filePreviewCache.get(cacheKey);
  if (cached) {
    filePreviewCache.delete(cacheKey);
    filePreviewCache.set(cacheKey, cached);
    return cached.promise;
  }
  const entry = { bytes: null };
  entry.promise = window.iChatFileTransfer.fetchAndDecryptFile(Number(fileId), convType, algorithm).then(result => {
    if (!result?.blob?.type.startsWith('image/')) throw new Error('not_image');
    if (filePreviewCache.get(cacheKey) === entry) {
      entry.bytes = result.blob.size;
      const loaded = [...filePreviewCache].filter(([, item]) => item.bytes !== null);
      let bytes = loaded.reduce((sum, [, item]) => sum + item.bytes, 0);
      while (loaded.length > FILE_PREVIEW_CACHE_MAX_ENTRIES || bytes > FILE_PREVIEW_CACHE_MAX_BYTES) {
        const [oldKey, oldEntry] = loaded.shift();
        filePreviewCache.delete(oldKey);
        bytes -= oldEntry.bytes;
      }
    }
    return result;
  }).catch(error => {
    if (filePreviewCache.get(cacheKey) === entry) filePreviewCache.delete(cacheKey);
    throw error;
  });
  filePreviewCache.set(cacheKey, entry);
  return entry.promise;
}

function applyImagePreviewToBubble(div, fileId, convType) {
  var frame = div.querySelector('.file-image-frame');
  if (!frame || !fileId) return;
  var msgId = div.querySelector('.message-bubble-custom') && div.querySelector('.message-bubble-custom').getAttribute('data-message-id');
  var msg = findLoadedMessageById(msgId);

  function renderLoaded({ blob }) {
    if (!frame.isConnected) return;
    frame.classList.remove('is-loading', 'is-error');
    frame.classList.add('is-loaded');
    const img = document.createElement('img');
    img.className = 'file-image-preview-img';
    img.alt = '';
    const url = URL.createObjectURL(blob);
    const release = () => URL.revokeObjectURL(url);
    img.addEventListener('load', release, { once: true });
    img.addEventListener('error', release, { once: true });
    frame.replaceChildren(img);
    img.src = url;
  }

  function renderError(message) {
    frame.onclick = null;
    frame.classList.remove('is-loading');
    frame.classList.add('is-error');
    frame.innerHTML =
      '<button type="button" class="file-image-retry">' +
        '<i data-lucide="download" class="w-4 h-4"></i>' +
        '<span>' + escapeHtml(message || 'Download') + '</span>' +
      '</button>';
    var retry = frame.querySelector('.file-image-retry');
    if (retry) {
      retry.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        applyImagePreviewToBubble(div, fileId, convType);
      });
    }
    if (window.lucide && window.lucide.createIcons) lucide.createIcons({ nodes: frame.querySelectorAll('[data-lucide]') });
  }

  var expectedAlgorithm = div.dataset?.fileKeyAlgorithm;
  var cacheKey = expectedAlgorithm ? String(fileId) + ':' + expectedAlgorithm : String(fileId);
  frame.classList.add('is-loading');
  frame.innerHTML =
    '<div class="file-image-loading">' +
      '<i data-lucide="loader-2" class="w-6 h-6 animate-spin"></i>' +
    '</div>';
  if (window.lucide && window.lucide.createIcons) lucide.createIcons({ nodes: frame.querySelectorAll('[data-lucide]') });

  if (!window.iChatFileTransfer || !window.iChatFileTransfer.fetchAndDecryptFile) {
    renderError('Download');
    return;
  }

  frame.onclick = async function (event) {
    if (!frame.classList.contains('is-loaded')) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const { blob, metadata } = await loadFileImagePreview(cacheKey, fileId, convType, expectedAlgorithm);
      if (frame.isConnected && !frame.closest('#chat-window-container.hidden, #active-chat-window.hidden')) {
        openImagePreviewViewer({ fileId, blob, metadata, message: msg });
      }
    } catch (error) {
      if (frame.isConnected) renderError('Retry');
    }
  };
  loadFileImagePreview(cacheKey, fileId, convType, expectedAlgorithm).then(renderLoaded).catch(error => {
    console.error('Image preview failed:', error);
    if (frame.isConnected) renderError('Retry');
  });
}

function ensureImagePreviewViewer() {
  var viewer = document.getElementById('image-preview-viewer');
  if (viewer) return viewer;

  viewer = document.createElement('div');
  viewer.id = 'image-preview-viewer';
  viewer.className = 'image-preview-viewer hidden';
  viewer.innerHTML =
    '<div class="image-preview-scrim" data-image-viewer-close></div>' +
    '<div class="image-preview-toolbar" role="toolbar" aria-label="Image actions">' +
      '<button type="button" class="image-preview-action" data-image-viewer-share title="Share"><i data-lucide="forward" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-download title="Download"><i data-lucide="download" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-rotate title="Rotate"><i data-lucide="rotate-ccw" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-zoom title="Zoom"><i data-lucide="zoom-in" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-close title="Close"><i data-lucide="x" class="w-5 h-5"></i></button>' +
    '</div>' +
    '<div class="image-preview-stage">' +
      '<img class="image-preview-full" alt="">' +
    '</div>' +
    '<div class="image-preview-zoom-panel hidden">' +
      '<i data-lucide="zoom-out" class="w-5 h-5"></i>' +
      '<input type="range" min="1" max="3" step="0.01" value="1" class="image-preview-zoom-range" data-image-viewer-zoom-range>' +
      '<i data-lucide="zoom-in" class="w-5 h-5"></i>' +
    '</div>';
  document.body.appendChild(viewer);

  viewer.addEventListener('click', function (event) {
    if (event.target.closest('[data-image-viewer-close]')) {
      closeImagePreviewViewer();
      return;
    }
    if (event.target.closest('[data-image-viewer-download]')) {
      downloadActiveImageViewer();
      return;
    }
    if (event.target.closest('[data-image-viewer-rotate]')) {
      rotateActiveImageViewer();
      return;
    }
    if (event.target.closest('[data-image-viewer-zoom]')) {
      toggleImageViewerZoomPanel();
      return;
    }
    if (event.target.closest('[data-image-viewer-share]')) {
      shareActiveImageViewer();
    }
  });

  var zoomRange = viewer.querySelector('[data-image-viewer-zoom-range]');
  if (zoomRange) {
    zoomRange.addEventListener('input', function () {
      setActiveImageViewerScale(parseFloat(zoomRange.value) || 1);
    });
  }

  var previewStage = viewer.querySelector('.image-preview-stage');
  if (previewStage) {
    previewStage.addEventListener('wheel', handleImageViewerWheel, { passive: false });
  }

  var previewImage = viewer.querySelector('.image-preview-full');
  if (previewImage) {
    previewImage.setAttribute('draggable', 'false');
    previewImage.addEventListener('pointerdown', startImageViewerPan);
    previewImage.addEventListener('dragstart', function (event) {
      event.preventDefault();
    });
  }

  document.addEventListener('keydown', function (event) {
    if (!activeImageViewer) return;
    if (event.key === 'Escape') closeImagePreviewViewer();
    if (event.key === '+' || event.key === '=') bumpActiveImageViewerScale(0.2);
    if (event.key === '-' || event.key === '_') bumpActiveImageViewerScale(-0.2);
    if (event.key === 'r' || event.key === 'R') rotateActiveImageViewer();
  });

  return viewer;
}

function updateImageViewerTransform() {
  if (!activeImageViewer) return;
  var viewer = document.getElementById('image-preview-viewer');
  var image = viewer && viewer.querySelector('.image-preview-full');
  if (!image) return;
  var offsetX = Number(activeImageViewer.offsetX) || 0;
  var offsetY = Number(activeImageViewer.offsetY) || 0;
  image.style.transform = 'translate(' + offsetX + 'px, ' + offsetY + 'px) rotate(' + activeImageViewer.rotation + 'deg) scale(' + activeImageViewer.scale + ')';
  viewer.classList.toggle('is-zoomed', activeImageViewer.scale > 1);
  viewer.classList.toggle('is-panning', Boolean(activeImageViewer.isPanning));
  var zoomRange = viewer.querySelector('[data-image-viewer-zoom-range]');
  if (zoomRange && document.activeElement !== zoomRange) {
    zoomRange.value = String(activeImageViewer.scale);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function startImageViewerPan(event) {
  if (!activeImageViewer || event.button > 0) return;
  var image = event.currentTarget;
  event.preventDefault();
  activeImageViewer.isPanning = true;
  activeImageViewer.panStartX = event.clientX;
  activeImageViewer.panStartY = event.clientY;
  activeImageViewer.panOriginX = Number(activeImageViewer.offsetX) || 0;
  activeImageViewer.panOriginY = Number(activeImageViewer.offsetY) || 0;
  if (image.setPointerCapture) {
    image.setPointerCapture(event.pointerId);
  }
  image.addEventListener('pointermove', moveImageViewerPan);
  image.addEventListener('pointerup', stopImageViewerPan);
  image.addEventListener('pointercancel', stopImageViewerPan);
  updateImageViewerTransform();
}

function moveImageViewerPan(event) {
  if (!activeImageViewer || !activeImageViewer.isPanning) return;
  event.preventDefault();
  activeImageViewer.offsetX = activeImageViewer.panOriginX + event.clientX - activeImageViewer.panStartX;
  activeImageViewer.offsetY = activeImageViewer.panOriginY + event.clientY - activeImageViewer.panStartY;
  updateImageViewerTransform();
}

function stopImageViewerPan(event) {
  var image = event.currentTarget;
  if (activeImageViewer) {
    activeImageViewer.isPanning = false;
    activeImageViewer.panStartX = 0;
    activeImageViewer.panStartY = 0;
    activeImageViewer.panOriginX = 0;
    activeImageViewer.panOriginY = 0;
  }
  if (image && image.hasPointerCapture && image.hasPointerCapture(event.pointerId)) {
    image.releasePointerCapture(event.pointerId);
  }
  if (image) {
    image.removeEventListener('pointermove', moveImageViewerPan);
    image.removeEventListener('pointerup', stopImageViewerPan);
    image.removeEventListener('pointercancel', stopImageViewerPan);
  }
  updateImageViewerTransform();
}

function handleImageViewerWheel(event) {
  if (!activeImageViewer) return;
  if (event.target.closest('.image-preview-toolbar, .image-preview-zoom-panel')) return;
  event.preventDefault();
  var factor = Math.pow(1.0015, -event.deltaY);
  setActiveImageViewerScale(activeImageViewer.scale * factor);
}

function imageViewerFilename() {
  if (!activeImageViewer) return 'image';
  var name = activeImageViewer.metadata && activeImageViewer.metadata.original_name;
  return name || ('image-' + activeImageViewer.fileId + '.png');
}

function openImagePreviewViewer(payload) {
  var viewer = ensureImagePreviewViewer();
  var image = viewer.querySelector('.image-preview-full');
  var zoomPanel = viewer.querySelector('.image-preview-zoom-panel');
  var zoomRange = viewer.querySelector('[data-image-viewer-zoom-range]');
  if (activeImageViewer?.url) URL.revokeObjectURL(activeImageViewer.url);
  const url = URL.createObjectURL(payload.blob);
  activeImageViewer = {
    fileId: payload.fileId,
    url,
    blob: payload.blob,
    metadata: payload.metadata || {},
    message: payload.message || null,
    rotation: 0,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    isPanning: false,
  };
  image.src = url;
  if (zoomPanel) zoomPanel.classList.add('hidden');
  if (zoomRange) zoomRange.value = '1';
  viewer.classList.remove('hidden');
  document.body.classList.add('image-preview-open');
  updateImageViewerTransform();
  if (window.lucide && window.lucide.createIcons) {
    window.lucide.createIcons({ nodes: viewer.querySelectorAll('[data-lucide]') });
  }
}

function closeImagePreviewViewer() {
  var viewer = document.getElementById('image-preview-viewer');
  if (viewer) {
    viewer.classList.add('hidden');
    viewer.classList.remove('is-panning');
    viewer.querySelector('.image-preview-full')?.removeAttribute('src');
  }
  if (activeImageViewer?.url) URL.revokeObjectURL(activeImageViewer.url);
  document.body.classList.remove('image-preview-open');
  activeImageViewer = null;
}

// P4 T19: inside the desktop shell an <a download> is bound to the app origin,
// so where the file lands (or whether it lands at all) is up to the browser
// download manager. Both call sites already hold the decrypted Blob, so no
// re-fetch happens: the bytes are handed to the native save path when it is
// available, and the previous anchor is kept for browser builds.
// Returns {status: 'saved'|'canceled'|'unsupported'} and never rejects for the
// expected failures - the caller decides what to tell the user.
function saveOrDownloadBlob(blob, filename, url, metadata) {
  var ft = window.iChatFileTransfer;
  var native = ft && typeof ft.nativeSaveAvailable === 'function' && ft.nativeSaveAvailable();
  // A 0-byte file is legitimate and must take the native path too; only a
  // missing blob falls back to the anchor.
  if (native && blob && typeof blob.size === 'number') {
    return ft.saveBlobToDisk(blob, Object.assign({ original_name: filename }, metadata || {}))
      .then(function (save) {
        if (save && save.status === 'saved' && window.showToast) {
          window.showToast('已保存到：' + (save.fileName || filename));
        }
        return save || { status: 'canceled' };
      })
      .catch(function (err) {
        window.showToast && window.showToast(err.message || '保存失败');
        return { status: 'failed' };
      });
  }
  var a = document.createElement('a');
  var temporaryUrl = url ? null : URL.createObjectURL(blob);
  a.href = url || temporaryUrl;
  a.download = filename;
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    document.body.removeChild(a);
    if (temporaryUrl) setTimeout(() => URL.revokeObjectURL(temporaryUrl), 1000);
  }
  return Promise.resolve({ status: 'unsupported' });
}

// After a successful native save, swap the "Done" label for an opener bound to
// the saved file. Opening is addressed by the grant token from that save, so
// the renderer cannot ask the shell to open an arbitrary path. For file types
// the shell refuses to execute (installers, scripts) the hint is shown and the
// plain "Done" label stays.
function offerOpenSavedFile(btn, save) {
  btn.classList.remove('downloading');
  var previousOpen = btn.parentNode && btn.parentNode.querySelector('[data-file-open]');
  if (previousOpen) previousOpen.remove();
  // Review round 1 (BLOCKER): "Done" may only mean the bytes are on disk. A
  // canceled dialog leaves nothing behind, and a failed save must be retryable
  // rather than looking successful next to an error toast.
  if (!save || save.status !== 'saved') {
    btn.classList.remove('downloaded');
    btn.innerHTML = save && save.status === 'failed'
      ? '<i data-lucide="alert-circle" class="w-4 h-4"></i> Retry'
      : '<i data-lucide="download" class="w-4 h-4"></i> Download';
    lucide.createIcons();
    return;
  }
  btn.classList.add('downloaded');
  btn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i> Done';
  if (!save.token) {
    lucide.createIcons();
    return;
  }
  var open = document.createElement('button');
  open.type = 'button';
  open.className = 'file-open-btn';
  open.setAttribute('data-file-open', '');
  open.innerHTML = '<i data-lucide="external-link" class="w-4 h-4"></i> 打开';
  open.addEventListener('click', function (event) {
    event.preventDefault();
    event.stopPropagation();
    open.disabled = true;
    window.iChatFileTransfer.openSavedFile(save.token).then(function (result) {
      open.disabled = false;
      if (result.status === 'opened' || result.status === 'unsupported') return;
      window.showToast && window.showToast(result.reason || '打开失败');
    }).catch(function () {
      open.disabled = false;
      window.showToast && window.showToast('打开失败');
    });
  });
  btn.parentNode && btn.parentNode.appendChild(open);
  lucide.createIcons();
}

// Round 3 review (MAJOR): the "browser build keeps its Done state" rule lived
// inline inside renderFileMessageBubble, where no test could reach it. It is a
// separate function now so the branch is directly covered.
// 'unsupported' means the browser anchor already fired and the download
// manager owns the file: the button must keep the pre-T19 Done state instead of
// being reset by offerOpenSavedFile.
function applySaveResultToDownloadButton(btn, save) {
  if (save && save.status === 'unsupported') {
    btn.classList.remove('downloading');
    btn.classList.add('downloaded');
    btn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i> Done';
    lucide.createIcons();
    return;
  }
  offerOpenSavedFile(btn, save);
}

// One download path for every MIME type.
//
// Round 5 review (F2/P2): this used to live inline inside
// renderFileMessageBubble and only ran the save for non-images, so an image
// above AUTO_IMAGE_PREVIEW_LIMIT_BYTES (which renders the plain bubble rather
// than the viewer) fetched the bytes, rendered a thumbnail and reported "Done"
// without ever asking the shell to write the file. Fetch -> preview -> save,
// unconditionally; the preview is presentation, the save is the action.
// Named so the behaviour can be driven directly from tests.
function runFileDownload(btn, container, conv, fileId) {
  var fid = (btn && btn.getAttribute ? btn.getAttribute('data-file-id') : null) || fileId;
  var convType = conv ? conv.type : 'single';
  if (!window.iChatFileTransfer || !window.iChatFileTransfer.fetchAndDecryptFile) {
    window.showToast && window.showToast('File transfer module not loaded.');
    return Promise.resolve(null);
  }
  if (btn.classList.contains?.('downloading')) return Promise.resolve(null);
  btn.classList.add('downloading');
  btn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Downloading...';
  lucide.createIcons();
  return window.iChatFileTransfer.fetchAndDecryptFile(parseInt(fid, 10), convType, container?.dataset?.fileKeyAlgorithm).then(function (result) {
    if (!result || !result.blob) throw new Error('empty download');
    var previewEl = container && container.querySelector('.file-bubble-preview');
    if (previewEl && result.blob.type.indexOf('image/') === 0) {
      var img = document.createElement('img');
      var imageUrl = URL.createObjectURL(result.blob);
      img.addEventListener('load', () => URL.revokeObjectURL(imageUrl), { once: true });
      img.addEventListener('error', () => URL.revokeObjectURL(imageUrl), { once: true });
      img.src = imageUrl;
      previewEl.innerHTML = '';
      previewEl.appendChild(img);
      previewEl.classList.remove('hidden');
    }
    if (result.metadata && result.metadata.original_name && container) {
      var kindEl = container.querySelector('.file-bubble-kind');
      if (kindEl) {
        kindEl.textContent = formatMiddleEllipsisFilename(result.metadata.original_name, 28);
        kindEl.title = result.metadata.original_name;
      }
    }
    return saveOrDownloadBlob(
      result.blob,
      (result.metadata && result.metadata.original_name) || 'file',
      null,
      { fileId: parseInt(fid, 10) }
    ).then(function (save) {
      applySaveResultToDownloadButton(btn, save);
      return save;
    });
  }).catch(function (err) {
    btn.classList.remove('downloading');
    btn.innerHTML = '<i data-lucide="alert-circle" class="w-4 h-4"></i> Failed';
    lucide.createIcons();
    const status = err?.status ?? err?.details?.status;
    if (status === 401 || status === 403 || status === 404 || status === 410) {
      btn.textContent = '附件不可用';
      window.showToast?.(status === 401 ? '登录状态已失效，请重新登录。'
        : status === 403 ? '当前无权下载此附件。' : '此附件已不可用。');
      return null;
    }
    if (err?.code === 'download_resume_failed') {
      btn.textContent = '继续下载';
      window.showToast?.('下载中断，点击继续下载可复用已验证的分块。');
      return null;
    }
    console.error('File download failed:', err);
    window.showToast && window.showToast('Download failed: ' + ((err && err.message) || 'Unknown error'));
    return null;
  });
}

function downloadActiveImageViewer() {
  if (!activeImageViewer) return;
  // Round 2 review (MINOR): the earlier version appended the "open" button to
  // a detached div, so it never appeared. Round 3 (MINOR): saveOrDownloadBlob
  // already shows the "saved to" toast, so doing it again here doubled it.
  // The viewer only reports failures; the success toast is shared.
  return saveOrDownloadBlob(
    activeImageViewer.blob,
    imageViewerFilename(),
    null,
    { fileId: activeImageViewer.fileId }
  );
}

function rotateActiveImageViewer() {
  if (!activeImageViewer) return;
  activeImageViewer.rotation = (activeImageViewer.rotation - 90) % 360;
  updateImageViewerTransform();
}

function toggleImageViewerZoomPanel() {
  if (!activeImageViewer) return;
  var viewer = document.getElementById('image-preview-viewer');
  var panel = viewer && viewer.querySelector('.image-preview-zoom-panel');
  var range = viewer && viewer.querySelector('[data-image-viewer-zoom-range]');
  if (!panel) return;
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden') && range) {
    range.value = String(activeImageViewer.scale);
    range.focus();
  }
}

function setActiveImageViewerScale(scale) {
  if (!activeImageViewer) return;
  activeImageViewer.scale = Math.min(3, Math.max(1, Number(scale) || 1));
  if (activeImageViewer.scale === 1) {
    activeImageViewer.offsetX = 0;
    activeImageViewer.offsetY = 0;
  }
  updateImageViewerTransform();
}

function bumpActiveImageViewerScale(delta) {
  if (!activeImageViewer) return;
  setActiveImageViewerScale(activeImageViewer.scale + delta);
}

async function shareActiveImageViewer() {
  if (!activeImageViewer) return;
  try {
    if (activeImageViewer.blob && navigator.share) {
      var file = new File([activeImageViewer.blob], imageViewerFilename(), {
        type: activeImageViewer.blob.type || 'image/png',
      });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: imageViewerFilename() });
        return;
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(imageViewerFilename());
      window.showToast && window.showToast('Image name copied. Download to share this file.');
      return;
    }
    window.showToast && window.showToast('Sharing is not supported in this browser.');
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    console.error('Image share failed:', err);
    window.showToast && window.showToast('Share failed.');
  }
}

/**
 * Return the HTML for a message status icon (<i data-lucide="…">).
 * Used by both text and file bubble renderers so the DOM is consistent,
 * and by patchMessageStatusInPlace() for in-place updates.
 */
function formatMiddleEllipsisFilename(name, maxLen) {
  var limit = maxLen || 28;
  var text = String(name || '').trim();
  if (!text || text.length <= limit) return text;
  var dotIdx = text.lastIndexOf('.');
  var ext = (dotIdx > 0 && text.length - dotIdx <= 8) ? text.slice(dotIdx) : '';
  var stem = ext ? text.slice(0, dotIdx) : text;
  var keep = Math.max(6, limit - ext.length - 1);
  var head = Math.ceil(keep * 0.62);
  var tail = Math.max(2, keep - head);
  return stem.slice(0, head) + '…' + stem.slice(stem.length - tail) + ext;
}

async function retryFailedOutgoingMessage(msgKey) {
  var keyStr = String(msgKey || '');
  if (!keyStr) return false;
  var msg = Array.isArray(messages)
    ? messages.find(function (m) {
        return m && (String(m.id) === keyStr || String(m.client_message_id || '') === keyStr);
      })
    : null;
  var reqId = (msg && msg.client_message_id) ? String(msg.client_message_id) : keyStr;
  var pending = (typeof pendingOutgoingMessages !== 'undefined' && pendingOutgoingMessages)
    ? pendingOutgoingMessages[reqId]
    : null;
  if (pending && pending.retrying) return false;

  if (msg) {
    msg.status = 'sending';
    msg.client_status = 'sending';
    if (typeof patchMessageStatusInPlace === 'function') patchMessageStatusInPlace(msg);
  }

  try {
    if (pending && typeof pending.retrySend === 'function') {
      pending.retrying = true;
      try {
        await pending.retrySend(new Error('Manual retry'));
      } finally {
        pending.retrying = false;
      }
      return true;
    }
    if (typeof chatOutbox !== 'undefined' && chatOutbox && typeof chatOutbox.get === 'function') {
      var entry = chatOutbox.get(reqId);
      if (entry && entry.retryable) {
        if (typeof chatOutbox.retry === 'function') {
          chatOutbox.retry(reqId);
        }
        if (typeof flushOutboxOverWebSocket === 'function') {
          flushOutboxOverWebSocket();
        }
        return true;
      }
    }
  } catch (err) {
    console.error('[Retry] manual resend failed:', err);
  }

  if (msg) {
    msg.status = 'failed';
    msg.client_status = 'failed';
    if (typeof patchMessageStatusInPlace === 'function') patchMessageStatusInPlace(msg);
  }
  if (typeof window !== 'undefined' && window.showToast) {
    var zh = typeof currentLanguage !== 'undefined' && currentLanguage === 'zh';
    window.showToast(zh ? '无法重试该消息，请重新发送。' : 'Cannot retry this message. Please send it again.');
  }
  return false;
}

if (typeof window !== 'undefined') {
  window.retryFailedOutgoingMessage = retryFailedOutgoingMessage;
}

if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    var retryBtn = e.target && e.target.closest ? e.target.closest('.msg-status-retry-btn[data-retry-msg-id]') : null;
    if (!retryBtn) return;
    e.preventDefault();
    e.stopPropagation();
    retryFailedOutgoingMessage(retryBtn.dataset.retryMsgId);
  });
}

function renderStatusIconHtml(msg) {
  var iconName = 'check';
  var iconClass = 'msg-status-icon';
  var tooltip = '';
  var extraClass = '';
  var isZh = typeof currentLanguage !== 'undefined' && currentLanguage === 'zh';

  if (msg.status === 'sending') {
    iconName = 'clock';
    iconClass += ' msg-status-sending';
    tooltip = isZh ? '发送中...' : 'Sending...';
  } else if (msg.status === 'sent') {
    iconName = 'check';
    tooltip = isZh ? '已发送' : 'Sent';
  } else if (msg.status === 'delivered') {
    iconName = 'check-check';
    tooltip = isZh ? '已送达' : 'Delivered';
  } else if (msg.status === 'read') {
    iconName = 'check-check';
    iconClass += ' msg-status-read';
    extraClass = 'text-brand-light dark:text-brand-dark';
    tooltip = isZh ? '已读' : 'Read';
  } else if (msg.status === 'failed' || msg.client_status === 'failed') {
    var retryKey = escapeHtml(String(msg.client_message_id || msg.id || ''));
    var retryTip = isZh ? '发送失败，点击重试' : 'Failed to send — click to retry';
    return '<button type="button" class="msg-status-retry-btn" data-retry-msg-id="' + retryKey + '" title="' + retryTip + '" aria-label="' + retryTip + '">' +
      '<i data-lucide="rotate-cw" class="w-3.5 h-3.5 msg-status-icon msg-status-failed"></i>' +
      '</button>';
  }

  return '<i data-lucide="' + iconName + '" class="w-3.5 h-3.5 ' + iconClass + (extraClass ? ' ' + extraClass : '') + '" title="' + tooltip + '"></i>';
}

function senderAuthWarningLabel(warning) {
  if (warning?.includes('historical_master') || warning?.includes('revoked_device_history')) {
    const labels = [];
    if (warning.includes('historical_master')) labels.push(vaultText('historical_master', 'Sent by this contact’s previously verified identity'));
    if (warning.includes('revoked_device_history')) labels.push(vaultText('revoked_history', 'Historical message from a removed device'));
    return labels.join(' · ');
  }
  if (warning === 'historical_key') {
    return _t4(
      'Historical sender key unverified', '历史发件人密钥未经验证',
      '歷史寄件者金鑰未經驗證', '過去の送信者鍵は未認証'
    );
  }
  return _t4(
    'Legacy · sender unverified', '旧版 · 发件人未认证',
    '舊版 · 寄件者未驗證', '旧形式 · 送信者未認証'
  );
}

function renderSenderAuthWarning(msg) {
  return '<span>' + escapeHtml(senderAuthWarningLabel(msg.senderAuthWarning)) + '</span>';
}

function renderFileMessageBubble(div, msg, conv, groupMeta) {
  var _a = groupMeta || {}, isConsecutive = _a.isConsecutive, isFirstInGroup = _a.isFirstInGroup, isLastInGroup = _a.isLastInGroup;
  var messageType = msg.message_type || 'file';
  var fileData = msg.file || {};
  var fileId = msg.file_id || fileData.file_id;
  if (msg.fileKeyAlgorithm) div.dataset.fileKeyAlgorithm = msg.fileKeyAlgorithm;
  var _t = typeof _t4 === 'function' ? _t4 : function (en) { return en; };
  var rawFilename = fileData.original_name || fileData.decrypted_filename || fileData.filename || msg.decryptedFilename || '';
  var defaultKindLabel = messageType === 'image'
    ? _t('Image', '图片', '圖片', '画像')
    : messageType === 'sticker'
      ? _t('Sticker', '贴纸', '貼圖', 'スタンプ')
      : _t('File', '文件', '檔案', 'ファイル');
  var kindLabel = rawFilename ? formatMiddleEllipsisFilename(rawFilename, 28) : defaultKindLabel;
  var kindTitleAttr = rawFilename ? (' title="' + escapeHtml(rawFilename) + '"') : '';
  var downloadLabel = _t('Download', '下载', '下載', 'ダウンロード');

  var bubbleClass = msg.isSelf ? 'bubble-self' : 'bubble-peer';
  var messageTime = escapeHtml(msg.time || '');

  var avatarHtml = '';
  var senderName = msg.isSelf ? 'You' : getMessageSenderName(msg, conv);
  var senderNameHtml = '';
  if (!msg.isSelf && isFirstInGroup) {
    senderNameHtml = '<div class="message-sender-line"><span class="message-sender-name">' + escapeHtml(senderName) + '</span></div>';
  }
  if (!msg.isSelf) {
    if (isLastInGroup) {
      var avatarInfo = getSenderAvatarInfo(senderName, msg, conv);
      avatarHtml = '<div' + peerAvatarAttr(avatarInfo.userId) + ' class="message-avatar ' + avatarInfo.colorClass + '" title="' + escapeHtml(senderName) + '"' + avatarInfo.safeStyle + '>' + escapeHtml(avatarInfo.initials) + '</div>';
    } else {
      avatarHtml = '<div class="message-avatar-spacer" aria-hidden="true"></div>';
    }
  }

  var replyQuoteHtml = typeof renderInlineReplyQuote === 'function' ? renderInlineReplyQuote(msg, conv) : '';
  var checkboxHtml = '<div class="message-select-checkbox select-none ' + (isSelectingMessages ? '' : 'hidden') + '" id="msg-select-check-' + msg.id + '"><i data-lucide="' + (selectedMessageIds.includes(msg.id) ? 'check-circle-2' : 'circle') + '" class="w-5 h-5 text-textSecondary"></i></div>';

  var iconName = messageType === 'image' ? 'image' : messageType === 'sticker' ? 'sticker' : 'file-text';
  var fileSizeText = fileData.total_size_bytes ? formatFileSize(fileData.total_size_bytes) : '';
  var isAutoPreviewImage = messageType === 'image'
    && fileId
    && fileData.total_size_bytes
    && Number(fileData.total_size_bytes) <= AUTO_IMAGE_PREVIEW_LIMIT_BYTES;
  var captionText = String(msg.text || '').trim();
  var placeholderTexts = ['[image]', '[file]', '[sticker]', '[Image]', '[File]', '[Sticker]'];
  var captionHtml = captionText && placeholderTexts.indexOf(captionText) === -1 && captionText.indexOf('[无法解密') !== 0
    ? '<div class="file-bubble-caption">' + renderMessageContent(captionText) + '</div>'
    : '';

  if (isAutoPreviewImage) {
    div.innerHTML = checkboxHtml + avatarHtml +
      '<div class="message-bubble-custom file-bubble file-image-bubble ' + bubbleClass + '" data-message-id="' + msg.id + '" data-file-id="' + (fileId || '') + '">' +
      senderNameHtml +
      replyQuoteHtml +
      '<div class="file-image-frame is-loading" data-file-id="' + (fileId || '') + '">' +
        '<div class="file-image-loading"><i data-lucide="loader-2" class="w-6 h-6 animate-spin"></i></div>' +
      '</div>' +
      captionHtml +
      '<div class="file-image-meta">' +
        '<span>' + escapeHtml(fileSizeText) + '</span>' +
        (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '') +
        '<span>' + messageTime + '</span>' +
        (msg.isSelf ? renderStatusIconHtml(msg) : '') +
      '</div>' +
      '</div>';
    setTimeout(function () {
      applyImagePreviewToBubble(div, fileId, conv ? conv.type : 'single');
      if (div.querySelector('[data-lucide]')) lucide.createIcons();
    }, 0);
  } else {
    div.innerHTML = checkboxHtml + avatarHtml +
      '<div class="message-bubble-custom file-bubble ' + bubbleClass + '" data-message-id="' + msg.id + '" data-file-id="' + (fileId || '') + '">' +
      senderNameHtml +
      replyQuoteHtml +
      '<div class="file-bubble-content">' +
        '<div class="file-bubble-icon"><i data-lucide="' + iconName + '" class="w-8 h-8"></i></div>' +
        '<div class="file-bubble-info">' +
          '<div class="file-bubble-kind"' + kindTitleAttr + '>' + escapeHtml(kindLabel) + '</div>' +
          '<div class="file-bubble-size">' + escapeHtml(fileSizeText) + '</div>' +
          '<button class="file-download-btn" data-file-id="' + (fileId || '') + '">' +
            '<i data-lucide="download" class="w-4 h-4"></i> ' + escapeHtml(downloadLabel) +
          '</button>' +
        '</div>' +
      '</div>' +
      '<div class="file-bubble-preview hidden"></div>' +
      captionHtml +
      '<div class="message-meta-line">' + (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '') +
      '<span>' + messageTime + '</span>' + (msg.isSelf ? renderStatusIconHtml(msg) : '') + '</div>' +
      '</div>';
  }

  // Attach download click handler
  var downloadBtn = div.querySelector('.file-download-btn');
  if (downloadBtn && fileId) {
    downloadBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      return runFileDownload(this, div, conv, fileId);
    });
  }

  div.onclick = function(e) {
    if (isSelectingMessages) { e.stopPropagation(); toggleMessageSelection(msg.id); }
  };
  div.oncontextmenu = function(e) {
    e.preventDefault();
    e.stopPropagation();
    if (typeof MessageActions !== 'undefined' && MessageActions.showMenu) {
      MessageActions.showMenu(e, msg, conv || conversationsById[activeChatId]);
    }
  };

  setTimeout(function() { if (div.querySelector('[data-lucide]')) lucide.createIcons(); }, 0);
  return div;
}

function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function createMessageBubbleElementNew(msg, groupMeta, conv) {
  if (typeof groupMeta === "boolean") {
    groupMeta = { isConsecutive: groupMeta, isFirstInGroup: !groupMeta, isLastInGroup: true };
  } else if (!groupMeta) {
    groupMeta = { isConsecutive: false, isFirstInGroup: true, isLastInGroup: true };
  }
  var _a = groupMeta, isConsecutive = _a.isConsecutive, isFirstInGroup = _a.isFirstInGroup, isLastInGroup = _a.isLastInGroup;
  var div = document.createElement("div");
  div.className = "message-row " + (isConsecutive ? "message-row-grouped " : "") + (isFirstInGroup ? "message-row-group-first " : "") + (isLastInGroup ? "message-row-group-last" : "");
  if (msg && msg.id != null) div.dataset.rowMessageId = String(msg.id);

  if (msg.isSystem || msg.decryptError) {
    div.className += " message-row-system";
    var text = msg.decryptError ? msg.text : getSystemMessageTranslation(msg.text);
    var canVerifyPeerKey = Boolean(msg.decryptError && msg.decryptErrorCode === "peer_key_changed" && msg.decryptErrorKey);
    var verifyBtnHtml = canVerifyPeerKey
      ? ' <button type="button" class="ichat-verify-peer-key-btn" style="margin-left:8px;padding:2px 8px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font-size:12px;font-weight:600;">'
        + escapeHtml(currentLanguage === "zh" ? "核对新指纹" : "Verify New Fingerprint")
        + '</button>'
      : '';
    div.innerHTML = '<div class="system-capsule"><span>' + escapeHtml(text) + '</span>' + verifyBtnHtml + '</div>';
    if (msg.upgradeTrust) {
      addRecoveryButton(div, currentLanguage === 'zh' ? '核对 v3 指纹' : 'Verify v3 fingerprint', async () => {
        const { peerId, master } = msg.upgradeTrust;
        await window.iChatAuthenticatedE2EE.confirmMessageUpgrade(peerId, master);
        await retryFailedDecrypt(msg, msg.rawPayload);
        await syncCatchUp();
      });
    }
    if (msg.decryptErrorCode === 'local_key_missing' && msg.missing_legacy_key_version && window.iChatKeyVault?.current?.()) {
      addLegacyKeyRecoveryButtons(div);
    }
    if (canVerifyPeerKey) {
      var verifyBtn = div.querySelector(".ichat-verify-peer-key-btn");
      if (verifyBtn) {
        verifyBtn.addEventListener("click", function(e) {
          e.preventDefault();
          e.stopPropagation();
          verifyAndRetryPeerKeyMessages(msg);
        });
      }
    }
    setTimeout(function() { if (div.querySelector("[data-lucide]")) lucide.createIcons(); }, 0);
    return div;
  }

  // ── File / image / sticker message ───────────────────────────────
  if (msg.isFile || msg.file || msg.message_type === 'image' || msg.message_type === 'file' || msg.message_type === 'sticker') {
    div.className += msg.isSelf ? " message-row-self" : " message-row-peer";
    if (isSelectingMessages) div.className += " message-row-selecting";
    return renderFileMessageBubble(div, msg, conv, groupMeta);
  }

  if (!msg.isSystem) {
    div.onclick = function(e) {
      if (isSelectingMessages) { e.stopPropagation(); toggleMessageSelection(msg.id); }
    };
    div.oncontextmenu = function(e) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof MessageActions !== 'undefined' && MessageActions.showMenu) {
        MessageActions.showMenu(e, msg, conv || conversationsById[activeChatId]);
      }
    };
  }

  var checkboxHtml = '<div class="message-select-checkbox select-none ' + (isSelectingMessages ? "" : "hidden") + '" id="msg-select-check-' + msg.id + '"><i data-lucide="' + (selectedMessageIds.includes(msg.id) ? "check-circle-2" : "circle") + '" class="w-5 h-5 text-textSecondary"></i></div>';

  var isGroup = conv && conv.type === "group";
  var senderName = msg.isSelf ? "You" : getMessageSenderName(msg, conv);
  var replyQuoteHtml = renderInlineReplyQuote(msg, conv);
  var messageText = renderMessageContent(msg.text);
  var messageTime = escapeHtml(msg.time || "");

  if (msg.isSelf) {
    div.className += " message-row-self";
    if (isSelectingMessages) div.className += " message-row-selecting";
    var statusIconHtml = renderStatusIconHtml(msg);
    div.innerHTML = checkboxHtml
      + '<div class="message-bubble-custom bubble-self" data-message-id="' + msg.id + '">'
      + replyQuoteHtml
      + '<div class="message-text-content">' + messageText + '<span class="message-meta-spacer" aria-hidden="true"></span></div>'
      + '<div class="message-meta-line">'
      + (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '')
      + '<span>' + messageTime + '</span>'
      + statusIconHtml
      + '</div></div>';
  } else {
    div.className += " message-row-peer";
    if (isSelectingMessages) div.className += " message-row-selecting";
    var avatarHtml = "";
    if (isLastInGroup) {
      var avatarInfo = getSenderAvatarInfo(senderName, msg, conv);
      avatarHtml = '<div' + peerAvatarAttr(avatarInfo.userId) + ' class="message-avatar ' + avatarInfo.colorClass + '" title="' + escapeHtml(senderName) + '"' + avatarInfo.safeStyle + '>' + escapeHtml(avatarInfo.initials) + '</div>';
    } else {
      avatarHtml = '<div class="message-avatar-spacer" aria-hidden="true"></div>';
    }
    var senderNameHtml = "";
    if (isFirstInGroup) {
      senderNameHtml = '<div class="message-sender-line"><span class="message-sender-name">' + escapeHtml(senderName) + '</span></div>';
    }
    div.innerHTML = checkboxHtml + avatarHtml
      + '<div class="message-bubble-custom bubble-peer" data-message-id="' + msg.id + '">'
      + senderNameHtml
      + replyQuoteHtml
      + '<div class="message-text-content">' + messageText + '<span class="message-meta-spacer" aria-hidden="true"></span></div>'
      + '<div class="message-meta-line">' + (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '')
      + '<span>' + messageTime + '</span></div>'
      + '</div>';
  }
  div.querySelectorAll(".message-reply-quote").forEach(function(replyQuote) {
    replyQuote.addEventListener("click", function(event) {
      event.preventDefault();
      event.stopPropagation();
      const targetId = replyQuote.dataset.replyMessageId;
      const targetBubble = Array.from(document.querySelectorAll(".message-bubble-custom[data-message-id]")).find(function(el) {
        return String(el.dataset.messageId) === String(targetId);
      });
      if (targetBubble) {
        targetBubble.scrollIntoView({ behavior: "smooth", block: "center" });
        targetBubble.classList.add("message-reply-jump-highlight");
        setTimeout(function() {
          targetBubble.classList.remove("message-reply-jump-highlight");
        }, 1600);
      }
    });
  });
  div.querySelectorAll(".message-spoiler").forEach(function(spoiler) {
    spoiler.addEventListener("click", function(event) {
      event.stopPropagation();
      spoiler.classList.add("is-revealed");
    });
    spoiler.addEventListener("keydown", function(event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        spoiler.classList.add("is-revealed");
      }
    });
  });
  setTimeout(function() { if (div.querySelector("[data-lucide]")) lucide.createIcons(); }, 0);
  return div;
}

function addLegacyKeyRecoveryButtons(row) {
  addRecoveryButton(row, vaultText('import_legacy', 'Import an old key backup (JSON)'), () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      if (!input.files[0]) return;
      try {
        const { record } = await window.iChatKeyManager.readCompatibilityBackup(input.files[0]);
        await window.iChatKeyVault.current().importCompatibilityBackup(record);
        await retryCurrentVaultFailures({ legacyOnly: true });
      } catch (error) {
        window.showToast?.(vaultText(error.code === 'invalid_legacy_backup' ? error.code : 'operation_failed', error.message));
      }
    };
    input.click();
  });
  addRecoveryButton(row, vaultText('rotate_compat', 'Rotate roaming compatibility key'), async () => {
    if (!window.confirm(vaultText('rotate_confirm',
      'Rotate the compatibility key for future messages? Import the matching old key to recover this message.'))) return;
    await window.iChatKeyVault.current().rotateCompatKey();
    clearE2EEKeyError();
    window.showToast?.(vaultText('rotate_done', 'Compatibility key rotated.'));
  });
}

function addRecoveryButton(row, label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ichat-verify-peer-key-btn ml-2 underline';
  button.textContent = label;
  button.addEventListener('click', async event => {
    event.stopPropagation();
    button.disabled = true;
    try {
      await action();
    } catch (cause) {
      if (cause.code !== 'unverified_upgrade') window.showToast?.(cause.message);
    } finally {
      button.disabled = false;
    }
  });
  row.querySelector('.system-capsule').appendChild(button);
}

// 13. UI Setup & Listeners
