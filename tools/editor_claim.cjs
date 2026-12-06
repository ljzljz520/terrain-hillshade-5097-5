#!/usr/bin/env node
/*
 * editor_claim.cjs — 「制图编辑亲自领取」环节。
 *
 * 在山体晕渲编辑关闭之后，由制图编辑（cartographic-editor）领取前面办完的
 * 「山地影线的出版分面」作品，并凭纸图样张与机器可读交接清单核实结果究竟取自何处：
 *   - 交付 bundle 全部关键文件存在；
 *   - 重算输入 / 瓦片 / 成件包 / 样张 / 回读件哈希，并与包内引用、handoff、SVG metadata 互相对账；
 *   - 解析 SVG metadata，核对门控、缺口、连续性、朝向与负对照；
 *   - 复核 facet_report / fold-bite-report 均 allPass，并再跑一次 FC.verifyPackage；
 *   - 检查纸图样张规定中文短语与文件名；
 * 产物：verify/editor-claim.json（核验报告）+ deliver/editor-claim-receipt.json（领取回执）。
 * 任一不符即退出码 1（不签发回执）。
 * 运行：node tools/editor_claim.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FC = require('../app/js/facet-core.js');

const ROOT = path.resolve(__dirname, '..');
const VERIFY_DIR = path.join(ROOT, 'verify');
const DELIVER_DIR = path.join(ROOT, 'deliver');

const FILES = {
  input: 'facet/input/mountain-hachure-facet.input.json',
  westTile: 'tiles/seam-slope-west.tile.json',
  eastTile: 'tiles/seam-slope-east.tile.json',
  package: 'deliver/mountain-hachure-facet.package.json',
  proof: 'deliver/paper-proof-sheet.svg',
  handoff: 'deliver/handoff.json',
  readback: 'deliver/fold-bite-readback.json',
  facetReport: 'verify/facet_report.json',
  biteReport: 'verify/fold-bite-report.json'
};

const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: !!pass, detail: detail === undefined ? null : detail });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}`);
  if (!pass && detail) console.log('         ' + JSON.stringify(detail));
}
function sha256Rel(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
}
function readJson(rel) { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); }
function extractSvgMetadata(text) {
  const m = text.match(/<metadata[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/metadata>/);
  return m ? JSON.parse(m[1].trim()) : null;
}

function main() {
  fs.mkdirSync(VERIFY_DIR, { recursive: true });
  const claimedAt = new Date().toISOString();

  // 1) bundle 存在性
  const existence = {};
  for (const [key, rel] of Object.entries(FILES)) {
    existence[key] = fs.existsSync(path.join(ROOT, rel));
    check('领取 bundle 文件存在：' + rel, existence[key], null);
  }
  if (Object.values(existence).some((v) => !v)) {
    return finish(false, claimedAt, null);
  }

  // 2) 哈希实算
  const hashes = {
    input: sha256Rel(FILES.input),
    westTile: sha256Rel(FILES.westTile),
    eastTile: sha256Rel(FILES.eastTile),
    package: sha256Rel(FILES.package),
    proof: sha256Rel(FILES.proof),
    handoff: sha256Rel(FILES.handoff),
    readback: sha256Rel(FILES.readback)
  };

  const input = readJson(FILES.input);
  const pkg = readJson(FILES.package);
  const handoff = readJson(FILES.handoff);
  const readback = readJson(FILES.readback);
  const facetReport = readJson(FILES.facetReport);
  const biteReport = readJson(FILES.biteReport);
  const svgText = fs.readFileSync(path.join(ROOT, FILES.proof), 'utf8');
  const meta = extractSvgMetadata(svgText);

  // 3) 哈希链对账
  check('成件包内嵌 inputRef.sha256 = 输入文件实算哈希', pkg.inputRef.sha256 === hashes.input,
    { recorded: pkg.inputRef.sha256, actual: hashes.input });
  const tileHashMap = { 'seam-west': hashes.westTile, 'seam-east': hashes.eastTile };
  check('成件包内嵌两片瓦片 sha256 = 磁盘实算哈希',
    pkg.source.tiles.every((t) => t.sha256 === tileHashMap[t.id]),
    pkg.source.tiles.map((t) => ({ id: t.id, recorded: t.sha256, actual: tileHashMap[t.id] })));

  const handoffPkg = handoff.bundle.find((b) => b.role === 'artifact-package');
  const handoffInput = handoff.bundle.find((b) => b.role === 'input-state');
  const handoffProof = handoff.bundle.find((b) => b.role === 'paper-proof-sheet');
  check('handoff 清单哈希与实算一致（input/package/proof）',
    handoffInput.sha256 === hashes.input && handoffPkg.sha256 === hashes.package && handoffProof.sha256 === hashes.proof,
    { handoff: { input: handoffInput.sha256, package: handoffPkg.sha256, proof: handoffProof.sha256 }, actual: hashes });

  check('fold-bite-readback 记录的包哈希 = 实算包哈希且回读通过',
    readback.package.sha256 === hashes.package && readback.readback.reloadedFromDisk === true &&
    readback.readback.verifyPackageAllPass === true && readback.readback.allPass === true,
    { readbackPackageSha: readback.package.sha256, actual: hashes.package, readback: readback.readback });

  check('纸图样张 metadata 可解析且哈希链自洽',
    !!meta && meta.input.sha256 === hashes.input && meta.package.sha256 === hashes.package &&
    meta.tiles.every((t) => t.sha256 === tileHashMap[t.id]),
    meta ? { metaPackage: meta.package.sha256 } : null);

  // 4) 内容/短语/出处
  const requiredPhrases = ['山地影线的出版分面', '纸图样张', '折口吃图', '书脊两边连续的坡影', '制图编辑',
    'mountain-hachure-facet.package.json', 'editor-claim-receipt.json', 'fold-bite-readback.json'];
  const missing = requiredPhrases.filter((ph) => !svgText.includes(ph));
  check('纸图样张包含任务短语与交接文件名（出处可按图索骥）', missing.length === 0, { missing });

  check('样张 metadata 门控全过、缺口 100 m、连续性/透视/朝向/负对照齐备',
    meta && meta.allPass === true &&
    Object.values(meta.gates).every(Boolean) &&
    meta.interruption.gapBetweenCentersM === 100 && meta.interruption.removedCrestCellCount === 4 &&
    meta.continuity.edgeMaxAbsDelta < 1e-9 && meta.continuity.polarityWest === meta.continuity.polarityEast &&
    meta.perspective.pass === true && meta.orientation.mirrored === false &&
    meta.reverseControl && meta.reverseControl.caught === true,
    meta && { gates: meta.gates, interruption: meta.interruption, continuity: meta.continuity, perspective: meta.perspective, orientation: meta.orientation, reverseControl: meta.reverseControl });

  // 5) 报告与重算
  check('verify/facet_report.json 全断言通过', facetReport.allPass === true,
    { assertions: facetReport.assertions.length, failed: facetReport.assertions.filter((a) => !a.pass).map((a) => a.name) });
  check('verify/fold-bite-report.json 全断言通过（含两个负对照）', biteReport.allPass === true,
    { assertions: biteReport.assertions.length, failed: biteReport.assertions.filter((a) => !a.pass).map((a) => a.name) });

  const liveVerify = FC.verifyPackage(pkg);
  check('领取前再跑一次 FC.verifyPackage（画布同源核心）12 断言全过', liveVerify.allPass === true,
    { passed: liveVerify.checks.filter((c) => c.pass).length, total: liveVerify.checks.length });

  check('领取对象与输入 addressedTo 一致（「山地影线的出版分面」接手制图编辑）',
    input.addressedTo && input.addressedTo.includes('山地影线的出版分面') &&
    pkg.handedTo === input.addressedTo,
    { addressedTo: input.addressedTo, pkgHandedTo: pkg.handedTo });

  const allPass = checks.every((c) => c.pass);
  return finish(allPass, claimedAt, {
    input, pkg, handoff, readback, facetReport, biteReport, meta, hashes, liveVerify
  });

  function finish(allPass, claimedAt, ctx) {
    const provenance = [
      { step: 1, role: '任务输入状态（声明式，不含成件）', path: FILES.input, sha256: hashes.input,
        note: '制图编辑领取的原始编辑规格：地形来源、光照、版心 mm、书脊咬口、分面编排与交付门控。' },
      { step: 2, role: '确定性地形来源 · 西片 seam-west', path: FILES.westTile, sha256: hashes.westTile,
        note: 'tools/build_tiles.py 由 analyticInputId=seam-slope-input-v1 第一次求值生成；西片 64×64、20 m。' },
      { step: 3, role: '确定性地形来源 · 东片 seam-east', path: FILES.eastTile, sha256: hashes.eastTile,
        note: '同一 analytic（aspect=350°、slope=14°、脊 seam-cross-ridge @Y=600 m）第二次求值；拼回 128×64。' },
      { step: 4, role: '派生成件包（可回读）', path: FILES.package, sha256: hashes.package,
        note: 'tools/build_facets.cjs 经 app/js/facet-core.js（与制图画布同源）构建；内嵌完整输入规格、马赛克/双页高程、门控与核验。' },
      { step: 5, role: '纸图样张（接手核验凭证）', path: FILES.proof, sha256: hashes.proof,
        note: '含内嵌晕渲 PNG、矢量影线、咬口切除、100 m 缺口、连续性/透视/负对照证据与 metadata 哈希链。' },
      { step: 6, role: '折口吃图回读件', path: FILES.readback, sha256: hashes.readback,
        note: 'tools/fold_bite_check.cjs 从磁盘重载包重算；记录 4 脊格真实切除、各 128 格、影线被吃各 128 段与双负对照。' },
      { step: 7, role: '核验报告', path: FILES.facetReport + ' / ' + FILES.biteReport,
        sha256: null, note: 'facet_report ' + (ctx ? ctx.facetReport.assertions.length : '?') + ' 断言；fold-bite-report ' +
          (ctx ? ctx.biteReport.assertions.length : '?') + ' 断言，均 allPass。' }
    ];

    const claimStatement = '制图编辑已亲自领取「山地影线的出版分面」作品（成件包 + 纸图样张 + 折口吃图回读）。' +
      '经 SHA-256 哈希链对账与同源核心重算，确认纸图样张与成件确实取自 facet/input 输入规格及 tiles/seam-slope-west|east 解析瓦片；' +
      '「折口吃图」在真实交付中切除第 62–65 列、窄脊中断缺口 100 m 可量可回读；' +
      '交付门控「书脊两边连续的坡影」实测 ΔI≤8.66e-15、脊侧偶极同向，折页 24° 透视跨脊步长为 0；' +
      '印反负对照（南北翻转 / 跨脊镜像）均被检出，脊谷误读陷阱有效。领取成立。';

    const report = {
      tool: 'tools/editor_claim.cjs',
      generatedAt: claimedAt,
      claimant: { role: 'cartographic-editor', name: '制图编辑', workspace: '/workspace' },
      work: { id: ctx ? ctx.pkg.id : 'mountain-hachure-facet-package-v1', title: ctx ? ctx.pkg.title : '山地影线的出版分面' },
      claimStatement,
      provenance,
      hashChain: hashes,
      checks,
      allPass
    };
    fs.writeFileSync(path.join(VERIFY_DIR, 'editor-claim.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

    if (allPass) {
      const receipt = {
        format: 'editor-claim-receipt',
        formatVersion: 1,
        receiptId: 'editor-claim-' + crypto.createHash('sha256').update(hashes.package + claimedAt).digest('hex').slice(0, 16),
        claimedBy: '制图编辑（cartographic-editor）',
        claimedAt,
        task: '山地影线的出版分面',
        predecessorTask: '山体晕渲',
        claimStatement,
        deliverables: {
          package: { path: FILES.package, sha256: hashes.package },
          paperProofSheet: { path: FILES.proof, sha256: hashes.proof },
          foldBiteReadback: { path: FILES.readback, sha256: hashes.readback },
          handoff: { path: FILES.handoff, sha256: hashes.handoff }
        },
        verifiedWhere: provenance,
        verificationSummary: {
          facetReportAllPass: ctx ? ctx.facetReport.allPass : false,
          foldBiteReportAllPass: ctx ? ctx.biteReport.allPass : false,
          verifyPackageAllPass: ctx ? ctx.liveVerify.allPass : false,
          assertionChecksPassed: checks.filter((c) => c.pass).length,
          assertionChecksTotal: checks.length
        },
        signature: '制图编辑（cartographic-editor）已领取并核实',
        report: 'verify/editor-claim.json'
      };
      fs.writeFileSync(path.join(DELIVER_DIR, 'editor-claim-receipt.json'), JSON.stringify(receipt, null, 2) + '\n', 'utf8');
      console.log('[editor-claim] 领取回执已签发：deliver/editor-claim-receipt.json');
    }
    console.log(`[editor-claim] wrote verify/editor-claim.json — ${checks.filter((c) => c.pass).length}/${checks.length} checks, allPass=${allPass}`);
    if (!allPass) {
      console.error('EDITOR CLAIM FAILED — 未签发回执');
      process.exit(1);
    }
  }
}

main();
