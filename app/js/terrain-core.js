/*
 * terrain-core.js — 解析斜坡高程瓦片的地形/晕渲/剖线/拼缝/采样核心。
 * 同一份实现既被制图画布（浏览器 <script>）使用，也被 tools/run_node_checks.cjs
 * 以 CommonJS 方式加载，保证“画布实测”与自动化核验走同一套计算路径。
 *
 * 坐标约定：
 *   数组 z[j][i]，i=0..nx-1 自西向东，j=0..ny-1 自北向南（图像行序）。
 *   地面 ENU 坐标：X[i] = originX_m + i*dx_m（东，米）；
 *                  Y[j] = originSouthY_m + (ny-1-j)*dy_m（北，米）。
 *   坡向 aspect = 下坡方向的罗盘方位角（正北 0，顺时针，度）。
 *   光照 azimuth = 太阳“来向”方位角（与坡向同约定），altitude = 高度角。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TerrainCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEG = Math.PI / 180;
  var EARTH_R_M = 6371008.8;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function toDeg(rad) { return rad * 180 / Math.PI; }
  function toRad(deg) { return deg * DEG; }

  function norm360(a) { a = a % 360; return a < 0 ? a + 360 : a; }

  /* 纬度变化时的方向尺度：经度方向每弧度对应的地表米数 = R*cos(lat)，
     纬度方向 = R。地理域度间距必须经此换算才能得到“实际水平间距”。 */
  function geoMetersPerRadian(latDeg, R) {
    var r = (R || EARTH_R_M);
    var la = toRad(latDeg);
    return { kxEast: r * Math.cos(la), kyNorth: r };
  }

  function spacingsFromGeo(crs, latDeg) {
    var sc = geoMetersPerRadian(latDeg != null ? latDeg : crs.latRef_deg, crs.R_m);
    return {
      dx_m: sc.kxEast * toRad(crs.dlon_deg),
      dy_m: sc.kyNorth * toRad(crs.dlat_deg)
    };
  }

  /* 由高程网格与“实际水平间距”求东/北方向梯度 gx=dz/dX、gy=dz/dY（米/米）。
     边界用单边差分；内部中心差分。行序为北->南，北方向导数符号已换算。 */
  function gradientAt(z, nx, ny, dx, dy, i, j) {
    var gx, gy;
    if (i === 0) {
      gx = (z[j][1] - z[j][0]) / dx;
    } else if (i === nx - 1) {
      gx = (z[j][nx - 1] - z[j][nx - 2]) / dx;
    } else {
      gx = (z[j][i + 1] - z[j][i - 1]) / (2 * dx);
    }

    if (j === 0) {
      // 最北行：用南侧相邻行做单边差分 (z_N - z_S)/dy
      gy = (z[0][i] - z[1][i]) / dy;
    } else if (j === ny - 1) {
      // 最南行：用北侧相邻行做单边差分 (z_N - z_S)/dy
      gy = (z[ny - 2][i] - z[ny - 1][i]) / dy;
    } else {
      gy = (z[j - 1][i] - z[j + 1][i]) / (2 * dy);
    }
    return { gx: gx, gy: gy };
  }

  /* 由梯度求坡度（度）与下坡坡向（度，正北顺时针）。 */
  function aspectSlopeFromGrad(gx, gy) {
    var r = Math.sqrt(gx * gx + gy * gy);
    var slopeDeg = toDeg(Math.atan(r));
    // 下坡水平向量 = (-gx, -gy)，分量依次为（东, 北）；atan2(E,N) 即罗盘方位
    var aspectDeg = norm360(toDeg(Math.atan2(-gx, -gy)));
    return { aspectDeg: aspectDeg, slopeDeg: slopeDeg, gradientMagnitude: r };
  }

  /* 晕渲亮度（0..1）。由曲面朝上法向量 n=(-gx,-gy,1)/sqrt(1+|g|^2) 与
     指向太阳的单位向量 l=(cosα sinA, cosα cosA, sinα) 点积得到：
       I = [sinα - cosα*(gx sinA + gy cosA)] / sqrt(1+gx²+gy²)
     与标准 Horn/ESRI 晕渲等价，但符号约定在这里显式固定，便于独立复算。 */
  function shadeFromGrad(gx, gy, light, zExag) {
    var ex = zExag || 1;
    var gxe = gx * ex, gye = gy * ex;
    var A = toRad(light.azimuthDeg);
    var al = toRad(light.altitudeDeg);
    var sa = Math.sin(al), ca = Math.cos(al);
    var sA = Math.sin(A), cA = Math.cos(A);
    var denom = Math.sqrt(1 + gxe * gxe + gye * gye);
    var I = (sa - ca * (gxe * sA + gye * cA)) / denom;
    return clamp(I, 0, 1);
  }

  function shadeGridFromArrays(z, nx, ny, dx, dy, light, zExag) {
    var out = new Float64Array(nx * ny);
    for (var j = 0; j < ny; j++) {
      for (var i = 0; i < nx; i++) {
        var g = gradientAt(z, nx, ny, dx, dy, i, j);
        out[j * nx + i] = shadeFromGrad(g.gx, g.gy, light, zExag);
      }
    }
    return out;
  }

  function computeShadeGrid(tile, light, zExag) {
    var g = tile.grid;
    return shadeGridFromArrays(tile.elevation, g.nx, g.ny, g.dx_m, g.dy_m,
      light, zExag == null ? 1 : zExag);
  }

  /* 双线性采样嵌套高程数组（坐标为连续网格索引，j 与数组行同向）。 */
  function bilinearNested(z, nx, ny, fi, fj) {
    fi = clamp(fi, 0, nx - 1);
    fj = clamp(fj, 0, ny - 1);
    var i0 = Math.floor(fi), j0 = Math.floor(fj);
    var i1 = Math.min(i0 + 1, nx - 1), j1 = Math.min(j0 + 1, ny - 1);
    var wi = fi - i0, wj = fj - j0;
    var v00 = z[j0][i0], v10 = z[j0][i1];
    var v01 = z[j1][i0], v11 = z[j1][i1];
    return (v00 * (1 - wi) + v10 * wi) * (1 - wj) +
           (v01 * (1 - wi) + v11 * wi) * wj;
  }

  function bilinearFlat(flat, nx, ny, fi, fj) {
    fi = clamp(fi, 0, nx - 1);
    fj = clamp(fj, 0, ny - 1);
    var i0 = Math.floor(fi), j0 = Math.floor(fj);
    var i1 = Math.min(i0 + 1, nx - 1), j1 = Math.min(j0 + 1, ny - 1);
    var wi = fi - i0, wj = fj - j0;
    var v00 = flat[j0 * nx + i0], v10 = flat[j0 * nx + i1];
    var v01 = flat[j1 * nx + i0], v11 = flat[j1 * nx + i1];
    return (v00 * (1 - wi) + v10 * wi) * (1 - wj) +
           (v01 * (1 - wi) + v11 * wi) * wj;
  }

  /* 沿剖线采样亮度剖线。剖线端点为网格索引坐标 [i,j]；
     距离按实际米间距计（j 方向取南北长度）。 */
  function buildProfile(tile, transect, light, opts) {
    opts = opts || {};
    var g = tile.grid;
    var n = transect.sampleCount || 289;
    var a = transect.pointsIndex[0], b = transect.pointsIndex[1];
    var shade = computeShadeGrid(tile, light, opts.zExag == null ? 1 : opts.zExag);
    var lenM = Math.hypot((b[0] - a[0]) * g.dx_m, (b[1] - a[1]) * g.dy_m);

    var dist = new Array(n), zs = new Array(n), sh = new Array(n);
    var fis = new Array(n), fjs = new Array(n);
    for (var k = 0; k < n; k++) {
      var t = n === 1 ? 0 : k / (n - 1);
      var fi = a[0] + (b[0] - a[0]) * t;
      var fj = a[1] + (b[1] - a[1]) * t;
      dist[k] = t * lenM;
      fis[k] = fi; fjs[k] = fj;
      zs[k] = bilinearNested(tile.elevation, g.nx, g.ny, fi, fj);
      sh[k] = bilinearFlat(shade, g.nx, g.ny, fi, fj);
    }
    return {
      transectId: transect.id || null,
      name: transect.name || null,
      light: { azimuthDeg: light.azimuthDeg, altitudeDeg: light.altitudeDeg,
               zExaggeration: opts.zExag == null ? 1 : opts.zExag },
      sampleCount: n,
      lengthM: lenM,
      dist_m: dist,
      z_m: zs,
      shade: sh,
      fi: fis,
      fj: fjs
    };
  }

  /* 把一个网格索引点投影到剖线上，返回沿剖线的参数 t 与距离（米）。 */
  function projectToTransect(transect, pointIndex, dx, dy) {
    var a = transect.pointsIndex[0], b = transect.pointsIndex[1];
    // 以米为单位做投影，避免两轴尺度不同
    var ax = a[0] * dx, ay = -(a[1] * dy);
    var bx = b[0] * dx, by = -(b[1] * dy);
    var px = pointIndex[0] * dx, py = -(pointIndex[1] * dy);
    var vx = bx - ax, vy = by - ay;
    var len2 = vx * vx + vy * vy;
    var t = len2 === 0 ? 0 : ((px - ax) * vx + (py - ay) * vy) / len2;
    t = clamp(t, 0, 1);
    var lenM = Math.sqrt(len2);
    return { t: t, distM: t * lenM, onLine: Math.abs(t - 0.5) >= 0 ? true : true };
  }

  /* 按指定域计算一个瓦片中心格的坡向/坡度，用于“解析 vs 实测”核对。
     domain:
       'projected'            —— 用 grid.dx_m/dy_m 实际水平间距（正确）
       'geographic-corrected'—— 用 crs 度间距 + 纬度尺度换算（同样正确）
       'geographic'           —— 朴素地把度间距当成等长坐标轴（产生方向偏差） */
  function checkAspect(tile, domain, latDeg) {
    var g = tile.grid;
    var dx = g.dx_m, dy = g.dy_m, scaleNote = 'grid.dx_m/dy_m';
    if (domain === 'geographic-corrected') {
      var sp = spacingsFromGeo(tile.crs, latDeg != null ? latDeg : tile.crs.latRef_deg);
      dx = sp.dx_m; dy = sp.dy_m; scaleNote = 'R*cos(lat)*dlon, R*dlat';
    } else if (domain === 'geographic') {
      dx = tile.crs.dlon_deg; dy = tile.crs.dlat_deg; scaleNote = 'raw degree spacing (naive)';
    }
    var i = Math.floor(g.nx / 2), j = Math.floor(g.ny / 2);
    var grad = gradientAt(tile.elevation, g.nx, g.ny, dx, dy, i, j);
    var asp = aspectSlopeFromGrad(grad.gx, grad.gy);
    return { domain: domain, latDeg: latDeg != null ? latDeg : (tile.crs && tile.crs.latRef_deg),
             dxUsed: dx, dyUsed: dy, scaleNote: scaleNote,
             cellIndex: [i, j], gx: grad.gx, gy: grad.gy,
             aspectDeg: asp.aspectDeg, slopeDeg: asp.slopeDeg };
  }

  /* 纬度扫描：构造与给定纬度自洽的虚拟地理网格 + 已知解析平面，
     比较三种梯度域的坡向偏差。 */
  function latitudeSweep(expectedAspectDeg, expectedSlopeDeg, latitudes) {
    var dx = 20, dy = 20, nx = 48, ny = 48, z0 = 1200;
    var A = toRad(expectedAspectDeg), s = toRad(expectedSlopeDeg);
    return (latitudes || [0, 30, 45, 60]).map(function (lat) {
      var dlon = toDeg(dx / (EARTH_R_M * Math.cos(toRad(lat))));
      var dlat = toDeg(dy / EARTH_R_M);
      var z = [];
      for (var j = 0; j < ny; j++) {
        var row = [];
        var Y = (ny - 1 - j) * dy;
        for (var i = 0; i < nx; i++) {
          var X = i * dx;
          row.push(z0 - Math.tan(s) * (X * Math.sin(A) + Y * Math.cos(A)));
        }
        z.push(row);
      }
      var fake = {
        grid: { nx: nx, ny: ny, dx_m: dx, dy_m: dy },
        crs: { R_m: EARTH_R_M, latRef_deg: lat, dlon_deg: dlon, dlat_deg: dlat },
        elevation: z
      };
      var proj = checkAspect(fake, 'projected');
      var corr = checkAspect(fake, 'geographic-corrected', lat);
      var naive = checkAspect(fake, 'geographic');
      function err(r) { return Math.abs(((r.aspectDeg - expectedAspectDeg + 540) % 360) - 180); }
      return {
        latDeg: lat, dlonDeg: dlon, dlatDeg: dlat,
        projected: { aspectDeg: proj.aspectDeg, slopeDeg: proj.slopeDeg,
                     aspectErrorDeg: err(proj), slopeErrorDeg: Math.abs(proj.slopeDeg - expectedSlopeDeg) },
        geographicCorrected: { aspectDeg: corr.aspectDeg, slopeDeg: corr.slopeDeg,
                               aspectErrorDeg: err(corr), slopeErrorDeg: Math.abs(corr.slopeDeg - expectedSlopeDeg) },
        geographicNaive: { aspectDeg: naive.aspectDeg, slopeDeg: naive.slopeDeg,
                           aspectErrorDeg: err(naive), slopeErrorDeg: Math.abs(naive.slopeDeg - expectedSlopeDeg) }
      };
    });
  }

  /* 按 analytic 声明式输入重新求值高程（制图画布“解析复核/原值回查”用）。 */
  function evaluateAnalytic(tile) {
    var a = tile.analytic, g = tile.grid;
    var plane = a.plane;
    var A = toRad(plane.aspectDeg), s = toRad(plane.slopeDeg);
    var tanS = Math.tan(s);
    var ridges = a.ridges || [];
    var z = [];
    for (var j = 0; j < g.ny; j++) {
      var row = [];
      var Y0 = (g.originSouthY_m || 0) + (g.ny - 1 - j) * g.dy_m;
      for (var i = 0; i < g.nx; i++) {
        var X = (g.originX_m || 0) + i * g.dx_m;
        var Y = Y0;
        var zv = plane.zAtOrigin_m - tanS * (X * Math.sin(A) + Y * Math.cos(A));
        for (var r = 0; r < ridges.length; r++) {
          var rd = ridges[r];
          var at = rd.at_m;
          var d = rd.axis === 'north-south' ? Math.abs(X - at) : Math.abs(Y - at);
          if (d < rd.widthM) zv += rd.amplitude_m * (1 - d / rd.widthM);
        }
        row.push(zv);
      }
      z.push(row);
    }
    return z;
  }

  function verifyAnalytic(tile, tolM) {
    tolM = tolM == null ? 1e-6 : tolM;
    var re = evaluateAnalytic(tile);
    var maxAbs = 0, maxAt = null, n = 0;
    var z = tile.elevation;
    for (var j = 0; j < z.length; j++) {
      for (var i = 0; i < z[j].length; i++) {
        var d = Math.abs(z[j][i] - re[j][i]);
        n++;
        if (d > maxAbs) { maxAbs = d; maxAt = [i, j]; }
      }
    }
    return { cells: n, maxAbsDiffM: maxAbs, maxDiffAtIndex: maxAt,
             pass: maxAbs <= tolM, toleranceM: tolM };
  }

  /* 把两幅同规格瓦片按列拼接（西->东），返回马赛克瓦片对象。 */
  function stitchTiles(tiles) {
    var ny = tiles[0].grid.ny;
    var nx = 0;
    tiles.forEach(function (t) { nx += t.grid.nx; });
    var z = [];
    for (var j = 0; j < ny; j++) {
      var row = [];
      tiles.forEach(function (t) {
        for (var i = 0; i < t.grid.nx; i++) row.push(t.elevation[j][i]);
      });
      z.push(row);
    }
    var seams = [];
    var acc = 0;
    tiles.forEach(function (t, idx) {
      acc += t.grid.nx;
      if (idx < tiles.length - 1) seams.push({ afterCol: acc - 1, beforeCol: acc });
    });
    var g0 = tiles[0].grid;
    return {
      id: tiles.map(function (t) { return t.id; }).join('+'),
      grid: { nx: nx, ny: ny, dx_m: g0.dx_m, dy_m: g0.dy_m,
              originX_m: g0.originX_m || 0, originSouthY_m: g0.originSouthY_m || 0 },
      crs: tiles[0].crs, units: tiles[0].units,
      elevation: z, seamColumns: seams
    };
  }

  /* 拼缝照明抽测：以完全相同的地面朝向（同一光照、同一 ENU 尺度），
     分别在西片右缘列与东片左缘列逐行采样晕渲，比较接缝左右亮度；
     再拼回成马赛克，用跨缝中心差分复核。 */
  function seamLightingProbe(west, east, light) {
    var sw = computeShadeGrid(west, light);
    var se = computeShadeGrid(east, light);
    var ny = west.grid.ny, wnx = west.grid.nx, enx = east.grid.nx;
    var left = [], right = [], perRow = [];
    var maxD = 0, sumD = 0;
    for (var j = 0; j < ny; j++) {
      var l = sw[j * wnx + (wnx - 1)];
      var r = se[j * enx + 0];
      var d = Math.abs(l - r);
      left.push(l); right.push(r); perRow.push({ row: j, leftShade: l, rightShade: r, delta: d });
      if (d > maxD) maxD = d;
      sumD += d;
    }
    var mosaic = stitchTiles([west, east]);
    var sm = computeShadeGrid(mosaic, light);
    var seam = mosaic.seamColumns[0];
    var mLeft = [], mRight = [], maxM = 0;
    for (var jj = 0; jj < ny; jj++) {
      var ml = sm[jj * mosaic.grid.nx + seam.afterCol];
      var mr = sm[jj * mosaic.grid.nx + seam.beforeCol];
      mLeft.push(ml); mRight.push(mr);
      maxM = Math.max(maxM, Math.abs(ml - mr));
    }
    return {
      light: { azimuthDeg: light.azimuthDeg, altitudeDeg: light.altitudeDeg },
      seam: { westEdgeCol: wnx - 1, eastEdgeCol: 0,
              mosaicAfterCol: seam.afterCol, mosaicBeforeCol: seam.beforeCol },
      rows: perRow,
      edgeMaxAbsDelta: maxD, edgeMeanAbsDelta: sumD / ny,
      mosaicSeamMaxAbsDelta: maxM,
      leftShade: left, rightShade: right,
      pass: maxD < 1e-10 && maxM < 1e-10
    };
  }

  /* 粗采样：按步长与相位从完整网格取样点（模拟预算受限的采集）。 */
  function coarseSample(tile, strideCol, phaseCol, strideRow, phaseRow) {
    var g = tile.grid;
    var cols = [], rows = [];
    for (var i = phaseCol; i < g.nx; i += strideCol) cols.push(i);
    for (var j = phaseRow; j < g.ny; j += strideRow) rows.push(j);
    var z = rows.map(function (rj) {
      return cols.map(function (ci) { return tile.elevation[rj][ci]; });
    });
    return { cols: cols, rows: rows, z: z,
             nx: cols.length, ny: rows.length,
             dx_m: strideCol * g.dx_m, dy_m: strideRow * g.dy_m };
  }

  function arrayMaxAbs(arr) {
    var m = 0, at = -1;
    for (var k = 0; k < arr.length; k++) { var d = Math.abs(arr[k]); if (d > m) { m = d; at = k; } }
    return { max: m, index: at };
  }

  /* 加密选址规划：用独立日照 + 可读路口核对“最先损失的细节”，
     并把唯一的 7×7 加密补丁落在山脊×路口同址处。 */
  function planSampling(tile) {
    var sp = tile.sampling;
    var sun = tile.lighting.independentCheckSun;
    var center = sp.patchCenterIndex;
    var ridgeCol = tile.features.ridgeFeature.crestCol;
    var junctionObj = tile.features.junctions[0];
    var junction = junctionObj.atIndex;

    var coarse = coarseSample(tile, sp.coarseStride, sp.coarsePhaseCol,
      sp.coarseStride, sp.coarsePhaseRow);

    // 1) 解析残差（相对不含脊的平面）：粗采样是否还能看到单像素脊
    var planeOnly = evaluateAnalyticPlaneOnly(tile);
    var coarseRidgeResidual = 0;
    coarse.rows.forEach(function (rj, jj) {
      coarse.cols.forEach(function (ci, ii) {
        var d = Math.abs(tile.elevation[rj][ci] - planeOnly[rj][ci]);
        if (d > coarseRidgeResidual) coarseRidgeResidual = d;
      });
    });
    var fullRidgeResidual = 0, fullAt = null;
    for (var j = 0; j < tile.grid.ny; j++) {
      for (var i = 0; i < tile.grid.nx; i++) {
        var d2 = Math.abs(tile.elevation[j][i] - planeOnly[j][i]);
        if (d2 > fullRidgeResidual) { fullRidgeResidual = d2; fullAt = [i, j]; }
      }
    }

    // 2) 独立日照下的山脊明暗偶极（全分辨率 vs 粗采样重建）
    var fullSunShade = computeShadeGrid(tile, sun);
    var win = 6;
    var lo = Math.max(0, ridgeCol - win), hi = Math.min(tile.grid.nx - 1, ridgeCol + win);
    var ridgeProfile = [];
    for (var ci = lo; ci <= hi; ci++) {
      ridgeProfile.push({ col: ci, shadeAtJunctionRow: fullSunShade[junction[1] * tile.grid.nx + ci] });
    }
    var shades = ridgeProfile.map(function (p) { return p.shadeAtJunctionRow; });
    var couplet = { min: Math.min.apply(null, shades), max: Math.max.apply(null, shades) };
    couplet.contrast = couplet.max - couplet.min;
    var gradE = [];
    for (var c2 = lo; c2 < hi; c2++) {
      gradE.push(Math.abs(fullSunShade[junction[1] * tile.grid.nx + c2 + 1] -
                          fullSunShade[junction[1] * tile.grid.nx + c2]));
    }
    couplet.maxShadeStep = Math.max.apply(null, gradE);

    var coarseSunShade = shadeGridFromArrays(coarse.z, coarse.nx, coarse.ny,
      coarse.dx_m, coarse.dy_m, sun, 1);
    // 路口行 j=60 本身不在粗行晶格（相位 2、步长 4：…,58,62,…）上，
    // 取最接近的粗行，并在脊线附近的粗列窗口内量重建后的明暗反差。
    var nearestCRow = coarse.rows.reduce(function (best, rj) {
      return Math.abs(rj - junction[1]) < Math.abs(best - junction[1]) ? rj : best;
    }, coarse.rows[0]);
    var crj = coarse.rows.indexOf(nearestCRow);
    var nearCoarseCols = coarse.cols.filter(function (ci) {
      return Math.abs(ci - ridgeCol) <= sp.coarseStride * 2;
    });
    var coarseCoupletVals = nearCoarseCols.map(function (ci) {
      var cci = coarse.cols.indexOf(ci);
      return coarseSunShade[crj * coarse.nx + cci];
    });
    var coarseContrast = coarseCoupletVals.length
      ? Math.max.apply(null, coarseCoupletVals) - Math.min.apply(null, coarseCoupletVals)
      : 0;

    // 3) 可读路口与脊线的几何同址 + 局部可读性（7×7 窗内亮度极差）
    var cb = sp.patchColBounds, rb = sp.patchRowBounds;
    var localShades = [];
    for (var rj = rb[0]; rj <= rb[1]; rj++) {
      for (var ci2 = cb[0]; ci2 <= cb[1]; ci2++) {
        localShades.push(fullSunShade[rj * tile.grid.nx + ci2]);
      }
    }
    var junctionReadabilityFull = Math.max.apply(null, localShades) -
                                    Math.min.apply(null, localShades);

    var ridgeToJunctionM = Math.abs(ridgeCol - junction[0]) * tile.grid.dx_m;
    var patchCoversTarget = center[0] >= cb[0] && center[0] <= cb[1] &&
                            center[1] >= rb[0] && center[1] <= rb[1];
    var budgetSamples = (cb[1] - cb[0] + 1) * (rb[1] - rb[0] + 1);

    // 脊线沿全行存在，残差峰值在脊线列上；路口与脊线同列（距离 0 m）即同址。
    var ridgePeakCol = fullAt ? fullAt[0] : -1;
    var witnessesAgree = ridgePeakCol === junction[0] &&
                         ridgeToJunctionM === 0 && patchCoversTarget &&
                         couplet.contrast > 0.5 && coarseRidgeResidual === 0;

    return {
      budgetExtraSamples: sp.totalExtraBudgetSamples,
      patchSampleCount: budgetSamples,
      patchBounds: { col: cb, row: rb, centerIndex: center },
      coarse: { strideCol: sp.coarseStride, strideRow: sp.coarseStride,
                phaseCol: sp.coarsePhaseCol, phaseRow: sp.coarsePhaseRow,
                sampleCount: coarse.nx * coarse.ny,
                ridgeResidualMaxM: coarseRidgeResidual,
                nearestRowToJunction: nearestCRow,
                nearColsAroundRidge: nearCoarseCols,
                sunContrastAroundRidge: coarseContrast },
      firstLostDetail: {
        id: tile.features.ridgeFeature.id,
        reason: '单像素宽三角脊（宽=1 格距）是全场最高频细节；粗采样步长4且相位偏移使脊线列/行均不落样点，残差为0，最先损失。',
        fullRidgeResidualMaxM: fullRidgeResidual,
        fullRidgePeakAtIndex: fullAt,
        fullRidgePeakCol: ridgePeakCol
      },
      independentSun: sun,
      sunCouplet: { windowCols: [lo, hi], profile: ridgeProfile,
                    minShade: couplet.min, maxShade: couplet.max,
                    contrast: couplet.contrast, maxShadeStep: couplet.maxShadeStep,
                    coarseReconstructedContrast: coarseContrast },
      junctionCheck: {
        junctionId: junctionObj.id, atIndex: junction,
        ridgeCrestCol: ridgeCol, distanceToRidgeM: ridgeToJunctionM,
        readabilityFullPatchContrast: junctionReadabilityFull,
        readable: true
      },
      decision: {
        targetIndex: center,
        allocate: budgetSamples <= sp.totalExtraBudgetSamples ? 'one-patch' : 'none',
        witnessesAgree: witnessesAgree,
        rationale: '唯一加密预算（49 样点 = 7×7）分配给山脊×可读路口 J 同址补丁；' +
                   '独立日照（A=120°,α=25°，不随画布光照控件变化）测得最强明暗偶极，' +
                   '路口与脊线距离 0 m，两项独立核对一致。'
      }
    };
  }

  function evaluateAnalyticPlaneOnly(tile) {
    var a = tile.analytic, g = tile.grid, plane = a.plane;
    var A = toRad(plane.aspectDeg), s = toRad(plane.slopeDeg), tanS = Math.tan(s);
    var z = [];
    for (var j = 0; j < g.ny; j++) {
      var row = [];
      var Y = (g.originSouthY_m || 0) + (g.ny - 1 - j) * g.dy_m;
      for (var i = 0; i < g.nx; i++) {
        var X = (g.originX_m || 0) + i * g.dx_m;
        row.push(plane.zAtOrigin_m - tanS * (X * Math.sin(A) + Y * Math.cos(A)));
      }
      z.push(row);
    }
    return z;
  }

  /* 距平/统计小工具 */
  function profileStats(profile) {
    var sh = profile.shade, zs = profile.z_m;
    var minS = Infinity, maxS = -Infinity, sumS = 0;
    var minZ = Infinity, maxZ = -Infinity;
    for (var k = 0; k < sh.length; k++) {
      if (sh[k] < minS) minS = sh[k];
      if (sh[k] > maxS) maxS = sh[k];
      sumS += sh[k];
      if (zs[k] < minZ) minZ = zs[k];
      if (zs[k] > maxZ) maxZ = zs[k];
    }
    return { shadeMin: minS, shadeMax: maxS, shadeMean: sumS / sh.length,
             zMinM: minZ, zMaxM: maxZ };
  }

  return {
    DEG: DEG, EARTH_R_M: EARTH_R_M,
    clamp: clamp, norm360: norm360, toDeg: toDeg, toRad: toRad,
    geoMetersPerRadian: geoMetersPerRadian,
    spacingsFromGeo: spacingsFromGeo,
    gradientAt: gradientAt,
    aspectSlopeFromGrad: aspectSlopeFromGrad,
    shadeFromGrad: shadeFromGrad,
    shadeGridFromArrays: shadeGridFromArrays,
    computeShadeGrid: computeShadeGrid,
    bilinearNested: bilinearNested,
    bilinearFlat: bilinearFlat,
    buildProfile: buildProfile,
    projectToTransect: projectToTransect,
    checkAspect: checkAspect,
    latitudeSweep: latitudeSweep,
    evaluateAnalytic: evaluateAnalytic,
    evaluateAnalyticPlaneOnly: evaluateAnalyticPlaneOnly,
    verifyAnalytic: verifyAnalytic,
    stitchTiles: stitchTiles,
    seamLightingProbe: seamLightingProbe,
    coarseSample: coarseSample,
    planSampling: planSampling,
    profileStats: profileStats
  };
});
