#!/usr/bin/env node
/*
 * run_facet_checks.cjs — 出版分面成件的第一层机器核验：
 *   从磁盘重新读取 deliver/mountain-hachure-facet.package.json（真实回读路径），
 *   用与画布同源的 app/js/facet-core.js 重算全部 12 项断言，
 *   并核对 SHA-256 哈希链（输入 / 瓦片 / 交接清单 / 样张 metadata）。
 * 产物：verify/facet_report.json（assertions[] + allPass）。
 * 运行：node tools/run_facet_checks.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FC = require('../app/js/facet-core.js');

const ROOT = path.resolve(__dirname, '..');
const VERIFY_DIR = path.join(ROOT, 'verify');
const DELIVER_DIR = path.join(ROOT, 'deliver');
const INPUT_REL = 'facet/input/mountain-hachure-facet.input.json';
const PKG_REL = 'deliver/mountain-hachure-facet.package.json';
const SVG_REL = 'deliver/paper-proof-sheet.svg';
const HANDOFF_REL = 'deliver/handoff.json';

function sha256File(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
}

const assertions = [];
function add(name, pass, detail) {
  assertions.push({ name, pass: !!pass, detail: detail === undefined ? null : detail });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}`);
  if (!pass && detail) console.log('         ' + JSON.stringify(detail));
}

function extractSvgMetadata(svgText) {
  const m = svgText.match(/<metadata[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/metadata>/);
  if (!m) return null;
  return JSON.parse(m[1].replace(/^<!\[CDATA\[|\\\]\]>$/g, '').trim());
}

function main() {
  fs.mkdirSync(VERIFY_DIR, { recursive: true });

  const packagePath = path.join(DELIVER_DIR, 'mountain-hachure-facet.package.json');
  add('成件包文件存在', fs.existsSync(packagePath), { path: PKG_REL });
  const pkgBytes = fs.readFileSync(packagePath);
  const packageSha = crypto.createHash('sha256').update(pkgBytes).digest('hex');
  const pkg = JSON.parse(pkgBytes.toString('utf8'));
  add('成件包格式标识与状态种类',
    pkg.format === 'mountain-hachure-publication-facet' && pkg.stateKind === 'publication-facet-artifact',
    { format: pkg.format, stateKind: pkg.stateKind });

  const verify = FC.verifyPackage(pkg);
  verify.checks.forEach((c) => add('回读重算：' + c.name, c.pass, c.detail));

  // ---- 哈希链 ----
  const inputSha = sha256File(INPUT_REL);
  add('包内 inputRef.sha256 与输入文件一致', pkg.inputRef && pkg.inputRef.sha256 === inputSha,
    { packageRecorded: pkg.inputRef && pkg.inputRef.sha256, recomputed: inputSha });

  const tileHashOk = pkg.source.tiles.every((t) => {
    const actual = sha256File(t.file);
    return t.sha256 === actual;
  });
  const tileHashes = {};
  pkg.source.tiles.forEach((t) => { tileHashes[t.id] = sha256File(t.file); });
  add('包内两片来源瓦片 sha256 与磁盘文件一致', tileHashOk, tileHashes);

  const handoff = JSON.parse(fs.readFileSync(path.join(DELIVER_DIR, 'handoff.json'), 'utf8'));
  const handoffPkg = handoff.bundle.find((b) => b.role === 'artifact-package');
  const handoffInput = handoff.bundle.find((b) => b.role === 'input-state');
  add('交接清单记录的包/输入哈希与实算一致',
    handoffPkg && handoffPkg.sha256 === packageSha && handoffInput && handoffInput.sha256 === inputSha,
    { handoffPackageSha: handoffPkg && handoffPkg.sha256, packageSha, handoffInputSha: handoffInput && handoffInput.sha256, inputSha });
  add('交接清单门控全过且关键事实（缺口 100 m）正确',
    handoff.allPass === true && handoff.keyFacts.gapBetweenCentersM === 100 &&
    handoff.keyFacts.biteColumnsMosaic.join(',') === '62,63,64,65',
    { allPass: handoff.allPass, gap: handoff.keyFacts.gapBetweenCentersM, bite: handoff.keyFacts.biteColumnsMosaic });

  const svgText = fs.readFileSync(path.join(DELIVER_DIR, 'paper-proof-sheet.svg'), 'utf8');
  const meta = extractSvgMetadata(svgText);
  add('纸图样张含机器可读 metadata 且 JSON 可解析', !!meta, { sheet: SVG_REL });
  if (meta) {
    add('样张 metadata 哈希链与实算一致（input/tiles/package）',
      meta.input.sha256 === inputSha && meta.package.sha256 === packageSha &&
      meta.tiles.every((t) => tileHashes[t.id] === t.sha256),
      { metaPackage: meta.package.sha256, packageSha });
    add('样张 metadata 门控全过、缺口 100 m、朝向阴性、负对照已检出',
      meta.allPass === true && meta.interruption.gapBetweenCentersM === 100 &&
      meta.orientation.mirrored === false && meta.reverseControl && meta.reverseControl.caught === true,
      { gates: meta.gates, interruption: meta.interruption, orientation: meta.orientation, reverseControl: meta.reverseControl });
    const phrases = ['山地影线的出版分面', '纸图样张', '折口吃图', '书脊两边连续的坡影', '制图编辑'];
    const missing = phrases.filter((ph) => !svgText.includes(ph));
    add('样张正文包含全部规定中文短语', missing.length === 0, { missing });
  }
  add('样张 SVG 为合法 XML（由构建器写出且含 </svg> 闭合）', svgText.trimEnd().endsWith('</svg>'), { chars: svgText.length });

  const allPass = assertions.every((a) => a.pass) && verify.allPass;
  const report = {
    tool: 'tools/run_facet_checks.cjs',
    core: 'app/js/facet-core.js + app/js/terrain-core.js',
    generatedAt: new Date().toISOString(),
    target: { input: INPUT_REL, package: PKG_REL, proofSheet: SVG_REL, handoff: HANDOFF_REL },
    hashes: { inputSha256: inputSha, packageSha256: packageSha, tileSha256: tileHashes },
    packageVerify: { allPass: verify.allPass, checkCount: verify.checks.length },
    metrics: verify.metrics,
    assertions,
    allPass
  };
  fs.writeFileSync(path.join(VERIFY_DIR, 'facet_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`[facet-checks] wrote verify/facet_report.json — ${assertions.length} assertions, allPass=${allPass}`);
  if (!allPass) {
    console.error('FACET CHECKS FAILED');
    process.exit(1);
  }
}

main();
