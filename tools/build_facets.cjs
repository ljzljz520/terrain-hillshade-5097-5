#!/usr/bin/env node
/*
 * build_facets.cjs — 「山地影线的出版分面」成件构建器。
 *
 * 链路（输入状态 → 成件状态）：
 *   facet/input/mountain-hachure-facet.input.json（声明式输入）
 *     + tiles/seam-slope-west|east.tile.json（确定性解析地形来源）
 *       → app/js/facet-core.js（与制图画布同源的 UMD 核心）
 *       → deliver/mountain-hachure-facet.package.json（可回读成件包，内嵌完整输入规格与地形）
 *       → deliver/paper-proof-sheet.svg（纸图样张，内嵌晕渲 PNG / 矢量影线 / 证据 / 哈希元数据）
 *       → deliver/handoff.json（留给接手制图编辑的机器可读交接清单）
 *
 * 哈希在序列化前填入输入/瓦片引用；包文件写完后再算包哈希供样张 metadata 与交接使用。
 * 运行：node tools/build_facets.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FC = require('../app/js/facet-core.js');
const TC = require('../app/js/terrain-core.js');
const { buildProofSvg } = require('./facet_proof_svg.cjs');

const ROOT = path.resolve(__dirname, '..');
const INPUT_PATH = path.join(ROOT, 'facet', 'input', 'mountain-hachure-facet.input.json');
const DELIVER_DIR = path.join(ROOT, 'deliver');
const PACKAGE_PATH = path.join(DELIVER_DIR, 'mountain-hachure-facet.package.json');
const PROOF_PATH = path.join(DELIVER_DIR, 'paper-proof-sheet.svg');
const HANDOFF_PATH = path.join(DELIVER_DIR, 'handoff.json');

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha256File(absPath) {
  return sha256Bytes(fs.readFileSync(absPath));
}
function rel(p) { return path.relative(ROOT, p).split(path.sep).join('/'); }

function main() {
  fs.mkdirSync(DELIVER_DIR, { recursive: true });

  const input = JSON.parse(fs.readFileSync(INPUT_PATH, 'utf8'));
  if (input.format !== 'mountain-hachure-facet-input') {
    throw new Error('输入文件格式标识不符：' + input.format);
  }

  const tilePaths = input.source.tiles.map((f) => path.join(ROOT, f));
  const tiles = tilePaths.map((p) => JSON.parse(fs.readFileSync(p, 'utf8')));
  const [west, east] = tiles;

  const inputSha = sha256File(INPUT_PATH);
  const tileSha = {
    [west.id]: sha256File(tilePaths[0]),
    [east.id]: sha256File(tilePaths[1])
  };

  console.log('[build-facets] 输入状态：' + rel(INPUT_PATH) + ' sha256=' + inputSha.slice(0, 16) + '…');
  console.log('[build-facets] 来源瓦片：' + input.source.tiles.join(', '));

  const model = FC.buildFacetModel(input, west, east);
  if (!model.allPass) {
    throw new Error('FacetModel 门控未全部通过：' + JSON.stringify(model.gates));
  }
  console.log('[build-facets] 模型门控全部通过：' + Object.keys(model.gates).length + ' 项');
  console.log('[build-facets] 山脊中断：removed=' + model.ridge.delivery.removedCrestCellCount +
    ' gapM=' + model.ridge.delivery.gapBetweenCentersM +
    ' runs=' + JSON.stringify(model.ridge.delivery.runs.map((r) => [r.colFrom, r.colTo])));

  const pkg = FC.buildPackage(input, west, east, model);
  pkg.inputRef.sha256 = inputSha;
  pkg.source.tiles[0].sha256 = tileSha[west.id];
  pkg.source.tiles[1].sha256 = tileSha[east.id];

  // 构建期自校验（磁盘回读校验由 tools/run_facet_checks.cjs 再做一次）。
  const selfVerify = FC.verifyPackage(pkg);
  if (!selfVerify.allPass) {
    const failed = selfVerify.checks.filter((c) => !c.pass).map((c) => c.name);
    throw new Error('成件包自回读校验失败：' + failed.join('；'));
  }
  console.log('[build-facets] verifyPackage ' + selfVerify.checks.length + '/' + selfVerify.checks.length + ' 断言通过');

  const control = FC.buildReversedControl(pkg);
  const controlDetection = FC.detectPrintOrientation(control);
  if (!controlDetection.caught) {
    throw new Error('反向复核负对照未被检出，折口吃图复核陷阱失效');
  }
  console.log('[build-facets] 反向复核负对照已检出：' + controlDetection.reasons.join(' / '));

  const pkgBytes = Buffer.from(JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  fs.writeFileSync(PACKAGE_PATH, pkgBytes);
  const packageSha = sha256Bytes(pkgBytes);
  console.log('[build-facets] 写出成件包：' + rel(PACKAGE_PATH) + ' (' + pkgBytes.length + ' bytes) sha256=' + packageSha.slice(0, 16) + '…');

  const generatedAt = new Date().toISOString();
  const shadeLeft = TC.computeShadeGrid(west, input.light);
  const shadeRight = TC.computeShadeGrid(east, input.light);

  const svg = buildProofSvg({
    input, pkg, model,
    shades: { cover: model.shadeMosaic, left: shadeLeft, right: shadeRight },
    hashes: { inputSha256: inputSha, tileSha256: tileSha, packageSha256: packageSha },
    controlDetection,
    generatedAt
  });
  fs.writeFileSync(PROOF_PATH, svg, 'utf8');
  const proofSha = sha256File(PROOF_PATH);
  console.log('[build-facets] 写出纸图样张：' + rel(PROOF_PATH) + ' (' + svg.length + ' chars) sha256=' + proofSha.slice(0, 16) + '…');

  const handoff = {
    format: 'mountain-hachure-facet-handoff',
    formatVersion: 1,
    id: 'mountain-hachure-facet-handoff-v1',
    title: '「山地影线的出版分面」机器可读交接清单',
    predecessor: { task: '山体晕渲（hillshade）', core: 'app/js/terrain-core.js', tilePipeline: 'tools/build_tiles.py' },
    successorTask: '山地影线的出版分面',
    addressedTo: input.addressedTo,
    generatedAt: generatedAt,
    stateSeparation: {
      inputState: 'facet/input/mountain-hachure-facet.input.json —— 仅声明地形来源/光照/版心/咬口/分面编排',
      artifactState: 'deliver/mountain-hachure-facet.package.json —— 派生成件，内嵌输入规格、马赛克与左右页高程、影线统计、门控与核验',
      readback: '成件包可被 app/js/facet-core.js verifyPackage 离线回读，也可在制图画布交付台重新打开'
    },
    canvas: {
      page: 'app/index.html',
      directUrl: 'app/index.html?facet=1',
      deskButton: '#facetDeskBtn（出版分面 · 交付台）',
      hooks: 'window.__FACET__（whenReady/getState/setMode/setView/openPackageUrl/loadPackageObject/verify）',
      sameWork: '交付台默认加载 deliver/mountain-hachure-facet.package.json；导出包可经“打开成件包”回灌，模式/视图状态持久化于 localStorage facet-desk-state-v1'
    },
    commands: {
      build: 'node tools/build_facets.cjs',
      facetChecks: 'node tools/run_facet_checks.cjs',
      foldBiteCheck: 'node tools/fold_bite_check.cjs',
      editorClaim: 'node tools/editor_claim.cjs',
      e2e: 'node tools/e2e_facet.mjs',
      all: 'bash tools/run_verify.sh'
    },
    bundle: [
      { role: 'input-state', path: rel(INPUT_PATH), sha256: inputSha, stateKind: input.stateKind },
      { role: 'source-tile-west', path: input.source.tiles[0], sha256: tileSha[west.id], id: west.id },
      { role: 'source-tile-east', path: input.source.tiles[1], sha256: tileSha[east.id], id: east.id },
      { role: 'artifact-package', path: rel(PACKAGE_PATH), sha256: packageSha, format: pkg.format, stateKind: pkg.stateKind },
      { role: 'paper-proof-sheet', path: rel(PROOF_PATH), sha256: proofSha, mimeType: 'image/svg+xml' },
      { role: 'fold-bite-readback', path: 'deliver/fold-bite-readback.json', producedBy: 'tools/fold_bite_check.cjs', sha256: null },
      { role: 'editor-claim-receipt', path: 'deliver/editor-claim-receipt.json', producedBy: 'tools/editor_claim.cjs', sha256: null },
      { role: 'facet-report', path: 'verify/facet_report.json', producedBy: 'tools/run_facet_checks.cjs', sha256: null },
      { role: 'fold-bite-report', path: 'verify/fold-bite-report.json', producedBy: 'tools/fold_bite_check.cjs', sha256: null },
      { role: 'editor-claim-report', path: 'verify/editor-claim.json', producedBy: 'tools/editor_claim.cjs', sha256: null },
      { role: 'facet-e2e-report', path: 'verify/facet_e2e_report.json', producedBy: 'tools/e2e_facet.mjs', sha256: null }
    ],
    keyFacts: {
      spineGlobalXM: model.spine.spineXM,
      spineColumnF: model.spine.spineColF,
      biteWidthM: model.spine.biteWidthM,
      biteColumnsMosaic: model.spine.biteColumnsMosaic,
      biteColumnsByPage: model.spine.biteColumnsByPage,
      previewRidgeRuns: model.ridge.preview.runs.map((r) => [r.colFrom, r.colTo]),
      deliveryRidgeRuns: model.ridge.delivery.runs.map((r) => [r.colFrom, r.colTo]),
      removedCrestCellCount: model.ridge.delivery.removedCrestCellCount,
      gapBetweenCentersM: model.ridge.delivery.gapBetweenCentersM,
      hachureCounts: pkg.checks.hachureCounts,
      hachureSegmentsEaten: model.hachureSegmentsEaten,
      continuityMaxDelta: {
        edge: model.continuity.seamProbe.edgeMaxAbsDelta,
        mosaic: model.continuity.seamProbe.mosaicSeamMaxAbsDelta,
        spinePair: model.continuity.spinePair.maxAbsDelta
      },
      foldPerspective: { pass: model.perspective.pass, crossSpineMaxStep: model.perspective.crossSpineMaxStep, stepRatio: model.perspective.stepRatio },
      orientation: { mirrored: pkg.checks.orientation.mirrored },
      reverseControlCaught: controlDetection.caught
    },
    gates: model.gates,
    verifyPackageAssertions: selfVerify.checks.length,
    allPass: pkg.checks.allPass
  };
  fs.writeFileSync(HANDOFF_PATH, JSON.stringify(handoff, null, 2) + '\n', 'utf8');
  console.log('[build-facets] 写出交接清单：' + rel(HANDOFF_PATH));
  console.log('[build-facets] DONE — gates allPass=' + pkg.checks.allPass);
}

main();
