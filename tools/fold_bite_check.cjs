#!/usr/bin/env node
/*
 * fold_bite_check.cjs — 「折口吃图」专项反向复核与可回读成件留档。
 *
 * 做四件事：
 *   1) 从磁盘重载成件包并跑 FC.verifyPackage（12 断言）；
 *   2) 逐页核对咬口切除格数、脊格真实中断（4 格 / 缺口 100 m）与影线被吃计数；
 *   3) 复核书脊两边连续坡影与折页透视（同源同光重算）；
 *   4) 反向复核：构造“东页南北翻转印反”负对照（必须检出），并构造“跨书脊镜像”负对照（必须检出）。
 * 产物：verify/fold-bite-report.json（全量断言）+ deliver/fold-bite-readback.json（给接手人/领取环节的可读回读）。
 * 运行：node tools/fold_bite_check.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FC = require('../app/js/facet-core.js');

const ROOT = path.resolve(__dirname, '..');
const VERIFY_DIR = path.join(ROOT, 'verify');
const DELIVER_DIR = path.join(ROOT, 'deliver');
const PKG_REL = 'deliver/mountain-hachure-facet.package.json';
const READBACK_REL = 'deliver/fold-bite-readback.json';

const assertions = [];
function add(name, pass, detail) {
  assertions.push({ name, pass: !!pass, detail: detail === undefined ? null : detail });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}`);
  if (!pass && detail) console.log('         ' + JSON.stringify(detail));
}

function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

/* 跨书脊 E–W 镜像负对照：把东页（右页）高程按列镜像，并声明 mirror 变换。
   用于证明 forbidMirrorAcrossSpine 不只依赖单一翻转样本。 */
function buildSpineMirrorControl(pkg) {
  const defect = JSON.parse(JSON.stringify(pkg));
  defect.id = pkg.id + '::spine-mirror-control';
  defect._control = true;
  const east = defect.source.faces.filter((f) => f.id === 'foldout-right')[0];
  const ny = east.elevation.length, nx = east.elevation[0].length;
  east.elevation = east.elevation.map((row) => row.slice().reverse());
  east.plateTransform = { mirror: true, determinant: -1, rotationDeg: 0, defect: 'mirror-across-spine-east' };
  const rightPage = defect.inputSpec.plateCore.foldout.pages.filter((p) => p.id === 'foldout-right')[0];
  rightPage.transform = { mirror: true, determinant: -1, rotationDeg: 0, defect: 'mirror-across-spine-east' };
  return defect;
}

