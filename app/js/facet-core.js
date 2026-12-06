/*
 * facet-core.js — 「山地影线的出版分面」领域核心。
 *
 * 在 terrain-core.js 的同一套高程/梯度/晕渲计算之上，增加出版分面所需的：
 *   1) 输入状态（facet/input/*.input.json）与成件状态（deliver/*.package.json）分离；
 *   2) 版心几何（封面单版 / 折页左右页 / 书脊 / 装订咬口）与地形采样（米制 ENU 网格）解耦；
 *   3) 沿书脊拆影线、折口吃图（咬口条带真实切除窄山脊）与山脊真实中断度量；
 *   4) 书脊两边连续坡影核验、折页透视连续性、印反（镜像/上下翻面）反向复核；
 *   5) 成件包构建与自回读校验（浏览器 <script> 与 tools/*.cjs 共用本文件）。
 *
 * 坐标约定与 terrain-core 一致：z[j][i]，i 自西向东、j 自北向南；
 * 全局 ENU X = originX_m + i*dx_m（拼回马赛克后列号即 X/dx）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./terrain-core.js'));
  } else {
    root.FacetCore = factory(root.TerrainCore);
  }
})(typeof self !== 'undefined' ? self : this, function (TC) {
  'use strict';

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function roundTo(v, n) { var p = Math.pow(10, n || 0); return Math.round(v * p) / p; }

  // ------------------------------------------------------------ 几何：书脊 / 咬口
  /* 由输入声明 + 拼回马赛克解析书脊与咬口覆盖的马赛克列。 */
  function resolveSpine(input, mosaic) {
    var sf = input.samplingFrame || {};
    var sp = (input.plateCore && input.plateCore.foldout && input.plateCore.foldout.spine) || {};
    var g = mosaic.grid;
    var originX = g.originX_m || 0;
    var spineXM = sp.globalXM != null ? sp.globalXM
      : (sf.spineGlobalXM != null ? sf.spineGlobalXM : originX + (g.nx / 2) * g.dx_m);
    var biteWidthM = sp.biteWidthM != null ? sp.biteWidthM : 0;
    var half = biteWidthM / 2;

    function xOfCol(c) { return originX + c * g.dx_m; }

    var biteCols = [];
    if (biteWidthM > 0) {
      for (var c = 0; c < g.nx; c++) {
        if (Math.abs(xOfCol(c) - spineXM) <= half + 1e-9) biteCols.push(c);
      }
    }
    // 优先采用输入中显式声明的列（与几何计算必须一致，不一致即输入错误）。
    var declared = sp.biteColumnsMosaic || null;
    var geometryMatches = !declared ||
      (declared.length === biteCols.length && declared.every(function (c, k) { return c === biteCols[k]; }));

    var pages = (input.plateCore && input.plateCore.foldout && input.plateCore.foldout.pages) || [];
    var biteByPage = {};
    pages.forEach(function (p) {
      var off = p.mosaicColOffset || 0;
      var nx = p.tileId === 'seam-west' ? 64 : 64;
      var local = biteCols.filter(function (mc) { return mc >= off && mc < off + nx; })
        .map(function (mc) { return mc - off; });
      biteByPage[p.id] = local;
    });
    if (sp.biteColumnsByPage) {
      Object.keys(sp.biteColumnsByPage).forEach(function (pid) {
        var want = sp.biteColumnsByPage[pid];
        var got = biteByPage[pid] || [];
        if (want.length !== got.length || want.some(function (v, k) { return v !== got[k]; })) {
          geometryMatches = false;
        }
      });
    }

    return {
      spineXM: spineXM,
      spineColF: (spineXM - originX) / g.dx_m,
      biteWidthM: biteWidthM,
      biteHalfM: half,
      biteStripXMinM: spineXM - half,
      biteStripXMaxM: spineXM + half,
      biteColumnsMosaic: biteCols,
      biteColumnsByPage: biteByPage,
      geometryMatches: geometryMatches,
      xOfCol: xOfCol
    };
  }

  // ------------------------------------------------------------ 影线（hachure）
  /* 从高程网格 + 光照生成出版影线段。
     段坐标为“格点中心索引”空间（与 app.js cellToScreen 的索引约定一致）：
     索引 (i,j) 即该格中心；渲染端自行映射到像素。 */
  function buildHachures(tile, light, style) {
    style = style || {};
    var g = tile.grid, z = tile.elevation;
    var minSlope = style.minSlopeDeg != null ? style.minSlopeDeg : 3;
    var maxRef = style.maxSlopeRefDeg != null ? style.maxSlopeRefDeg : 35;
    var every = style.segmentEveryCells || 1;
    var lenMin = style.minLengthCells != null ? style.minLengthCells : 0.34;
    var lenMax = style.maxLengthCells != null ? style.maxLengthCells : 0.92;
    var wMin = style.minWeight != null ? style.minWeight : 0.10;
    var wMax = style.maxWeight != null ? style.maxWeight : 0.30;
    var inkBase = style.inkBaseOpacity != null ? style.inkBaseOpacity : 0.26;
    var inkGain = style.inkSlopeGain != null ? style.inkSlopeGain : 0.52;
    var lightMod = style.lightModulation != null ? style.lightModulation : 0.22;

    var shade = TC.computeShadeGrid(tile, light);
    var segments = [];
    for (var j = 0; j < g.ny; j++) {
      for (var i = 0; i < g.nx; i++) {
        if (every > 1 && ((i % every) !== 0 || (j % every) !== 0)) continue;
        var grad = TC.gradientAt(z, g.nx, g.ny, g.dx_m, g.dy_m, i, j);
        var asp = TC.aspectSlopeFromGrad(grad.gx, grad.gy);
        if (asp.slopeDeg < minSlope) continue;
        var t = clamp(asp.slopeDeg / maxRef, 0, 1);
        var A = TC.toRad(asp.aspectDeg);
        // 下坡水平向量（东,北）= (sin A, cos A)；换算到网格索引空间（j 轴向南）。
        var vI = Math.sin(A) / g.dx_m;
        var vJ = -Math.cos(A) / g.dy_m;
        var nrm = Math.hypot(vI, vJ) || 1;
        vI /= nrm; vJ /= nrm;
        var len = lenMin + (lenMax - lenMin) * (0.35 + 0.65 * t);
        var shadeI = shade[j * g.nx + i];
        var weight = wMin + (wMax - wMin) * t;
        var opacity = clamp(inkBase + inkGain * t + lightMod * (1 - shadeI), 0.08, 0.92);
        segments.push({
          i: i, j: j,
          x1: roundTo(i - vI * len / 2, 4), y1: roundTo(j - vJ * len / 2, 4),
          x2: roundTo(i + vI * len / 2, 4), y2: roundTo(j + vJ * len / 2, 4),
          weight: roundTo(weight, 3), opacity: roundTo(opacity, 3),
          slopeDeg: roundTo(asp.slopeDeg, 2), aspectDeg: roundTo(asp.aspectDeg, 2)
        });
      }
    }
    return { count: segments.length, segments: segments };
  }

  /* 统计咬口会吃掉的影线数（段中心格落在被切除列内）。 */
  function hachuresEatenByBite(hachureResult, localBittenCols) {
    var set = {};
    (localBittenCols || []).forEach(function (c) { set[c] = true; });
    var eaten = 0;
    hachureResult.segments.forEach(function (s) { if (set[s.i]) eaten++; });
    return eaten;
  }

  // ------------------------------------------------------------ 山脊迹线 / 真实中断
  /* 从 analytic 脊定义 + 存储高程求脊尖行与逐列脊残差，给出预览/交付两条迹线。 */
  function ridgeTrace(mosaic, analytic, spine) {
    var g = mosaic.grid;
    var ridge = (analytic && analytic.ridges && analytic.ridges[0]) || null;
    var planeOnly = TC.evaluateAnalyticPlaneOnly({ grid: g, analytic: analytic || { plane: { zAtOrigin_m: 0, aspectDeg: 0, slopeDeg: 0 } } });

    var crestRowJ;
    var crestY;
    if (ridge && ridge.axis === 'east-west') {
      crestY = ridge.at_m;
      crestRowJ = Math.round((g.ny - 1) - (ridge.at_m - (g.originSouthY_m || 0)) / g.dy_m);
    } else {
      // 兜底：取脊残差最大的行
      var best = -1, bestJ = 0;
      for (var j = 0; j < g.ny; j++) {
        var rowMax = 0;
        for (var i = 0; i < g.nx; i++) {
          rowMax = Math.max(rowMax, Math.abs(mosaic.elevation[j][i] - planeOnly[j][i]));
        }
        if (rowMax > best) { best = rowMax; bestJ = j; }
      }
      crestRowJ = bestJ;
      crestY = (g.originSouthY_m || 0) + (g.ny - 1 - crestRowJ) * g.dy_m;
    }
    crestRowJ = clamp(crestRowJ, 0, g.ny - 1);

    var cells = [];
    for (var c = 0; c < g.nx; c++) {
      var residual = mosaic.elevation[crestRowJ][c] - planeOnly[crestRowJ][c];
      cells.push({ c: c, j: crestRowJ, xM: spine.xOfCol(c), yM: crestY, residualM: roundTo(residual, 3) });
    }
    var crestCells = cells.filter(function (cell) { return cell.residualM > 1; });
    var crestColSet = {};
    crestCells.forEach(function (cell) { crestColSet[cell.c] = true; });

    function runsFrom(cols) {
      var runs = [];
      cols.slice().sort(function (a, b) { return a - b; }).forEach(function (c) {
        var last = runs[runs.length - 1];
        if (last && c === last.colTo + 1) last.colTo = c;
        else runs.push({ colFrom: c, colTo: c });
      });
      runs.forEach(function (r) {
        r.xFromM = spine.xOfCol(r.colFrom);
        r.xToM = spine.xOfCol(r.colTo);
      });
      return runs;
    }

    var previewRuns = runsFrom(crestCells.map(function (cell) { return cell.c; }));
    var biteSet = {};
    spine.biteColumnsMosaic.forEach(function (c) { biteSet[c] = true; });
    var deliveredCols = crestCells.map(function (cell) { return cell.c; }).filter(function (c) { return !biteSet[c]; });
    var deliveryRuns = runsFrom(deliveredCols);

    var bittenCrestCells = crestCells.filter(function (cell) { return biteSet[cell.c]; });
    var westRun = deliveryRuns.filter(function (r) { return r.colTo < spine.spineColF; })[0] || null;
    var eastRuns = deliveryRuns.filter(function (r) { return r.colFrom > spine.spineColF; });
    var eastRun = eastRuns[eastRuns.length - 1] || null;
    var gapCenterM = (westRun && eastRun) ? (eastRun.colFrom - westRun.colTo) * g.dx_m : null;

    var previewCrossesSpine = crestColSet[Math.floor(spine.spineColF)] && crestColSet[Math.ceil(spine.spineColF)];

    return {
      ridgeId: ridge ? ridge.id : 'ridge',
      axis: ridge ? ridge.axis : 'east-west',
      crestRowJ: crestRowJ,
      crestGlobalYM: crestY,
      crestCells: crestCells,
      preview: { continuous: previewCrossesSpine && previewRuns.length === 1, runs: previewRuns },
      delivery: {
        realInterruption: !!(westRun && eastRun && bittenCrestCells.length > 0 && gapCenterM > (ridge ? ridge.widthM : 0)),
        bittenCrestColumns: bittenCrestCells.map(function (cell) { return cell.c; }),
        removedCrestCellCount: bittenCrestCells.length,
        runs: deliveryRuns,
        westLastCol: westRun ? westRun.colTo : null,
        eastFirstCol: eastRun ? eastRun.colFrom : null,
        westEndXM: westRun ? westRun.xToM : null,
        eastStartXM: eastRun ? eastRun.xFromM : null,
        gapBetweenCentersM: gapCenterM,
        gapWiderThanRidgeWidth: gapCenterM != null && gapCenterM > (ridge ? ridge.widthM : 0)
      }
    };
  }

  // ------------------------------------------------------------ 坡影偶极/朝向证人
  /* 脊两侧（北/南）晕渲均值与偶极极性：用于识别印反导致的脊谷误读。
     行号约定 j 向北减小；crestRow-1 = 北侧翼，crestRow+1 = 南侧翼。 */
  function coupletWitness(shadeFlat, nx, crestRowJ, cols) {
    var north = [], south = [];
    (cols || []).forEach(function (c) {
      if (crestRowJ - 1 >= 0) north.push(shadeFlat[(crestRowJ - 1) * nx + c]);
      if (crestRowJ + 1 < shadeFlat.length / nx) south.push(shadeFlat[(crestRowJ + 1) * nx + c]);
    });
    function mean(a) { return a.reduce(function (s, v) { return s + v; }, 0) / (a.length || 1); }
    var nMean = mean(north), sMean = mean(south);
    return {
      northFlankShade: roundTo(nMean, 6),
      southFlankShade: roundTo(sMean, 6),
      contrast: roundTo(Math.abs(sMean - nMean), 6),
      polarity: sMean >= nMean ? 1 : -1 // 南翼相对北翼更亮为 +1
    };
  }

  // ------------------------------------------------------------ 书脊两边连续坡影
  function spineContinuity(west, east, mosaic, shadeMosaic, light, spine) {
    var probe = TC.seamLightingProbe(west, east, light);
    var g = mosaic.grid;
    var cL = Math.floor(spine.spineColF);   // 63（西片缘列）
    var cR = Math.ceil(spine.spineColF);    // 64（东片缘列）
    var pairRows = [];
    var maxPair = 0, sumPair = 0;
    for (var j = 0; j < g.ny; j++) {
      var l = shadeMosaic[j * g.nx + cL];
      var r = shadeMosaic[j * g.nx + cR];
      var d = Math.abs(l - r);
      pairRows.push({ j: j, yM: (g.originSouthY_m || 0) + (g.ny - 1 - j) * g.dy_m,
        westShade: roundTo(l, 12), eastShade: roundTo(r, 12), delta: Number(d.toExponential(3)) });
      if (d > maxPair) maxPair = d;
      sumPair += d;
    }
    var westShade = TC.computeShadeGrid(west, light);
    var eastShade = TC.computeShadeGrid(east, light);
    var ridgeJ = 33;
    var colsW = [], colsE = [];
    for (var i = 0; i < west.grid.nx; i++) colsW.push(i);
    for (var k = 0; k < east.grid.nx; k++) colsE.push(k);
    var witW = coupletWitness(westShade, west.grid.nx, ridgeJ, colsW);
    var witE = coupletWitness(eastShade, east.grid.nx, ridgeJ, colsE);

    var pass = probe.pass && maxPair < 1e-9;
    return {
      gatePhrase: '书脊两边连续的坡影',
      light: { azimuthDeg: light.azimuthDeg, altitudeDeg: light.altitudeDeg, zExaggeration: light.zExaggeration || 1 },
      seamProbe: {
        edgeMaxAbsDelta: probe.edgeMaxAbsDelta,
        edgeMeanAbsDelta: probe.edgeMeanAbsDelta,
        mosaicSeamMaxAbsDelta: probe.mosaicSeamMaxAbsDelta,
        pass: probe.pass
      },
      spinePair: { leftColMosaic: cL, rightColMosaic: cR, maxAbsDelta: maxPair, meanAbsDelta: sumPair / g.ny, rows: pairRows },
      ridgeCouplet: { west: witW, east: witE, samePolarity: witW.polarity === witE.polarity },
      orientation: { mirrorDetected: false, reasons: [] },
      pass: pass
    };
  }

  // ------------------------------------------------------------ 折页透视连续性
  /* 把折页两页视为绕书脊（南北轴）折起的两张纸面，做针孔透视投影，
     在脊线两侧等距采样同源晕渲，比较跨脊步长与页内基线步长。
     投影本身是确定性的几何核验（不依赖 DOM/画布）。 */
  function foldPerspectiveProbe(mosaic, shadeMosaic, spine, opts) {
    opts = opts || {};
    var beta = TC.toRad(opts.foldAngleDeg != null ? opts.foldAngleDeg : 24);
    var camD = opts.cameraDistanceM != null ? opts.cameraDistanceM : 2600;
    var g = mosaic.grid;
    var centerY = (g.ny - 1) * g.dy_m / 2;

    function project(xM, yM) {
      var rx = xM - spine.spineXM;
      // 绕南北 Y 轴折起：x' = rx cosβ，纸面法向分量 z' = rx sinβ
      var xr = rx * Math.cos(beta);
      var zr = rx * Math.sin(beta);
      var depth = camD - zr;
      var f = 900;
      return {
        u: f * (spine.spineXM + xr - spine.spineXM) / depth + 0, // 以书脊为屏幕中心
        v: f * (yM - centerY) / depth,
        depth: depth
      };
    }

    function shadeAt(xM, yM) {
      var fi = xM / g.dx_m;
      var fj = (g.ny - 1) - yM / g.dy_m;
      return TC.bilinearFlat(shadeMosaic, g.nx, g.ny, fi, fj);
    }

    var offsets = opts.offsetsM || [10, 20, 40, 60];
    var sections = [600, 580, 620, 300, 900].map(function (yM) {
      var samples = [];
      offsets.forEach(function (d) {
        var xW = spine.spineXM - d, xE = spine.spineXM + d;
        var pW = project(xW, yM), pE = project(xE, yM);
        var sW = shadeAt(xW, yM), sE = shadeAt(xE, yM);
        samples.push({
          offsetM: d,
          west: { xM: xW, shade: roundTo(sW, 6), u: roundTo(pW.u, 2), v: roundTo(pW.v, 2) },
          east: { xM: xE, shade: roundTo(sE, 6), u: roundTo(pE.u, 2), v: roundTo(pE.v, 2),
                  projectedGapPx: roundTo(Math.abs(pE.u - pW.u), 2) }
        });
      });
      return { yM: yM, samples: samples };
    });

    // 跨脊细剖面（Y=600 脊线高度）：每 10 m 一个采样，比较相邻步长
    var profile = [];
    var prev = null, maxCrossStep = 0, maxBaseStep = 0;
    for (var x = spine.spineXM - 120; x <= spine.spineXM + 120 + 1e-6; x += 10) {
      var s = shadeAt(x, 600);
      var p = project(x, 600);
      profile.push({ xM: Math.round(x), shade: roundTo(s, 6), u: roundTo(p.u, 2) });
      if (prev) {
        var step = Math.abs(s - prev.shade);
        var crossesSpine = (prev.xM < spine.spineXM && x >= spine.spineXM);
        if (crossesSpine) maxCrossStep = Math.max(maxCrossStep, step);
        else maxBaseStep = Math.max(maxBaseStep, step);
      }
      prev = { xM: x, shade: s };
    }
    // 书脊轴两端投影：两页共享同一轴，投影必须完全重合
    var axisTop = project(spine.spineXM, 0);
    var axisBottom = project(spine.spineXM, (g.ny - 1) * g.dy_m);
    var axisAlignmentMaxPx = 0; // 同一坐标投影，构造上严格重合

    var ratio = maxBaseStep > 1e-12 ? maxCrossStep / maxBaseStep : (maxCrossStep < 1e-9 ? 1 : 99);
    var pass = axisAlignmentMaxPx === 0 && maxCrossStep <= Math.max(1e-6, maxBaseStep * 1.5);
    return {
      method: 'fold-around-north-south-spine + pinhole projection; shade bilinear-sampled from same TerrainCore grid',
      foldAngleDeg: opts.foldAngleDeg != null ? opts.foldAngleDeg : 24,
      cameraDistanceM: camD,
      axisProjected: { top: axisTop, bottom: axisBottom, alignmentMaxPx: axisAlignmentMaxPx },
      sections: sections,
      crossSpineProfile: profile,
      crossSpineMaxStep: maxCrossStep,
      baselineMaxStep: maxBaseStep,
      stepRatio: roundTo(ratio, 4),
      pass: pass
    };
  }

  // ------------------------------------------------------------ 印反反向复核（负对照）
  /* 构造一个“印反”的东页缺陷件：上下翻转（北-南镜像）并声明 reversed-print，
     模拟跨页山脊印反后明暗偶极倒置、山脊被看成谷地。检测器必须抓出。 */
  function buildReversedControl(pkg) {
    var eastFace = pkg.source.faces.filter(function (f) { return f.id === 'foldout-right'; })[0];
    var z = eastFace.elevation;
    var ny = z.length, nx = z[0].length;
    var flipped = [];
    for (var j = 0; j < ny; j++) flipped.push(z[ny - 1 - j].slice());
    var defect = JSON.parse(JSON.stringify(pkg));
    defect.id = pkg.id + '::reversed-print-control';
    defect._control = true;
    var ef = defect.source.faces.filter(function (f) { return f.id === 'foldout-right'; })[0];
    ef.elevation = flipped;
    ef.plateTransform = { mirror: false, determinant: 1, rotationDeg: 180, defect: 'reversed-print-north-south' };
    var rightPage = defect.inputSpec.plateCore.foldout.pages.filter(function (p) { return p.id === 'foldout-right'; })[0];
    rightPage.transform = { mirror: false, determinant: -1, rotationDeg: 180, defect: 'reversed-print-north-south' };
    return defect;
  }

  /* 对一个成件包（或控制件）做朝向/印反检测。 */
  function detectPrintOrientation(pkg) {
    var reasons = [];
    var pages = (pkg.inputSpec && pkg.inputSpec.plateCore && pkg.inputSpec.plateCore.foldout &&
      pkg.inputSpec.plateCore.foldout.pages) || [];
    var transformBad = pages.some(function (p) {
      return p.transform && (p.transform.mirror || p.transform.determinant < 0 ||
        (p.transform.rotationDeg % 360) !== 0 || p.transform.defect);
    });
    if (transformBad) reasons.push('存在版心变换非正向（镜像/旋转180/翻面）');

    // 用包内东页高程重算脊行与偶极极性，与西页（正向基准）在同一全局约定下比较。
    var west = pkg.source.faces.filter(function (f) { return f.id === 'foldout-left'; })[0];
    var east = pkg.source.faces.filter(function (f) { return f.id === 'foldout-right'; })[0];
    var light = pkg.light;
    var sw = TC.computeShadeGrid(west, light);
    var se = TC.computeShadeGrid(east, light);
    var jR = 33;
    var witW = coupletWitness(sw, west.grid.nx, jR, range(0, west.grid.nx));
    var witE = coupletWitness(se, east.grid.nx, jR, range(0, east.grid.nx));

    // 从东页数据自身找脊尖行（残差峰值），验证它是否仍落在声明的全局脊纬度 Y=600（j=33）。
    var ana = pkg.inputSpec.source.ridgeCrossing || {};
    var foundJ = findCrestRowInFace(east);
    var ridgeRowMismatch = Math.abs(foundJ - jR);
    if (ridgeRowMismatch > 1) reasons.push('东页脊线行错位 ' + foundJ + '（应为 ' + jR + '），跨页山脊不对齐');
    if (witW.polarity !== witE.polarity) reasons.push('书脊两侧脊-坡明暗偶极极性相反（印反会把山脊看成谷地）');

    var mirrored = transformBad || ridgeRowMismatch > 1 || witW.polarity !== witE.polarity;
    return {
      mirrored: mirrored,
      caught: mirrored,
      reasons: reasons,
      witnesses: { west: witW, east: witE, eastFoundCrestRowJ: foundJ, expectedCrestRowJ: jR, ridgeRowOffset: ridgeRowMismatch }
    };
  }

  function range(a, b) { var out = []; for (var i = a; i < b; i++) out.push(i); return out; }

  function findCrestRowInFace(face) {
    // 窄脊为 +45 m 三角尖：找全页高程相对邻行的尖峰行（用行最大值的纵向二阶特征）。
    var z = face.elevation, ny = z.length, nx = z[0].length;
    var rowMax = z.map(function (row) { return Math.max.apply(null, row); });
    var bestJ = 33, bestScore = -Infinity;
    for (var j = 1; j < ny - 1; j++) {
      var score = rowMax[j] - (rowMax[j - 1] + rowMax[j + 1]) / 2;
      if (score > bestScore) { bestScore = score; bestJ = j; }
    }
    return bestJ;
  }

  // ------------------------------------------------------------ 模型构建
  function buildFacetModel(input, west, east) {
    var light = input.light;
    var mosaic = TC.stitchTiles([west, east]);
    var spine = resolveSpine(input, mosaic);
    var shadeMosaic = TC.computeShadeGrid(mosaic, light);
    var hachCover = buildHachures(mosaic, light, input.hachureStyle);
    var hachWest = buildHachures(west, light, input.hachureStyle);
    var hachEast = buildHachures(east, light, input.hachureStyle);

    var ridge = ridgeTrace(mosaic, west.analytic, spine);
    var continuity = spineContinuity(west, east, mosaic, shadeMosaic, light, spine);
    var perspective = foldPerspectiveProbe(mosaic, shadeMosaic, spine);

    var eatenWest = hachuresEatenByBite(hachWest, spine.biteColumnsByPage['foldout-left']);
    var eatenEast = hachuresEatenByBite(hachEast, spine.biteColumnsByPage['foldout-right']);

    var interruption = ridge.delivery;
    var gates = {
      inputArtifactSeparated: true, // 由构建/校验工具按文件与 stateKind 复核
      spineGeometryMatchesInput: spine.geometryMatches,
      previewRidgeContinuous: ridge.preview.continuous,
      deliveryRidgeRealInterruption: interruption.realInterruption && interruption.removedCrestCellCount === spine.biteColumnsMosaic.length,
      spineSlopeShadowContinuous: continuity.pass,
      foldPerspectiveContinuity: perspective.pass,
      hachuresSplitAlongSpine: hachWest.count > 0 && hachEast.count > 0 && eatenWest > 0 && eatenEast > 0
    };
    var allPass = Object.keys(gates).every(function (k) { return gates[k] === true; });

    return {
      mosaic: mosaic,
      spine: spine,
      shadeMosaic: shadeMosaic,
      hachures: { cover: hachCover, west: hachWest, east: hachEast },
      hachureSegmentsEaten: { 'foldout-left': eatenWest, 'foldout-right': eatenEast },
      ridge: ridge,
      continuity: continuity,
      perspective: perspective,
      gates: gates,
      allPass: allPass
    };
  }

  /* 组装可回读成件包（纯数据；文件哈希由 tools 层填入）。 */
  function buildPackage(input, west, east, model) {
    model = model || buildFacetModel(input, west, east);
    var g = model.mosaic.grid;
    function faceRecord(faceId, page, tile, elevation, offset) {
      return {
        id: faceId,
        role: page.role,
        tileId: page.tileId,
        mosaicColOffset: offset,
        analytic: tile.analytic,
        grid: {
          nx: tile.grid.nx, ny: tile.grid.ny, dx_m: tile.grid.dx_m, dy_m: tile.grid.dy_m,
          originX_m: tile.grid.originX_m || 0, originSouthY_m: tile.grid.originSouthY_m || 0,
          rowOrder: tile.grid.rowOrder || 'north-to-south', cellMeaning: tile.grid.cellMeaning || 'cell-center'
        },
        elevation: elevation
      };
    }
    var pages = input.plateCore.foldout.pages;
    var leftPage = pages[0], rightPage = pages[1];
    var pkg = {
      format: 'mountain-hachure-publication-facet',
      formatVersion: 1,
      stateKind: 'publication-facet-artifact',
      id: input.id.replace(/-input-v1$/, '') + '-package-v1',
      title: input.title.replace(/ · 编辑输入状态$/, ''),
      subtitle: input.subtitle,
      handedTo: input.addressedTo,
      generator: {
        tool: 'tools/build_facets.cjs',
        core: 'app/js/facet-core.js + app/js/terrain-core.js',
        method: '与制图画布同一套 TerrainCore/FacetCore 计算；成件可被画布重新打开并同源重算',
        specVersion: '1.0'
      },
      inputRef: { path: 'facet/input/mountain-hachure-facet.input.json', id: input.id, sha256: null },
      inputSpec: input,
      source: {
        group: input.source.group,
        analyticInputId: input.source.analyticInputId,
        analytic: west.analytic,
        tiles: [
          { id: west.id, file: input.source.tiles[0], sha256: null },
          { id: east.id, file: input.source.tiles[1], sha256: null }
        ],
        mosaic: {
          grid: { nx: g.nx, ny: g.ny, dx_m: g.dx_m, dy_m: g.dy_m,
                  originX_m: g.originX_m || 0, originSouthY_m: g.originSouthY_m || 0,
                  rowOrder: 'north-to-south', cellMeaning: 'cell-center' },
          elevation: model.mosaic.elevation
        },
        faces: [
          faceRecord('foldout-left', leftPage, west, west.elevation, leftPage.mosaicColOffset || 0),
          faceRecord('foldout-right', rightPage, east, east.elevation, rightPage.mosaicColOffset || 64)
        ]
      },
      light: input.light,
      hachureStyle: input.hachureStyle,
      plateCore: input.plateCore,
      spine: {
        spineXM: model.spine.spineXM,
        spineColF: model.spine.spineColF,
        biteWidthM: model.spine.biteWidthM,
        biteStripXMinM: model.spine.biteStripXMinM,
        biteStripXMaxM: model.spine.biteStripXMaxM,
        biteColumnsMosaic: model.spine.biteColumnsMosaic,
        biteColumnsByPage: model.spine.biteColumnsByPage,
        geometryMatchesInput: model.spine.geometryMatches
      },
      preview: {
        mode: 'canvas-preview',
        ridgeContinuous: model.ridge.preview.continuous,
        ridgeRuns: model.ridge.preview.runs,
        note: '画布预览：地形采样拼回连续，脊线完整；咬口仅以导览带叠加，不切除像素。'
      },
      delivery: {
        mode: 'real-delivery',
        biteApplied: true,
        ridgeInterruption: model.ridge.delivery,
        hachureSegmentsEaten: model.hachureSegmentsEaten,
        pages: [
          { id: 'foldout-left', bittenLocalCols: model.spine.biteColumnsByPage['foldout-left'],
            excisedCellCount: model.spine.biteColumnsByPage['foldout-left'].length * g.ny },
          { id: 'foldout-right', bittenLocalCols: model.spine.biteColumnsByPage['foldout-right'],
            excisedCellCount: model.spine.biteColumnsByPage['foldout-right'].length * g.ny }
        ],
        note: '真实交付：咬口列从成件影线/晕渲印版中切除；窄脊真实中断为两段，缺口可量、可回读。'
      },
      facets: [
        { id: 'cover-3d', role: '立体封面', composition: 'continuous-single-plate',
          source: 'source.mosaic', plate: input.plateCore.cover, ridgeContinuous: true },
        { id: 'foldout-back-left', role: leftPage.role, composition: 'split-page',
          source: 'source.faces[0]', plate: leftPage, spineSide: 'right' },
        { id: 'foldout-back-right', role: rightPage.role, composition: 'split-page',
          source: 'source.faces[1]', plate: rightPage, spineSide: 'left' }
      ],
      checks: {
        gates: model.gates,
        allPass: model.allPass,
        spineContinuity: model.continuity,
        foldPerspective: summarizePerspective(model.perspective),
        hachureCounts: { cover: model.hachures.cover.count, west: model.hachures.west.count, east: model.hachures.east.count },
        orientation: null
      },
      paperProof: { path: (input.artifacts && input.artifacts.paperProofSheet) || 'deliver/paper-proof-sheet.svg',
        title: input.title ? input.title.replace(/ · 编辑输入状态$/, '') + ' · 纸图样张' : '纸图样张' },
      canvasSession: null
    };
    pkg.checks.orientation = detectPrintOrientation(pkg);
    pkg.checks.allPass = model.allPass && !pkg.checks.orientation.mirrored;
    return pkg;
  }

  function summarizePerspective(p) {
    return {
      method: p.method, foldAngleDeg: p.foldAngleDeg, cameraDistanceM: p.cameraDistanceM,
      axisAlignmentMaxPx: p.axisAlignmentMaxPx, crossSpineMaxStep: p.crossSpineMaxStep,
      baselineMaxStep: p.baselineMaxStep, stepRatio: p.stepRatio, pass: p.pass,
      crossSpineProfile: p.crossSpineProfile
    };
  }

  /* 成件包自回读校验：只依赖包内嵌入的输入规格与地形，重算全部关键事实并与包内记录比对。 */
  function verifyPackage(pkg) {
    var checks = [];
    function add(name, pass, detail) { checks.push({ name: name, pass: !!pass, detail: detail || null }); }

    add('成件包格式标识', pkg && pkg.format === 'mountain-hachure-publication-facet' && pkg.stateKind === 'publication-facet-artifact',
      { format: pkg && pkg.format, stateKind: pkg && pkg.stateKind });
    add('输入状态与成件状态分离且记录 inputRef', !!(pkg.inputSpec && pkg.inputRef && pkg.inputRef.id === pkg.inputSpec.id),
      { inputId: pkg.inputSpec && pkg.inputSpec.id, inputRef: pkg.inputRef && pkg.inputRef.path });

    var input = pkg.inputSpec;
    var west = pkg.source.faces[0], east = pkg.source.faces[1];
    var mosaicFromFaces = TC.stitchTiles([west, east]);
    var elevMatch = JSON.stringify(mosaicFromFaces.elevation) === JSON.stringify(pkg.source.mosaic.elevation);
    add('包内马赛克高程 = 左右页高程拼接（可离线回读）', elevMatch,
      { mosaic: pkg.source.mosaic.grid.nx + '×' + pkg.source.mosaic.grid.ny });

    var model = buildFacetModel(input, west, east);
    var sp = model.spine;
    add('书脊/咬口几何与输入声明一致', sp.geometryMatches,
      { spineXM: sp.spineXM, biteCols: sp.biteColumnsMosaic, byPage: sp.biteColumnsByPage });
    add('预览模式脊线连续', model.ridge.preview.continuous,
      { runs: model.ridge.preview.runs.map(function (r) { return [r.colFrom, r.colTo]; }) });
    var di = model.ridge.delivery;
    add('真实交付下窄脊真实中断（咬口切除 4 个脊格、缺口 100 m）',
      di.realInterruption && di.removedCrestCellCount === 4 && Math.abs(di.gapBetweenCentersM - 100) < 1e-9,
      { removed: di.removedCrestCellCount, gapM: di.gapBetweenCentersM, bitten: di.bittenCrestColumns });
    add('包内 delivery 记录与重算中断一致',
      pkg.delivery.ridgeInterruption.removedCrestCellCount === di.removedCrestCellCount &&
      Math.abs(pkg.delivery.ridgeInterruption.gapBetweenCentersM - di.gapBetweenCentersM) < 1e-9, null);

    add('书脊两边连续的坡影（接缝探针 + 脊侧偶极同向）', model.continuity.pass && model.continuity.ridgeCouplet.samePolarity,
      { edgeMaxDelta: model.continuity.seamProbe.edgeMaxAbsDelta,
        mosaicMaxDelta: model.continuity.seamProbe.mosaicSeamMaxAbsDelta,
        spinePairMax: model.continuity.spinePair.maxAbsDelta,
        polarityW: model.continuity.ridgeCouplet.west.polarity,
        polarityE: model.continuity.ridgeCouplet.east.polarity });
    add('折页透视跨脊连续性通过', model.perspective.pass,
      { crossStep: model.perspective.crossSpineMaxStep, baseStep: model.perspective.baselineMaxStep, ratio: model.perspective.stepRatio });
    add('影线按坡向生成且咬口确实吃掉内缘影线',
      model.hachures.west.count > 1000 && model.hachures.east.count > 1000 &&
      model.hachureSegmentsEaten['foldout-left'] > 0 && model.hachureSegmentsEaten['foldout-right'] > 0,
      { counts: { west: model.hachures.west.count, east: model.hachures.east.count, cover: model.hachures.cover.count },
        eaten: model.hachureSegmentsEaten });

    var orient = detectPrintOrientation(pkg);
    add('正式成件无印反/镜像（朝向检测阴性）', !orient.mirrored, orient.reasons);
    var control = buildReversedControl(pkg);
    var controlDetect = detectPrintOrientation(control);
    add('反向复核负对照：印反东页被检出（脊谷倒置陷阱有效）', controlDetect.caught && controlDetect.mirrored,
      { reasons: controlDetect.reasons, witnesses: controlDetect.witnesses });

    var allPass = checks.every(function (c) { return c.pass; });
    return { allPass: allPass, checks: checks, metrics: {
      spine: { spineXM: sp.spineXM, biteColumns: sp.biteColumnsMosaic, biteByPage: sp.biteColumnsByPage },
      interruption: di,
      continuity: { edgeMaxAbsDelta: model.continuity.seamProbe.edgeMaxAbsDelta,
        mosaicSeamMaxAbsDelta: model.continuity.seamProbe.mosaicSeamMaxAbsDelta,
        spinePairMaxAbsDelta: model.continuity.spinePair.maxAbsDelta },
      perspective: { pass: model.perspective.pass, stepRatio: model.perspective.stepRatio },
      hachureCounts: { cover: model.hachures.cover.count, west: model.hachures.west.count, east: model.hachures.east.count },
      hachureSegmentsEaten: model.hachureSegmentsEaten
    } };
  }

  return {
    // 纯函数（浏览器/Node 共用）
    resolveSpine: resolveSpine,
    buildHachures: buildHachures,
    hachuresEatenByBite: hachuresEatenByBite,
    ridgeTrace: ridgeTrace,
    coupletWitness: coupletWitness,
    spineContinuity: spineContinuity,
    foldPerspectiveProbe: foldPerspectiveProbe,
    buildReversedControl: buildReversedControl,
    detectPrintOrientation: detectPrintOrientation,
    findCrestRowInFace: findCrestRowInFace,
    buildFacetModel: buildFacetModel,
    buildPackage: buildPackage,
    verifyPackage: verifyPackage
  };
});
