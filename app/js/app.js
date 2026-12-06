/*
 * app.js — 山体晕渲制图台 UI：瓦片打开、制图画布渲染、光照/平移联动、
 * 亮度剖线并排图、采样加密选址、拼缝/坡向核验、来源与原值回查。
 * 地形计算全部委托给 window.TerrainCore（与 Node 核验同一份核心）。
 */
(function () {
  'use strict';
  var TC = window.TerrainCore;
  var STORE_KEY = 'hillshade-canvas-state-v1';

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt(x, n) { return Number(x).toFixed(n == null ? 3 : n); }
  function fmtDiff(x) { return Number(x) === 0 ? '0（完全一致）' : Number(x).toExponential(2); }
  function niceRound(x) {
    if (!(x > 0)) return 1;
    var p = Math.pow(10, Math.floor(Math.log10(x)));
    var f = x / p;
    var g = f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10;
    return g * p;
  }
  function fetchJson(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
      return r.json();
    });
  }

  var state = {
    manifest: null,
    metaById: new Map(),
    tileCache: new Map(),
    currentId: null,
    tile: null,
    sourceName: null,
    light: { azimuthDeg: 180, altitudeDeg: 35, zExaggeration: 1 },
    layers: { hill: true, snow: false, path: true, transect: true, grid: false },
    transectId: 'P0-ridge-junction',
    customTransect: null,
    drawMode: false,
    drawFirst: null,
    view: null,
    shade: null,
    profile: null,
    transectDef: null,
    hillCanvas: null,
    snowCanvas: null,
    sampling: null,
    comparison: null,
    hover: null,
    profileHoverK: null,
    locate: null,
    drag: null
  };

  // ------------------------------------------------------------ 持久化编辑状态
  function readAllEdits() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveEdit() {
    if (!state.currentId) return;
    try {
      var all = readAllEdits();
      all[state.currentId] = {
        light: state.light,
        layers: state.layers,
        transectId: state.transectId,
        customTransect: state.customTransect,
        view: state.view,
        savedAt: new Date(0).toISOString() // 固定占位，保持可序列化；不参与任何计算
      };
      localStorage.setItem(STORE_KEY, JSON.stringify(all));
    } catch (e) { /* 隐私模式等场景下静默 */ }
  }
  function readEdit(id) { return readAllEdits()[id] || null; }

  var saveTimer = null;
  function saveEditDebounced() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveEdit, 350);
  }

  // ------------------------------------------------------------ 瓦片加载
  function tileUrl(file) {
    return new URL('../tiles/' + file, window.location.href).href;
  }

  function populateSelect() {
    var sel = $('#tileSelect');
    sel.innerHTML = '';
    (state.manifest.tiles || []).forEach(function (m) {
      var o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.title + '（' + m.file + '）';
      sel.appendChild(o);
    });
  }

  function ensureTile(id) {
    if (state.tileCache.has(id)) return Promise.resolve(state.tileCache.get(id));
    var meta = state.metaById.get(id);
    if (!meta) return Promise.reject(new Error('未知瓦片 id: ' + id));
    return fetchJson(tileUrl(meta.file)).then(function (t) {
      state.tileCache.set(id, t);
      return t;
    });
  }

  function activateTile(tile, sourceName) {
    state.tile = tile;
    state.currentId = tile.id;
    state.sourceName = sourceName || (state.metaById.get(tile.id) || {}).file || (tile.id + '.tile.json');
    state.tileCache.set(tile.id, tile);
    state.customTransect = null;
    state.transectId = (tile.transects && tile.transects[0] && tile.transects[0].id) || 'auto-mid';
    state.drawMode = false;
    state.drawFirst = null;
    state.profileHoverK = null;
    state.locate = null;
    state.snowCanvas = null;

    var edit = readEdit(tile.id);
    if (!edit && tile.canvasEdit) {
      var ce = tile.canvasEdit;
      edit = {
        light: ce.light, layers: ce.layers,
        transectId: ce.transect ? ce.transect.id : null,
        view: ce.view, customTransect: null
      };
      if (ce.transect && ce.transect.id === 'custom') edit.customTransect = ce.transect;
    }
    if (edit) {
      if (edit.light) state.light = Object.assign({}, state.light, edit.light);
      if (edit.layers) state.layers = Object.assign({}, state.layers, edit.layers);
      if (edit.transectId) state.transectId = edit.transectId;
      if (edit.customTransect) state.customTransect = edit.customTransect;
    } else if (tile.lighting && tile.lighting.canvasDefault) {
      state.light = Object.assign({}, state.light, tile.lighting.canvasDefault);
    }
    syncLightControls();
    syncLayerCheckboxes();
    syncThemeButtons();

    var sel = $('#tileSelect');
    if (!$$('option', sel).some(function (o) { return o.value === tile.id; })) {
      var o = document.createElement('option');
      o.value = tile.id;
      o.textContent = '[已打开文件] ' + (sourceName || tile.name || tile.id);
      sel.appendChild(o);
    }
    sel.value = tile.id;

    state.view = (edit && edit.view) ? edit.view : null;
    if (!state.view) fitView();

    state.sampling = tile.sampling ? TC.planSampling(tile) : null;
    renderTransectButtons();
    renderProvenance();
    renderSampling();
    renderSourceNote();
    $('#mapTitle').textContent = '制图画布 · ' + (tile.title || tile.name || tile.id);
    $('#loadingBadge').style.display = 'none';
    recompute();
    saveEdit();
  }

  function openTile(id) {
    $('#loadingBadge').style.display = 'flex';
    $('#loadingBadge').textContent = '正在加载 ' + id + ' …';
    return ensureTile(id).then(function (t) { activateTile(t); })
      .catch(function (err) {
        $('#loadingBadge').textContent = '加载失败：' + err.message;
        toast('瓦片加载失败：' + err.message);
      });
  }

  function openTileObject(obj, sourceName) {
    if (!obj || obj.format !== 'analytic-slope-elevation-tile' || !obj.elevation) {
      toast('文件不是有效的 analytic-slope-elevation-tile 瓦片');
      return;
    }
    activateTile(obj, sourceName || obj.id + '.tile.json');
    toast('已在制图画布打开：' + (obj.title || obj.id));
  }

  // ------------------------------------------------------------ 剖线定义
  function autoTransect(tile) {
    var g = tile.grid;
    return {
      id: 'auto-mid', name: '中部横剖线（自动）',
      pointsIndex: [[4, Math.floor(g.ny / 2)], [g.nx - 5, Math.floor(g.ny / 2)]],
      sampleCount: 241
    };
  }
  function currentTransect() {
    var t = state.tile;
    if (state.transectId === 'custom' && state.customTransect) return state.customTransect;
    if (t.transects) {
      var found = t.transects.find(function (tr) { return tr.id === state.transectId; });
      if (found) return found;
    }
    if (state.transectId === 'auto-mid' || !t.transects) return autoTransect(t);
    return t.transects[0] || autoTransect(t);
  }

  function renderTransectButtons() {
    var box = $('#transectButtons');
    box.innerHTML = '';
    var trs = state.tile.transects || [];
    trs.forEach(function (tr) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'transect-btn' + (state.transectId === tr.id ? ' active' : '');
      b.textContent = tr.name.replace(/^P\d+\s*/, '');
      b.title = tr.name;
      b.addEventListener('click', function () { selectTransect(tr.id); });
      box.appendChild(b);
    });
    if (state.customTransect) {
      var cb = document.createElement('button');
      cb.type = 'button';
      cb.className = 'transect-btn custom' + (state.transectId === 'custom' ? ' active' : '');
      cb.textContent = '自定义剖线';
      cb.addEventListener('click', function () { selectTransect('custom'); });
      box.appendChild(cb);
    }
  }
  function selectTransect(id) {
    state.transectId = id;
    state.profileHoverK = null;
    renderTransectButtons();
    recompute();
    renderProfileReadout(null);
    saveEdit();
  }

  // ------------------------------------------------------------ 画布尺寸/变换
  var mapCanvas = $('#mapCanvas');
  var mapCtx = mapCanvas.getContext('2d');
  var profileCanvas = $('#profileCanvas');
  var profileCtx = profileCanvas.getContext('2d');

  function canvasCssSize(cv) {
    return { w: cv.clientWidth || cv.width, h: cv.clientHeight || cv.height };
  }
  function ensureBitmap(cv, ctx) {
    var dpr = window.devicePixelRatio || 1;
    var w = cv.clientWidth, h = cv.clientHeight;
    if (w > 0 && h > 0 && (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr))) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: w || cv.width, h: h || cv.height, dpr: dpr };
  }

  function fitView() {
    if (!state.tile) return;
    var size = canvasCssSize(mapCanvas);
    var nx = state.tile.grid.nx, ny = state.tile.grid.ny;
    var s = Math.min((size.w - 24) / nx, (size.h - 24) / ny);
    state.view = { s: s, tx: (size.w - nx * s) / 2, ty: (size.h - ny * s) / 2 };
  }

  function cellToScreen(fi, fj) {
    var v = state.view;
    return [v.tx + fi * v.s, v.ty + fj * v.s];
  }
  function screenToCell(mx, my) {
    var v = state.view;
    return { fi: (mx - v.tx) / v.s, fj: (my - v.ty) / v.s };
  }

  // ------------------------------------------------------------ 晕渲栅格缓存
  function paintHillCanvas() {
    var tile = state.tile;
    var nx = tile.grid.nx, ny = tile.grid.ny;
    var hc = state.hillCanvas || document.createElement('canvas');
    hc.width = nx; hc.height = ny;
    var hctx = hc.getContext('2d');
    var img = hctx.createImageData(nx, ny);
    var sh = state.shade;
    for (var k = 0; k < nx * ny; k++) {
      var g = Math.round(TC.clamp(sh[k], 0, 1) * 255);
      img.data[k * 4] = g; img.data[k * 4 + 1] = g; img.data[k * 4 + 2] = g; img.data[k * 4 + 3] = 255;
    }
    hctx.putImageData(img, 0, 0);
    state.hillCanvas = hc;
  }

  function buildSnowCanvas() {
    var tile = state.tile;
    var snow = tile.features && tile.features.snowline;
    if (!snow) { state.snowCanvas = null; return; }
    var nx = tile.grid.nx, ny = tile.grid.ny;
    var sc = document.createElement('canvas');
    sc.width = nx; sc.height = ny;
    var sctx = sc.getContext('2d');
    var img = sctx.createImageData(nx, ny);
    var zs = snow.elevation_m;
    for (var j = 0; j < ny; j++) {
      for (var i = 0; i < nx; i++) {
        var k = j * nx + i;
        if (tile.elevation[j][i] >= zs) {
          img.data[k * 4] = 224; img.data[k * 4 + 1] = 240; img.data[k * 4 + 2] = 255;
          img.data[k * 4 + 3] = 168;
        }
      }
    }
    sctx.putImageData(img, 0, 0);
    state.snowCanvas = sc;
  }

  // ------------------------------------------------------------ 地图绘制
  function renderMap() {
    var tile = state.tile;
    if (!tile) return;
    var size = ensureBitmap(mapCanvas, mapCtx);
    var W = size.w, H = size.h;
    var ctx = mapCtx;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#e9e4d8';
    ctx.fillRect(0, 0, W, H);

    if (!state.view) fitView();
    var v = state.view;
    var g = tile.grid;
    var rx = v.tx - v.s / 2, ry = v.ty - v.s / 2, rw = g.nx * v.s, rh = g.ny * v.s;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (state.layers.hill && state.hillCanvas) {
      ctx.drawImage(state.hillCanvas, rx, ry, rw, rh);
    }
    if (state.layers.snow) {
      if (!state.snowCanvas) buildSnowCanvas();
      if (state.snowCanvas) ctx.drawImage(state.snowCanvas, rx, ry, rw, rh);
    }

    // 坐标网格
    if (state.layers.grid) {
      var step = Math.max(1, Math.ceil(56 / v.s));
      ctx.strokeStyle = 'rgba(20,50,74,0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var i = 0; i < g.nx; i += step) {
        var x = cellToScreen(i, 0)[0];
        ctx.moveTo(x, ry); ctx.lineTo(x, ry + rh);
      }
      for (var j = 0; j < g.ny; j += step) {
        var y = cellToScreen(0, j)[1];
        ctx.moveTo(rx, y); ctx.lineTo(rx + rw, y);
      }
      ctx.stroke();
    }

    // 雪线（解析等高线矢量）
    if (state.layers.snow && tile.features && tile.features.snowline) {
      drawPolylineIndex(ctx, tile.features.snowline.polylineIndex, {
        color: '#eaf6ff', halo: 'rgba(8,47,73,0.85)', width: 2.6, dash: null
      });
      var sp = tile.features.snowline.polylineIndex[0];
      var sp2 = tile.features.snowline.polylineIndex[tile.features.snowline.polylineIndex.length - 1];
      var mid = [(sp[0] + sp2[0]) / 2, (sp[1] + sp2[1]) / 2];
      var mp = cellToScreen(mid[0], mid[1]);
      drawPill(ctx, mp[0], mp[1] - 12, tile.features.snowline.style.label || ('雪线 ' + tile.features.snowline.elevation_m + ' m'),
        { bg: 'rgba(8,47,73,0.82)', fg: '#eaf6ff', font: '12px sans-serif' });
    }

    // 小路网络
    if (state.layers.path && tile.features && tile.features.paths) {
      tile.features.paths.forEach(function (p) {
        drawPolylineIndex(ctx, p.pointsIndex, {
          color: p.style.color, halo: p.style.halo || 'rgba(63,36,8,0.8)',
          width: p.style.widthPx || 2.2, dash: p.style.dash || null
        });
      });
      (tile.features.junctions || []).forEach(function (jn) {
        var p = cellToScreen(jn.atIndex[0], jn.atIndex[1]);
        ctx.beginPath(); ctx.arc(p[0], p[1], 6.5, 0, Math.PI * 2);
        ctx.fillStyle = '#dc2626'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
        drawPill(ctx, p[0] + 12, p[1] + 20, '路口 J',
          { bg: 'rgba(127,29,29,0.92)', fg: '#fff', font: 'bold 12px sans-serif', align: 'left' });
      });
    }

    // 剖线
    if (state.layers.transect && state.transectDef) {
      drawTransectOverlay(ctx);
    }

    // 绘制中的临时线段
    if (state.drawMode && state.drawFirst && state.hover) {
      var a = cellToScreen(state.drawFirst.fi, state.drawFirst.fj);
      var b = cellToScreen(state.hover.fi, state.hover.fj);
      ctx.save();
      ctx.setLineDash([6, 5]); ctx.strokeStyle = '#1d4ed8'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      ctx.restore();
      ctx.beginPath(); ctx.arc(a[0], a[1], 5, 0, Math.PI * 2);
      ctx.fillStyle = '#1d4ed8'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
    }

    // 回查定位标记
    if (state.locate) {
      var lp = cellToScreen(state.locate[0], state.locate[1]);
      var pulse = 7 + 2 * Math.sin(Date.now() / 200);
      ctx.beginPath(); ctx.arc(lp[0], lp[1], pulse + 6, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(220,38,38,0.55)'; ctx.lineWidth = 2; ctx.stroke();
      ctx.beginPath(); ctx.arc(lp[0], lp[1], 5, 0, Math.PI * 2);
      ctx.fillStyle = '#dc2626'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
    }

    // 悬停格点高亮
    if (state.hover && !state.drag) {
      var h = state.hover;
      ctx.strokeStyle = 'rgba(220,38,38,0.9)';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(v.tx + (h.i - 0.5) * v.s, v.ty + (h.j - 0.5) * v.s, v.s, v.s);
    }

    updateScaleBar();
  }

  function drawPolylineIndex(ctx, pts, opt) {
    var s = state.view.s;
    ctx.save();
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    function path(width, color, dash) {
      ctx.beginPath();
      pts.forEach(function (p, idx) {
        var q = cellToScreen(p[0], p[1]);
        if (idx === 0) ctx.moveTo(q[0], q[1]); else ctx.lineTo(q[0], q[1]);
      });
      ctx.lineWidth = width; ctx.strokeStyle = color;
      ctx.setLineDash(dash || []);
      ctx.stroke();
    }
    path(opt.width + 3.2, opt.halo || 'rgba(0,0,0,0.55)', null);
    path(opt.width, opt.color, opt.dash);
    ctx.restore();
  }

  function drawPill(ctx, x, y, text, opt) {
    opt = opt || {};
    ctx.save();
    ctx.font = opt.font || '12px sans-serif';
    var tw = ctx.measureText(text).width;
    var padX = 7, h = 19;
    var align = opt.align || 'center';
    var bx = align === 'left' ? x : x - tw / 2 - padX;
    var by = y - h / 2;
    ctx.fillStyle = opt.bg || 'rgba(20,50,74,0.85)';
    roundRect(ctx, bx, by, tw + padX * 2, h, 5); ctx.fill();
    ctx.fillStyle = opt.fg || '#fff';
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    ctx.fillText(text, bx + padX, y + 0.5);
    ctx.restore();
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawTransectOverlay(ctx) {
    var tr = state.transectDef;
    var a = tr.pointsIndex[0], b = tr.pointsIndex[1];
    var pa = cellToScreen(a[0], a[1]), pb = cellToScreen(b[0], b[1]);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 5;
    ctx.beginPath(); ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]); ctx.stroke();
    ctx.strokeStyle = '#0ea5e9'; ctx.lineWidth = 2.4;
    ctx.beginPath(); ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]); ctx.stroke();
    [pa, pb].forEach(function (p, idx) {
      ctx.beginPath(); ctx.arc(p[0], p[1], 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#0ea5e9'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6; ctx.stroke();
      drawPill(ctx, p[0], p[1] - 14, idx === 0 ? 'A' : 'B',
        { bg: '#0369a1', fg: '#fff', font: 'bold 11px monospace' });
    });
    // 方向箭头
    var mx = (pa[0] + pb[0]) / 2, my = (pa[1] + pb[1]) / 2;
    var ang = Math.atan2(pb[1] - pa[1], pb[0] - pa[0]);
    ctx.translate(mx, my); ctx.rotate(ang);
    ctx.beginPath(); ctx.moveTo(9, 0); ctx.lineTo(-6, -6); ctx.lineTo(-3, 0); ctx.lineTo(-6, 6);
    ctx.closePath(); ctx.fillStyle = '#0369a1'; ctx.fill();
    ctx.restore();

    // 标记点
    (tr.markers || []).forEach(function (mk) {
      var proj = TC.projectToTransect(tr, mk.atIndex, state.tile.grid.dx_m, state.tile.grid.dy_m);
      var fi = a[0] + (b[0] - a[0]) * proj.t;
      var fj = a[1] + (b[1] - a[1]) * proj.t;
      var p = cellToScreen(fi, fj);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p[0], p[1] - 8); ctx.lineTo(p[0] + 8, p[1]); ctx.lineTo(p[0], p[1] + 8);
      ctx.lineTo(p[0] - 8, p[1]); ctx.closePath();
      ctx.fillStyle = mk.kind === 'snowline' ? '#0284c7' : '#dc2626';
      ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.8; ctx.stroke();
      ctx.restore();
      drawPill(ctx, p[0], p[1] - 22, mk.label,
        { bg: mk.kind === 'snowline' ? 'rgba(3,105,161,0.92)' : 'rgba(153,27,27,0.92)',
          fg: '#fff', font: 'bold 11.5px sans-serif' });
    });

    // 剖线悬停点
    if (state.profileHoverK != null && state.profile) {
      var k = state.profileHoverK;
      var p = cellToScreen(state.profile.fi[k], state.profile.fj[k]);
      ctx.beginPath(); ctx.arc(p[0], p[1], 5.5, 0, Math.PI * 2);
      ctx.fillStyle = '#fde047'; ctx.fill(); ctx.strokeStyle = '#111'; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }

  function updateScaleBar() {
    var tile = state.tile;
    if (!tile || !state.view) return;
    var pxPerM = state.view.s / tile.grid.dx_m;
    var targetM = niceRound(118 / pxPerM);
    var px = targetM * pxPerM;
    $('#scaleBarLine').style.width = Math.max(20, Math.min(180, px)) + 'px';
    $('#scaleBarLabel').textContent = targetM >= 1000 ? (targetM / 1000) + ' km' : targetM + ' m';
  }

  // ------------------------------------------------------------ 剖线图
  var profileGeom = null;
  function renderProfile() {
    var p = state.profile;
    if (!p) return;
    var size = ensureBitmap(profileCanvas, profileCtx);
    var W = size.w, H = size.h;
    var ctx = profileCtx;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fffdf8'; ctx.fillRect(0, 0, W, H);

    var M = { l: 58, r: $('#showZ').checked ? 52 : 16, t: 18, b: 36 };
    var pw = W - M.l - M.r, ph = H - M.t - M.b;
    var xMax = p.lengthM;
    var yMin = 0, yMax = 1;
    function X(d) { return M.l + (d / xMax) * pw; }
    function Y(v) { return M.t + (1 - (v - yMin) / (yMax - yMin)) * ph; }
    profileGeom = { M: M, pw: pw, ph: ph, X: X, Y: Y, W: W, H: H };

    // 网格与左轴（亮度）
    ctx.font = '11px monospace';
    ctx.textBaseline = 'middle';
    for (var gy = 0; gy <= 4; gy++) {
      var v = gy / 4;
      var y = Y(v);
      ctx.strokeStyle = gy === 0 ? '#9ca3af' : '#e5dfd0';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(M.l, y); ctx.lineTo(W - M.r, y); ctx.stroke();
      ctx.fillStyle = '#6b7280'; ctx.textAlign = 'right';
      ctx.fillText(v.toFixed(2), M.l - 7, y);
    }
    // x 轴刻度
    var tickStep = niceRound(xMax / 6);
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (var d = 0; d <= xMax + 1e-6; d += tickStep) {
      var x = X(d);
      ctx.strokeStyle = '#e5dfd0';
      ctx.beginPath(); ctx.moveTo(x, M.t); ctx.lineTo(x, M.t + ph); ctx.stroke();
      ctx.fillStyle = '#6b7280';
      ctx.fillText(d >= 1000 ? (d / 1000) + 'km' : d + 'm', x, M.t + ph + 7);
    }
    ctx.fillStyle = '#374151'; ctx.font = '11.5px sans-serif';
    ctx.fillText('沿剖线地表距离（米）', M.l + pw / 2, H - 12);
    ctx.save();
    ctx.translate(13, M.t + ph / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '11.5px sans-serif';
    ctx.fillText('晕渲亮度 I（0=黑 1=白）', 0, 0);
    ctx.restore();

    // 标记竖线
    var tr = state.transectDef;
    (tr.markers || []).forEach(function (mk) {
      var proj = TC.projectToTransect(tr, mk.atIndex, state.tile.grid.dx_m, state.tile.grid.dy_m);
      var xm = X(proj.distM);
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = mk.kind === 'snowline' ? 'rgba(2,132,199,0.7)' : 'rgba(220,38,38,0.75)';
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(xm, M.t); ctx.lineTo(xm, M.t + ph); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = mk.kind === 'snowline' ? '#0369a1' : '#991b1b';
      ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      var label = mk.label.length > 12 ? mk.label.slice(0, 12) + '…' : mk.label;
      ctx.fillText(label, xm, M.t + 2);
    });

    // 亮度面积 + 曲线
    var grad = ctx.createLinearGradient(0, M.t, 0, M.t + ph);
    grad.addColorStop(0, 'rgba(29,78,216,0.28)');
    grad.addColorStop(1, 'rgba(29,78,216,0.02)');
    ctx.beginPath();
    p.dist_m.forEach(function (d, k) {
      var x = X(d), y = Y(p.shade[k]);
      if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.lineTo(X(p.dist_m[p.dist_m.length - 1]), Y(0));
    ctx.lineTo(X(p.dist_m[0]), Y(0));
    ctx.closePath(); ctx.fillStyle = grad; ctx.fill();

    ctx.beginPath();
    p.dist_m.forEach(function (d, k) {
      var x = X(d), y = Y(p.shade[k]);
      if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#1d4ed8'; ctx.lineWidth = 2; ctx.lineJoin = 'round';
    ctx.stroke();

    // 高程叠加（右轴）
    if ($('#showZ').checked) {
      var zmin = Math.min.apply(null, p.z_m), zmax = Math.max.apply(null, p.z_m);
      var zp = (zmax - zmin) * 0.08 || 1;
      zmin -= zp; zmax += zp;
      function ZY(z) { return M.t + (1 - (z - zmin) / (zmax - zmin)) * ph; }
      ctx.beginPath();
      p.z_m.forEach(function (z, k) {
        var x = X(p.dist_m[k]), y = ZY(z);
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#b45309'; ctx.lineWidth = 1.7; ctx.stroke();
      ctx.fillStyle = '#b45309'; ctx.font = '11px monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      [zmin, (zmin + zmax) / 2, zmax].forEach(function (z) {
        ctx.fillText(Math.round(z) + 'm', W - M.r + 6, ZY(z));
      });
    }

    // 悬停十字线
    if (state.profileHoverK != null) {
      var k = state.profileHoverK;
      var hx = X(p.dist_m[k]), hy = Y(p.shade[k]);
      ctx.strokeStyle = 'rgba(17,24,39,0.55)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hx, M.t); ctx.lineTo(hx, M.t + ph); ctx.stroke();
      ctx.beginPath(); ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#fde047'; ctx.fill(); ctx.strokeStyle = '#111'; ctx.lineWidth = 1.4; ctx.stroke();
    }
  }

  function renderProfileReadout(k) {
    var el = $('#profileReadout');
    var p = state.profile;
    if (!p || k == null) {
      el.textContent = '把鼠标移到剖线曲线上，查看距离 / 亮度 / 高程 / 来源格点';
      return;
    }
    var fi = p.fi[k], fj = p.fj[k];
    var i = Math.round(fi), j = Math.round(fj);
    var exact = Math.abs(fi - i) < 1e-9 && Math.abs(fj - j) < 1e-9;
    el.innerHTML =
      '<b>k=' + k + '</b> · d=' + fmt(p.dist_m[k], 0) + ' m · 亮度 I=' + fmt(p.shade[k], 4) +
      ' · z=' + fmt(p.z_m[k], 2) + ' m · 采样索引 (' + fmt(fi, 2) + ',' + fmt(fj, 2) + ')' +
      (exact ? ' · 原值格点 <code>elevation[' + j + '][' + i + ']=' +
        fmt(state.tile.elevation[j][i], 4) + ' m</code>' : ' · 双线性四格插值');
  }

  profileCanvas.addEventListener('mousemove', function (e) {
    var p = state.profile;
    if (!p || !profileGeom) return;
    var rect = profileCanvas.getBoundingClientRect();
    var mx = e.clientX - rect.left;
    var g = profileGeom;
    var t = TC.clamp((mx - g.M.l) / g.pw, 0, 1);
    var k = Math.round(t * (p.sampleCount - 1));
    if (k !== state.profileHoverK) {
      state.profileHoverK = k;
      renderProfile();
      renderMap();
      renderProfileReadout(k);
    }
  });
  profileCanvas.addEventListener('mouseleave', function () {
    state.profileHoverK = null;
    renderProfile(); renderMap(); renderProfileReadout(null);
  });
  $('#showZ').addEventListener('change', function () { renderProfile(); });

  // ------------------------------------------------------------ 地图交互
  mapCanvas.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    mapCanvas.setPointerCapture(e.pointerId);
    var rect = mapCanvas.getBoundingClientRect();
    var mx = e.clientX - rect.left, my = e.clientY - rect.top;
    state.drag = { x: mx, y: my, tx: state.view.tx, ty: state.view.ty, moved: false, pointerId: e.pointerId };
    $('#mapWrap').classList.add('dragging');
  });
  mapCanvas.addEventListener('pointermove', function (e) {
    var rect = mapCanvas.getBoundingClientRect();
    var mx = e.clientX - rect.left, my = e.clientY - rect.top;
    var cell = screenToCell(mx, my);
    var g = state.tile.grid;
    state.hover = {
      mx: mx, my: my, fi: cell.fi, fj: cell.fj,
      i: Math.round(TC.clamp(cell.fi, 0, g.nx - 1)),
      j: Math.round(TC.clamp(cell.fj, 0, g.ny - 1))
    };
    updateCoordReadout();
    if (state.drag) {
      var dx = mx - state.drag.x, dy = my - state.drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) state.drag.moved = true;
      state.view.tx = state.drag.tx + dx;
      state.view.ty = state.drag.ty + dy;
      renderMap();
    } else {
      renderMap();
    }
  });
  function endPointer(e) {
    $('#mapWrap').classList.remove('dragging');
    var d = state.drag;
    state.drag = null;
    if (d && !d.moved && state.drawMode) {
      var rect = mapCanvas.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var cell = screenToCell(mx, my);
      if (!state.drawFirst) {
        state.drawFirst = { fi: cell.fi, fj: cell.fj };
        $('#modeBadge').textContent = '剖线绘制模式：已选 A 端，点击第二个端点定义 B 端（Esc 取消）';
      } else {
        var a = state.drawFirst, b = { fi: cell.fi, fj: cell.fj };
        var lenM = Math.hypot((b.fi - a.fi) * state.tile.grid.dx_m, (b.fj - a.fj) * state.tile.grid.dy_m);
        var n = Math.round(TC.clamp(Math.round(lenM / 10) + 1, 32, 600));
        state.customTransect = {
          id: 'custom', name: '自定义剖线',
          pointsIndex: [[+a.fi.toFixed(3), +a.fj.toFixed(3)], [+b.fi.toFixed(3), +b.fj.toFixed(3)]],
          sampleCount: n
        };
        state.transectId = 'custom';
        state.drawMode = false; state.drawFirst = null;
        $('#modeBadge').hidden = true;
        $('#mapWrap').classList.remove('draw-mode');
        $('#drawTransectBtn').classList.remove('active');
        renderTransectButtons(); recompute(); saveEdit();
        toast('已生成自定义剖线（' + n + ' 点，长 ' + fmt(lenM, 0) + ' m）');
      }
    }
    if (d && d.moved) saveEditDebounced();
    renderMap();
  }
  mapCanvas.addEventListener('pointerup', endPointer);
  mapCanvas.addEventListener('pointercancel', function () {
    state.drag = null; $('#mapWrap').classList.remove('dragging');
  });
  mapCanvas.addEventListener('pointerleave', function () {
    state.hover = null;
    $('#mapCoord').textContent = '移动鼠标查看格点原值';
    if (!state.drag) renderMap();
  });
  mapCanvas.addEventListener('wheel', function (e) {
    e.preventDefault();
    var rect = mapCanvas.getBoundingClientRect();
    var mx = e.clientX - rect.left, my = e.clientY - rect.top;
    var v = state.view;
    var factor = Math.exp(-e.deltaY * 0.0012);
    var fitS = Math.min((mapCanvas.clientWidth - 24) / state.tile.grid.nx,
      (mapCanvas.clientHeight - 24) / state.tile.grid.ny);
    var ns = TC.clamp(v.s * factor, fitS * 0.6, fitS * 40);
    var k = ns / v.s;
    v.tx = mx - (mx - v.tx) * k;
    v.ty = my - (my - v.ty) * k;
    v.s = ns;
    renderMap();
    saveEditDebounced();
  }, { passive: false });
  mapCanvas.addEventListener('dblclick', function () { fitView(); renderMap(); saveEdit(); });

  function updateCoordReadout() {
    var h = state.hover, tile = state.tile;
    if (!h || !tile) return;
    var g = tile.grid, crs = tile.crs || {};
    var inside = h.fi >= -0.5 && h.fi <= g.nx - 0.5 && h.fj >= -0.5 && h.fj <= g.ny - 0.5;
    if (!inside) { $('#mapCoord').textContent = '地图外'; return; }
    var z = tile.elevation[h.j][h.i];
    var lon = crs.originLon_deg != null ? crs.originLon_deg + h.i * crs.dlon_deg : null;
    var lat = crs.originLatNorth_deg != null ? crs.originLatNorth_deg - h.j * crs.dlat_deg : null;
    $('#mapCoord').innerHTML =
      '格点 (' + h.i + ',' + h.j + ') z=<b>' + fmt(z, 1) + ' m</b>' +
      (lon != null ? ' · ' + fmt(lon, 5) + '°E ' + fmt(lat, 5) + '°N' : '') +
      ' · X=' + fmt(g.originX_m + h.i * g.dx_m, 0) + ' Y=' +
      fmt(g.originSouthY_m + (g.ny - 1 - h.j) * g.dy_m, 0) + ' m';
  }

  // ------------------------------------------------------------ 控制条
  function syncLightControls() {
    $('#azRange').value = state.light.azimuthDeg;
    $('#azNum').value = state.light.azimuthDeg;
    $('#azVal').textContent = Math.round(state.light.azimuthDeg) + '°';
    $('#altRange').value = state.light.altitudeDeg;
    $('#altVal').textContent = Math.round(state.light.altitudeDeg) + '°';
    $('#exagRange').value = state.light.zExaggeration;
    $('#exagVal').textContent = Number(state.light.zExaggeration).toFixed(1) + '×';
  }
  function syncLayerCheckboxes() {
    $('#layerHill').checked = state.layers.hill;
    $('#layerSnow').checked = state.layers.snow;
    $('#layerPath').checked = state.layers.path;
    $('#layerTransect').checked = state.layers.transect;
    $('#layerGrid').checked = state.layers.grid;
  }
  function syncThemeButtons() {
    $$('.theme-btn').forEach(function (b) {
      var t = b.dataset.theme;
      b.classList.toggle('active', t === 'snow' ? state.layers.snow : state.layers.path);
    });
  }
  function onLightChange() {
    state.light.azimuthDeg = Number($('#azRange').value);
    state.light.altitudeDeg = Number($('#altRange').value);
    state.light.zExaggeration = Number($('#exagRange').value);
    syncLightControls();
    recompute();
    saveEditDebounced();
  }
  ['azRange', 'altRange', 'exagRange'].forEach(function (id) {
    $('#' + id).addEventListener('input', onLightChange);
  });
  $('#azNum').addEventListener('change', function () {
    state.light.azimuthDeg = TC.clamp(Number($('#azNum').value) || 0, 0, 360);
    syncLightControls(); recompute(); saveEdit();
  });
  ['layerHill', 'layerSnow', 'layerPath', 'layerTransect', 'layerGrid'].forEach(function (id) {
    $('#' + id).addEventListener('change', function () {
      state.layers.hill = $('#layerHill').checked;
      state.layers.snow = $('#layerSnow').checked;
      state.layers.path = $('#layerPath').checked;
      state.layers.transect = $('#layerTransect').checked;
      state.layers.grid = $('#layerGrid').checked;
      syncThemeButtons(); renderMap(); saveEdit();
    });
  });
  $$('.theme-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      if (b.dataset.theme === 'snow') { state.layers.snow = true; state.layers.path = false; }
      else { state.layers.path = true; state.layers.snow = false; }
      syncLayerCheckboxes(); syncThemeButtons(); renderMap(); saveEdit();
      toast(b.dataset.theme === 'snow' ? '已切换到雪线底图：显示 1900 m 雪线与积雪区，隐藏小路层' : '已切换到阴面小路底图：强化日照下的阴坡、小路与可读路口 J');
    });
  });
  $('#resetViewBtn').addEventListener('click', function () { fitView(); renderMap(); saveEdit(); });
  $('#drawTransectBtn').addEventListener('click', function () {
    state.drawMode = !state.drawMode;
    state.drawFirst = null;
    $('#modeBadge').hidden = !state.drawMode;
    $('#mapWrap').classList.toggle('draw-mode', state.drawMode);
    $('#drawTransectBtn').classList.toggle('active', state.drawMode);
    if (state.drawMode) $('#modeBadge').textContent = '剖线绘制模式：在图上依次点击两个端点；按 Esc 取消';
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      state.drawMode = false; state.drawFirst = null;
      $('#modeBadge').hidden = true;
      $('#mapWrap').classList.remove('draw-mode');
      $('#drawTransectBtn').classList.remove('active');
      closeAllModals();
    }
  });

  // ------------------------------------------------------------ 文件 / 导出
  $('#openFileBtn').addEventListener('click', function () { $('#fileInput').click(); });
  $('#fileInput').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      try { openTileObject(JSON.parse(reader.result), f.name); }
      catch (err) { toast('解析瓦片 JSON 失败：' + err.message); }
    };
    reader.readAsText(f);
    e.target.value = '';
  });
  $('#tileSelect').addEventListener('change', function () {
    var id = $('#tileSelect').value;
    if (state.metaById.has(id)) openTile(id);
    else if (state.tile && state.tile.id === id) { /* 当前文件瓦片 */ }
  });

  function buildExportObject() {
    var t = state.tile;
    var out = JSON.parse(JSON.stringify(t));
    out.canvasEdit = {
      light: state.light,
      layers: state.layers,
      transect: currentTransect() ? {
        id: currentTransect().id, name: currentTransect().name,
        pointsIndex: currentTransect().pointsIndex, sampleCount: currentTransect().sampleCount
      } : null,
      view: state.view
    };
    return out;
  }
  $('#exportTileBtn').addEventListener('click', function () {
    if (!state.tile) return;
    var obj = buildExportObject();
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (state.tile.id || 'analytic-tile') + '.tile.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    toast('本次输入已存入瓦片文件（含画布编辑状态），可再次打开从原位置复核');
  });

  // ------------------------------------------------------------ 来源说明 / 来源卡
  function renderSourceNote() {
    var t = state.tile;
    if (!t) return;
    var tr = state.transectDef || currentTransect();
    var cmp = state.comparison;
    var cmpLine = cmp
      ? '独立复算与画布实测 <b>' + cmp.passedCount + '/' + cmp.itemCount + '</b> 项一致，' +
        'P0 亮度剖线最大差 <code>' +
        (cmp.summary && cmp.summary.profileP0MaxAbsShadeDiff != null
          ? fmtDiff(cmp.summary.profileP0MaxAbsShadeDiff) : '—') + '</code>。'
      : '可运行 <code>bash tools/run_verify.sh</code> 生成独立复算比对。';
    $('#profileSource').innerHTML =
      '<b>亮度剖线来源说明</b><br>' +
      '① 数据：<code>tiles/' + esc(state.sourceName) + '</code> 中存储的解析高程矩阵' +
      '（由 <code>tools/build_tiles.py</code> 按 tile.analytic 原值求值）。<br>' +
      '② 剖线：<code>' + esc(tr.id || 'custom') + '</code> ' +
      esc(tr.name || '') + '，端点索引 ' + JSON.stringify(tr.pointsIndex) +
      '，' + tr.sampleCount + ' 个采样点，距离按实际米间距计；每点对晕渲栅格做双线性采样。<br>' +
      '③ 光照模型（当前 A=' + Math.round(state.light.azimuthDeg) + '°，α=' +
      Math.round(state.light.altitudeDeg) + '°，夸张 ' + state.light.zExaggeration +
      '）：<code>I=[sinα−cosα·(gx·sinA+gy·cosA)]/√(1+gx²+gy²)</code>，裁剪到 [0,1]；' +
      'gx/gy 由高程与实际水平间距（含纬度方向尺度）差分得到。<br>' +
      '④ 实测路径：<code>app/js/terrain-core.js → buildProfile</code>（画布与 Node 核验同源）；' +
      '独立复算：<code>tools/recompute_profile.py</code>（只读瓦片、Python 标准库）。<br>' +
      cmpLine;
  }

  function renderProvenance() {
    var t = state.tile;
    if (!t) return;
    var a = t.analytic || {};
    var pl = a.plane || {};
    var chain = [
      ['解析输入原值', 'analytic：平面 aspect=' + (pl.aspectDeg) + '°、slope=' +
        pl.slopeDeg + '°、z0=' + pl.zAtOrigin_m + ' m；脊 ' +
        ((a.ridges || []).map(function (r) { return r.id + '@' + r.at_m + 'm/' + r.amplitude_m + 'm'; }).join('；') || '无')],
      ['生成瓦片', '<code>tools/build_tiles.py</code> 逐格求值 → <code>tiles/' + esc(state.sourceName) + '</code>' +
        '（' + t.grid.nx + '×' + t.grid.ny + '，dx=dy=' + t.grid.dx_m + ' m）'],
      ['制图画布编辑', '光照 A=' + state.light.azimuthDeg + '°/α=' + state.light.altitudeDeg +
        '°；剖线 <code>' + (state.transectDef ? state.transectDef.id : state.transectId) +
        '</code>；视图平移缩放已写入 localStorage 与导出瓦片的 canvasEdit'],
      ['独立复核', 'Python 复算 → verify/recompute_report.json；Node 同款核心实测 → verify/node_measure.json；' +
        '比对 → verify/comparison.json']
    ];
    $('#provenanceBody').innerHTML =
      '<dl class="kv">' +
      '<dt>瓦片 ID</dt><dd>' + esc(t.id) + '</dd>' +
      '<dt>格式</dt><dd>' + esc(t.format) + ' v' + esc(t.formatVersion) + '</dd>' +
      '<dt>生成器</dt><dd>' + esc((t.provenance || {}).generator || '—') + '</dd>' +
      '<dt>坐标域</dt><dd>' + esc((t.crs || {}).domain || '—') + ' · latRef=' +
        ((t.crs || {}).latRef_deg) + '° · R=' + ((t.crs || {}).R_m) + ' m</dd>' +
      '<dt>方向尺度</dt><dd>dx=R·cosφ·Δλ；dy=R·Δφ（纬度变化须重算）</dd>' +
      '</dl>' +
      '<ul class="chain">' + chain.map(function (c) {
        return '<li><b>' + c[0] + '</b><br>' + c[1] + '</li>';
      }).join('') + '</ul>' +
      '<p style="margin:8px 0 0"><button class="btn btn-small btn-primary" id="gotoVerifyFromProv" type="button">打开核验并回查格点原值</button></p>';
    $('#gotoVerifyFromProv').addEventListener('click', openVerifyModal);
  }

  // ------------------------------------------------------------ 采样面板 + 迷你图
  function renderSampling() {
    var body = $('#samplingBody');
    if (!state.sampling) {
      body.innerHTML = '<p class="muted">该瓦片不含采样规划参数。“总采样额只够加密一处”的选址核对针对主样例 ' +
        '<b>sample-main</b>（单像素山脊 × 可读路口 J）。可在上方瓦片下拉中打开主样例。</p>';
      drawMiniPlaceholder();
      return;
    }
    var s = state.sampling;
    var d = s.decision, c = s.coarse, sc = s.sunCouplet, jc = s.junctionCheck;
    body.innerHTML =
      '<dl class="plan-grid">' +
      '<dt>总加密预算</dt><dd><span class="badge info">' + s.budgetExtraSamples + ' 样点</span>（唯一补丁 ' +
        s.patchSampleCount + ' = 7×7）</dd>' +
      '<dt>粗采样晶格</dt><dd>步长 ' + c.strideCol + ' / 相位 (' + c.phaseCol + ',' + c.phaseRow +
        ')，共 ' + c.sampleCount + ' 点</dd>' +
      '<dt>粗采样山脊残差</dt><dd><span class="badge ' + (c.ridgeResidualMaxM === 0 ? 'warn' : 'pass') + '">' +
        fmt(c.ridgeResidualMaxM, 2) + ' m（单像素脊整列错过）</span></dd>' +
      '<dt>全分辨率脊振幅</dt><dd>' + fmt(s.firstLostDetail.fullRidgeResidualMaxM, 1) +
        ' m @ 列 ' + s.firstLostDetail.fullRidgePeakCol + '</dd>' +
      '<dt>独立日照偶极反差</dt><dd>' + fmt(sc.contrast, 3) + '（粗重建 ' + fmt(sc.coarseReconstructedContrast, 4) + '）</dd>' +
      '<dt>可读路口核对</dt><dd>' + esc(jc.junctionId) + ' 距脊线 ' + jc.distanceToRidgeM +
        ' m；补丁窗亮度极差 ' + fmt(jc.readabilityFullPatchContrast, 3) + '</dd>' +
      '<dt>选址结论</dt><dd><span class="badge ' + (d.witnessesAgree ? 'pass' : 'bad') + '">' +
        (d.witnessesAgree ? '两证人一致 → 加密 [' + d.targetIndex.join(',') + ']' : '证据不一致') + '</span></dd>' +
      '</dl>' +
      '<div class="rationale">' + esc(d.rationale) + '</div>';
    drawMiniCanvases();
  }

  function drawMiniPlaceholder() {
    [['coarseMini', '#e5e0d2'], ['fullMini', '#e5e0d2']].forEach(function (pair) {
      var cv = $('#' + pair[0]);
      var ctx = cv.getContext('2d');
      ctx.fillStyle = pair[1]; ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.fillStyle = '#8a8171'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('主样例专属', cv.width / 2, cv.height / 2);
    });
  }

  function drawMiniCanvases() {
    var tile = state.tile;
    if (!tile || !tile.sampling) { drawMiniPlaceholder(); return; }
    var s = tile.sampling;
    var sun = tile.lighting.independentCheckSun;

    // 左：粗采样重建晕渲（最近邻放大）
    var cc = TC.coarseSample(tile, s.coarseStride, s.coarsePhaseCol, s.coarseStride, s.coarsePhaseRow);
    var cs = TC.shadeGridFromArrays(cc.z, cc.nx, cc.ny, cc.dx_m, cc.dy_m, sun, 1);
    var cv1 = $('#coarseMini'), c1 = cv1.getContext('2d');
    var oc1 = document.createElement('canvas'); oc1.width = cc.nx; oc1.height = cc.ny;
    var oi1 = oc1.getContext('2d').createImageData(cc.nx, cc.ny);
    for (var k = 0; k < cc.nx * cc.ny; k++) {
      var gv = Math.round(TC.clamp(cs[k], 0, 1) * 255);
      oi1.data[k * 4] = gv; oi1.data[k * 4 + 1] = gv; oi1.data[k * 4 + 2] = gv; oi1.data[k * 4 + 3] = 255;
    }
    oc1.getContext('2d').putImageData(oi1, 0, 0);
    c1.imageSmoothingEnabled = false;
    c1.clearRect(0, 0, cv1.width, cv1.height);
    c1.drawImage(oc1, 0, 0, cv1.width, cv1.height);
    // 标出唯一目标（山脊×路口 [80,60]）在粗晶格中的位置：粗重建此处一片均匀
    var target = tile.sampling.patchCenterIndex || [80, 60];
    var strideC = (cc.cols[cc.nx - 1] - cc.cols[0]) / (cc.nx - 1);
    var strideR = (cc.rows[cc.ny - 1] - cc.rows[0]) / (cc.ny - 1);
    var qfC = (target[0] - cc.cols[0]) / strideC;
    var qfR = (target[1] - cc.rows[0]) / strideR;
    var mx = (qfC + 0.5) / cc.nx * cv1.width;
    var my = (qfR + 0.5) / cc.ny * cv1.height;
    c1.save();
    c1.strokeStyle = '#dc2626'; c1.lineWidth = 1.8; c1.setLineDash([4, 3]);
    c1.beginPath(); c1.arc(mx, my, 9, 0, Math.PI * 2); c1.stroke();
    c1.setLineDash([]);
    c1.beginPath();
    c1.moveTo(mx - 13, my); c1.lineTo(mx + 13, my);
    c1.moveTo(mx, my - 13); c1.lineTo(mx, my + 13);
    c1.stroke();
    c1.restore();

    // 右：全分辨率独立日照下的目标窗口（列 68..92，行 52..67）
    var shade = TC.computeShadeGrid(tile, sun);
    var cv2 = $('#fullMini'), c2 = cv2.getContext('2d');
    var nx = tile.grid.nx;
    var oc2 = document.createElement('canvas'); oc2.width = nx; oc2.height = tile.grid.ny;
    var oi2 = oc2.getContext('2d').createImageData(nx, tile.grid.ny);
    for (var k2 = 0; k2 < nx * tile.grid.ny; k2++) {
      var g2 = Math.round(TC.clamp(shade[k2], 0, 1) * 255);
      oi2.data[k2 * 4] = g2; oi2.data[k2 * 4 + 1] = g2; oi2.data[k2 * 4 + 2] = g2; oi2.data[k2 * 4 + 3] = 255;
    }
    oc2.getContext('2d').putImageData(oi2, 0, 0);
    var sx = 68, sy = 52, sw = 25, sh = 16;
    c2.imageSmoothingEnabled = false;
    c2.clearRect(0, 0, cv2.width, cv2.height);
    c2.drawImage(oc2, sx, sy, sw, sh, 0, 0, cv2.width, cv2.height);
    // 标出唯一加密补丁中心（脊×路口 [80,60]）
    var rx = (80 - sx) / sw * cv2.width, ry = (60 - sy) / sh * cv2.height;
    var rw = cv2.width / sw, rh = cv2.height / sh;
    c2.strokeStyle = '#dc2626'; c2.lineWidth = 2;
    c2.strokeRect(rx - rw / 2, ry - rh / 2, rw, rh);
  }

  $('#runSamplingBtn').addEventListener('click', function () {
    if (!state.tile || !state.tile.sampling) { toast('请先打开主样例瓦片 sample-main'); return; }
    state.sampling = TC.planSampling(state.tile);
    renderSampling();
    toast('已按独立日照 + 可读路口重新核算唯一加密选址');
  });

  // ------------------------------------------------------------ 核验模态
  function openModal(id) { $('#' + id).hidden = false; }
  function closeModal(id) { $('#' + id).hidden = true; }
  function closeAllModals() { $('#verifyModal').hidden = true; $('#checksModal').hidden = true; }
  $$('[data-close]').forEach(function (b) {
    b.addEventListener('click', function () { closeModal(b.dataset.close); });
  });
  $$('.modal-overlay').forEach(function (ov) {
    ov.addEventListener('pointerdown', function (e) { if (e.target === ov) ov.hidden = true; });
  });
  $('#verifyBtn').addEventListener('click', openVerifyModal);
  $('#checksBtn').addEventListener('click', openChecksModal);

  function openVerifyModal() {
    renderVerifyBody();
    openModal('verifyModal');
  }

  function renderVerifyBody() {
    var t = state.tile;
    if (!t) { $('#verifyBody').textContent = '尚未加载瓦片。'; return; }
    var vr = TC.verifyAnalytic(t, 1e-6);
    var a = t.analytic || {}, pl = a.plane || {};
    var html = '';
    html += '<div class="verify-banner ' + (vr.pass ? '' : 'bad') + '">' +
      (vr.pass ? '✓ 解析复核通过：按 analytic 原值重算 ' + vr.cells + ' 个格点，与瓦片存储高程最大差 ' +
        fmtDiff(vr.maxAbsDiffM) + ' m（容差 1e-6 m）'
        : '✗ 解析复核失败：最大差 ' + vr.maxAbsDiffM + ' m @ ' + JSON.stringify(vr.maxDiffAtIndex)) +
      '</div>';

    html += '<h3>本次编辑使用的解析原值（tile.analytic）</h3>';
    html += '<table class="data"><thead><tr><th>参数</th><th>值</th></tr></thead><tbody>' +
      row('输入 ID', esc(a.inputId || t.id)) +
      row('解析平面坡向 aspect（下坡方位）', pl.aspectDeg + '°') +
      row('解析坡度 slope', pl.slopeDeg + '°') +
      row('原点高程 zAtOrigin (X=0,Y=0)', pl.zAtOrigin_m + ' m') +
      row('脊特征', (a.ridges || []).map(function (r) {
        return esc(r.id) + '：' + r.axis + ' @' + r.at_m + ' m，半宽 ' + r.widthM +
          ' m，振幅 ' + r.amplitude_m + ' m（' + r.shape + '）';
      }).join('<br>') || '无') +
      row('雪线', (t.features && t.features.snowline) ? t.features.snowline.elevation_m + ' m（' +
        JSON.stringify(t.features.snowline.polylineIndex) + '）' : '—') +
      row('默认画布光照', JSON.stringify(t.lighting && t.lighting.canvasDefault)) +
      row('独立核对日照', JSON.stringify(t.lighting && t.lighting.independentCheckSun)) +
      '</tbody></table>';

    html += '<h3>格点原值回查（从画布剖线/地图悬停也可到达同一数值）</h3>';
    html += '<div class="cell-lookup">' +
      '<label>列 i <input type="number" id="lookupI" value="80" min="0" max="' + (t.grid.nx - 1) + '"></label>' +
      '<label>行 j（北→南） <input type="number" id="lookupJ" value="60" min="0" max="' + (t.grid.ny - 1) + '"></label>' +
      '<button class="btn btn-primary btn-small" id="lookupBtn" type="button">查询原值与解析量</button>' +
      '<button class="btn btn-small" id="locateBtn" type="button">在画布定位该格</button></div>' +
      '<div class="cell-result" id="lookupResult">输入行列后点击查询；默认 (i=80,j=60) 即单像素山脊 × 路口 J。</div>';

    html += '<h3>来源链</h3><ul class="chain">' +
      '<li><b>输入</b>：本瓦片 <code>analytic</code> 块即“本次输入”的原值声明；</li>' +
      '<li><b>存储</b>：<code>tiles/' + esc(state.sourceName) + '</code> 的 <code>elevation[j][i]</code> 矩阵；</li>' +
      '<li><b>画布</b>：当前光照 A=' + state.light.azimuthDeg + '°/α=' + state.light.altitudeDeg +
        '° 下，地图晕渲与剖线均由 <code>TerrainCore</code> 从该矩阵计算；</li>' +
      '<li><b>复核</b>：<code>verify/recompute_report.json</code>（Python 独立复算）与 ' +
        '<code>verify/node_measure.json</code>（画布同款核心实测）经 <code>compare_reports.py</code> 比对。</li>' +
      '</ul>';
    $('#verifyBody').innerHTML = html;

    $('#lookupBtn').addEventListener('click', doLookup);
    $('#lookupI').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLookup(); });
    $('#lookupJ').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLookup(); });
    $('#locateBtn').addEventListener('click', function () {
      var i = TC.clamp(parseInt($('#lookupI').value, 10) || 0, 0, t.grid.nx - 1);
      var j = TC.clamp(parseInt($('#lookupJ').value, 10) || 0, 0, t.grid.ny - 1);
      state.locate = [i, j];
      fitView();
      var size = canvasCssSize(mapCanvas);
      state.view.tx = size.w / 2 - i * state.view.s;
      state.view.ty = size.h / 2 - j * state.view.s;
      closeModal('verifyModal');
      renderMap();
      toast('已在画布定位格点 (' + i + ',' + j + ')，红色标记即原值来源位置');
    });
    doLookup();
  }

  function row(k, v) { return '<tr><th>' + k + '</th><td style="text-align:left;font-family:inherit">' + v + '</td></tr>'; }

  function doLookup() {
    var t = state.tile;
    var i = TC.clamp(parseInt($('#lookupI').value, 10) || 0, 0, t.grid.nx - 1);
    var j = TC.clamp(parseInt($('#lookupJ').value, 10) || 0, 0, t.grid.ny - 1);
    var zStored = t.elevation[j][i];
    var re = TC.evaluateAnalytic(t);
    var zAna = re[j][i];
    var grad = TC.gradientAt(t.elevation, t.grid.nx, t.grid.ny, t.grid.dx_m, t.grid.dy_m, i, j);
    var asp = TC.aspectSlopeFromGrad(grad.gx, grad.gy);
    var sh = TC.shadeFromGrad(grad.gx, grad.gy, state.light, state.light.zExaggeration);
    var crs = t.crs || {};
    var lon = crs.originLon_deg + i * crs.dlon_deg;
    var lat = crs.originLatNorth_deg - j * crs.dlat_deg;
    var X = (t.grid.originX_m || 0) + i * t.grid.dx_m;
    var Y = (t.grid.originSouthY_m || 0) + (t.grid.ny - 1 - j) * t.grid.dy_m;
    $('#lookupResult').textContent =
      '格点 index = [i=' + i + ' (列, 西→东), j=' + j + ' (行, 北→南)]\n' +
      '存储原值   elevation[' + j + '][' + i + '] = ' + zStored.toFixed(6) + ' m\n' +
      '解析重算   analytic 求值             = ' + zAna.toFixed(6) + ' m  (差 ' +
        fmtDiff(Math.abs(zStored - zAna)) + ' m)\n' +
      '地面坐标   X(E)=' + X.toFixed(1) + ' m, Y(N)=' + Y.toFixed(1) + ' m\n' +
      '地理坐标   lon=' + lon.toFixed(6) + '°E, lat=' + lat.toFixed(6) + '°N ' +
        '（dx=' + t.grid.dx_m + ' m, dy=' + t.grid.dy_m + ' m）\n' +
      '梯度       gx=dz/dX=' + grad.gx.toFixed(6) + ', gy=dz/dY=' + grad.gy.toFixed(6) + '\n' +
      '解析量     坡度=' + asp.slopeDeg.toFixed(4) + '°, 坡向=' + asp.aspectDeg.toFixed(4) + '°（下坡罗盘方位）\n' +
      '当前光照   A=' + state.light.azimuthDeg + '°, α=' + state.light.altitudeDeg +
        '° → 晕渲亮度 I=' + sh.toFixed(4);
  }

  // ------------------------------------------------------------ 跨瓦片核验模态
  function openChecksModal() {
    $('#checksBody').innerHTML = '<p class="muted">正在加载跨瓦片组…</p>';
    openModal('checksModal');
    Promise.all([ensureTile('planar-cross-west'), ensureTile('planar-cross-east'),
      ensureTile('seam-west'), ensureTile('seam-east'), ensureTile('sample-main')])
      .then(function () { renderChecksBody(); })
      .catch(function (e) { $('#checksBody').innerHTML = '<p class="pill-bad">加载失败：' + esc(e.message) + '</p>'; });
  }

  function domainRow(tile, domain, label) {
    var r = TC.checkAspect(tile, domain);
    var err = Math.abs(((r.aspectDeg - 135 + 540) % 360) - 180);
    return '<tr><td>' + label + '</td><td>' + r.aspectDeg.toFixed(4) + '°</td><td>' +
      r.slopeDeg.toFixed(4) + '°</td><td>' + err.toFixed(4) + '°</td></tr>';
  }

  function renderChecksBody() {
    var pw = state.tileCache.get('planar-cross-west');
    var pe = state.tileCache.get('planar-cross-east');
    var sw = state.tileCache.get('seam-west');
    var se = state.tileCache.get('seam-east');
    var sm = state.tileCache.get('sample-main');
    var html = '';

    // A 平面跨图
    var pwProj = TC.checkAspect(pw, 'projected');
    var peProj = TC.checkAspect(pe, 'projected');
    var phraseOk = Math.abs(pwProj.aspectDeg - 135) < 1e-6 && Math.abs(pwProj.slopeDeg - 12) < 1e-6 &&
      Math.abs(peProj.aspectDeg - 135) < 1e-6 && Math.abs(peProj.slopeDeg - 12) < 1e-6;
    html += '<h3>① 另测：平面斜坡横跨两幅图（45°N，解析 aspect=135° / slope=12°）</h3>';
    html += '<div class="verify-banner ' + (phraseOk ? '' : 'bad') + '">' +
      (phraseOk ? '✓ 预期结果成立：坡向与解析坡度匹配（投影域 / 纬度校正地理域均为 135.0000° / 12.0000°）'
        : '✗ 坡向与解析值不匹配') + '</div>';
    html += '<div class="check-grid">' +
      checkBox('西幅 planar-cross-west', '<table class="data"><thead><tr><th>梯度域</th><th>坡向</th><th>坡度</th><th>坡向偏差</th></tr></thead><tbody>' +
        domainRow(pw, 'projected', '投影域（实际米间距）') +
        domainRow(pw, 'geographic-corrected', '地理域+纬度尺度校正') +
        domainRow(pw, 'geographic', '地理域朴素（度当等长）') + '</tbody></table>' +
        '<button class="btn btn-small" data-open="planar-cross-west" type="button">在画布打开西幅</button>') +
      checkBox('东幅 planar-cross-east', '<table class="data"><thead><tr><th>梯度域</th><th>坡向</th><th>坡度</th><th>坡向偏差</th></tr></thead><tbody>' +
        domainRow(pe, 'projected', '投影域（实际米间距）') +
        domainRow(pe, 'geographic-corrected', '地理域+纬度尺度校正') +
        domainRow(pe, 'geographic', '地理域朴素（度当等长）') + '</tbody></table>' +
        '<button class="btn btn-small" data-open="planar-cross-east" type="button">在画布打开东幅</button>') +
      '</div>';

    // B 纬度扫描
    var sweep = TC.latitudeSweep(135, 12, [0, 30, 45, 60]);
    html += '<h3>② 纬度变化需重算方向尺度（跨瓦片地表采样长度随投影/纬度变化）</h3>';
    html += '<table class="data"><thead><tr><th>纬度 φ</th><th>Δλ (°/格)</th><th>投影域坡向偏差</th>' +
      '<th>地理校正偏差</th><th>朴素地理域坡向</th><th>朴素偏差</th></tr></thead><tbody>';
    sweep.forEach(function (r) {
      html += '<tr><td>' + r.latDeg + '°</td><td>' + r.dlonDeg.toFixed(6) + '</td>' +
        '<td class="pill-ok">' + r.projected.aspectErrorDeg.toExponential(1) + '°</td>' +
        '<td class="pill-ok">' + r.geographicCorrected.aspectErrorDeg.toExponential(1) + '°</td>' +
        '<td>' + r.geographicNaive.aspectDeg.toFixed(3) + '°</td>' +
        '<td class="pill-bad">' + r.geographicNaive.aspectErrorDeg.toFixed(3) + '°</td></tr>';
    });
    html += '</table><p class="muted">尺度规则：每经度格的地表长度 = R·cosφ·Δλ；每纬度格 = R·Δφ。' +
      '不做 cosφ 校正时，偏差随纬度增大（45° 约 9.7°，60° 更大）。</p>';

    // C 拼缝
    var probe = TC.seamLightingProbe(sw, se, sw.lighting.seamProbe);
    html += '<h3>③ 拼缝处斜坡分两次生成再拼回 · 相同地面朝向抽测接缝照明</h3>';
    html += '<div class="verify-banner ' + (probe.pass ? '' : 'bad') + '">' +
      (probe.pass ? '✓ 接缝左右照明一致：西片右缘 vs 东片左缘逐行最大差 ' +
        probe.edgeMaxAbsDelta.toExponential(2) + '；拼回后跨缝中心差分最大差 ' +
        probe.mosaicSeamMaxAbsDelta.toExponential(2) + '（光照 A=' +
        sw.lighting.seamProbe.azimuthDeg + '°/α=' + sw.lighting.seamProbe.altitudeDeg + '°）'
        : '✗ 接缝照明不一致') + '</div>';
    html += '<div class="check-grid">' +
      checkBox('接缝左右亮度逐行（0..1）', '<canvas id="seamSpark" width="520" height="170" style="width:100%;border:1px solid var(--line);border-radius:6px;background:#fff"></canvas>' +
        '<p class="muted">蓝=西片右缘列，橙=东片左缘列；两条线重合即同朝向照明一致。</p>' +
        '<button class="btn btn-small" data-open="seam-west" type="button">打开西片</button> ' +
        '<button class="btn btn-small" data-open="seam-east" type="button">打开东片</button>') +
      checkBox('抽测统计', '<table class="data"><tbody>' +
        statRow('西片/东片规格', sw.grid.nx + '×' + sw.grid.ny + ' / ' + se.grid.nx + '×' + se.grid.ny) +
        statRow('格距', sw.grid.dx_m + ' m（拼回后连续 128 列）') +
        statRow('边缘逐行最大 |ΔI|', probe.edgeMaxAbsDelta.toExponential(3)) +
        statRow('边缘逐行平均 |ΔI|', probe.edgeMeanAbsDelta.toExponential(3)) +
        statRow('马赛克跨缝最大 |ΔI|', probe.mosaicSeamMaxAbsDelta.toExponential(3)) +
        statRow('生成方式', '同一 analytic 平面 + frame offset，west-pass / east-pass 各求值一次') +
        '</tbody></table>') +
      '</div>';

    // D 采样
    if (sm && sm.sampling) {
      var sp = TC.planSampling(sm);
      html += '<h3>④ 总采样额只够加密一处 · 独立日照 + 可读路口核对最先损失的细节</h3>';
      html += '<table class="data"><tbody>' +
        statRow('最先损失细节', sp.firstLostDetail.id + '（宽=1 格距的单像素脊）') +
        statRow('粗采样残差', sp.coarse.ridgeResidualMaxM + ' m（步长4/相位1 完全错过）') +
        statRow('独立日照偶极反差（全/粗）', sp.sunCouplet.contrast.toFixed(4) + ' / ' + sp.sunCouplet.coarseReconstructedContrast.toFixed(4)) +
        statRow('可读路口', sp.junctionCheck.junctionId + ' @ ' + JSON.stringify(sp.junctionCheck.atIndex) +
          '，距脊线 ' + sp.junctionCheck.distanceToRidgeM + ' m') +
        statRow('唯一加密补丁', JSON.stringify(sp.patchBounds.centerIndex) + '，' + sp.patchSampleCount + ' 样点（预算 ' + sp.budgetExtraSamples + '）') +
        statRow('两证人一致', sp.decision.witnessesAgree ? '是 ✓' : '否 ✗') +
        '</tbody></table>';
    }

    $('#checksBody').innerHTML = html;
    $$('#checksBody [data-open]').forEach(function (b) {
      b.addEventListener('click', function () {
        closeModal('checksModal');
        openTile(b.dataset.open);
      });
    });
    drawSeamSpark(probe);
  }

  function checkBox(title, inner) {
    return '<div class="check-box"><h4>' + title + '</h4>' + inner + '</div>';
  }
  function statRow(k, v) {
    return '<tr><th>' + k + '</th><td style="text-align:left;font-family:inherit">' + esc(String(v)) + '</td></tr>';
  }

  function drawSeamSpark(probe) {
    var cv = $('#seamSpark');
    if (!cv) return;
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height, M = { l: 40, r: 12, t: 14, b: 26 };
    var pw = W - M.l - M.r, ph = H - M.t - M.b;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#e5dfd0';
    for (var q = 0; q <= 4; q++) {
      var y = M.t + ph * q / 4;
      ctx.beginPath(); ctx.moveTo(M.l, y); ctx.lineTo(W - M.r, y); ctx.stroke();
    }
    function X(j) { return M.l + j / (probe.leftShade.length - 1) * pw; }
    function Y(v) { return M.t + (1 - v) * ph; }
    function line(arr, color) {
      ctx.beginPath();
      arr.forEach(function (v, j) { var x = X(j), y = Y(v); j ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
    }
    line(probe.leftShade, '#1d4ed8');
    line(probe.rightShade, '#d97706');
    ctx.fillStyle = '#6b7280'; ctx.font = '11px monospace'; ctx.textAlign = 'right';
    [0, .5, 1].forEach(function (v) { ctx.fillText(v.toFixed(1), M.l - 6, Y(v) + 3); });
    ctx.textAlign = 'center';
    ctx.fillText('行 j（北→南）', M.l + pw / 2, H - 6);
    ctx.fillStyle = '#1d4ed8'; ctx.textAlign = 'left'; ctx.fillText('西缘', M.l + 6, M.t + 10);
    ctx.fillStyle = '#d97706'; ctx.fillText('东缘', M.l + 60, M.t + 10);
  }

  // ------------------------------------------------------------ 提示
  var toastTimer = null;
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 2600);
  }

  // ------------------------------------------------------------ 总重算
  function recompute() {
    if (!state.tile) return;
    state.transectDef = currentTransect();
    state.shade = TC.computeShadeGrid(state.tile, state.light, state.light.zExaggeration);
    paintHillCanvas();
    state.profile = TC.buildProfile(state.tile, state.transectDef, state.light,
      { zExag: state.light.zExaggeration });
    renderMap();
    renderProfile();
    renderProfileReadout(state.profileHoverK);
    renderSourceNote();
    $('#mapFoot').innerHTML =
      '<span><b>瓦片</b> ' + esc(state.tile.id) + '</span>' +
      '<span><b>网格</b> ' + state.tile.grid.nx + '×' + state.tile.grid.ny +
        ' · 格距 ' + state.tile.grid.dx_m + '/' + state.tile.grid.dy_m + ' m</span>' +
      '<span><b>光照</b> A=' + state.light.azimuthDeg + '° α=' + state.light.altitudeDeg +
        '° 夸张=' + state.light.zExaggeration + '</span>' +
      '<span><b>剖线</b> ' + esc(state.transectDef.id || '—') + ' · ' + state.profile.sampleCount +
        ' 点 / ' + fmt(state.profile.lengthM, 0) + ' m</span>';
  }

  // 尺寸变化重绘
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () {
      if (state.tile) { renderMap(); renderProfile(); }
    });
    ro.observe($('#mapWrap'));
    ro.observe(profileCanvas);
  }
  window.addEventListener('resize', function () { if (state.tile) { renderMap(); renderProfile(); } });

  // 载入双侧比对结论（来源说明用）
  fetchJson(new URL('../verify/comparison.json', window.location.href).href)
    .then(function (c) { state.comparison = c; renderSourceNote(); })
    .catch(function () { /* 未运行核验脚本时忽略 */ });

  // ------------------------------------------------------------ 启动 + 测试钩子
  function init() {
    syncLightControls();
    syncLayerCheckboxes();
    fetchJson(new URL('../tiles/manifest.json', window.location.href).href)
      .then(function (manifest) {
        state.manifest = manifest;
        manifest.tiles.forEach(function (m) { state.metaById.set(m.id, m); });
        populateSelect();
        var qid = new URLSearchParams(location.search).get('tile');
        var first = qid || (manifest.tiles.find(function (t) { return t.default; }) || manifest.tiles[0]).id;
        return openTile(first);
      })
      .catch(function (err) {
        $('#loadingBadge').innerHTML =
          '无法加载 <code>tiles/manifest.json</code>（' + esc(err.message) + '）。<br>' +
          '若直接用 file:// 打开本页，浏览器会禁止 fetch；请点击右上角「打开瓦片文件…」选择 ' +
          '<code>tiles/sample-main-ridge-snowpath.tile.json</code>，或运行 ' +
          '<code>node tools/serve.cjs</code> 后访问 <code>http://localhost:8123/app/</code>。';
      });
  }

  window.__APP__ = {
    ready: false,
    getState: function () {
      return {
        currentId: state.currentId, sourceName: state.sourceName,
        light: JSON.parse(JSON.stringify(state.light)),
        layers: JSON.parse(JSON.stringify(state.layers)),
        transectId: state.transectId,
        view: state.view ? JSON.parse(JSON.stringify(state.view)) : null,
        profile: state.profile ? {
          transectId: state.profile.transectId, sampleCount: state.profile.sampleCount,
          lengthM: state.profile.lengthM,
          shade: state.profile.shade.slice ? Array.prototype.slice.call(state.profile.shade) : state.profile.shade,
          z_m: state.profile.z_m
        } : null,
        sampling: state.sampling,
        comparison: state.comparison
      };
    },
    getProfileData: function () {
      if (!state.profile) return null;
      return {
        transectId: state.profile.transectId, light: state.profile.light,
        sampleCount: state.profile.sampleCount, lengthM: state.profile.lengthM,
        dist_m: state.profile.dist_m, z_m: state.profile.z_m, shade: state.profile.shade
      };
    },
    cellToScreenCss: function (i, j) {
      var p = cellToScreen(i, j);
      var rect = mapCanvas.getBoundingClientRect();
      return { x: p[0], y: p[1], rect: { w: rect.width, h: rect.height } };
    },
    setLight: function (patch) {
      Object.assign(state.light, patch);
      syncLightControls(); recompute(); saveEdit();
    },
    setLayers: function (patch) {
      Object.assign(state.layers, patch);
      syncLayerCheckboxes(); syncThemeButtons(); renderMap(); saveEdit();
    },
    selectTransect: selectTransect,
    openTile: openTile,
    openTileObject: openTileObject,
    exportTileJSON: buildExportObject,
    runVerifyAnalytic: function () { return TC.verifyAnalytic(state.tile, 1e-6); },
    runSamplingPlan: function () { state.sampling = TC.planSampling(state.tile); renderSampling(); return state.sampling; },
    openChecks: openChecksModal,
    runSeamCheck: function () {
      return Promise.all([ensureTile('seam-west'), ensureTile('seam-east')]).then(function (ts) {
        return TC.seamLightingProbe(ts[0], ts[1], ts[0].lighting.seamProbe);
      });
    },
    runPlanarCheck: function () {
      return Promise.all([ensureTile('planar-cross-west'), ensureTile('planar-cross-east')]).then(function (ts) {
        return {
          west: TC.checkAspect(ts[0], 'projected'), east: TC.checkAspect(ts[1], 'projected'),
          sweep: TC.latitudeSweep(135, 12, [0, 30, 45, 60])
        };
      });
    },
    // 供 e2e 等待首屏
    whenReady: function () {
      return new Promise(function (resolve) {
        var t = setInterval(function () {
          if (state.tile) { clearInterval(t); window.__APP__.ready = true; resolve(); }
        }, 30);
      });
    }
  };

  init();
})();