function main() {
  fs.mkdirSync(VERIFY_DIR, { recursive: true });
  const pkgPath = path.join(DELIVER_DIR, 'mountain-hachure-facet.package.json');
  const pkgBytes = fs.readFileSync(pkgPath);
  const packageSha = sha256Buf(pkgBytes);
  const pkg = JSON.parse(pkgBytes.toString('utf8'));

  const verify = FC.verifyPackage(pkg);
  add('成件包磁盘回读：verifyPackage 12 断言全过', verify.allPass,
    { passed: verify.checks.filter((c) => c.pass).length, total: verify.checks.length,
      failed: verify.checks.filter((c) => !c.pass).map((c) => c.name) });

  const input = pkg.inputSpec;
  const westFace = pkg.source.faces.filter((f) => f.id === 'foldout-left')[0];
  const eastFace = pkg.source.faces.filter((f) => f.id === 'foldout-right')[0];
  const model = FC.buildFacetModel(input, westFace, eastFace);
  const sp = model.spine;

  // ---- 咬口几何与真实切除 ----
  add('书脊几何与输入声明一致（X=1270，列 62–65，分页映射正确）',
    sp.geometryMatches && sp.spineXM === 1270 &&
    sp.biteColumnsMosaic.join(',') === '62,63,64,65' &&
    sp.biteColumnsByPage['foldout-left'].join(',') === '62,63' &&
    sp.biteColumnsByPage['foldout-right'].join(',') === '0,1',
    { spineXM: sp.spineXM, biteColumns: sp.biteColumnsMosaic, byPage: sp.biteColumnsByPage });

  const di = model.ridge.delivery;
  add('折口吃图真实中断：切除 4 个脊格、东西残段、脊心缺口 100 m',
    di.realInterruption && di.removedCrestCellCount === 4 &&
    di.bittenCrestColumns.join(',') === '62,63,64,65' &&
    Math.abs(di.gapBetweenCentersM - 100) < 1e-9 &&
    di.runs.length === 2 && di.runs[0].colFrom === 0 && di.runs[0].colTo === 61 &&
    di.runs[1].colFrom === 66 && di.runs[1].colTo === 127,
    { removed: di.removedCrestCellCount, gapM: di.gapBetweenCentersM, runs: di.runs });

  add('包内 delivery.pages 记录的切除格数 = 每页咬口列数 × 64 行（各 128）',
    pkg.delivery.pages.every((pg) => {
      const cols = sp.biteColumnsByPage[pg.id];
      return pg.bittenLocalCols.join(',') === cols.join(',') && pg.excisedCellCount === cols.length * 64;
    }) && pkg.delivery.pages.length === 2,
    pkg.delivery.pages);

  // ---- 影线拆分与被吃计数（用包内面数据现场重算） ----
  const hachW = FC.buildHachures(westFace, pkg.light, pkg.hachureStyle);
  const hachE = FC.buildHachures(eastFace, pkg.light, pkg.hachureStyle);
  const eatenW = FC.hachuresEatenByBite(hachW, sp.biteColumnsByPage['foldout-left']);
  const eatenE = FC.hachuresEatenByBite(hachE, sp.biteColumnsByPage['foldout-right']);
  add('顺装订缝拆影线：两页影线均生成且咬口确实吃掉内缘段（各 128 段）',
    hachW.count > 1000 && hachE.count > 1000 && eatenW === 128 && eatenE === 128 &&
    model.hachureSegmentsEaten['foldout-left'] === eatenW &&
    model.hachureSegmentsEaten['foldout-right'] === eatenE,
    { totals: { left: hachW.count, right: hachE.count }, eaten: { left: eatenW, right: eatenE } });

  // ---- 书脊两边连续坡影 ----
  const cont = model.continuity;
  add('交付门控「书脊两边连续的坡影」：接缝 ΔI≈1e-15 且脊侧偶极同向',
    cont.pass && cont.seamProbe.edgeMaxAbsDelta < 1e-9 &&
    cont.spinePair.maxAbsDelta < 1e-9 && cont.ridgeCouplet.samePolarity === true,
    { gatePhrase: cont.gatePhrase, edgeMaxDelta: cont.seamProbe.edgeMaxAbsDelta,
      mosaicMaxDelta: cont.seamProbe.mosaicSeamMaxAbsDelta, spinePairMax: cont.spinePair.maxAbsDelta,
      polarity: { west: cont.ridgeCouplet.west.polarity, east: cont.ridgeCouplet.east.polarity } });

  // ---- 折页透视 ----
  const persp = model.perspective;
  add('折页透视（24° 折起 + 针孔）跨脊步长不大于页内基线 1.5 倍且近零',
    persp.pass && persp.crossSpineMaxStep <= Math.max(1e-6, persp.baselineMaxStep * 1.5),
    { foldAngleDeg: persp.foldAngleDeg, crossStep: persp.crossSpineMaxStep,
      baseStep: persp.baselineMaxStep, ratio: persp.stepRatio });

  // ---- 反向复核：两个负对照 ----
  const positive = FC.detectPrintOrientation(pkg);
  add('正式成件朝向检测为阴性（无镜像/翻转/脊行错位）', !positive.mirrored && positive.caught === false,
    { mirrored: positive.mirrored, reasons: positive.reasons, witnesses: positive.witnesses });

  const controlNS = FC.buildReversedControl(pkg);
  const detectNS = FC.detectPrintOrientation(controlNS);
  add('反向复核负对照 A（东页南北翻转印反）被检出：脊行 30≠33 + 变换缺陷',
    detectNS.caught === true && detectNS.mirrored === true &&
    detectNS.witnesses.eastFoundCrestRowJ === 30 && detectNS.witnesses.ridgeRowOffset === 3,
    { reasons: detectNS.reasons, witnesses: detectNS.witnesses });

  const controlMirror = buildSpineMirrorControl(pkg);
  const detectMirror = FC.detectPrintOrientation(controlMirror);
  add('反向复核负对照 B（跨书脊 E–W 镜像东页）被检出（镜像变换/determinant=-1）',
    detectMirror.caught === true && detectMirror.mirrored === true,
    { reasons: detectMirror.reasons });

  // 负对照有效性的“陷阱证明”：若检测器不看变换/脊行，翻转件的脊-谷偶极应失去正常强对比。
  const flippedEast = controlNS.source.faces.filter((f) => f.id === 'foldout-right')[0];
  const flippedShade = require('../app/js/terrain-core.js').computeShadeGrid(flippedEast, pkg.light);
  const flippedWitness = FC.coupletWitness(flippedShade, flippedEast.grid.nx, 33,
    Array.from({ length: flippedEast.grid.nx }, (_, i) => i));
  add('负对照陷阱机理成立：翻转后在标称脊行 j=33 处偶极对比塌缩（0.908 → 0），脊会被误读为谷',
    flippedWitness.contrast < 1e-6 && cont.ridgeCouplet.east.contrast > 0.5,
    { correctEastContrast: cont.ridgeCouplet.east.contrast, flippedAtJ33Contrast: flippedWitness.contrast,
      flippedWitness });

  const allPass = assertions.every((a) => a.pass);

  const report = {
    tool: 'tools/fold_bite_check.cjs',
    generatedAt: new Date().toISOString(),
    targetPackage: PKG_REL,
    packageSha256: packageSha,
    method: 'reload artifact from disk; recompute via app/js/facet-core.js (same core as canvas)',
    assertions,
    allPass
  };
  fs.writeFileSync(path.join(VERIFY_DIR, 'fold-bite-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  const readback = {
    format: 'fold-bite-readback',
    formatVersion: 1,
    title: '折口吃图 · 可回读成件',
    generatedAt: report.generatedAt,
    package: { path: PKG_REL, id: pkg.id, format: pkg.format, sha256: packageSha },
    readback: {
      reloadedFromDisk: true,
      verifyPackageAllPass: verify.allPass,
      verifyAssertionCount: verify.checks.length,
      facetAssertionCount: assertions.length,
      allPass
    },
    bite: {
      gatePhrase: '折口吃图',
      spineAxis: 'north-south',
      spineGlobalXM: sp.spineXM,
      spineColumnF: sp.spineColF,
      biteWidthM: sp.biteWidthM,
      biteStripXMinM: sp.biteStripXMinM,
      biteStripXMaxM: sp.biteStripXMaxM,
      biteColumnsMosaic: sp.biteColumnsMosaic,
      biteColumnsByPage: sp.biteColumnsByPage,
      ridge: {
        crestRowJ: model.ridge.crestRowJ,
        crestGlobalYM: model.ridge.crestGlobalYM,
        previewRuns: model.ridge.preview.runs.map((r) => [r.colFrom, r.colTo]),
        deliveryRuns: di.runs.map((r) => [r.colFrom, r.colTo]),
        removedCrestCellCount: di.removedCrestCellCount,
        bittenCrestColumns: di.bittenCrestColumns,
        gapBetweenCentersM: di.gapBetweenCentersM,
        realInterruption: di.realInterruption
      }
    },
    plates: pkg.delivery.pages.map((pg) => {
      const isLeft = pg.id === 'foldout-left';
      const total = isLeft ? hachW.count : hachE.count;
      const eaten = isLeft ? eatenW : eatenE;
      return {
        pageId: pg.id,
        sourceFace: isLeft ? 'source.faces[0] (foldout-left / seam-west)' : 'source.faces[1] (foldout-right / seam-east)',
        plateMapAreaMm: isLeft ? input.plateCore.foldout.pages[0].mapAreaMm : input.plateCore.foldout.pages[1].mapAreaMm,
        bittenLocalCols: pg.bittenLocalCols,
        excisedCellCount: pg.excisedCellCount,
        hachureSegmentsTotal: total,
        hachureSegmentsEatenByBite: eaten,
        hachureSegmentsRemaining: total - eaten
      };
    }),
    continuity: {
      gatePhrase: cont.gatePhrase,
      light: cont.light,
      seamEdgeMaxAbsDelta: cont.seamProbe.edgeMaxAbsDelta,
      mosaicSeamMaxAbsDelta: cont.seamProbe.mosaicSeamMaxAbsDelta,
      spinePairMaxAbsDelta: cont.spinePair.maxAbsDelta,
      ridgeCouplet: cont.ridgeCouplet,
      pass: cont.pass
    },
    foldPerspective: {
      method: persp.method,
      foldAngleDeg: persp.foldAngleDeg,
      cameraDistanceM: persp.cameraDistanceM,
      crossSpineMaxStep: persp.crossSpineMaxStep,
      baselineMaxStep: persp.baselineMaxStep,
      stepRatio: persp.stepRatio,
      pass: persp.pass
    },
    reverseCheck: {
      name: 'fold-bite',
      rule: 'forbidMirrorAcrossSpine；跨页山脊印反（南北翻转）会使脊-坡明暗偶极倒置、山脊被看成谷地',
      positive: { mirrored: positive.mirrored, reasons: positive.reasons },
      negativeControlANorthSouthFlip: {
        id: controlNS.id, kind: 'north-south-reversed-east-page',
        caught: detectNS.caught, reasons: detectNS.reasons, witnesses: detectNS.witnesses
      },
      negativeControlBSpineMirror: {
        id: controlMirror.id, kind: 'mirror-across-spine-east',
        caught: detectMirror.caught, reasons: detectMirror.reasons
      },
      trapMechanism: { correctEastContrast: cont.ridgeCouplet.east.contrast, flippedAtNominalRowContrast: flippedWitness.contrast }
    },
    report: 'verify/fold-bite-report.json'
  };
  fs.writeFileSync(path.join(DELIVER_DIR, 'fold-bite-readback.json'), JSON.stringify(readback, null, 2) + '\n', 'utf8');
  console.log(`[fold-bite] wrote verify/fold-bite-report.json + ${READBACK_REL} — ${assertions.length} assertions, allPass=${allPass}`);
  if (!allPass) {
    console.error('FOLD BITE CHECK FAILED');
    process.exit(1);
  }
}

main();
