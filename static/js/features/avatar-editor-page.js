// Avatar Editor Cropper Module (extracted from templates/pages/avatar_editor.html)
  function mountAvatarCropper(dialog, source, signal, close, save, current) {
    'use strict';
    // ── State ──────────────────────────────────────────────────────────────
    var state = {
      rotation: 0,          // degrees, free rotation (ruler)
      snapRotation: 0,      // snapped 90° steps
      flipH: false,
      flipV: false,
      scale: 1.0,           // zoom factor
      ratio: 'circle',      // current aspect ratio key
      isCircle: true,
      // Image drag
      isDragging: false,
      dragStart: null,
      imgOffset: { x: 0, y: 0 },
      // Cropbox drag
      isCropDragging: false,
      cropDragStart: null,
      // Cropbox resize (corner drag)
      isResizing: false,
      resizeCorner: null,   // 'tl' | 'tr' | 'bl' | 'br'
      resizeDragStart: null,
      cropbox: { x: 0, y: 0, w: 0, h: 0 },
      stageSize: { w: 0, h: 0 },
      naturalSize: { w: 0, h: 0 },
      rulerDragging: false,
      rulerDragStartX: 0,
      rulerDragStartAngle: 0,
      // Snapshot of initial layout for reset
      initialSnapshot: null,
    };

    // ── Zoom: exponential mapping ──────────────────────────────────────────
    // slider range: 0–100  →  scale: 0.2×–4×  (exponential)
    var ZOOM_MIN = 0.2, ZOOM_MAX = 4.0;
    function sliderToScale(v) {
      // v in [0,100], returns scale
      return ZOOM_MIN * Math.pow(ZOOM_MAX / ZOOM_MIN, v / 100);
    }
    function scaleToSlider(s) {
      return Math.round(100 * Math.log(s / ZOOM_MIN) / Math.log(ZOOM_MAX / ZOOM_MIN));
    }

    // ── DOM refs ───────────────────────────────────────────────────────────
    var img         = document.getElementById('ae-image');
    var stage       = document.getElementById('ae-stage');
    var canvasArea  = document.getElementById('ae-canvas-area');
    var cropbox     = document.getElementById('ae-cropbox');
    var ruler       = document.getElementById('ae-ruler');
    var rulerTrack  = document.getElementById('ae-ruler-track');
    var angleDisplay = document.getElementById('ae-angle-display');
    var zoomSlider  = document.getElementById('ae-zoom-slider');
    var zoomValue   = document.getElementById('ae-zoom-value');
    var confirmBtn  = document.getElementById('ae-confirm-btn');
    var isCircleInput = dialog.querySelector('#ae-is-circle');
    var undoBtn     = document.getElementById('ae-undo-btn');
    img.onerror = () => close('图片无法读取，请重新选择');
    img.onload = () => {
      if (signal.aborted) return;
      if (!current()) return close('编辑已失效，请重新选择图片');
      state.naturalSize.w = img.naturalWidth;
      state.naturalSize.h = img.naturalHeight;
      initLayout();
      confirmBtn.disabled = false;
    };
    img.src = source;

    // ── Layout initialisation ──────────────────────────────────────────────
    function initLayout() {
      var area = canvasArea.getBoundingClientRect();
      var areaW = area.width;
      var areaH = area.height - 80; // reserve room for ruler

      var stageW = areaW;
      var stageH = areaH;
      state.stageSize.w = stageW;
      state.stageSize.h = stageH;

      // Scale image to fit within the stage with comfortable margin
      var nat = state.naturalSize;
      var scaleToFit = Math.min(stageW / nat.w, stageH / nat.h) * 0.85;
      state.scale = scaleToFit;

      // Position image: horizontally centred, top edge at stage top
      var displayH = nat.h * state.scale;
      state.imgOffset.x = 0;
      // Push image up so its top aligns with stage top
      // imgOffset is relative to the centred position, so offset = -(stageH - displayH)/2
      state.imgOffset.y = -(stageH - displayH) / 2;

      applyImageTransform();
      setCropRatioAtTop(state.ratio);
      buildRuler();

      // Save snapshot for reset
      state.initialSnapshot = {
        scale: state.scale,
        imgOffset: { x: state.imgOffset.x, y: state.imgOffset.y },
        cropbox: { x: state.cropbox.x, y: state.cropbox.y, w: state.cropbox.w, h: state.cropbox.h },
        rotation: 0,
        snapRotation: 0,
        flipH: false,
        flipV: false,
      };
    }

    // ── Image transform ────────────────────────────────────────────────────
    function applyImageTransform() {
      var nat = state.naturalSize;
      var displayW = nat.w * state.scale;
      var displayH = nat.h * state.scale;

      stage.style.width  = state.stageSize.w + 'px';
      stage.style.height = state.stageSize.h + 'px';

      img.style.width  = displayW + 'px';
      img.style.height = displayH + 'px';
      img.style.position = 'absolute';

      // Center within stage, then apply offset
      img.style.left = ((state.stageSize.w - displayW) / 2 + state.imgOffset.x) + 'px';
      img.style.top  = ((state.stageSize.h - displayH) / 2 + state.imgOffset.y) + 'px';

      // Rotation + flip
      var totalRot = state.rotation + state.snapRotation;
      var scaleX = state.flipH ? -1 : 1;
      var scaleY = state.flipV ? -1 : 1;
      img.style.transform = 'rotate(' + totalRot + 'deg) scale(' + scaleX + ',' + scaleY + ')';
      img.style.transformOrigin = 'center center';

      // Sync zoom slider (exponential)
      var sv = Math.max(0, Math.min(100, scaleToSlider(state.scale)));
      zoomSlider.value = sv;
      zoomValue.textContent = Math.round(state.scale * 100) + '%';
    }

    // ── Crop box ───────────────────────────────────────────────────────────
    // Compute crop box size and place it at the TOP of the visible image
    function setCropRatioAtTop(ratioKey) {
      state.ratio = ratioKey;
      state.isCircle = (ratioKey === 'circle');
      isCircleInput.value = state.isCircle ? '1' : '0';

      if (state.isCircle) cropbox.classList.add('is-circle');
      else cropbox.classList.remove('is-circle');

      var sw = state.stageSize.w;
      var sh = state.stageSize.h;

      // Width of the displayed image in stage coords
      var nat = state.naturalSize;
      var displayW = nat.w * state.scale;
      var displayH = nat.h * state.scale;

      // Image left/top in stage coords
      var imgLeft = (sw - displayW) / 2 + state.imgOffset.x;
      var imgTop  = (sh - displayH) / 2 + state.imgOffset.y;

      // Crop box size: use the SHORTER side of the displayed image → perfect square/circle
      var side = Math.min(displayW, displayH);
      // Cap at stage bounds with a small margin
      side = Math.min(side, sw * 0.95, sh * 0.95);

      var cw, ch;
      if (ratioKey === 'free' || ratioKey === 'circle' || ratioKey === '1:1') {
        cw = side; ch = side;
      } else if (ratioKey === 'original') {
        var aspect = nat.w / nat.h;
        cw = side * (aspect >= 1 ? 1 : aspect);
        ch = side * (aspect >= 1 ? 1 / aspect : 1);
      } else {
        var parts = ratioKey.split(':');
        var rw = parseFloat(parts[0]);
        var rh = parseFloat(parts[1]);
        var aspect = rw / rh;
        if (aspect >= 1) { cw = side; ch = side / aspect; }
        else { ch = side; cw = side * aspect; }
      }

      cw = Math.round(cw); ch = Math.round(ch);
      state.cropbox.w = cw;
      state.cropbox.h = ch;
      // Horizontally centred on image, top edge aligned with image top
      state.cropbox.x = Math.round(imgLeft + (displayW - cw) / 2);
      state.cropbox.y = Math.round(Math.max(0, imgTop));
      // Clamp within stage
      state.cropbox.x = Math.max(0, Math.min(state.cropbox.x, sw - cw));
      state.cropbox.y = Math.max(0, Math.min(state.cropbox.y, sh - ch));

      applyCropbox();
    }

    // Used by ratio buttons when user clicks a ratio (keeps current position, adjusts size)
    function setCropRatio(ratioKey) {
      var prevCx = state.cropbox.x + state.cropbox.w / 2;
      var prevCy = state.cropbox.y + state.cropbox.h / 2;

      state.ratio = ratioKey;
      state.isCircle = (ratioKey === 'circle');
      isCircleInput.value = state.isCircle ? '1' : '0';

      if (state.isCircle) cropbox.classList.add('is-circle');
      else cropbox.classList.remove('is-circle');

      var sw = state.stageSize.w;
      var sh = state.stageSize.h;
      var nat = state.naturalSize;
      var displayW = nat.w * state.scale;
      var maxCW = Math.min(displayW, sw * 0.95);

      var cw, ch;
      if (ratioKey === 'free' || ratioKey === 'circle' || ratioKey === '1:1') {
        cw = maxCW; ch = maxCW;
      } else if (ratioKey === 'original') {
        var aspect = nat.w / nat.h;
        cw = maxCW; ch = cw / aspect;
        if (ch > sh * 0.95) { ch = sh * 0.95; cw = ch * aspect; }
      } else {
        var parts = ratioKey.split(':');
        var rw = parseFloat(parts[0]);
        var rh = parseFloat(parts[1]);
        var aspect = rw / rh;
        cw = maxCW; ch = cw / aspect;
        if (ch > sh * 0.95) { ch = sh * 0.95; cw = ch * aspect; }
      }

      cw = Math.round(cw); ch = Math.round(ch);
      state.cropbox.w = cw;
      state.cropbox.h = ch;
      // Keep centre position from before
      state.cropbox.x = Math.round(Math.max(0, Math.min(prevCx - cw / 2, sw - cw)));
      state.cropbox.y = Math.round(Math.max(0, Math.min(prevCy - ch / 2, sh - ch)));

      applyCropbox();
    }

    function applyCropbox() {
      var cb = state.cropbox;
      cropbox.style.left   = cb.x + 'px';
      cropbox.style.top    = cb.y + 'px';
      cropbox.style.width  = cb.w + 'px';
      cropbox.style.height = cb.h + 'px';
    }

    // ── Ratio buttons ──────────────────────────────────────────────────────
    document.querySelectorAll('.ae-ratio-option').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var ratio = btn.dataset.ratio;
        if (!ratio) return;
        document.querySelectorAll('.ae-ratio-option').forEach(function(b) {
          b.classList.remove('is-active');
        });
        btn.classList.add('is-active');
        setCropRatio(ratio);
      });
    });

    // ── Ruler construction ─────────────────────────────────────────────────
    function buildRuler() {
      rulerTrack.innerHTML = '';
      var tickSpacing = 6; // px per degree
      var totalRange = 180; // -90 to +90
      var totalTicks = totalRange + 1;

      for (var i = 0; i <= totalRange; i++) {
        var angle = i - 90;
        var tick = document.createElement('div');
        tick.className = 'ae-ruler-tick';
        var h;
        if (angle % 10 === 0) {
          h = 22; tick.classList.add('major');
          var lbl = document.createElement('span');
          lbl.className = 'ae-ruler-label';
          lbl.textContent = angle + '°';
          lbl.style.left = (i * tickSpacing) + 'px';
          lbl.style.bottom = '0';
          rulerTrack.appendChild(lbl);
        } else if (angle % 5 === 0) {
          h = 14;
        } else {
          h = 8;
        }
        tick.style.height = h + 'px';
        tick.style.marginRight = (tickSpacing - 1) + 'px';
        rulerTrack.appendChild(tick);
      }

      rulerTrack.style.width = (totalTicks * tickSpacing) + 'px';
      updateRulerPosition();
    }

    function updateRulerPosition() {
      var rulerW = ruler.offsetWidth;
      var tickSpacing = 6;
      // angle=0 → index 90, each degree is tickSpacing px
      var offset = (state.rotation + 90) * tickSpacing;
      rulerTrack.style.transform = 'translateX(' + (rulerW / 2 - offset) + 'px) translateY(-50%)';
      angleDisplay.textContent = (state.rotation > 0 ? '+' : '') + state.rotation.toFixed(1) + '°';
      ruler.setAttribute('aria-valuenow', state.rotation.toFixed(1));
    }

    // Ruler drag
    ruler.addEventListener('mousedown', startRulerDrag);
    ruler.addEventListener('touchstart', startRulerDrag, { passive: true });

    function startRulerDrag(e) {
      state.rulerDragging = true;
      state.rulerDragStartX = e.touches ? e.touches[0].clientX : e.clientX;
      state.rulerDragStartAngle = state.rotation;
      ruler.style.cursor = 'ew-resize';
    }

    dialog.addEventListener('mousemove', onRulerMove);
    dialog.addEventListener('touchmove', onRulerMove, { passive: true });

    function onRulerMove(e) {
      if (!state.rulerDragging) return;
      var x = e.touches ? e.touches[0].clientX : e.clientX;
      var dx = x - state.rulerDragStartX;
      // 6px = 1 degree
      var newAngle = state.rulerDragStartAngle + (dx / 6);
      newAngle = Math.max(-45, Math.min(45, newAngle));
      state.rotation = parseFloat(newAngle.toFixed(1));
      updateRulerPosition();
      applyImageTransform();
    }

    dialog.addEventListener('mouseup', endRulerDrag);
    dialog.addEventListener('touchend', endRulerDrag);

    function endRulerDrag() {
      state.rulerDragging = false;
      ruler.style.cursor = '';
    }

    // Reset rotation
    document.getElementById('ae-rotate-reset').addEventListener('click', function() {
      state.rotation = 0;
      updateRulerPosition();
      applyImageTransform();
    });

    // ── Flip buttons ───────────────────────────────────────────────────────
    function bindFlip(id, axis) {
      var btn = document.getElementById(id);
      if (!btn) return;
      btn.addEventListener('click', function() {
        if (axis === 'h') state.flipH = !state.flipH;
        else state.flipV = !state.flipV;
        applyImageTransform();
      });
    }

    bindFlip('ae-flip-h', 'h');
    bindFlip('ae-flip-v', 'v');
    bindFlip('panel-flip-h', 'h');
    bindFlip('panel-flip-v', 'v');

    // 90° rotations from panel
    document.getElementById('panel-rotate-cw').addEventListener('click', function() {
      state.snapRotation = (state.snapRotation + 90) % 360;
      applyImageTransform();
    });
    document.getElementById('panel-rotate-ccw').addEventListener('click', function() {
      state.snapRotation = (state.snapRotation - 90 + 360) % 360;
      applyImageTransform();
    });

    // Undo / Reset button — restore full initial snapshot
    undoBtn.addEventListener('click', function() {
      if (!state.initialSnapshot) return;
      var s = state.initialSnapshot;
      state.rotation = s.rotation;
      state.snapRotation = s.snapRotation;
      state.flipH = s.flipH;
      state.flipV = s.flipV;
      state.scale = s.scale;
      state.imgOffset = { x: s.imgOffset.x, y: s.imgOffset.y };
      state.cropbox = { x: s.cropbox.x, y: s.cropbox.y, w: s.cropbox.w, h: s.cropbox.h };
      updateRulerPosition();
      applyImageTransform();
      applyCropbox();
    });

    // ── Zoom Slider (exponential) ──────────────────────────────────────────
    zoomSlider.min = 0;
    zoomSlider.max = 100;
    zoomSlider.step = 1;
    zoomSlider.addEventListener('input', function() {
      state.scale = sliderToScale(parseInt(this.value));
      applyImageTransform();
    });

    // Mouse wheel zoom
    canvasArea.addEventListener('wheel', function(e) {
      e.preventDefault();
      // Zoom in/out by ~8% per notch
      var factor = e.deltaY > 0 ? 0.92 : 1.08;
      state.scale = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, state.scale * factor));
      applyImageTransform();
    }, { passive: false });

    // ── Cropbox drag ───────────────────────────────────────────────────────
    // Cropbox is draggable independently from the image.
    // Clicking on the cropbox body (not corners) drags the cropbox.
    // Clicking outside the cropbox drags the image underneath.

    // ── Cropbox resize (corner handles) ────────────────────────────────────
    // Each corner handle fires mousedown; move/up handled in the shared listeners.

    document.querySelectorAll('.ae-cropbox-corner').forEach(function(corner) {
      corner.addEventListener('mousedown', onCornerMouseDown);
      corner.addEventListener('touchstart', onCornerMouseDown, { passive: false });
    });

    function onCornerMouseDown(e) {
      e.stopPropagation();
      e.preventDefault();
      var corner = e.target.classList.contains('tl') ? 'tl'
                 : e.target.classList.contains('tr') ? 'tr'
                 : e.target.classList.contains('bl') ? 'bl' : 'br';
      var clientX = e.touches ? e.touches[0].clientX : e.clientX;
      var clientY = e.touches ? e.touches[0].clientY : e.clientY;
      var cb = state.cropbox;
      state.isResizing = true;
      state.resizeCorner = corner;
      state.resizeDragStart = {
        x: clientX, y: clientY,
        cb: { x: cb.x, y: cb.y, w: cb.w, h: cb.h },
        // Anchor = the OPPOSITE corner (stays fixed during resize)
        ax: (corner === 'tl' || corner === 'bl') ? cb.x + cb.w : cb.x,
        ay: (corner === 'tl' || corner === 'tr') ? cb.y + cb.h : cb.y,
        aspect: cb.w / cb.h,
      };
      cropbox.style.cursor = 'nwse-resize';
    }

    function applyResizeMove(clientX, clientY) {
      var ds = state.resizeDragStart;
      var dx = clientX - ds.x;
      var dy = clientY - ds.y;
      var corner = state.resizeCorner;
      var sw = state.stageSize.w;
      var sh = state.stageSize.h;
      var origCb = ds.cb;

      // New position of the MOVING corner
      var mx = (corner === 'tl' || corner === 'bl')
               ? origCb.x + dx
               : origCb.x + origCb.w + dx;
      var my = (corner === 'tl' || corner === 'tr')
               ? origCb.y + dy
               : origCb.y + origCb.h + dy;

      // Raw box from anchor to moving corner
      var rawX = Math.min(mx, ds.ax);
      var rawY = Math.min(my, ds.ay);
      var rawW = Math.abs(mx - ds.ax);
      var rawH = Math.abs(my - ds.ay);

      // Enforce minimum size
      rawW = Math.max(40, rawW);
      rawH = Math.max(40, rawH);

      // Enforce aspect ratio if not free mode
      if (state.ratio !== 'free') {
        var aspect = ds.aspect;
        // Choose which dimension to follow (use whichever is larger relative to ratio)
        if (rawW / rawH > aspect) {
          rawH = rawW / aspect;
        } else {
          rawW = rawH * aspect;
        }
        // Recompute position so the anchor stays fixed
        if (corner === 'tl') { rawX = ds.ax - rawW; rawY = ds.ay - rawH; }
        else if (corner === 'tr') { rawX = ds.ax;        rawY = ds.ay - rawH; }
        else if (corner === 'bl') { rawX = ds.ax - rawW; rawY = ds.ay; }
        else                      { rawX = ds.ax;        rawY = ds.ay; }
      }

      // Clamp within stage
      rawX = Math.max(0, rawX);
      rawY = Math.max(0, rawY);
      if (rawX + rawW > sw) { rawW = sw - rawX; }
      if (rawY + rawH > sh) { rawH = sh - rawY; }

      state.cropbox.x = Math.round(rawX);
      state.cropbox.y = Math.round(rawY);
      state.cropbox.w = Math.round(rawW);
      state.cropbox.h = Math.round(rawH);
      applyCropbox();
    }

    cropbox.style.cursor = 'move';

    cropbox.addEventListener('mousedown', onCropboxDragStart);
    cropbox.addEventListener('touchstart', onCropboxDragStart, { passive: true });

    function onCropboxDragStart(e) {
      // Corners are reserved for future resize
      if (e.target.classList.contains('ae-cropbox-corner') ||
          e.target.classList.contains('ae-cropbox-grid')) {
        e.stopPropagation();
        return;
      }
      e.stopPropagation();
      state.isCropDragging = true;
      var clientX = e.touches ? e.touches[0].clientX : e.clientX;
      var clientY = e.touches ? e.touches[0].clientY : e.clientY;
      state.cropDragStart = {
        x: clientX, y: clientY,
        cx: state.cropbox.x, cy: state.cropbox.y,
      };
      cropbox.style.cursor = 'grabbing';
    }

    // ── Image drag ─────────────────────────────────────────────────────────
    stage.addEventListener('mousedown', onStageDragStart);
    stage.addEventListener('touchstart', onStageDragStart, { passive: true });

    function onStageDragStart(e) {
      if (e.target === cropbox ||
          e.target.closest && e.target.closest('#ae-cropbox')) return;
      state.isDragging = true;
      state.dragStart = {
        x: e.touches ? e.touches[0].clientX : e.clientX,
        y: e.touches ? e.touches[0].clientY : e.clientY,
        ox: state.imgOffset.x,
        oy: state.imgOffset.y,
      };
      stage.classList.add('is-dragging');
    }

    dialog.addEventListener('mousemove', onStageDragMove);
    dialog.addEventListener('touchmove', onStageDragMove, { passive: false });

    function onStageDragMove(e) {
      var clientX = e.touches ? e.touches[0].clientX : e.clientX;
      var clientY = e.touches ? e.touches[0].clientY : e.clientY;
      var sw = state.stageSize.w;
      var sh = state.stageSize.h;

      if (state.isResizing) {
        e.preventDefault && e.preventDefault();
        applyResizeMove(clientX, clientY);
        return;
      }

      if (state.isCropDragging) {
        e.preventDefault && e.preventDefault();
        var dx = clientX - state.cropDragStart.x;
        var dy = clientY - state.cropDragStart.y;
        var nx = state.cropDragStart.cx + dx;
        var ny = state.cropDragStart.cy + dy;
        // Clamp inside stage
        nx = Math.max(0, Math.min(nx, sw - state.cropbox.w));
        ny = Math.max(0, Math.min(ny, sh - state.cropbox.h));
        state.cropbox.x = Math.round(nx);
        state.cropbox.y = Math.round(ny);
        applyCropbox();
        return;
      }

      if (!state.isDragging) return;
      state.imgOffset.x = state.dragStart.ox + (clientX - state.dragStart.x);
      state.imgOffset.y = state.dragStart.oy + (clientY - state.dragStart.y);
      applyImageTransform();
    }

    dialog.addEventListener('mouseup', function() {
      state.isDragging = false;
      state.isCropDragging = false;
      state.isResizing = false;
      state.resizeCorner = null;
      stage.classList.remove('is-dragging');
      cropbox.style.cursor = 'move';
    });

    dialog.addEventListener('touchend', function() {
      state.isDragging = false;
      state.isCropDragging = false;
      state.isResizing = false;
      state.resizeCorner = null;
      stage.classList.remove('is-dragging');
      cropbox.style.cursor = 'move';
    });

    // ── Tabs ───────────────────────────────────────────────────────────────
    document.querySelectorAll('.ae-panel-tab').forEach(function(tab) {
      tab.addEventListener('click', function() {
        var target = tab.dataset.tab;
        document.querySelectorAll('.ae-panel-tab').forEach(function(t) {
          t.classList.remove('is-active');
          t.setAttribute('aria-selected', 'false');
        });
        tab.classList.add('is-active');
        tab.setAttribute('aria-selected', 'true');

        document.querySelectorAll('.ae-panel-section').forEach(function(s) {
          s.classList.remove('is-active');
        });
        var section = document.getElementById('section-' + target);
        if (section) section.classList.add('is-active');
      });
    });

    // ── Close / Cancel ─────────────────────────────────────────────────────

    confirmBtn.addEventListener('click', () => {
      if (confirmBtn.disabled) return;
      save(crop, state.isCircle);
    });

    function crop() {
      var cb = state.cropbox;
      var sw = state.stageSize.w;
      var sh = state.stageSize.h;

      var canvas = document.createElement('canvas');
      var outputSize = 512;
      canvas.width = outputSize;
      canvas.height = outputSize;
      var ctx = canvas.getContext('2d');

      var scaleX = outputSize / cb.w;
      var scaleY = outputSize / cb.h;

      ctx.save();

      if (state.isCircle) {
        ctx.beginPath();
        ctx.arc(outputSize / 2, outputSize / 2, outputSize / 2, 0, Math.PI * 2);
        ctx.clip();
      }

      var nat = state.naturalSize;
      var displayW = nat.w * state.scale;
      var displayH = nat.h * state.scale;
      var imgLeft = (sw - displayW) / 2 + state.imgOffset.x;
      var imgTop  = (sh - displayH) / 2 + state.imgOffset.y;

      ctx.translate(-cb.x * scaleX, -cb.y * scaleY);

      var imgCx = imgLeft + displayW / 2;
      var imgCy = imgTop + displayH / 2;

      ctx.translate(imgCx * scaleX, imgCy * scaleY);
      var totalRot = (state.rotation + state.snapRotation) * Math.PI / 180;
      ctx.rotate(totalRot);
      ctx.scale(state.flipH ? -1 : 1, state.flipV ? -1 : 1);
      ctx.translate(-imgCx * scaleX, -imgCy * scaleY);

      ctx.drawImage(img, imgLeft * scaleX, imgTop * scaleY, displayW * scaleX, displayH * scaleY);
      ctx.restore();

      return canvas.toDataURL('image/jpeg', 0.92);
    }

    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      if (state.naturalSize.w) resizeTimer = setTimeout(initLayout, 120);
    }, {signal});
    signal.addEventListener('abort', () => {
      clearTimeout(resizeTimer);
      img.onload = img.onerror = null;
      img.removeAttribute('src');
    });
  }
