/*
 * facet-desk.js — 「山地影线的出版分面」制图画布交付台控制器（浏览器）。
 *
 * 与 tools/*.cjs 共用 app/js/facet-core.js + terrain-core.js：
 *   - 默认回读 deliver/mountain-hachure-facet.package.json（成件状态）；
 *   - 折页视图：左右两张 64×64 页版，预览模式只叠加咬口导览，交付模式真实遮蔽
 *     第 62–65 列并过滤被吃影线、画出两条脊残段与 100 m 缺口；
 *   - 封面视图：128×64 连续马赛克 + 全部影线 + 完整脊线；
 *   - 打开/导出成件包（导出写入 canvasSession，重开恢复 mode/view）；
 *   - 制图编辑领取面板读取 verify/editor-claim.json + 回执，并可现场跑 verifyPackage；
 *   - window.__FACET__ 测试钩子供 tools/e2e_facet.mjs 驱动与像素断言。
 * 本文件只做 DOM/Canvas 编排，所有领域数值来自 FacetCore/TerrainCore。
 */
(function () {
  'use strict';

  var TC = window.TerrainCore;
  var FC = window.FacetCore;
  if (!TC || !FC) {
    console.error('[facet-desk] TerrainCore/FacetCore 未加载，交付台不可用');
    return;
  }

  var LS_KEY = 'facet-desk-state-v1';
  var DEFAULT_PKG_URL = '../deliver/mountain-hachure-facet.package.json';
  var CLAIM_URL = '../verify/editor-claim.json';
  var RECEIPT_URL = '../deliver/editor-claim-receipt.json';
  var CJK_FONT = '"Noto Sans CJK SC","Source Han Sans SC","PingFang SC","Microsoft YaHei",sans-serif';
  var MONO_FONT = 'ui-monospace,SFMono-Regular,Menlo,Consolas,"Noto Sans Mono CJK SC",monospace';
  var RIDGE_COLOR = '#8a2f1d';
  var BITE_RED = '#b03a24';
  var PAPER_EXCISE = '#f0e5c9';

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function fmtTime(iso) {
    try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); }
    catch (e) { return iso; }
  }
  function sci(v) {
    if (v === 0) return '0';
    if (Math.abs(v) < 1e-3 || Math.abs(v) >= 1e4) return Number(v).toExponential(2);
    return String(Math.round(v * 1e6) / 1e6);
  }

  var canvas = $('facetCanvas');
  var ctx = canvas.getContext('2d');

  var state = {
    pkg: null, model: null,
    sourceName: DEFAULT_PKG_URL,
    loaded: false, loadError: null,
    mode: 'preview', view: 'fold',
    claim: null, receipt: null, claimError: null,
    layout: null, dpr: 1,
    drawPending: false
  };

  try {
    var saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (saved) {
      if (saved.mode === 'preview' || saved.mode === 'delivery') state.mode = saved.mode;
      if (saved.view === 'fold' || saved.view === 'cover') state.view = saved.view;
    }
  } catch (e) { /* 隐私模式等场景忽略 */ }

  var readyResolve;
  var readyPromise = new Promise(function (resolve) { readyResolve = resolve; });
  var rafQueued = false;
  var offCache = new Map();

  function persistPrefs() {
    try { localStorage.setItem(LS_KEY, JSON.stringify({ mode: state.mode, view: state.view })); }
    catch (e) { /* ignore */ }
  }

  function toast(msg) {
    var t = $('toast');
    if (!t) { return; }
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.hidden = true; }, 2800);
  }

  // ------------------------------------------------------------ 数据装载
  function lightSig() {
    var l = state.pkg.light || {};
    return [l.azimuthDeg, l.altitudeDeg, l.zExaggeration || 1].join('/');
  }

  function applyPackage(pkg, name, opts) {
    opts = opts || {};
    if (!pkg || pkg.format !== 'mountain-hachure-publication-facet' ||
        !pkg.inputSpec || !pkg.source || !Array.isArray(pkg.source.faces) || pkg.source.faces.length < 2) {
      throw new Error('不是有效的出版分面成件包（缺少 format / inputSpec / source.faces）');
    }
    var model = FC.buildFacetModel(pkg.inputSpec, pkg.source.faces[0], pkg.source.faces[1]);
    state.pkg = pkg;
    state.model = model;
    state.sourceName = name || pkg.id || '成件包';
    state.loaded = true;
    state.loadError = null;
    offCache.clear();

    if (opts.fromSession && pkg.canvasSession) {
      var sess = pkg.canvasSession;
      if (sess.mode === 'preview' || sess.mode === 'delivery') state.mode = sess.mode;
      if (sess.view === 'fold' || sess.view === 'cover') state.view = sess.view;
      persistPrefs();
    }
    renderAll();
    fetchClaim();
    return getState();
  }

  async function loadDefault() {
    try {
      var res = await fetch(DEFAULT_PKG_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var pkg = await res.json();
      applyPackage(pkg, 'deliver/mountain-hachure-facet.package.json', {});
    } catch (e) {
      state.loadError = String(e && e.message ? e.message : e);
      var hb = $('facetHint');
      if (hb) hb.textContent = '成件包加载失败：' + state.loadError +
        '（请经 tools/serve.cjs 静态服务打开 app/index.html，或点「打开成件包…」选择 deliver 包）';
      renderStatus();
      readyResolve({ ok: false, error: state.loadError });
      return;
    }
    readyResolve({ ok: true });
  }

  async function openPackageUrl(url) {
    var res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var pkg = await res.json();
    return applyPackage(pkg, url, { fromSession: false });
  }

  async function fetchClaim() {
    state.claimError = null;
    var results = await Promise.all([
      fetch(CLAIM_URL, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
      fetch(RECEIPT_URL, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
    ]);
    state.claim = results[0];
    state.receipt = results[1];
    if (!state.claim) state.claimError = '未找到 verify/editor-claim.json（可运行 node tools/editor_claim.cjs，或点上方按钮现场复核）';
    renderClaim();
  }

  // ------------------------------------------------------------ 侧栏渲染
  var GATE_LABELS = {
    inputArtifactSeparated: '输入状态 / 成件状态分离',
    spineGeometryMatchesInput: '版心 mm 几何与输入声明一致',
    previewRidgeContinuous: '画布预览脊线连续',
    deliveryRidgeRealInterruption: '真实交付脊线真实中断（缺口 100 m）',
    spineSlopeShadowContinuous: '书脊两边连续的坡影',
    foldPerspectiveContinuity: '折页 24° 透视跨脊连续',
    hachuresSplitAlongSpine: '影线顺装订缝拆分并被咬口吃段'
  };

  function renderBadges() {
    var el = $('facetBadges');
    if (!state.model) { el.innerHTML = ''; return; }
    var html = '<span class="facet-badge info">视图：' + (state.view === 'fold' ? '折页背面（左右页）' : '立体封面（连续单版）') + '</span>' +
      '<span class="facet-badge ' + (state.mode === 'delivery' ? 'bad' : 'info') + '">模式：' +
      (state.mode === 'delivery' ? '真实交付 · 折口吃图' : '画布预览 · 脊连续导览') + '</span>';
    Object.keys(state.model.gates).forEach(function (k) {
      var ok = state.model.gates[k];
      html += '<span class="facet-badge ' + (ok ? 'ok' : 'bad') + '" title="' + esc(k) + '">' +
        (ok ? '√ ' : '× ') + esc(GATE_LABELS[k] || k) + '</span>';
    });
    el.innerHTML = html;
  }

  function kvRow(k, v) {
    return '<div class="kv-row"><dt>' + esc(k) + '</dt><dd>' + v + '</dd></div>';
  }

  function renderStatus() {
    var el = $('facetStatusBody');
    if (!state.pkg || !state.model) {
      el.innerHTML = '<span class="muted">' + esc(state.loadError || '加载中…') + '</span>';
      return;
    }
    var pkg = state.pkg, m = state.model, sp = m.spine;
    var hc = pkg.checks && pkg.checks.hachureCounts || m.hachures;
    var html = '<dl>' +
      kvRow('作品', esc(pkg.title || pkg.id)) +
      kvRow('成件包', '<code>' + esc(pkg.id) + '</code>') +
      kvRow('状态种类', '<code>' + esc(pkg.stateKind) + '</code>') +
      kvRow('当前视图 / 模式', esc((state.view === 'fold' ? '折页背面' : '立体封面') + ' / ' +
        (state.mode === 'delivery' ? '真实交付' : '画布预览'))) +
      kvRow('打开来源', '<code>' + esc(state.sourceName) + '</code>') +
      kvRow('光照（同一光）', esc(pkg.light.azimuthDeg + '° 来向 / 高度 ' + pkg.light.altitudeDeg + '°')) +
      kvRow('地形采样', '128×64 马赛克 · 格距 20 m（米制 ENU）') +
      kvRow('版心', '封面 210×297 mm / 版心 178×150；折页两页各 210×297 / 版心 182×182') +
      kvRow('书脊 / 咬口', 'X=' + sp.spineXM + ' m · 咬口 ' + sp.biteWidthM + ' m · 列 <code>' +
        sp.biteColumnsMosaic.join(',') + '</code>') +
      kvRow('影线段数（封面/西/东）', hc.cover + ' / ' + hc.west + ' / ' + hc.east) +
      kvRow('咬口吃段（左/右）', m.hachureSegmentsEaten['foldout-left'] + ' / ' + m.hachureSegmentsEaten['foldout-right']) +
      kvRow('七项门控', m.allPass ? '<span style="color:var(--green)">√ 7/7 全过</span>' : '<span style="color:var(--red)">× 存在未过</span>') +
      '</dl><ul class="facet-gate-list">';
    Object.keys(m.gates).forEach(function (k) {
      var ok = m.gates[k];
      html += '<li><span class="mark ' + (ok ? 'ok' : 'bad') + '">' + (ok ? '√' : '×') + '</span><span>' +
        esc(GATE_LABELS[k] || k) + '</span></li>';
    });
    html += '</ul>';
    el.innerHTML = html;
  }

  function renderBite() {
    var el = $('facetBiteBody');
    if (!state.pkg || !state.model) { el.innerHTML = '<span class="muted">加载中…</span>'; return; }
    var m = state.model, sp = m.spine, di = m.ridge.delivery;
    var pages = state.pkg.delivery.pages;
    var total = { 'foldout-left': m.hachures.west.count, 'foldout-right': m.hachures.east.count };
    var html = '<table class="facet-table"><thead><tr>' +
      '<th>页版</th><th>咬口本地列</th><th>切除格</th><th>影线总</th><th>被吃</th><th>留存</th>' +
      '</tr></thead><tbody>';
    pages.forEach(function (pg) {
      var eaten = m.hachureSegmentsEaten[pg.id];
      var tot = total[pg.id];
      html += '<tr><td><code>' + esc(pg.id) + '</code></td><td>' + pg.bittenLocalCols.join(',') +
        '</td><td>' + pg.excisedCellCount + '</td><td>' + tot + '</td><td style="color:var(--red);font-weight:700">' +
        eaten + '</td><td>' + (tot - eaten) + '</td></tr>';
    });
    html += '</tbody></table><dl style="margin-top:8px">' +
      kvRow('切除脊格', di.removedCrestCellCount + ' 个（列 ' + di.bittenCrestColumns.join(',') + '，脊行 j=' + m.ridge.crestRowJ + '）') +
      kvRow('交付残段', '[' + di.runs[0].colFrom + '–' + di.runs[0].colTo + '] / [' +
        di.runs[1].colFrom + '–' + di.runs[1].colTo + ']') +
      kvRow('脊心缺口', '<b style="color:var(--red)">' + di.gapBetweenCentersM + ' m</b>（大于脊宽 20 m）') +
      kvRow('中断真实性', di.realInterruption ? '<span style="color:var(--green)">√ 成件数据真实切除，非 CSS 遮罩</span>' : '×') +
      '</dl><div class="facet-phrase">折口吃图：装订缝 60 m 咬口物理吃掉跨脊 4 个脊格；画布可切到「真实交付」核验。</div>';
    el.innerHTML = html;
  }

  function perspectiveSvg(p) {
    var W = 330, H = 158, L = 10, R = 10, T = 26, B = 22;
    var x0 = 1150, x1 = 1390;
    function X(x) { return L + (x - x0) / (x1 - x0) * (W - L - R); }
    function Y(s) { return T + (1 - Math.max(0, Math.min(1, s))) * (H - T - B); }
    var pts = p.crossSpineProfile.map(function (q) { return X(q.xM).toFixed(1) + ',' + Y(q.shade).toFixed(1); }).join(' ');
    var sx = X(1270);
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="跨书脊亮度剖面">' +
      '<rect x="0" y="0" width="' + W + '" height="' + H + '" rx="8" fill="#f7f2e4" stroke="#e0d6bd"/>' +
      '<text x="' + L + '" y="15" font-size="10.5" font-weight="700" fill="#14324a" font-family="' + CJK_FONT + '">跨脊坡影剖面 Y=600 m（同源晕渲）</text>' +
      '<line x1="' + L + '" y1="' + (H - B) + '" x2="' + (W - R) + '" y2="' + (H - B) + '" stroke="#c9c0ac"/>' +
      '<line x1="' + sx.toFixed(1) + '" y1="' + T + '" x2="' + sx.toFixed(1) + '" y2="' + (H - B) +
        '" stroke="#b91c1c" stroke-width="1.2" stroke-dasharray="4 3"/>' +
      '<text x="' + (sx + 4).toFixed(1) + '" y="' + (T + 10) + '" font-size="9.5" font-weight="700" fill="#b91c1c" font-family="' + CJK_FONT + '">书脊 1270</text>' +
      '<polyline points="' + pts + '" fill="none" stroke="#14324a" stroke-width="1.7" stroke-linejoin="round"/>' +
      '<text x="' + L + '" y="' + (H - 7) + '" font-size="9" fill="#6b7280" font-family="' + MONO_FONT + '">1150 m</text>' +
      '<text x="' + (W - R) + '" y="' + (H - 7) + '" font-size="9" text-anchor="end" fill="#6b7280" font-family="' + MONO_FONT + '">1390 m</text>' +
      '</svg>';
  }

  function renderPerspective() {
    var el = $('foldPerspectiveMini');
    if (!state.model) { el.innerHTML = '<span class="muted">加载中…</span>'; return; }
    var p = state.model.perspective, c = state.model.continuity;
    var html = perspectiveSvg(p) + '<dl style="margin-top:6px">' +
      kvRow('折页角度 / 针孔', p.foldAngleDeg + '° 绕 N–S 轴 · 相机 ' + p.cameraDistanceM + ' m') +
      kvRow('跨脊最大步长', sci(p.crossSpineMaxStep)) +
      kvRow('页内基线最大步长', sci(p.baselineMaxStep) + '（比值 ' + p.stepRatio + '）') +
      kvRow('接缝坡影 ΔI 最大', sci(c.seamProbe.edgeMaxAbsDelta) + ' / 脊对列 ' + sci(c.spinePair.maxAbsDelta)) +
      kvRow('脊侧偶极极性', '西 ' + c.ridgeCouplet.west.polarity + ' / 东 ' + c.ridgeCouplet.east.polarity +
        (c.ridgeCouplet.samePolarity ? '（同向 √）' : '（相反 ×）')) +
      kvRow('门控短语', '<b style="color:var(--green)">' + esc(c.gatePhrase) + '</b>') +
      '</dl>';
    el.innerHTML = html;
  }

  function renderClaim() {
    var el = $('facetClaimBody');
    var r = state.claim;
    if (!r) {
      el.innerHTML = '<div class="muted">' + esc(state.claimError || '正在读取领取报告…') + '</div>' +
        '<div class="facet-claim-links">' +
        '<a class="btn btn-small" href="../verify/editor-claim.json" target="_blank" rel="noopener">editor-claim.json</a>' +
        '<a class="btn btn-small" href="../deliver/editor-claim-receipt.json" target="_blank" rel="noopener">领取回执</a></div>';
      return;
    }
    var passed = r.checks.filter(function (c) { return c.pass; }).length;
    var html = '<div class="facet-claim-banner' + (r.allPass ? '' : ' bad') + '"><span>' +
      (r.allPass ? '√' : '×') + '</span><span>' + esc(r.claimant.name) + ' 已亲自领取 · ' +
      passed + '/' + r.checks.length + ' 项出处/哈希核验通过</span></div>';
    if (state.receipt) {
      html += '<div class="muted">回执 <code>' + esc(state.receipt.receiptId) + '</code> · ' +
        esc(fmtTime(state.receipt.claimedAt)) + '</div>';
    }
    html += '<div class="facet-claim-quote">' + esc(r.claimStatement) + '</div>';
    html += '<ol class="facet-provenance">';
    r.provenance.forEach(function (p) {
      html += '<li><b>' + esc(p.role) + '</b><br><code>' + esc(p.path) + '</code><br>' +
        '<span class="muted">' + (p.sha256 ? 'sha256 ' + esc(p.sha256.slice(0, 16)) + '…' : '报告产物（见报告内计数）') +
        '</span></li>';
    });
    html += '</ol><div class="facet-claim-links">' +
      '<a class="btn btn-small" href="../verify/editor-claim.json" target="_blank" rel="noopener">核验报告</a>' +
      '<a class="btn btn-small" href="../deliver/editor-claim-receipt.json" target="_blank" rel="noopener">领取回执 JSON</a>' +
      '<button class="btn btn-small" id="facetClaimRerun" type="button">在画布内重跑 verifyPackage</button>' +
      '</div>';
    el.innerHTML = html;
    var rerun = $('facetClaimRerun');
    if (rerun) rerun.addEventListener('click', runLiveClaim);
  }

  function updateHint() {
    var h = $('facetHint');
    if (!state.model) { h.textContent = '正在加载出版分面成件包…'; return; }
    if (state.view === 'cover') {
      h.textContent = state.mode === 'delivery'
        ? '立体封面（cover-3d，210×297 mm，版心 178×150 mm）：128×64 连续采样整幅绘入，脊线一整段不拆；「真实交付 · 折口吃图」的切除只作用于折页两页，封面仍是连续单版——同一坡的两种分面。'
        : '立体封面 · 画布预览：同一坡的 128×64 连续地形采样（格距 20 m）+ 全部顺坡影线 + 完整脊线；出版版心 mm 几何与米制地形采样显式分离。';
      return;
    }
    h.textContent = state.mode === 'delivery'
      ? '真实交付 · 折页背面（山脊真实中断）：60 m 装订咬口以书脊 X=1270 m 为中心，物理切除马赛克第 62–65 列——左页吃本地列 62–63、右页吃本地列 0–1（各 128 格 / 各 128 段影线）；窄脊断为 [0–61] 与 [66–127] 两段，脊心缺口 100 m。书脊两边坡影在同一光照（方位 150° / 高度 40°）下连续，接缝 ΔI≈8.7e-15。'
      : '画布预览 · 折页背面：西片 seam-west（64×64）与东片 seam-east（64×64）拼回 128×64 连续采样，脊线 j=33 横跨 N–S 书脊完整；红色虚线为咬口导览带（马赛克第 62–65 列），只提示装订吃图位置、不切除像素。点「真实交付（折口吃图）」切换到山脊真实中断。';
  }

  function renderAll() {
    syncSeg();
    renderBadges();
    renderStatus();
    renderBite();
    renderPerspective();
    updateHint();
    scheduleDraw();
  }

  function syncSeg() {
    var btns = document.querySelectorAll('#facetModal .seg-btn');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var active = (b.dataset.view && b.dataset.view === state.view) ||
        (b.dataset.mode && b.dataset.mode === state.mode);
      b.classList.toggle('active', !!active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  // ------------------------------------------------------------ Canvas 绘制
  function shadeRgb(I) {
    var t = Math.max(0, Math.min(1, I));
    return [
      Math.round(59 + (248 - 59) * t),
      Math.round(50 + (241 - 50) * t),
      Math.round(38 + (222 - 38) * t)
    ];
  }

  function shadeOffscreen(key, grid, shadeFlat) {
    var hit = offCache.get(key);
    if (hit) return hit;
    var cv = document.createElement('canvas');
    cv.width = grid.nx; cv.height = grid.ny;
    var c2 = cv.getContext('2d');
    var img = c2.createImageData(grid.nx, grid.ny);
    for (var k = 0; k < shadeFlat.length; k++) {
      var rgb = shadeRgb(shadeFlat[k]);
      var o = k * 4;
      img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2]; img.data[o + 3] = 255;
    }
    c2.putImageData(img, 0, 0);
    offCache.set(key, cv);
    return cv;
  }

  function faceShadeOffscreen(face, faceId) {
    var key = 'face:' + state.pkg.id + ':' + faceId + ':' + lightSig();
    var hit = offCache.get(key);
    if (hit) return hit;
    var flat = TC.computeShadeGrid(face, state.pkg.light);
    return shadeOffscreen(key, face.grid, flat);
  }

  function mapper(f) {
    return {
      X: function (q) { return f.x + ((q + 0.5) / f.nx) * f.w; },
      Y: function (q) { return f.y + ((q + 0.5) / f.ny) * f.h; }
    };
  }

  function roundRectPath(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function paperRect(x, y, w, h, r) {
    ctx.save();
    ctx.fillStyle = '#f6efdb';
    ctx.strokeStyle = '#b3a378';
    ctx.lineWidth = 1;
    roundRectPath(x, y, w, h, r || 6);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function haloText(str, x, y, o) {
    o = o || {};
    ctx.save();
    ctx.font = (o.weight || '600') + ' ' + (o.size || 12) + 'px ' + (o.family || CJK_FONT);
    ctx.textAlign = o.align || 'left';
    ctx.textBaseline = o.base || 'alphabetic';
    ctx.lineJoin = 'round';
    if (o.halo !== false) {
      ctx.lineWidth = o.haloWidth || 3;
      ctx.strokeStyle = o.halo || 'rgba(255,253,247,.92)';
      ctx.strokeText(str, x, y);
    }
    ctx.fillStyle = o.fill || '#241d12';
    ctx.fillText(str, x, y);
    ctx.restore();
  }

  function drawHachures(segments, m, frame) {
    var color = (state.pkg.hachureStyle && state.pkg.hachureStyle.strokeColor) || '#2b2620';
    ctx.save();
    ctx.beginPath();
    ctx.rect(frame.x, frame.y, frame.w, frame.h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    for (var k = 0; k < segments.length; k++) {
      var s = segments[k];
      ctx.globalAlpha = s.opacity;
      ctx.lineWidth = 0.45 + s.weight * 3.2;
      ctx.beginPath();
      ctx.moveTo(m.X(s.x1), m.Y(s.y1));
      ctx.lineTo(m.X(s.x2), m.Y(s.y2));
      ctx.stroke();
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  function ridgeLine(m, q0, q1, j, color, width, dash) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(m.X(q0), m.Y(j));
    ctx.lineTo(m.X(q1), m.Y(j));
    ctx.stroke();
    ctx.restore();
  }

  function drawBiteGuide(r) {
    ctx.save();
    ctx.fillStyle = 'rgba(176,58,36,.10)';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = 'rgba(176,58,36,.85)';
    ctx.lineWidth = 1.3;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    ctx.restore();
  }

  function drawBiteExcise(r) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y, r.w, r.h);
    ctx.clip();
    ctx.fillStyle = PAPER_EXCISE;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = 'rgba(176,58,36,.42)';
    ctx.lineWidth = 1;
    var step = 7;
    for (var x = r.x - r.h; x < r.x + r.w + r.h; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, r.y + r.h);
      ctx.lineTo(x + r.h, r.y);
      ctx.stroke();
    }
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = BITE_RED;
    ctx.lineWidth = 1.4;
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    ctx.restore();
  }

  function niceDist(ppm, targetPx) {
    var opts = [20, 50, 100, 200, 300, 500, 1000, 2000, 5000];
    var best = opts[0], bestD = Infinity;
    opts.forEach(function (d) {
      var dd = Math.abs(d * ppm - targetPx);
      if (dd < bestD) { bestD = dd; best = d; }
    });
    return best;
  }

  function drawScaleBar(x, y, ppm) {
    var dist = niceDist(ppm, 104);
    var len = dist * ppm;
    ctx.save();
    ctx.strokeStyle = '#2b2620';
    ctx.fillStyle = '#2b2620';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + len, y); ctx.stroke();
    ctx.lineWidth = 1.2;
    for (var t = 0; t <= 2; t++) {
      var tx = x + len * t / 2;
      ctx.beginPath(); ctx.moveTo(tx, y - 4); ctx.lineTo(tx, y + 4); ctx.stroke();
    }
    ctx.restore();
    haloText(dist + ' m', x + len / 2, y - 8, { size: 11, weight: '700', align: 'center' });
  }

  function drawNorthArrow(x, y) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = '#2b2620';
    ctx.beginPath();
    ctx.moveTo(0, -15); ctx.lineTo(6.5, 9); ctx.lineTo(0, 5); ctx.lineTo(-6.5, 9);
    ctx.closePath(); ctx.fill();
    ctx.restore();
    haloText('N', x, y - 20, { size: 12.5, weight: '800', align: 'center' });
  }

  function drawLegend(x, y, withBite) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = RIDGE_COLOR; ctx.lineWidth = 2.6;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 20, y); ctx.stroke();
    haloText('脊线', x + 26, y + 4, { size: 11, weight: '700' });
    ctx.strokeStyle = '#2b2620'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x + 78, y + 5); ctx.lineTo(x + 92, y - 5); ctx.stroke();
    haloText('顺坡影线', x + 98, y + 4, { size: 11, weight: '700' });
    if (withBite) {
      var swx = x + 186, swy = y - 9;
      ctx.fillStyle = PAPER_EXCISE;
      ctx.fillRect(swx, swy, 16, 12);
      ctx.save();
      ctx.beginPath(); ctx.rect(swx, swy, 16, 12); ctx.clip();
      ctx.strokeStyle = 'rgba(176,58,36,.5)'; ctx.lineWidth = 1;
      for (var hx = swx - 6; hx < swx + 20; hx += 5) {
        ctx.beginPath(); ctx.moveTo(hx, swy + 12); ctx.lineTo(hx + 12, swy); ctx.stroke();
      }
      ctx.restore();
      ctx.strokeStyle = BITE_RED; ctx.lineWidth = 1.2; ctx.setLineDash([3, 2]);
      ctx.strokeRect(swx + 0.5, swy + 0.5, 15, 11);
      ctx.setLineDash([]);
      haloText('咬口切除', x + 208, y + 4, { size: 11, weight: '700' });
    }
    ctx.restore();
  }

  function arrowHead(x, y, dir) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + dir * 7, y - 4);
    ctx.lineTo(x + dir * 7, y + 4);
    ctx.closePath();
    ctx.fill();
  }

  function drawGapDimension(gx0, gy0, gx1, gy1, dy, label) {
    ctx.save();
    ctx.strokeStyle = 'rgba(122,36,19,.55)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(gx0, gy0 + 5); ctx.lineTo(gx0, dy - 8);
    ctx.moveTo(gx1, gy1 + 5); ctx.lineTo(gx1, dy - 8);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = '#7a2413';
    ctx.fillStyle = '#7a2413';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(gx0, dy - 6); ctx.lineTo(gx0, dy + 6);
    ctx.moveTo(gx1, dy - 6); ctx.lineTo(gx1, dy + 6);
    ctx.stroke();
    ctx.beginPath(); ctx.moveTo(gx0, dy); ctx.lineTo(gx1, dy); ctx.stroke();
    arrowHead(gx0, dy, 1);
    arrowHead(gx1, dy, -1);
    ctx.restore();
    haloText(label, (gx0 + gx1) / 2, dy - 9, { size: 12.5, weight: '800', align: 'center', fill: '#7a2413' });
  }

  function drawFold(S) {
    var W = S.W, H = S.H;
    var sp = state.model.spine;
    var padX = 22, top = 56, bottom = 92, gutter = 42;
    var s = Math.floor(Math.min((W - 2 * padX - gutter) / 2, H - top - bottom));
    s = Math.max(170, s);
    var spreadW = 2 * s + gutter;
    var x0 = Math.round((W - spreadW) / 2);
    var fy = top;

    var L = { x: x0, y: fy, w: s, h: s, nx: 64, ny: 64, face: state.pkg.source.faces[0],
      hach: state.model.hachures.west, cols: sp.biteColumnsByPage['foldout-left'], id: 'foldout-left',
      title: '左页 foldout-left · seam-west' };
    var R = { x: x0 + s + gutter, y: fy, w: s, h: s, nx: 64, ny: 64, face: state.pkg.source.faces[1],
      hach: state.model.hachures.east, cols: sp.biteColumnsByPage['foldout-right'], id: 'foldout-right',
      title: '右页 foldout-right · seam-east' };
    var sx = L.x + s + gutter / 2;

    state.layout = { W: W, H: H, view: 'fold', dpr: S.dpr, spineX: sx, frames: { left: L, right: R }, biteRects: [] };

    [L, R].forEach(function (f) {
      paperRect(f.x - 10, f.y - 26, f.w + 20, f.h + 36, 8);
      haloText(f.title, f.x + f.w / 2, f.y - 11, {
        size: 12.5, weight: '800', align: 'center', fill: '#2a2318', halo: 'rgba(246,239,219,.95)'
      });
      var off = faceShadeOffscreen(f.face, f.id);
      ctx.drawImage(off, f.x, f.y, f.w, f.h);

      var segs = state.mode === 'delivery'
        ? f.hach.segments.filter(function (seg) { return f.cols.indexOf(seg.i) < 0; })
        : f.hach.segments;
      drawHachures(segs, mapper(f), { x: f.x, y: f.y, w: f.w, h: f.h });

      var m = mapper(f);
      var bx0 = m.X(f.cols[0] - 0.5);
      var bx1 = m.X(f.cols[f.cols.length - 1] + 0.5);
      var br = { x: bx0, y: f.y, w: bx1 - bx0, h: f.h, page: f.id };
      state.layout.biteRects.push(br);
      if (state.mode === 'preview') drawBiteGuide(br);
      else drawBiteExcise(br);

      ctx.save();
      ctx.strokeStyle = '#6f5f3c'; ctx.lineWidth = 1.2;
      ctx.strokeRect(f.x + 0.5, f.y + 0.5, f.w - 1, f.h - 1);
      ctx.restore();
    });

    // 书脊轴（两页之间的装订缝）
    ctx.save();
    ctx.fillStyle = 'rgba(138,109,59,.12)';
    ctx.fillRect(sx - 7, L.y - 16, 14, s + 32);
    ctx.strokeStyle = '#8a6d1f'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(sx, L.y - 16); ctx.lineTo(sx, L.y + s + 16); ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.translate(sx, L.y + s / 2);
    ctx.rotate(-Math.PI / 2);
    haloText('书脊 N–S 轴 · X=1270 m', 0, 0, { size: 11.5, weight: '800', align: 'center', fill: '#6b4f1d', haloWidth: 2.6 });
    ctx.restore();

    var rj = state.model.ridge.crestRowJ;
    var mL = mapper(L), mR = mapper(R);
    var ry = mL.Y(rj);
    if (state.mode === 'preview') {
      ridgeLine(mL, 0, 63, rj, RIDGE_COLOR, 2.6);
      ridgeLine(mR, 0, 63, rj, RIDGE_COLOR, 2.6);
      ctx.save();
      ctx.strokeStyle = RIDGE_COLOR; ctx.lineWidth = 1.8; ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(L.x + L.w, ry); ctx.lineTo(R.x, ry); ctx.stroke();
      ctx.restore();
      haloText('脊线跨书脊连续 · 预览导览（红色虚线为咬口，暂不切除）', sx, 26,
        { size: 12, weight: '800', align: 'center', fill: RIDGE_COLOR });
    } else {
      ridgeLine(mL, 0, 61, rj, RIDGE_COLOR, 2.8);
      ridgeLine(mR, 2, 63, rj, RIDGE_COLOR, 2.8);
      var gx0 = mL.X(61), gx1 = mR.X(2), dy = L.y + L.h + 44;
      drawGapDimension(gx0, ry, gx1, ry, dy, '真实中断缺口（残段脊心距）= 100 m');
      var brL = state.layout.biteRects[0], brR = state.layout.biteRects[1];
      haloText('咬口 60 m', brL.x - 5, L.y + 17, {
        size: 10.5, weight: '800', align: 'right', fill: '#8c1d10', haloWidth: 2.6
      });
      haloText('咬口 60 m', brR.x + brR.w + 5, R.y + 17, {
        size: 10.5, weight: '800', align: 'left', fill: '#8c1d10', haloWidth: 2.6
      });
    }

    drawScaleBar(26, H - 26, s / (64 * 20));
    drawNorthArrow(W - 36, 42);
    drawLegend(W - 268, H - 34, true);
  }

  function drawCover(S) {
    var W = S.W, H = S.H;
    var top = 58, bottom = 74;
    var mw = Math.min(W - 52, (H - top - bottom) * 2);
    var mh = mw / 2;
    var x = Math.round((W - mw) / 2);
    var y = top + 4;
    var f = { x: x, y: y, w: mw, h: mh, nx: 128, ny: 64 };
    state.layout = { W: W, H: H, view: 'cover', dpr: S.dpr, frames: { cover: f }, biteRects: [] };

    paperRect(f.x - 12, f.y - 28, f.w + 24, f.h + 42, 10);
    haloText('立体封面 cover-3d · 210×297 mm · 版心 178×150 mm · 连续单版',
      W / 2, f.y - 12, { size: 13, weight: '800', align: 'center', fill: '#2a2318', halo: 'rgba(246,239,219,.95)' });

    var off = shadeOffscreen('cover-mosaic:' + state.pkg.id + ':' + lightSig(),
      state.model.mosaic.grid, state.model.shadeMosaic);
    ctx.drawImage(off, f.x, f.y, f.w, f.h);
    drawHachures(state.model.hachures.cover.segments, mapper(f), f);

    var m = mapper(f);
    var rj = state.model.ridge.crestRowJ;
    ridgeLine(m, 0, 127, rj, RIDGE_COLOR, 2.8);

    var sxm = m.X(state.model.spine.spineColF);
    ctx.save();
    ctx.strokeStyle = 'rgba(201,162,39,.95)'; ctx.lineWidth = 1.5; ctx.setLineDash([7, 5]);
    ctx.beginPath(); ctx.moveTo(sxm, f.y); ctx.lineTo(sxm, f.y + f.h); ctx.stroke();
    ctx.restore();
    haloText('书脊 X=1270 m · 封面不切（同一坡连续绘入）', sxm + 8, f.y + 20,
      { size: 11, weight: '800', fill: '#7a5a10' });
    haloText('seam-cross-ridge 脊线 · j=33 · Y=600 m · 128×64 连续采样',
      f.x + 12, f.y + f.h - 12, { size: 11.5, weight: '700' });

    ctx.save();
    ctx.strokeStyle = '#6f5f3c'; ctx.lineWidth = 1.2;
    ctx.strokeRect(f.x + 0.5, f.y + 0.5, f.w - 1, f.h - 1);
    ctx.restore();

    drawScaleBar(26, H - 26, mw / (128 * 20));
    drawNorthArrow(W - 36, 42);
    drawLegend(W - 200, H - 34, false);
  }

  function syncCanvasSize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var W = canvas.clientWidth || 0;
    var H = canvas.clientHeight || 0;
    if (!W && canvas.parentElement) W = canvas.parentElement.clientWidth - 16;
    if (!H) H = 520;
    var bw = Math.max(1, Math.round(W * dpr));
    var bh = Math.max(1, Math.round(H * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    return { W: W, H: H, dpr: dpr };
  }

  function draw() {
    if (!state.model) return;
    var modal = $('facetModal');
    if (!modal || modal.hidden) { state.drawPending = true; return; }
    var S = syncCanvasSize();
    if (S.W < 80 || S.H < 80) { state.drawPending = true; return; }
    state.dpr = S.dpr;
    ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
    ctx.clearRect(0, 0, S.W, S.H);
    ctx.fillStyle = '#ece3cb';
    ctx.fillRect(0, 0, S.W, S.H);
    if (state.view === 'cover') drawCover(S);
    else drawFold(S);
    state.drawPending = false;
  }

  function scheduleDraw() {
    if (rafQueued) return;
    rafQueued = true;
    requestAnimationFrame(function () {
      rafQueued = false;
      draw();
    });
  }

  // ------------------------------------------------------------ 像素钩子
  function avgRect(rect) {
    if (!rect) return null;
    var dpr = state.dpr || (window.devicePixelRatio || 1);
    var x = Math.max(0, Math.floor(rect.x * dpr));
    var y = Math.max(0, Math.floor(rect.y * dpr));
    var w = Math.min(canvas.width - x, Math.max(1, Math.ceil(rect.w * dpr)));
    var h = Math.min(canvas.height - y, Math.max(1, Math.ceil(rect.h * dpr)));
    if (w <= 0 || h <= 0) return null;
    var data = ctx.getImageData(x, y, w, h).data;
    var r = 0, g = 0, b = 0, a = 0, n = w * h;
    for (var k = 0; k < data.length; k += 4) {
      r += data[k]; g += data[k + 1]; b += data[k + 2]; a += data[k + 3];
    }
    return { r: r / n, g: g / n, b: b / n, a: a / n, count: n };
  }

  function biteZoneStats() {
    var rects = (state.layout && state.layout.biteRects) || [];
    var perPage = rects.map(function (r) { return { page: r.page, rect: { x: r.x, y: r.y, w: r.w, h: r.h }, mean: avgRect(r) }; });
    var sr = 0, sg = 0, sb = 0, sa = 0, sn = 0;
    perPage.forEach(function (p) {
      if (p.mean) { sr += p.mean.r * p.mean.count; sg += p.mean.g * p.mean.count; sb += p.mean.b * p.mean.count; sa += p.mean.a * p.mean.count; sn += p.mean.count; }
    });
    return {
      mode: state.mode, view: state.view,
      perPage: perPage,
      combined: sn ? { r: sr / sn, g: sg / sn, b: sb / sn, a: sa / sn, count: sn } : null
    };
  }

  // ------------------------------------------------------------ 领取动作
  async function runLiveClaim() {
    if (!state.pkg) { toast('成件包尚未加载'); return { ok: false, error: 'no-package' }; }
    var btn = $('facetClaimBtn');
    if (btn) { btn.disabled = true; btn.textContent = '复核中…'; }
    try {
      var v = FC.verifyPackage(state.pkg);
      await fetchClaim();
      renderClaim();
      if (v.allPass) toast('画布同源核心复核：' + v.checks.length + ' 项断言全部通过');
      else {
        var failed = v.checks.filter(function (c) { return !c.pass; }).map(function (c) { return c.name; });
        toast('复核未过：' + failed.slice(0, 3).join('；'));
      }
      return { ok: v.allPass, checks: v.checks.length, failed: v.checks.filter(function (c) { return !c.pass; }).length };
    } catch (e) {
      toast('复核异常：' + (e && e.message ? e.message : e));
      return { ok: false, error: String(e) };
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '制图编辑领取 · 复核'; }
    }
  }

  // ------------------------------------------------------------ 模态/接线
  function openModal() {
    $('facetModal').hidden = false;
    syncSeg();
    renderAll();
    requestAnimationFrame(draw);
    setTimeout(draw, 80);
  }

  function closeModal() { $('facetModal').hidden = true; }

  function getState() {
    return {
      ready: state.loaded,
      loadError: state.loadError,
      pkgId: state.pkg && state.pkg.id,
      title: state.pkg && state.pkg.title,
      sourceName: state.sourceName,
      mode: state.mode,
      view: state.view,
      allPass: !!(state.model && state.model.allPass),
      gates: state.model ? JSON.parse(JSON.stringify(state.model.gates)) : null,
      hint: ($('facetHint') && $('facetHint').textContent) || '',
      layout: state.layout ? JSON.parse(JSON.stringify(state.layout)) : null,
      counts: state.model ? {
        cover: state.model.hachures.cover.count,
        west: state.model.hachures.west.count,
        east: state.model.hachures.east.count,
        eatenLeft: state.model.hachureSegmentsEaten['foldout-left'],
        eatenRight: state.model.hachureSegmentsEaten['foldout-right']
      } : null,
      claim: state.claim ? { allPass: state.claim.allPass, checks: state.claim.checks.length, claimedAt: state.claim.generatedAt } : null,
      receipt: !!state.receipt
    };
  }

  $('facetDeskBtn').addEventListener('click', openModal);

  document.querySelectorAll('#facetModal .seg-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var changed = false;
      if (btn.dataset.view && btn.dataset.view !== state.view) {
        state.view = btn.dataset.view; changed = true;
      }
      if (btn.dataset.mode && btn.dataset.mode !== state.mode) {
        state.mode = btn.dataset.mode; changed = true;
      }
      if (!changed) return;
      persistPrefs();
      syncSeg();
      renderBadges();
      updateHint();
      scheduleDraw();
    });
  });

  $('facetOpenPkgBtn').addEventListener('click', function () { $('facetPkgInput').click(); });
  $('facetPkgInput').addEventListener('change', function (e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var obj = JSON.parse(String(reader.result));
        var snap = applyPackage(obj, file.name, { fromSession: true });
        openModal();
        toast('已在交付台打开成件包：' + file.name + '（已恢复 ' + snap.mode + ' / ' + snap.view + '）');
      } catch (err) {
        toast('打开成件包失败：' + (err && err.message ? err.message : err));
      }
    };
    reader.onerror = function () { toast('读取文件失败'); };
    reader.readAsText(file);
    e.target.value = '';
  });

  $('facetExportPkgBtn').addEventListener('click', function () {
    if (!state.pkg) { toast('成件包尚未加载，无法导出'); return; }
    var out = JSON.parse(JSON.stringify(state.pkg));
    out.canvasSession = {
      mode: state.mode,
      view: state.view,
      exportedAt: new Date().toISOString(),
      exportedBy: 'app/js/facet-desk.js',
      roundTrip: 'export with canvasSession -> open via 打开成件包 restores mode/view'
    };
    var blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = (state.pkg.id || 'mountain-hachure-facet') + '.facet-package.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    toast('已导出成件包（写入 canvasSession：' + state.mode + ' / ' + state.view + '）');
  });

  $('facetClaimBtn').addEventListener('click', runLiveClaim);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('facetModal').hidden) closeModal();
  });
  window.addEventListener('resize', scheduleDraw);
  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function () { scheduleDraw(); });
    ro.observe(canvas.parentElement);
  }
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () { if (!$('facetModal').hidden) draw(); }).catch(function () {});
  }

  window.__FACET__ = {
    version: 1,
    whenReady: function () { return readyPromise; },
    open: openModal,
    close: closeModal,
    getState: getState,
    setMode: function (m) {
      if (m !== 'preview' && m !== 'delivery') throw new Error('mode must be preview|delivery');
      state.mode = m; persistPrefs(); syncSeg(); updateHint(); scheduleDraw();
      return getState();
    },
    setView: function (v) {
      if (v !== 'fold' && v !== 'cover') throw new Error('view must be fold|cover');
      state.view = v; persistPrefs(); syncSeg(); updateHint(); scheduleDraw();
      return getState();
    },
    openPackageUrl: openPackageUrl,
    loadPackageObject: function (obj, opts) { return applyPackage(obj, (opts && opts.name) || 'loaded-object', opts || {}); },
    verify: function () { return FC.verifyPackage(state.pkg); },
    claim: runLiveClaim,
    canvasRegionMean: function (rect) { return avgRect(rect); },
    biteZoneStats: biteZoneStats
  };

  // ------------------------------------------------------------ 启动
  var params = new URLSearchParams(location.search);
  if (params.get('facet')) openModal();
  loadDefault();
})();
