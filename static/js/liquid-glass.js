/**
 * iChat Pro — Native Liquid Glass Optical Engine & Mobile Floating Dock
 *
 * Mathematical port of FlClash `prism_ui/shaders/liquid_glass.frag` SDF
 * geometry & optical refraction equations for GPU-accelerated SVG
 * `<feDisplacementMap>` filters + 120fps damped spring physics Dock &
 * Segmented Control (vanilla JS, zero framework dependencies, strict CSP).
 */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var mapCache = new Map();

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    var t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-5), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function roundedBoxDistance(px, py, hx, hy, radius) {
    var qx = Math.abs(px) - hx + radius;
    var qy = Math.abs(py) - hy + radius;
    var ox = Math.max(qx, 0);
    var oy = Math.max(qy, 0);
    return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - radius;
  }

  function roundedBoxNormal(px, py, hx, hy, radius) {
    var qx = Math.abs(px) - hx + radius;
    var qy = Math.abs(py) - hy + radius;
    var nx = 0;
    var ny = 0;
    if (qx > 0 && qy > 0) {
      var len = Math.hypot(qx, qy) || 1;
      nx = qx / len;
      ny = qy / len;
    } else if (qx > qy) {
      nx = 1;
      ny = 0;
    } else {
      nx = 0;
      ny = 1;
    }
    return [px < 0 ? -nx : nx, py < 0 ? -ny : ny];
  }

  function encodeMapCanvas(width, height, fillPixel) {
    if (typeof document === 'undefined') return '';
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d');
    if (!ctx) return '';
    var img = ctx.createImageData(width, height);
    var data = img.data;
    var idx = 0;
    for (var y = 0; y < height; y++) {
      for (var x = 0; x < width; x++) {
        var px = fillPixel(x + 0.5, y + 0.5);
        data[idx++] = px[0];
        data[idx++] = px[1];
        data[idx++] = px[2];
        data[idx++] = px[3];
      }
    }
    ctx.putImageData(img, 0, 0);
    try {
      return canvas.toDataURL('image/png');
    } catch (_) {
      return '';
    }
  }

  /**
   * Generates FlClash `liquid_glass.frag` SDF displacement & specular rim maps.
   */
  function generateLiquidGlassMaps(spec) {
    var width = Math.max(16, Math.round(spec.width));
    var height = Math.max(16, Math.round(spec.height));
    var radius = spec.radius;
    var bevel = spec.bevel;
    var refraction = spec.refraction;
    var dispersion = spec.dispersion || 0;

    var cacheKey = [width, height, Math.round(radius), Math.round(bevel), refraction, dispersion].join(':');
    if (mapCache.has(cacheKey)) {
      return mapCache.get(cacheKey);
    }

    var hx = width * 0.5;
    var hy = height * 0.5;
    var halfMinor = Math.min(hx, hy);
    var r = Math.min(radius, halfMinor);
    var effBevel = Math.max(Math.min(bevel, halfMinor * 0.5), 1e-3);
    var isLens = refraction < 0;

    var shiftsX = new Float32Array(width * height);
    var shiftsY = new Float32Array(width * height);
    var maxAbs = 1;

    for (var y = 0; y < height; y++) {
      for (var x = 0; x < width; x++) {
        var cx = x + 0.5 - hx;
        var cy = y + 0.5 - hy;
        var dist = roundedBoxDistance(cx, cy, hx, hy, r);
        var inset = Math.max(-dist, 0);
        var i = y * width + x;

        if (dist > 0.5) {
          shiftsX[i] = 0;
          shiftsY[i] = 0;
          continue;
        }

        var normal = roundedBoxNormal(cx, cy, hx, hy, r);
        var nx = normal[0];
        var ny = normal[1];
        var rise = 1.0 - clamp(inset / effBevel, 0, 1);

        var sx = 0;
        var sy = 0;
        if (isLens) {
          var mag = -refraction * smoothstep(0, effBevel, inset) * (1.0 - smoothstep(effBevel, halfMinor, inset));
          sx = nx * mag;
          sy = ny * mag;
        } else if (rise > 0) {
          var depth = Math.min(refraction, halfMinor) * (1.0 - Math.sqrt(Math.max(0, 1.0 - rise * rise)));
          sx = -nx * depth;
          sy = -ny * depth;
        }

        shiftsX[i] = sx;
        shiftsY[i] = sy;
        maxAbs = Math.max(maxAbs, Math.abs(sx), Math.abs(sy));
      }
    }

    var scale = Math.ceil(maxAbs * 2 * 10) / 10;

    var mapUrl = encodeMapCanvas(width, height, function (x, y) {
      var idx = Math.floor(y) * width + Math.floor(x);
      var rVal = clamp(Math.round(128 + (shiftsX[idx] / maxAbs) * 127), 0, 255);
      var gVal = clamp(Math.round(128 + (shiftsY[idx] / maxAbs) * 127), 0, 255);
      return [rVal, gVal, 128, 255];
    });

    var rimUrl = encodeMapCanvas(width, height, function (x, y) {
      var cx = x - hx;
      var cy = y - hy;
      var dist = roundedBoxDistance(cx, cy, hx, hy, r);
      if (dist > 0.5) return [0, 0, 0, 0];
      var inset = Math.max(-dist, 0);
      var normal = roundedBoxNormal(cx, cy, hx, hy, r);
      var nx = normal[0];
      var ny = normal[1];

      if (inset < 0.85) {
        var sideFactor = Math.pow(Math.abs(nx), 3);
        var a = clamp((0.14 + 0.14 * sideFactor) * (1 - inset / 0.85), 0, 1);
        return [15, 28, 38, Math.round(a * 255)];
      }

      var within = Math.max(inset - 0.67, 0);
      var facing = isLens
        ? smoothstep(0.55, 0.95, Math.abs(ny))
        : ny * ny * (0.65 + 0.35 * (ny < 0 ? 1.0 : 0.72));
      var band = clamp(1.0 - within / 1.8, 0, 1);
      var tail = clamp(1.0 - within / 4.5, 0, 1);
      var shine = clamp(facing * (band * 0.82 + tail * 0.22), 0, 1);
      if (shine < 0.01) return [0, 0, 0, 0];
      return [255, 255, 255, Math.round(shine * (isLens ? 230 : 200))];
    });

    var result = { width: width, height: height, mapUrl: mapUrl, scale: scale, rimUrl: rimUrl };
    if (mapCache.size > 16) mapCache.clear();
    mapCache.set(cacheKey, result);
    return result;
  }

  function rubberBand(overshoot, limit) {
    var pull = 1 - 1 / ((Math.abs(overshoot) * 0.55) / limit + 1);
    return limit * pull * Math.sign(overshoot);
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        el.setAttribute(k, String(attrs[k]));
      });
    }
    return el;
  }

  function getDockLabel(id) {
    if (typeof window._t4 === 'function') {
      if (id === 'chat') return window._t4('Chats', '聊天', '聊天', 'チャット');
      if (id === 'contacts') return window._t4('Contacts', '联系人', '聯絡人', '連絡先');
      if (id === 'groups') return window._t4('Groups', '群组', '群組', 'グループ');
      if (id === 'settings-home') return window._t4('Settings', '设置', '設定', '設定');
    }
    var zh = !window.currentLanguage || window.currentLanguage === 'zh';
    if (id === 'chat') return zh ? '聊天' : 'Chats';
    if (id === 'contacts') return zh ? '联系人' : 'Contacts';
    if (id === 'groups') return zh ? '群组' : 'Groups';
    return zh ? '设置' : 'Settings';
  }

  /**
   * Dual-state SVG icons: crisp outline outside the glass lens, solid theme fill inside.
   */
  function createDockGlyph(id, filled) {
    var svg = svgEl('svg', { viewBox: '0 0 24 24', class: 'mobile-dock-glyph', fill: 'none', 'aria-hidden': 'true' });
    var color = filled ? 'var(--lg-dock-active)' : 'var(--lg-dock-idle)';
    var cutout = 'var(--lg-dock-cutout)';

    if (id === 'chat') {
      if (filled) {
        svg.appendChild(svgEl('path', {
          d: 'M12 3.2C6.9 3.2 2.8 6.8 2.8 11.2c0 2.1.9 4 2.4 5.4-.2 1.5-.9 2.9-1.8 3.8-.3.3-.1.8.3.8 2 0 3.9-.7 5.2-1.7 1 .3 2 .4 3.1.4 5.1 0 9.2-3.6 9.2-8s-4.1-8.7-9.2-8.7z',
          fill: color
        }));
        svg.appendChild(svgEl('circle', { cx: '8.8', cy: '11.3', r: '1.15', fill: cutout }));
        svg.appendChild(svgEl('circle', { cx: '12', cy: '11.3', r: '1.15', fill: cutout }));
        svg.appendChild(svgEl('circle', { cx: '15.2', cy: '11.3', r: '1.15', fill: cutout }));
      } else {
        svg.appendChild(svgEl('path', {
          d: 'M12 3.5c-4.9 0-8.8 3.4-8.8 7.6 0 2 .9 3.8 2.3 5.2-.2 1.3-.8 2.6-1.5 3.4 1.8-.1 3.4-.7 4.7-1.5 1 .3 2.1.5 3.3.5 4.9 0 8.8-3.4 8.8-7.6S16.9 3.5 12 3.5z',
          stroke: color, 'stroke-width': '1.85', 'stroke-linejoin': 'round'
        }));
        svg.appendChild(svgEl('circle', { cx: '8.8', cy: '11.2', r: '1', fill: color }));
        svg.appendChild(svgEl('circle', { cx: '12', cy: '11.2', r: '1', fill: color }));
        svg.appendChild(svgEl('circle', { cx: '15.2', cy: '11.2', r: '1', fill: color }));
      }
      return svg;
    }

    if (id === 'contacts') {
      if (filled) {
        svg.appendChild(svgEl('circle', { cx: '12', cy: '8.2', r: '4.1', fill: color }));
        svg.appendChild(svgEl('path', {
          d: 'M4.4 19.6c0-3.6 3.4-6.1 7.6-6.1s7.6 2.5 7.6 6.1c0 .7-.5 1.2-1.2 1.2H5.6c-.7 0-1.2-.5-1.2-1.2z',
          fill: color
        }));
      } else {
        svg.appendChild(svgEl('circle', { cx: '12', cy: '8.2', r: '3.7', stroke: color, 'stroke-width': '1.85' }));
        svg.appendChild(svgEl('path', {
          d: 'M5 19.6c.4-3.3 3.3-5.6 7-5.6s6.6 2.3 7 5.6',
          stroke: color, 'stroke-width': '1.85', 'stroke-linecap': 'round'
        }));
      }
      return svg;
    }

    if (id === 'groups') {
      if (filled) {
        svg.appendChild(svgEl('circle', { cx: '9.2', cy: '8.6', r: '3.4', fill: color }));
        svg.appendChild(svgEl('circle', { cx: '16.2', cy: '9.6', r: '2.6', fill: color, opacity: '0.88' }));
        svg.appendChild(svgEl('path', {
          d: 'M3.2 19.4c0-3.1 2.7-5.3 6-5.3s6 2.2 6 5.3c0 .6-.5 1.1-1.1 1.1H4.3c-.6 0-1.1-.5-1.1-1.1z',
          fill: color
        }));
        svg.appendChild(svgEl('path', {
          d: 'M15.4 14.5c2.5.3 4.6 2 4.6 4.7 0 .6-.4 1.1-1 1.1h-2.8c.2-.5.3-1 .3-1.6 0-1.7-.5-3.1-1.1-4.2z',
          fill: color, opacity: '0.88'
        }));
      } else {
        svg.appendChild(svgEl('circle', { cx: '9.2', cy: '8.6', r: '3.1', stroke: color, 'stroke-width': '1.8' }));
        svg.appendChild(svgEl('path', {
          d: 'M3.6 19.5c.4-2.9 2.7-4.9 5.6-4.9s5.2 2 5.6 4.9',
          stroke: color, 'stroke-width': '1.8', 'stroke-linecap': 'round'
        }));
        svg.appendChild(svgEl('circle', { cx: '16.5', cy: '9.6', r: '2.3', stroke: color, 'stroke-width': '1.75' }));
        svg.appendChild(svgEl('path', {
          d: 'M16.4 14.8c2.1.3 3.7 1.8 4 4.3',
          stroke: color, 'stroke-width': '1.75', 'stroke-linecap': 'round'
        }));
      }
      return svg;
    }

    // settings-home
    if (filled) {
      svg.appendChild(svgEl('path', {
        d: 'M10.4 2.8h3.2l.6 2.3c.6.2 1.2.4 1.7.8l2-1.2 2.2 2.2-1.2 2c.3.5.6 1.1.8 1.7l2.3.6v3.2l-2.3.6c-.2.6-.4 1.2-.8 1.7l1.2 2-2.2 2.2-2-1.2c-.5.3-1.1.6-1.7.8l-.6 2.3h-3.2l-.6-2.3c-.6-.2-1.2-.4-1.7-.8l-2 1.2-2.2-2.2 1.2-2c-.3-.5-.6-1.1-.8-1.7l-2.3-.6v-3.2l2.3-.6c.2-.6.4-1.2.8-1.7l-1.2-2 2.2-2.2 2 1.2c.5-.3 1.1-.6 1.7-.8l.6-2.3z',
        fill: color
      }));
      svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '3.2', fill: cutout }));
    } else {
      svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '3', stroke: color, 'stroke-width': '1.85' }));
      svg.appendChild(svgEl('path', {
        d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
        stroke: color, 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
      }));
    }
    return svg;
  }

  function mountMobileLiquidDock() {
    var nav = document.getElementById('mobile-liquid-dock-nav');
    if (!nav || nav.dataset.lgMounted === '1') return window.iChatMobileDock || null;
    nav.dataset.lgMounted = '1';

    var items = [
      { id: 'chat' },
      { id: 'contacts' },
      { id: 'groups' },
      { id: 'settings-home' }
    ];
    var count = items.length;
    var activeId = 'chat';
    var unreadCount = 0;

    // Sibling SVG filter container outside barEl so Chromium backdrop-filter: url(#...) resolves cleanly
    var filterSvg = svgEl('svg', {
      'aria-hidden': 'true',
      class: 'lg-hidden-svg',
      width: '0',
      height: '0'
    });
    var defs = svgEl('defs');
    filterSvg.appendChild(defs);
    nav.appendChild(filterSvg);

    var barEl = document.createElement('div');
    barEl.className = 'lg-surface lg-rim-sheen lg-interactive lg-dock-bar mobile-dock-bar';

    var rimImg = document.createElement('img');
    rimImg.setAttribute('aria-hidden', 'true');
    rimImg.alt = '';
    rimImg.className = 'mobile-dock-rim';
    barEl.appendChild(rimImg);

    var trackEl = document.createElement('div');
    trackEl.className = 'mobile-dock-track';
    barEl.appendChild(trackEl);

    var platterEl = document.createElement('div');
    platterEl.setAttribute('aria-hidden', 'true');
    platterEl.className = 'mobile-dock-platter';
    trackEl.appendChild(platterEl);

    var lensEl = document.createElement('div');
    lensEl.setAttribute('aria-hidden', 'true');
    lensEl.className = 'mobile-dock-glass-lens lg-glass-lens';
    trackEl.appendChild(lensEl);

    var outsideLayer = document.createElement('div');
    outsideLayer.className = 'mobile-dock-row-layer mobile-dock-outside';
    trackEl.appendChild(outsideLayer);

    var insideClip = document.createElement('div');
    insideClip.setAttribute('aria-hidden', 'true');
    insideClip.className = 'mobile-dock-inside-clip';
    var insideRowWrap = document.createElement('div');
    insideRowWrap.className = 'mobile-dock-inside-wrap';
    insideClip.appendChild(insideRowWrap);
    trackEl.appendChild(insideClip);

    var a11yLayer = document.createElement('div');
    a11yLayer.className = 'mobile-dock-a11y';
    trackEl.appendChild(a11yLayer);

    var labelNodes = { outside: {}, inside: {} };
    var badgeNodes = [];
    var a11yButtons = [];

    function buildRow(filled) {
      var row = document.createElement('div');
      row.className = 'mobile-dock-row';
      items.forEach(function (item) {
        var cell = document.createElement('div');
        cell.className = 'mobile-dock-cell';
        cell.dataset.dockId = item.id;

        var iconWrap = document.createElement('span');
        iconWrap.className = 'mobile-dock-icon-wrap';
        iconWrap.appendChild(createDockGlyph(item.id, filled));

        if (item.id === 'chat') {
          var badge = document.createElement('span');
          badge.className = 'mobile-dock-badge hidden';
          badge.textContent = '0';
          iconWrap.appendChild(badge);
          badgeNodes.push(badge);
        }

        var label = document.createElement('span');
        label.className = 'mobile-dock-label' + (filled ? ' is-active' : '');
        label.textContent = getDockLabel(item.id);
        labelNodes[filled ? 'inside' : 'outside'][item.id] = label;

        cell.appendChild(iconWrap);
        cell.appendChild(label);
        row.appendChild(cell);
      });
      return row;
    }

    outsideLayer.appendChild(buildRow(false));
    insideRowWrap.appendChild(buildRow(true));

    items.forEach(function (item, idx) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mobile-dock-a11y-btn';
      btn.setAttribute('aria-label', getDockLabel(item.id));
      if (item.id === activeId) btn.setAttribute('aria-current', 'page');
      btn.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectIndex(idx, true);
        }
      });
      a11yLayer.appendChild(btn);
      a11yButtons.push(btn);
    });

    nav.appendChild(barEl);

    var trackSize = { width: 344, height: 54 };
    var barSize = { width: 352, height: 62 };
    var opticsAppliedKey = '';

    var phys = {
      pos: 0,
      vel: 0,
      targetPos: 0,
      lift: 0,
      liftVel: 0,
      targetLift: 0,
      jelly: 0,
      jellyVel: 0,
      barPull: 0,
      barPullTarget: 0,
      dragging: false,
      pointerDown: false,
      downX: 0,
      downIndex: 0,
      pointerId: null,
      rafId: 0,
      lastTs: 0
    };

    function updateOptics(w, h) {
      if (w < 120 || h < 44) return;
      var key = w + 'x' + h;
      if (key === opticsAppliedKey) return;
      opticsAppliedKey = key;

      var maps = generateLiquidGlassMaps({
        width: w,
        height: h,
        radius: h * 0.5,
        bevel: 16,
        refraction: 42,
        dispersion: 0
      });
      if (!maps || !maps.mapUrl) return;

      while (defs.firstChild) defs.removeChild(defs.firstChild);
      var filter = svgEl('filter', {
        id: 'lg-dock-refract-live',
        filterUnits: 'userSpaceOnUse',
        primitiveUnits: 'userSpaceOnUse',
        x: '0',
        y: '0',
        width: maps.width,
        height: maps.height,
        'color-interpolation-filters': 'sRGB'
      });
      filter.appendChild(svgEl('feImage', {
        href: maps.mapUrl,
        x: '0',
        y: '0',
        width: maps.width,
        height: maps.height,
        preserveAspectRatio: 'none',
        result: 'dockMap'
      }));
      filter.appendChild(svgEl('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'dockMap',
        scale: maps.scale,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'sharpRefract'
      }));
      filter.appendChild(svgEl('feGaussianBlur', {
        in: 'SourceGraphic',
        stdDeviation: '7',
        result: 'hazeSrc'
      }));
      filter.appendChild(svgEl('feDisplacementMap', {
        in: 'hazeSrc',
        in2: 'dockMap',
        scale: maps.scale,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'hazeRefract'
      }));
      filter.appendChild(svgEl('feComposite', {
        in: 'hazeRefract',
        in2: 'sharpRefract',
        operator: 'arithmetic',
        k1: '0',
        k2: '0.62',
        k3: '0.38',
        k4: '0'
      }));
      defs.appendChild(filter);

      // Set inline backdropFilter so CSS minifiers never strip url(#...)
      barEl.style.backdropFilter = 'url(#lg-dock-refract-live) saturate(210%) brightness(1.04)';
      if (maps.rimUrl) {
        rimImg.src = maps.rimUrl;
        rimImg.style.display = 'block';
      }
    }

    function applyFrame() {
      var trackW = trackSize.width;
      var trackH = trackSize.height;
      var cellW = trackW / count;
      var clampedLift = clamp(phys.lift, 0, 1);
      var growth = 7 * clampedLift;
      var lensW = (cellW + growth * 2) * (1 + phys.jelly);
      var lensH = (trackH + growth * 2) * (1 - phys.jelly * 0.42);
      var lensCenterX = (phys.pos + 0.5) * cellW;
      var lensCenterY = trackH * 0.5;
      var lensLeft = lensCenterX - lensW * 0.5;
      var lensTop = lensCenterY - lensH * 0.5;
      var lensRadius = Math.min(lensW, lensH) * 0.5;

      var scaleX = lensW / Math.max(1, cellW);
      var scaleY = lensH / Math.max(1, trackH);
      var tx = lensCenterX - cellW * 0.5;
      var ty = lensCenterY - trackH * 0.5;

      if (clampedLift > 0.005 || Math.abs(phys.barPull) > 0.05) {
        barEl.style.transform =
          'translate3d(' + phys.barPull.toFixed(2) + 'px, 0, 0) scale(' + (1 + clampedLift * 0.016).toFixed(4) + ')';
      } else {
        barEl.style.transform = '';
      }

      var pillTransform =
        clampedLift > 0.004 || Math.abs(phys.jelly) > 0.002
          ? 'translate3d(' + tx.toFixed(2) + 'px, ' + ty.toFixed(2) + 'px, 0) scale(' + scaleX.toFixed(4) + ', ' + scaleY.toFixed(4) + ')'
          : 'translate3d(' + Math.round(tx) + 'px, 0, 0)';

      platterEl.style.width = cellW.toFixed(2) + 'px';
      platterEl.style.height = trackH.toFixed(2) + 'px';
      platterEl.style.transform = pillTransform;
      platterEl.style.opacity = Math.max(0, 1 - clampedLift).toFixed(3);

      lensEl.style.width = cellW.toFixed(2) + 'px';
      lensEl.style.height = trackH.toFixed(2) + 'px';
      if (clampedLift > 0.02) {
        lensEl.style.transform = pillTransform;
        lensEl.style.opacity = Math.min(1, clampedLift * 1.35).toFixed(3);
      } else {
        lensEl.style.opacity = '0';
      }

      var x1 = Math.max(0, lensLeft).toFixed(1);
      var y1 = Math.max(0, lensTop).toFixed(1);
      var x2 = Math.min(trackW, lensLeft + lensW).toFixed(1);
      var y2 = Math.min(trackH, lensTop + lensH).toFixed(1);
      outsideLayer.style.clipPath =
        'polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ' +
        x1 + 'px ' + y1 + 'px, ' + x2 + 'px ' + y1 + 'px, ' + x2 + 'px ' + y2 + 'px, ' + x1 + 'px ' + y2 + 'px, ' + x1 + 'px ' + y1 + 'px)';

      var topInset = Math.max(-12, lensTop);
      var leftInset = Math.max(-12, lensLeft);
      var rightInset = Math.max(-12, trackW - (lensLeft + lensW));
      var bottomInset = Math.max(-12, trackH - (lensTop + lensH));
      insideClip.style.clipPath =
        'inset(' + topInset.toFixed(2) + 'px ' + rightInset.toFixed(2) + 'px ' + bottomInset.toFixed(2) + 'px ' + leftInset.toFixed(2) + 'px round ' + lensRadius.toFixed(1) + 'px)';

      if (clampedLift > 0.005) {
        var magnify = 1 + 0.14 * clampedLift;
        insideRowWrap.style.transformOrigin = lensCenterX.toFixed(1) + 'px ' + lensCenterY.toFixed(1) + 'px';
        insideRowWrap.style.transform = 'scale(' + magnify.toFixed(4) + ')';
      } else {
        insideRowWrap.style.transform = '';
      }
    }

    function tick(ts) {
      var dt = phys.lastTs ? Math.min(0.032, (ts - phys.lastTs) / 1000) : 1 / 60;
      phys.lastTs = ts;

      var stiffness = phys.dragging ? 620 : 250;
      var damping = phys.dragging ? 38 : 21;
      var prevPos = phys.pos;
      phys.vel += ((phys.targetPos - phys.pos) * stiffness - phys.vel * damping) * dt;
      phys.pos += phys.vel * dt;

      var speed = Math.abs(phys.vel);
      var travelLift = phys.dragging ? 1 : Math.min(1, speed * 0.28);
      var desiredLift = Math.max(phys.targetLift, travelLift);
      phys.liftVel += ((desiredLift - phys.lift) * 340 - phys.liftVel * 26) * dt;
      phys.lift = clamp(phys.lift + phys.liftVel * dt, 0, 1.12);

      var jellyTarget = Math.min(0.22, (Math.abs(phys.pos - prevPos) / Math.max(dt, 1e-3)) * 0.03);
      phys.jellyVel += ((jellyTarget - phys.jelly) * 140 - phys.jellyVel * 12) * dt;
      phys.jelly = clamp(phys.jelly + phys.jellyVel * dt, -0.07, 0.24);

      phys.barPull += (phys.barPullTarget - phys.barPull) * Math.min(1, dt * 22);

      var settled =
        !phys.dragging &&
        !phys.pointerDown &&
        Math.abs(phys.targetPos - phys.pos) < 0.001 &&
        speed < 0.003 &&
        phys.lift < 0.004 &&
        Math.abs(phys.liftVel) < 0.01 &&
        Math.abs(phys.jelly) < 0.002 &&
        Math.abs(phys.barPull) < 0.05;

      if (settled) {
        phys.pos = phys.targetPos;
        phys.vel = 0;
        phys.lift = 0;
        phys.liftVel = 0;
        phys.jelly = 0;
        phys.jellyVel = 0;
        phys.barPull = 0;
        phys.rafId = 0;
        phys.lastTs = 0;
        applyFrame();
        return;
      }

      applyFrame();
      phys.rafId = requestAnimationFrame(tick);
    }

    function ensureLoop() {
      if (!phys.rafId) {
        phys.lastTs = 0;
        phys.rafId = requestAnimationFrame(tick);
      }
    }

    function measure() {
      var tr = trackEl.getBoundingClientRect();
      if (tr.width > 0 && tr.height > 0) {
        trackSize = { width: tr.width, height: tr.height };
      }
      var br = barEl.getBoundingClientRect();
      if (br.width > 0 && br.height > 0) {
        barSize = { width: Math.round(br.width), height: Math.round(br.height) };
        updateOptics(barSize.width, barSize.height);
      }
      applyFrame();
    }

    function computePosAndOverdrag(clientX) {
      var rect = trackEl.getBoundingClientRect();
      if (rect.width <= 0) return { pos: phys.targetPos, pull: 0 };
      var cellWidth = Math.max(1, rect.width / count);
      var localX = clientX - rect.left;
      var raw = localX / cellWidth - 0.5;
      var max = count - 1;
      var pull = 0;
      if (localX < 0) pull = rubberBand(localX, 12);
      else if (localX > rect.width) pull = rubberBand(localX - rect.width, 12);

      var pos = raw;
      if (raw < 0) pos = rubberBand(raw, 0.2);
      else if (raw > max) pos = max + rubberBand(raw - max, 0.2);
      return { pos: pos, pull: pull };
    }

    function selectIndex(idx, animate) {
      var clamped = clamp(Math.round(idx), 0, count - 1);
      var target = items[clamped];
      if (!target) return;
      activeId = target.id;
      phys.targetPos = clamped;
      if (animate) {
        phys.liftVel = Math.max(phys.liftVel, 4.4);
        ensureLoop();
      } else {
        phys.pos = clamped;
        applyFrame();
      }
      a11yButtons.forEach(function (b, i) {
        if (i === clamped) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      });
      if (typeof window.navigateSidebar === 'function') {
        window.navigateSidebar(target.id);
      }
    }

    barEl.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      phys.pointerDown = true;
      phys.dragging = false;
      phys.downX = e.clientX;
      var r = computePosAndOverdrag(e.clientX);
      phys.downIndex = clamp(Math.round(r.pos), 0, count - 1);
      phys.pointerId = e.pointerId;
      try { barEl.setPointerCapture(e.pointerId); } catch (_) {}
      phys.targetLift = 1;
      phys.targetPos = phys.downIndex;
      ensureLoop();
    });

    barEl.addEventListener('pointermove', function (e) {
      var rect = barEl.getBoundingClientRect();
      if (rect.width > 0) {
        barEl.style.setProperty('--lg-x', Math.round(e.clientX - rect.left) + 'px');
        barEl.style.setProperty('--lg-y', Math.round(e.clientY - rect.top) + 'px');
      }
      if (!phys.pointerDown) return;
      if (!phys.dragging && Math.abs(e.clientX - phys.downX) > 6) {
        phys.dragging = true;
        phys.targetLift = 1;
      }
      if (phys.dragging) {
        var r = computePosAndOverdrag(e.clientX);
        phys.targetPos = r.pos;
        phys.barPullTarget = r.pull;
        ensureLoop();
      }
    });

    function finishPointer(e) {
      if (!phys.pointerDown) return;
      var wasDragging = phys.dragging;
      phys.pointerDown = false;
      phys.dragging = false;
      phys.targetLift = 0;
      phys.barPullTarget = 0;

      if (phys.pointerId !== null) {
        try { barEl.releasePointerCapture(phys.pointerId); } catch (_) {}
        phys.pointerId = null;
      }

      var r = computePosAndOverdrag(e.clientX);
      var targetIndex = wasDragging
        ? clamp(Math.round(phys.targetPos), 0, count - 1)
        : clamp(Math.round(r.pos), 0, count - 1);

      var prevId = activeId;
      var target = items[targetIndex];
      phys.targetPos = targetIndex;
      if (!wasDragging && target && target.id !== prevId) {
        phys.liftVel = Math.max(phys.liftVel, 4.4);
      }
      ensureLoop();

      if (target && target.id !== prevId) {
        activeId = target.id;
        a11yButtons.forEach(function (b, i) {
          if (i === targetIndex) b.setAttribute('aria-current', 'page');
          else b.removeAttribute('aria-current');
        });
        if (typeof window.navigateSidebar === 'function') {
          window.navigateSidebar(target.id);
        }
      }
    }

    function cancelPointer() {
      if (!phys.pointerDown) return;
      phys.pointerDown = false;
      phys.dragging = false;
      phys.targetLift = 0;
      phys.barPullTarget = 0;

      if (phys.pointerId !== null) {
        try { barEl.releasePointerCapture(phys.pointerId); } catch (_) {}
        phys.pointerId = null;
      }

      var currentIdx = items.findIndex(function (it) { return it.id === activeId; });
      phys.targetPos = currentIdx >= 0 ? currentIdx : 0;
      ensureLoop();
    }

    barEl.addEventListener('pointerup', finishPointer);
    barEl.addEventListener('pointercancel', cancelPointer);

    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(measure);
      ro.observe(trackEl);
      ro.observe(barEl);
    }
    window.addEventListener('resize', measure);
    requestAnimationFrame(measure);

    var api = {
      setActiveView: function (viewName) {
        var idx = items.findIndex(function (it) { return it.id === viewName; });
        if (idx < 0) return;
        activeId = viewName;
        if (!phys.dragging && phys.targetPos !== idx) {
          phys.targetPos = idx;
          phys.liftVel = Math.max(phys.liftVel, 4.0);
          ensureLoop();
        }
        a11yButtons.forEach(function (b, i) {
          if (i === idx) b.setAttribute('aria-current', 'page');
          else b.removeAttribute('aria-current');
        });
      },
      setUnreadCount: function (total) {
        unreadCount = Math.max(0, parseInt(total || 0, 10) || 0);
        var text = unreadCount > 99 ? '99+' : String(unreadCount);
        badgeNodes.forEach(function (b) {
          b.textContent = text;
          b.classList.toggle('hidden', unreadCount <= 0);
        });
      },
      updateLabels: function () {
        items.forEach(function (item, idx) {
          var txt = getDockLabel(item.id);
          if (labelNodes.outside[item.id]) labelNodes.outside[item.id].textContent = txt;
          if (labelNodes.inside[item.id]) labelNodes.inside[item.id].textContent = txt;
          if (a11yButtons[idx]) a11yButtons[idx].setAttribute('aria-label', txt);
        });
      },
      refreshGeometry: function () {
        requestAnimationFrame(measure);
      },
      getUnreadCount: function () {
        return unreadCount;
      }
    };

    window.iChatMobileDock = api;
    return api;
  }

  function bindInteractiveGlow() {
    document.addEventListener('pointermove', function (e) {
      var target = e.target && e.target.closest ? e.target.closest('.lg-interactive') : null;
      if (!target) return;
      var rect = target.getBoundingClientRect();
      target.style.setProperty('--lg-x', Math.round(e.clientX - rect.left) + 'px');
      target.style.setProperty('--lg-y', Math.round(e.clientY - rect.top) + 'px');
    }, { passive: true });
  }

  function init() {
    mountMobileLiquidDock();
    bindInteractiveGlow();
    if (typeof window.syncMobileDockState === 'function') window.syncMobileDockState();
    if (typeof window.syncMobileDockUnread === 'function') window.syncMobileDockUnread();
  }

  window.iChatLiquidGlass = {
    generateLiquidGlassMaps: generateLiquidGlassMaps,
    mountMobileLiquidDock: mountMobileLiquidDock
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
