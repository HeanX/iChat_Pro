/**
 * iChat Pro — Native Liquid Glass Optical Engine & Mobile Floating Dock
 *
 * Faithful mathematical & structural port of FlClash `prism_ui`
 * (`shaders/liquid_glass.frag` + `lib/navigation_dock.dart`):
 * - Split `_DockSurface` (`.mobile-dock-surface` carrying SDF refraction + rim)
 *   and `Clip.none` track so the lifted crystal water-droplet lens swells +8px
 *   beyond the dock rim without Chromium backdrop-filter clipping.
 * - Valid SVG `color-interpolation-filters="sRGB"` + `edgeMode="duplicate"`
 *   so flat interior stays zero-offset and circular bevel bends smoothly inward.
 * - 120fps damped spring physics (`_followSpring`, `_travelSpring`, `_jellySpring`,
 *   `_rubberBand`) with zero-layout-thrash GPU transforms & clip-path.
 */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var mapCache = new Map();
  var interactiveGlowBound = false;

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    var t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-5), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function isDarkTheme() {
    return Boolean(
      typeof document !== 'undefined' &&
      document.documentElement &&
      typeof document.documentElement.getAttribute === 'function' &&
      document.documentElement.getAttribute('data-theme') === 'dark'
    );
  }

  function getRimDpr(specDpr) {
    if (typeof specDpr === 'number' && specDpr > 0) {
      return clamp(specDpr, 1, 3);
    }
    var raw = typeof window !== 'undefined' && Number(window.devicePixelRatio);
    if (!raw || !(raw > 0)) return 1;
    return clamp(Math.round(raw * 2) / 2, 1, 3);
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
   * Generates FlClash `liquid_glass.frag` SDF displacement, RGB chromatic dispersion,
   * and HiDPI antialiased specular rim maps.
   */
  function generateLiquidGlassMaps(spec) {
    var width = Math.max(16, Math.round(spec.width));
    var height = Math.max(16, Math.round(spec.height));
    var radius = spec.radius;
    var bevel = spec.bevel;
    var refraction = spec.refraction;
    var dispersion = spec.dispersion || 0;
    var isDark = Boolean(spec.dark);
    var rimDpr = getRimDpr(spec.dpr);

    var cacheKey = [
      width,
      height,
      Math.round(radius),
      Math.round(bevel),
      refraction,
      dispersion,
      isDark ? 1 : 0,
      rimDpr
    ].join(':');
    if (mapCache.has(cacheKey)) {
      return mapCache.get(cacheKey);
    }

    var hx = width * 0.5;
    var hy = height * 0.5;
    var halfMinor = Math.min(hx, hy);
    var r = Math.min(radius, halfMinor);
    var effBevel = Math.max(Math.min(bevel, halfMinor * 0.55), 1e-3);
    var isLens = refraction < 0;

    var shiftsX = new Float32Array(width * height);
    var shiftsY = new Float32Array(width * height);
    var partX = new Float32Array(width * height);
    var partY = new Float32Array(width * height);
    var maxAbs = 1;
    var kPartReach = 10.0;
    var kPartHold = 7.0;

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

        var px = 0;
        var py = 0;
        if (dispersion > 0 && inset < kPartReach) {
          var weight = 0.5 * dispersion *
            (0.6 + 0.4 * Math.abs(ny) * Math.max(1.0 - inset / kPartHold, 0)) *
            (1.0 - smoothstep(kPartHold, kPartReach, inset));
          px = ny * weight;
          py = nx * weight;
        }
        partX[i] = px;
        partY[i] = py;

        maxAbs = Math.max(
          maxAbs,
          Math.abs(sx) + Math.abs(px),
          Math.abs(sy) + Math.abs(py)
        );
      }
    }

    var scale = Math.ceil(maxAbs * 2 * 10) / 10;

    function encodeShift(dx, dy) {
      var rVal = clamp(Math.round(128 + (dx / maxAbs) * 127), 0, 255);
      var gVal = clamp(Math.round(128 + (dy / maxAbs) * 127), 0, 255);
      return [rVal, gVal, 128, 255];
    }

    var mapUrl = encodeMapCanvas(width, height, function (x, y) {
      var idx = Math.floor(y) * width + Math.floor(x);
      return encodeShift(shiftsX[idx], shiftsY[idx]);
    });

    var redMapUrl;
    var blueMapUrl;
    if (dispersion > 0) {
      redMapUrl = encodeMapCanvas(width, height, function (x, y) {
        var idx = Math.floor(y) * width + Math.floor(x);
        return encodeShift(shiftsX[idx] + partX[idx], shiftsY[idx] + partY[idx]);
      });
      blueMapUrl = encodeMapCanvas(width, height, function (x, y) {
        var idx = Math.floor(y) * width + Math.floor(x);
        return encodeShift(shiftsX[idx] - partX[idx], shiftsY[idx] - partY[idx]);
      });
    }

    var rimW = Math.max(16, Math.round(width * rimDpr));
    var rimH = Math.max(16, Math.round(height * rimDpr));
    var rimUrl = encodeMapCanvas(rimW, rimH, function (x, y) {
      var cssX = x / rimDpr;
      var cssY = y / rimDpr;
      var cx = cssX - hx;
      var cy = cssY - hy;
      var dist = roundedBoxDistance(cx, cy, hx, hy, r);
      var edgeAlpha = 1.0 - smoothstep(-0.25, 0.35, dist);
      if (edgeAlpha <= 0.001) return [0, 0, 0, 0];

      var inset = Math.max(-dist, 0);
      var normal = roundedBoxNormal(cx, cy, hx, hy, r);
      var nx = normal[0];
      var ny = normal[1];

      if (isDark) {
        var rimLine = 1.0 - smoothstep(0.0, 1.0, inset);
        var darkFacing = isLens
          ? smoothstep(0.42, 0.95, Math.abs(ny))
          : Math.pow(Math.abs(ny), 1.7) * (ny < 0 ? 1.0 : 0.52);
        var darkBand = 1.0 - smoothstep(0.3, 1.45, inset);
        var darkTail = 1.0 - smoothstep(0.6, 2.8, inset);
        var darkShine = clamp(
          rimLine * (0.14 + 0.12 * Math.abs(ny)) + darkFacing * (darkBand * 0.30 + darkTail * 0.08),
          0,
          isLens ? 0.58 : 0.44
        ) * edgeAlpha;
        if (darkShine < 0.004) return [0, 0, 0, 0];
        return [255, 255, 255, Math.round(darkShine * 255)];
      }

      var sideFactor = Math.pow(Math.abs(nx), 3);
      var lineA = (0.10 + 0.09 * sideFactor) * (1.0 - smoothstep(0.0, 0.85, inset));
      var within = Math.max(inset - 0.5, 0);
      var lightFacing = isLens
        ? smoothstep(0.50, 0.95, Math.abs(ny))
        : ny * ny * (0.65 + 0.35 * (ny < 0 ? 1.0 : 0.72));
      var lightBand = 1.0 - smoothstep(0.0, 1.35, within);
      var lightTail = 1.0 - smoothstep(0.0, 3.0, within);
      var shineA = clamp(lightFacing * (lightBand * 0.72 + lightTail * 0.16), 0, 1) * (isLens ? 0.90 : 0.78);
      var outA = shineA + lineA * (1.0 - shineA);
      var finalA = outA * edgeAlpha;
      if (finalA < 0.004) return [0, 0, 0, 0];
      var invA = outA > 1e-4 ? 1.0 / outA : 0;
      var rCol = Math.round((255 * shineA + 15 * lineA * (1.0 - shineA)) * invA);
      var gCol = Math.round((255 * shineA + 28 * lineA * (1.0 - shineA)) * invA);
      var bCol = Math.round((255 * shineA + 38 * lineA * (1.0 - shineA)) * invA);
      return [rCol, gCol, bCol, Math.round(finalA * 255)];
    });

    var result = {
      width: width,
      height: height,
      mapUrl: mapUrl,
      redMapUrl: redMapUrl,
      blueMapUrl: blueMapUrl,
      scale: scale,
      rimUrl: rimUrl,
      rimWidth: rimW,
      rimHeight: rimH,
      dpr: rimDpr,
      dark: isDark
    };
    if (mapCache.size > 32) mapCache.clear();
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
   * Dual-state Dock glyphs matching D:\Code\ChristmasTree\src\components\LiquidDock.tsx:
   * - Unselected (filled=false): crisp 23x23 outline (stroke-width 1.85) in calm slate
   * - Active (filled=true): solid 23x23 theme accent silhouette with crisp white cutouts
   */
  function createDockGlyph(id, filled) {
    var svg = svgEl('svg', { viewBox: '0 0 24 24', class: 'mobile-dock-glyph', fill: 'none', 'aria-hidden': 'true' });
    var color = 'currentColor';

    if (id === 'chat') {
      if (filled) {
        svg.appendChild(svgEl('path', {
          d: 'M20.4 11.4c0 4.25-3.76 7.7-8.4 7.7-1.28 0-2.5-.26-3.58-.73L3.7 19.9a.55.55 0 0 1-.7-.72l1.42-3.82A7.2 7.2 0 0 1 3.6 11.4c0-4.25 3.76-7.7 8.4-7.7s8.4 3.45 8.4 7.7z',
          fill: color
        }));
        svg.appendChild(svgEl('path', {
          d: 'M8.4 10.1h7.2M8.4 13.4h4.6',
          stroke: '#ffffff',
          'stroke-width': '1.85',
          'stroke-linecap': 'round'
        }));
        return svg;
      }
      svg.appendChild(svgEl('path', {
        d: 'M20 11.4c0 4.1-3.6 7.4-8 7.4-1.2 0-2.4-.25-3.4-.7L4 19.6l1.35-3.65A6.9 6.9 0 0 1 4 11.4C4 7.3 7.6 4 12 4s8 3.3 8 7.4z',
        stroke: color,
        'stroke-width': '1.85',
        'stroke-linejoin': 'round'
      }));
      svg.appendChild(svgEl('path', {
        d: 'M8.6 10.2h6.8M8.6 13.4h4.4',
        stroke: color,
        'stroke-width': '1.75',
        'stroke-linecap': 'round'
      }));
      return svg;
    }

    if (id === 'contacts') {
      if (filled) {
        svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '9.4', fill: color }));
        svg.appendChild(svgEl('circle', { cx: '12', cy: '9.1', r: '3', fill: '#ffffff' }));
        svg.appendChild(svgEl('path', {
          d: 'M6.6 18.2c1.1-2.5 3.1-3.9 5.4-3.9s4.3 1.4 5.4 3.9c-1.5 1.3-3.4 2-5.4 2s-3.9-.7-5.4-2z',
          fill: '#ffffff'
        }));
        return svg;
      }
      svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '9', stroke: color, 'stroke-width': '1.85' }));
      svg.appendChild(svgEl('circle', { cx: '12', cy: '9.2', r: '2.7', stroke: color, 'stroke-width': '1.8' }));
      svg.appendChild(svgEl('path', {
        d: 'M7.2 18.2c.9-2.3 2.6-3.6 4.8-3.6s3.9 1.3 4.8 3.6',
        stroke: color,
        'stroke-width': '1.8',
        'stroke-linecap': 'round'
      }));
      return svg;
    }

    if (id === 'groups') {
      if (filled) {
        svg.appendChild(svgEl('circle', { cx: '16.4', cy: '8.9', r: '2.7', fill: color, opacity: '0.82' }));
        svg.appendChild(svgEl('path', {
          d: 'M15.3 13.5c2.8.2 5.1 1.9 5.4 4.7 0 .5-.4 1-.9 1h-3.6c.2-.6.3-1.2.3-1.8 0-1.5-.4-2.8-1.2-3.9z',
          fill: color,
          opacity: '0.82'
        }));
        svg.appendChild(svgEl('circle', { cx: '9.3', cy: '8.2', r: '3.5', fill: color }));
        svg.appendChild(svgEl('path', {
          d: 'M3.1 18.4c.3-3.3 3-5.3 6.2-5.3s5.9 2 6.2 5.3c0 .6-.4 1-1 1H4.1c-.6 0-1-.4-1-1z',
          fill: color
        }));
        return svg;
      }
      svg.appendChild(svgEl('circle', { cx: '9.2', cy: '8.2', r: '3.1', stroke: color, 'stroke-width': '1.85' }));
      svg.appendChild(svgEl('path', {
        d: 'M3.6 18.8c.4-3.1 2.7-4.9 5.6-4.9s5.2 1.8 5.6 4.9',
        stroke: color,
        'stroke-width': '1.85',
        'stroke-linecap': 'round'
      }));
      svg.appendChild(svgEl('path', {
        d: 'M15.6 5.9a2.6 2.6 0 1 1 0 5',
        stroke: color,
        'stroke-width': '1.8',
        'stroke-linecap': 'round'
      }));
      svg.appendChild(svgEl('path', {
        d: 'M16.8 14.2c2.1.4 3.6 1.9 3.9 4.5',
        stroke: color,
        'stroke-width': '1.8',
        'stroke-linecap': 'round'
      }));
      return svg;
    }

    // settings-home
    var gearPath = 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z';
    if (filled) {
      svg.appendChild(svgEl('path', { d: gearPath, fill: color }));
      svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '3.4', fill: '#ffffff' }));
      return svg;
    }
    svg.appendChild(svgEl('path', {
      d: gearPath,
      stroke: color,
      'stroke-width': '1.85',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    }));
    svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '3', stroke: color, 'stroke-width': '1.85' }));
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
    var maskEl = svgEl('mask', {
      id: 'lg-dock-outside-mask',
      maskUnits: 'userSpaceOnUse',
      maskContentUnits: 'userSpaceOnUse',
      x: '-80',
      y: '-80',
      width: '720',
      height: '220'
    });
    var maskBgRect = svgEl('rect', {
      x: '-80',
      y: '-80',
      width: '720',
      height: '220',
      fill: '#ffffff'
    });
    var maskHoleRect = svgEl('rect', {
      x: '0',
      y: '0',
      width: '0',
      height: '0',
      rx: '0',
      ry: '0',
      fill: '#000000'
    });
    maskEl.appendChild(maskBgRect);
    maskEl.appendChild(maskHoleRect);
    defs.appendChild(maskEl);
    filterSvg.appendChild(defs);
    nav.appendChild(filterSvg);

    // Outer interactive bar container (overflow: visible so lifted crystal lens can swell +8px!)
    var barEl = document.createElement('div');
    barEl.className = 'mobile-dock-bar';

    // Dedicated `_DockSurface` background layer carrying real SDF refraction
    var surfaceEl = document.createElement('div');
    surfaceEl.setAttribute('aria-hidden', 'true');
    surfaceEl.className = 'lg-surface lg-interactive lg-dock-bar mobile-dock-surface';

    var rimImg = document.createElement('img');
    rimImg.setAttribute('aria-hidden', 'true');
    rimImg.alt = '';
    rimImg.className = 'mobile-dock-rim';
    barEl.appendChild(surfaceEl);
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
    var outsideCells = [];
    var badgeNodes = [];
    var a11yButtons = [];

    function buildRow(filled) {
      var row = document.createElement('div');
      row.className = 'mobile-dock-row';
      items.forEach(function (item) {
        var cell = document.createElement('div');
        cell.className = 'mobile-dock-cell' + (filled ? ' is-inside-active' : '');
        cell.dataset.dockId = item.id;

        var iconWrap = document.createElement('span');
        iconWrap.className = 'mobile-dock-icon-wrap';
        if (filled) {
          iconWrap.appendChild(createDockGlyph(item.id, true));
        } else {
          var outlineSpan = document.createElement('span');
          outlineSpan.className = 'mobile-dock-glyph-outline';
          outlineSpan.appendChild(createDockGlyph(item.id, false));
          var filledSpan = document.createElement('span');
          filledSpan.className = 'mobile-dock-glyph-filled';
          filledSpan.appendChild(createDockGlyph(item.id, true));
          iconWrap.appendChild(outlineSpan);
          iconWrap.appendChild(filledSpan);
        }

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
        if (!filled) outsideCells.push(cell);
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

    var trackSize = { width: 344, height: 52 };
    var barSize = { width: 352, height: 60 };
    var opticsAppliedKey = '';
    var currentFilterNode = null;
    var filterSeq = 0;
    var hasSyncedInitialView = false;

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
      var dark = isDarkTheme();
      var dpr = getRimDpr();
      var key = w + 'x' + h + ':' + (dark ? 'd' : 'l') + ':' + dpr;
      if (key === opticsAppliedKey) return;
      opticsAppliedKey = key;

      // Exact FlClash / ChristmasTree LiquidGlassStyle.pill parameters
      // (bevel=20, refraction=60, blur=7.5 haze mixed 62/38 with sharp edge refraction)
      var maps = generateLiquidGlassMaps({
        width: w,
        height: h,
        radius: h * 0.5,
        bevel: 20,
        refraction: 60,
        dispersion: 0,
        dark: dark,
        dpr: dpr
      });
      if (!maps || !maps.mapUrl) return;

      if (currentFilterNode && currentFilterNode.parentNode === defs) {
        defs.removeChild(currentFilterNode);
      }
      var filterId = 'lg-dock-refract-live-' + (++filterSeq);
      var filter = svgEl('filter', {
        id: filterId,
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
        stdDeviation: '7.5',
        edgeMode: 'duplicate',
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
      currentFilterNode = filter;

      // Apply inline on `_DockSurface` so CSS minifiers never strip url(#...)
      surfaceEl.style.backdropFilter = dark
        ? 'url(#' + filterId + ') saturate(195%) brightness(1.06)'
        : 'url(#' + filterId + ') saturate(210%) brightness(1.04)';
      if (maps.rimUrl) {
        rimImg.src = maps.rimUrl;
        rimImg.style.display = 'block';
        surfaceEl.classList.add('has-rim-optics');
      } else {
        rimImg.style.display = 'none';
        surfaceEl.classList.remove('has-rim-optics');
      }
    }

    function applyFrame() {
      var trackW = trackSize.width;
      var trackH = trackSize.height;
      var cellW = trackW / count;
      var clampedLift = clamp(phys.lift, 0, 1);
      var activeIdx = clamp(Math.round(phys.targetPos), 0, count - 1);

      // Resting fast-path: zero mask / zero clip-path / zero transform on text layers so
      // Chromium renders 12px CJK Dock labels with native crisp ClearType AA.
      var isResting =
        !phys.dragging &&
        !phys.pointerDown &&
        phys.rafId === 0 &&
        clampedLift < 0.004 &&
        Math.abs(phys.pos - activeIdx) < 0.004 &&
        Math.abs(phys.jelly) < 0.002 &&
        Math.abs(phys.barPull) < 0.05;

      if (isResting) {
        barEl.style.transform = '';
        var restLeft = Math.round(activeIdx * cellW);
        var restRight = Math.round((activeIdx + 1) * cellW);
        platterEl.style.left = restLeft + 'px';
        platterEl.style.top = '0px';
        platterEl.style.width = Math.max(1, restRight - restLeft) + 'px';
        platterEl.style.height = Math.round(trackH) + 'px';
        platterEl.style.transform = '';
        platterEl.style.opacity = '1';

        lensEl.style.opacity = '0';
        lensEl.style.display = 'none';
        lensEl.style.transform = '';

        outsideLayer.style.mask = '';
        outsideLayer.style.webkitMask = '';
        outsideLayer.style.clipPath = '';
        insideClip.style.display = 'none';
        insideClip.style.clipPath = '';
        insideRowWrap.style.transform = '';

        outsideCells.forEach(function (cell, idx) {
          cell.classList.toggle('is-resting-active', idx === activeIdx);
        });
        return;
      }

      outsideCells.forEach(function (cell) {
        cell.classList.remove('is-resting-active');
      });
      insideClip.style.display = 'block';

      var growth = 8 * clampedLift;
      var lensW = (cellW + growth * 2) * (1 + phys.jelly);
      var lensH = (trackH + growth * 2) * (1 - phys.jelly * 0.45);
      var lensCenterX = (phys.pos + 0.5) * cellW;
      var lensCenterY = trackH * 0.5;
      var lensLeft = lensCenterX - lensW * 0.5;
      var lensTop = lensCenterY - lensH * 0.5;
      var lensRadius = Math.min(lensW, lensH) * 0.5;

      if (clampedLift > 0.005 || Math.abs(phys.barPull) > 0.05) {
        barEl.style.transform =
          'translate3d(' + phys.barPull.toFixed(2) + 'px, 0, 0) scale(' + (1 + clampedLift * 0.018).toFixed(4) + ')';
      } else {
        barEl.style.transform = '';
      }

      platterEl.style.left = lensLeft.toFixed(2) + 'px';
      platterEl.style.top = lensTop.toFixed(2) + 'px';
      platterEl.style.width = Math.max(0, lensW).toFixed(2) + 'px';
      platterEl.style.height = Math.max(0, lensH).toFixed(2) + 'px';
      platterEl.style.transform = '';
      platterEl.style.opacity = Math.max(0, 1 - clampedLift).toFixed(3);

      if (clampedLift > 0.02) {
        lensEl.style.display = 'block';
        lensEl.style.left = lensLeft.toFixed(2) + 'px';
        lensEl.style.top = lensTop.toFixed(2) + 'px';
        lensEl.style.width = Math.max(0, lensW).toFixed(2) + 'px';
        lensEl.style.height = Math.max(0, lensH).toFixed(2) + 'px';
        lensEl.style.transform = '';
        lensEl.style.opacity = Math.min(1, clampedLift * 1.35).toFixed(3);
      } else {
        lensEl.style.display = 'none';
        lensEl.style.opacity = '0';
        lensEl.style.transform = '';
      }

      maskHoleRect.setAttribute('x', lensLeft.toFixed(2));
      maskHoleRect.setAttribute('y', lensTop.toFixed(2));
      maskHoleRect.setAttribute('width', Math.max(0, lensW).toFixed(2));
      maskHoleRect.setAttribute('height', Math.max(0, lensH).toFixed(2));
      maskHoleRect.setAttribute('rx', Math.max(0, lensRadius).toFixed(2));
      maskHoleRect.setAttribute('ry', Math.max(0, lensRadius).toFixed(2));
      outsideLayer.style.clipPath = '';
      outsideLayer.style.mask = 'url(#lg-dock-outside-mask)';
      outsideLayer.style.webkitMask = 'url(#lg-dock-outside-mask)';

      insideClip.style.clipPath = '';
      insideClip.style.left = lensLeft.toFixed(2) + 'px';
      insideClip.style.top = lensTop.toFixed(2) + 'px';
      insideClip.style.width = Math.max(0, lensW).toFixed(2) + 'px';
      insideClip.style.height = Math.max(0, lensH).toFixed(2) + 'px';
      insideRowWrap.style.width = trackW + 'px';
      insideRowWrap.style.height = trackH + 'px';
      insideRowWrap.style.transformOrigin = lensCenterX.toFixed(2) + 'px ' + lensCenterY.toFixed(2) + 'px';

      var magnify = 1 + 0.15 * clampedLift;
      insideRowWrap.style.transform = clampedLift > 0.005
        ? 'translate3d(' + (-lensLeft).toFixed(2) + 'px, ' + (-lensTop).toFixed(2) + 'px, 0) scale(' + magnify.toFixed(4) + ')'
        : 'translate3d(' + (-lensLeft).toFixed(2) + 'px, ' + (-lensTop).toFixed(2) + 'px, 0)';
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

      var jellyTarget = Math.min(0.22, (Math.abs(phys.pos - prevPos) / Math.max(dt, 1e-3)) * 0.032);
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
      var tw = trackEl.clientWidth || trackEl.offsetWidth;
      var th = trackEl.clientHeight || trackEl.offsetHeight;
      if (tw > 0 && th > 0) {
        trackSize = { width: tw, height: th };
        var mw = Math.ceil(tw + 160);
        var mh = Math.ceil(th + 160);
        maskEl.setAttribute('width', String(mw));
        maskEl.setAttribute('height', String(mh));
        maskBgRect.setAttribute('width', String(mw));
        maskBgRect.setAttribute('height', String(mh));
      }
      var bw = Math.round(surfaceEl.offsetWidth || barEl.offsetWidth);
      var bh = Math.round(surfaceEl.offsetHeight || barEl.offsetHeight);
      if (bw > 0 && bh > 0) {
        barSize = { width: bw, height: bh };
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
      if (localX < 0) pull = rubberBand(localX, 14);
      else if (localX > rect.width) pull = rubberBand(localX - rect.width, 14);

      var pos = raw;
      if (raw < 0) pos = rubberBand(raw, 0.22);
      else if (raw > max) pos = max + rubberBand(raw - max, 0.22);
      return { pos: pos, pull: pull };
    }

    function selectIndex(idx, animate) {
      var clamped = clamp(Math.round(idx), 0, count - 1);
      var target = items[clamped];
      if (!target) return;
      activeId = target.id;
      phys.targetPos = clamped;
      if (animate) {
        phys.liftVel = Math.max(phys.liftVel, 4.5);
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
      hasSyncedInitialView = true;
      barEl.classList.add('is-pressed');
      var rect = surfaceEl.getBoundingClientRect();
      if (rect.width > 0) {
        surfaceEl.style.setProperty('--lg-x', Math.round(e.clientX - rect.left) + 'px');
        surfaceEl.style.setProperty('--lg-y', Math.round(e.clientY - rect.top) + 'px');
      }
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
      var rect = surfaceEl.getBoundingClientRect();
      if (rect.width > 0) {
        surfaceEl.style.setProperty('--lg-x', Math.round(e.clientX - rect.left) + 'px');
        surfaceEl.style.setProperty('--lg-y', Math.round(e.clientY - rect.top) + 'px');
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
      barEl.classList.remove('is-pressed');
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
        phys.liftVel = Math.max(phys.liftVel, 4.5);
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
      barEl.classList.remove('is-pressed');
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

    function syncHiddenAccessibility() {
      var isHidden = nav.classList.contains('mobile-dock-hidden') || nav.getAttribute('aria-hidden') === 'true';
      a11yButtons.forEach(function (btn) {
        btn.tabIndex = isHidden ? -1 : 0;
      });
      if (isHidden) {
        cancelPointer();
      }
    }

    barEl.addEventListener('pointerup', finishPointer);
    barEl.addEventListener('pointercancel', cancelPointer);

    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(measure);
      ro.observe(trackEl);
      ro.observe(surfaceEl);
    }
    if (typeof MutationObserver !== 'undefined') {
      if (document.documentElement) {
        var themeObserver = new MutationObserver(function () {
          updateOptics(barSize.width, barSize.height);
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme']
        });
      }
      var navObserver = new MutationObserver(syncHiddenAccessibility);
      navObserver.observe(nav, {
        attributes: true,
        attributeFilter: ['class', 'aria-hidden']
      });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('themeChanged', function () {
        updateOptics(barSize.width, barSize.height);
      });
      window.addEventListener('resize', measure);
    }
    syncHiddenAccessibility();
    requestAnimationFrame(measure);

    var api = {
      setActiveView: function (viewName) {
        var idx = items.findIndex(function (it) { return it.id === viewName; });
        if (idx < 0) return;
        activeId = viewName;
        if (!hasSyncedInitialView && !phys.pointerDown && !phys.dragging) {
          hasSyncedInitialView = true;
          phys.pos = idx;
          phys.targetPos = idx;
          applyFrame();
        } else if (!phys.dragging && phys.targetPos !== idx) {
          hasSyncedInitialView = true;
          phys.targetPos = idx;
          phys.liftVel = Math.max(phys.liftVel, 4.2);
          ensureLoop();
        } else if (!phys.dragging && phys.rafId === 0) {
          hasSyncedInitialView = true;
          applyFrame();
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
        var chatTitle = document.getElementById('mobile-chat-title-text');
        if (chatTitle && !chatTitle.dataset.connectionOverride) {
          chatTitle.textContent = getDockLabel('chat');
        }
        var contactsTitle = document.getElementById('mobile-contacts-title-text');
        if (contactsTitle) contactsTitle.textContent = getDockLabel('contacts');
        var groupsTitle = document.getElementById('mobile-groups-title-text');
        if (groupsTitle) groupsTitle.textContent = getDockLabel('groups');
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
    if (interactiveGlowBound) return;
    interactiveGlowBound = true;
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
    if (window.iChatMobileDock && typeof window.iChatMobileDock.updateLabels === 'function') {
      window.iChatMobileDock.updateLabels();
    }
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
