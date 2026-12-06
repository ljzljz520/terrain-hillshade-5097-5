#!/usr/bin/env node
/*
 * run_node_checks.cjs — 用制图画布同款 app/js/terrain-core.js 对瓦片做“实测”，
 * 输出 verify/node_measure.json。它与 tools/recompute_profile.py（独立实现）
 * 的报告由 tools/compare_reports.py 逐项比对。
 *
 * 运行：node tools/run_node_checks.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const TC = require('../app/js/terrain-core.js');

const ROOT = path.resolve(__dirname, '..');
const TILE_DIR = path.join(ROOT, 'tiles');
const VERIFY_DIR = path.join(ROOT, 'verify');

function loadTile(file) {
  return JSON.parse(fs.readFileSync(path.join(TILE_DIR, file), 'utf8'));
}

function statsOf(p) {
  let smin = Infinity, smax = -Infinity, ssum = 0;
  let zmin = Infinity, zmax = -Infinity;
  for (let k = 0; k < p.shade.length; k++) {
    if (p.shade[k] < smin) smin = p.shade[k];
    if (p.shade[k] > smax) smax = p.shade[k];
    ssum += p.shade[k];
    if (p.z_m[k] < zmin) zmin = p.z_m[k];
    if (p.z_m[k] > zmax) zmax = p.z_m[k];
  }
  return { shadeMin: smin, shadeMax: smax, shadeMean: ssum / p.shade.length,
           zMinM: zmin, zMaxM: zmax };
}

function aspectErr(got, expected) {
  return Math.abs(((got - expected + 540) % 360) - 180);
}

const assertions = [];
function add(name, pass, detail) {
  assertions.push({ name, pass: !!pass, detail: detail || null });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}`);
}

function main() {
  fs.mkdirSync(VERIFY_DIR, { recursive: true });
  const sample = loadTile('sample-main-ridge-snowpath.tile.json');
  const seamW = loadTile('seam-slope-west.tile.json');
  const seamE = loadTile('seam-slope-east.tile.json');
  const pcW = loadTile('planar-cross-west.tile.json');
  const pcE = loadTile('planar-cross-east.tile.json');

  const defaultLight = sample.lighting.canvasDefault;
  const sunCheck = sample.lighting.independentCheckSun;

  const profiles = {};
  for (const tr of sample.transects) {
    const p = TC.buildProfile(sample, tr, defaultLight);
    profiles[tr.id] = {
      transectId: p.transectId, sampleCount: p.sampleCount, lengthM: p.lengthM,
      dist_m: p.dist_m, z_m: p.z_m, shade: p.shade, fi: p.fi, fj: p.fj,
      stats: statsOf(p)
    };
  }
  const pSun = TC.buildProfile(sample, sample.transects[0], sunCheck);
  profiles['P0-independent-sun'] = {
    transectId: pSun.transectId, sampleCount: pSun.sampleCount, lengthM: pSun.lengthM,
    dist_m: pSun.dist_m, z_m: pSun.z_m, shade: pSun.shade, fi: pSun.fi, fj: pSun.fj,
    stats: statsOf(pSun)
  };
  const editLight = { azimuthDeg: 205, altitudeDeg: 35, zExaggeration: 1 };
  const pEdit = TC.buildProfile(sample, sample.transects[0], editLight);
  profiles['P0-canvas-edit-az205'] = {
    transectId: pEdit.transectId, sampleCount: pEdit.sampleCount, lengthM: pEdit.lengthM,
    dist_m: pEdit.dist_m, z_m: pEdit.z_m, shade: pEdit.shade, fi: pEdit.fi, fj: pEdit.fj,
    stats: statsOf(pEdit)
  };

  const analyticReverify = TC.verifyAnalytic(sample, 1e-6);
  const mainCenterAspect = TC.checkAspect(sample, 'projected');

  const planarCross = {};
  for (const [id, tile] of [['planar-cross-west', pcW], ['planar-cross-east', pcE]]) {
    planarCross[id] = {
      projected: TC.checkAspect(tile, 'projected'),
      geographicCorrected: TC.checkAspect(tile, 'geographic-corrected'),
      geographicNaive: TC.checkAspect(tile, 'geographic')
    };
  }
  const sweep = TC.latitudeSweep(135, 12, [0, 30, 45, 60]);

  const seam = TC.seamLightingProbe(seamW, seamE, seamW.lighting.seamProbe);
  const seamMeasure = {
    light: seam.light, seam: seam.seam,
    edgeMaxAbsDelta: seam.edgeMaxAbsDelta, edgeMeanAbsDelta: seam.edgeMeanAbsDelta,
    mosaicSeamMaxAbsDelta: seam.mosaicSeamMaxAbsDelta, pass: seam.pass,
    leftShade: seam.leftShade, rightShade: seam.rightShade
  };

  const sampling = TC.planSampling(sample);

  // ---- 断言（与 Python 侧同口径） ----
  const p0 = profiles['P0-ridge-junction'];
  const kRidge = 144;
  const expectedZRidge = 2150 - Math.tan(16 * TC.DEG) * (119 - 60) * 20 + 60;
  add('P0 样点数与长度', p0.sampleCount === 289 && Math.abs(p0.lengthM - 2880) < 1e-9,
    { sampleCount: p0.sampleCount, lengthM: p0.lengthM });
  add('P0 脊点原始高程=解析平面+60m 脊增量',
    Math.abs(p0.z_m[kRidge] - expectedZRidge) < 1e-6,
    { k: kRidge, measuredZ: p0.z_m[kRidge], expectedZ: expectedZRidge });
  add('主样例中心格坡向=解析 0°（实际米间距）',
    aspectErr(mainCenterAspect.aspectDeg, 0) < 1e-6 &&
    Math.abs(mainCenterAspect.slopeDeg - 16) < 1e-6, mainCenterAspect);
  add('主瓦片 analytic 重算与存储高程一致', analyticReverify.pass, analyticReverify);

  const phrase = pcW.verification.expectedPhrase;
  for (const [id, r] of Object.entries(planarCross)) {
    const ok = aspectErr(r.projected.aspectDeg, 135) < 1e-6 &&
      Math.abs(r.projected.slopeDeg - 12) < 1e-6 &&
      aspectErr(r.geographicCorrected.aspectDeg, 135) < 1e-6;
    add(`${id} 坡向与解析坡度匹配（${phrase}）`, ok,
      { expectedPhrase: phrase, projected: r.projected,
        geographicCorrected: r.geographicCorrected, geographicNaive: r.geographicNaive });
  }
  const naive45 = sweep[2].geographicNaive.aspectErrorDeg;
  add('45°N 朴素地理域坡向偏差约 9.7°（证明必须重算方向尺度）',
    naive45 > 8 && naive45 < 11, { naiveAspectErrorDegAt45: naive45 });
  const sweepOk = sweep.every(r => r.projected.aspectErrorDeg < 1e-6 &&
    r.geographicCorrected.aspectErrorDeg < 1e-6);
  add('纬度扫描：投影域/纬度校正地理域在 0..60° 均匹配解析坡向', sweepOk,
    sweep.map(r => ({ lat: r.latDeg, projErr: r.projected.aspectErrorDeg,
      corrErr: r.geographicCorrected.aspectErrorDeg, naiveErr: r.geographicNaive.aspectErrorDeg })));
  add('拼缝左右同朝向照明一致（边缘列 + 跨缝马赛克）', seam.pass,
    { edgeMaxAbsDelta: seam.edgeMaxAbsDelta, mosaicSeamMaxAbsDelta: seam.mosaicSeamMaxAbsDelta });
  add('采样规划：粗采样完全丢失单像素脊，独立日照偶极显著，两证人同址',
    sampling.coarse.ridgeResidualMaxM === 0 &&
    sampling.decision.witnessesAgree &&
    sampling.sunCouplet.contrast > 0.5 &&
    sampling.patchSampleCount === 49,
    { coarseResidual: sampling.coarse.ridgeResidualMaxM,
      fullResidual: sampling.firstLostDetail.fullRidgeResidualMaxM,
      coupletContrast: sampling.sunCouplet.contrast,
      coarseContrast: sampling.sunCouplet.coarseReconstructedContrast,
      witnessesAgree: sampling.decision.witnessesAgree });

  const report = {
    tool: 'tools/run_node_checks.cjs',
    core: 'app/js/terrain-core.js',
    method: 'same TerrainCore used by the cartographic canvas',
    profiles,
    checks: {
      mainAnalyticReverify: analyticReverify,
      mainCenterAspect: mainCenterAspect,
      planarCross,
      latitudeSweep: sweep,
      seamProbe: seamMeasure,
      sampling
    },
    assertions,
    allPass: assertions.every(a => a.pass)
  };
  fs.writeFileSync(path.join(VERIFY_DIR, 'node_measure.json'),
    JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`[node] wrote verify/node_measure.json`);
  console.log(`  P0 shade: min=${p0.stats.shadeMin.toFixed(6)} max=${p0.stats.shadeMax.toFixed(6)} mean=${p0.stats.shadeMean.toFixed(6)}`);
  console.log(`  planar aspect west=${planarCross['planar-cross-west'].projected.aspectDeg.toFixed(9)} ` +
    `east=${planarCross['planar-cross-east'].projected.aspectDeg.toFixed(9)} (expect 135)`);
  console.log(`  seam edgeMaxDelta=${seam.edgeMaxAbsDelta.toExponential(3)} ` +
    `mosaicMaxDelta=${seam.mosaicSeamMaxAbsDelta.toExponential(3)}`);
  console.log(`  sampling couplet contrast full=${sampling.sunCouplet.contrast.toFixed(6)} ` +
    `coarse=${sampling.sunCouplet.coarseReconstructedContrast.toExponential(3)}`);
  if (!report.allPass) {
    console.error('NODE CHECKS FAILED');
    process.exit(1);
  }
}

main();
