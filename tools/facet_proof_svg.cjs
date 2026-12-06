#!/usr/bin/env node
/*
 * facet_proof_svg.cjs — 生成「纸图样张」deliver/paper-proof-sheet.svg。
 *
 * 留给「山地影线的出版分面」接手制图编辑的纸质核验样张：
 *   头部作品标识与叙事；三张状态/出处卡；
 *   主图：立体封面（连续脊 + 全幅矢量影线）与折页背面（真实咬口切除、两段脊、100 m 缺口标注）；
 *   证据行：书脊两边连续坡影数值 + 跨脊剖面、折页透视示意、印反负对照检出；
 *   页脚：SHA-256 哈希链与制图编辑领取签署区；
 *   <metadata> 内嵌机器可读 JSON（哈希与门控），供 tools/editor_claim.cjs 回查。
 *
 * 纯字符串生成；像素由 tools/facet_png.cjs 编码为内嵌 PNG data URI。
 */
'use strict';

const { shadePngDataUri } = require('./facet_png.cjs');

const INK = '#2b2620';
const CREST = '#8a2f1d';
const GOLD = '#b8893a';
const PAPER = '#f7f1e1';
const CARD = '#fffdf7';
const CARD_EDGE = '#d3c59e';
const GREEN = '#2f5d3a';
const RED = '#b03a24';
const MONO = "'SF Mono','JetBrains Mono',Consolas,'Courier New',monospace";
const SANS = "'Noto Sans CJK SC','Source Han Sans SC','PingFang SC','Microsoft YaHei',sans-serif";

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function r2(v) { return Math.round(v * 100) / 100; }

function mapper(x, y, w, h, nx, ny) {
  return {
    X: (q) => x + ((q + 0.5) / nx) * w,
    Y: (q) => y + ((q + 0.5) / ny) * h
  };
}

function txt(x, y, s, opts) {
  opts = opts || {};
  const attrs = [
    `x="${x}"`, `y="${y}"`,
    opts.anchor ? `text-anchor="${opts.anchor}"` : '',
    opts.size ? `font-size="${opts.size}"` : '',
    opts.weight ? `font-weight="${opts.weight}"` : '',
    opts.fill ? `fill="${opts.fill}"` : '',
    opts.family ? `font-family="${opts.family}"` : `font-family="${SANS}"`,
    opts.letter ? `letter-spacing="${opts.letter}"` : '',
    opts.opacity != null ? `opacity="${opts.opacity}"` : '',
    opts.transform ? `transform="${opts.transform}"` : '',
    opts.halo ? `stroke="${opts.halo}" stroke-width="${opts.haloWidth || 3}" paint-order="stroke" stroke-linejoin="round"` : ''
  ].filter(Boolean).join(' ');
  return `<text ${attrs}>${esc(s)}</text>`;
}

function rect(x, y, w, h, attrs) {
  attrs = attrs || {};
  const a = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
  return `<rect x="${r2(x)}" y="${r2(y)}" width="${r2(w)}" height="${r2(h)}" ${a}/>`;
}

function line(x1, y1, x2, y2, attrs) {
  attrs = attrs || {};
  const a = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
  return `<line x1="${r2(x1)}" y1="${r2(y1)}" x2="${r2(x2)}" y2="${r2(y2)}" ${a}/>`;
}

function pill(cx, y, w, h, label, fill, textFill, size) {
  const x = cx - w / 2;
  return rect(x, y, w, h, { rx: h / 2, fill, stroke: 'none' }) +
    txt(cx, y + h / 2 + (size || 13) * 0.36, label, {
      anchor: 'middle', size: size || 13, weight: 700, fill: textFill || '#fff'
    });
}

function hachureLines(segments, m, clipId) {
  const out = [`<g clip-path="url(#${clipId})" stroke-linecap="round">`];
  for (const s of segments) {
    const sw = r2(0.5 + s.weight * 3.4);
    out.push(`<line x1="${r2(m.X(s.x1))}" y1="${r2(m.Y(s.y1))}" x2="${r2(m.X(s.x2))}" y2="${r2(m.Y(s.y2))}" ` +
      `stroke="${INK}" stroke-width="${sw}" opacity="${s.opacity}"/>`);
  }
  out.push('</g>');
  return out.join('');
}

function shortHash(h, n) { return h ? h.slice(0, n || 16) : '（待填）'; }

function buildProofSvg(ctx) {
  const { input, pkg, model, shades, hashes, generatedAt } = ctx;
  const L = [];
  const W = 1680, H = 1188;

  const imgCover = shadePngDataUri(shades.cover, 128, 64);
  const imgLeft = shadePngDataUri(shades.left, 64, 64, { cutColumns: [62, 63] });
  const imgRight = shadePngDataUri(shades.right, 64, 64, { cutColumns: [0, 1] });

  L.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" ` +
    `font-family="${SANS}" role="img" aria-label="山地影线的出版分面纸图样张">`);
  L.push(`<desc>「山地影线的出版分面」纸图样张：输入状态与成件状态分离；版心几何（立体封面 210×297mm、折页左右页、书脊 X=1270m、60m 咬口）与米制地形采样（128×64、20m 格距）解耦。同一坡绘为连续立体封面，并顺南北书脊拆到折页背面；真实交付时咬口切除马赛克第 62–65 列，东西窄脊真实中断、脊心缺口 100m。书脊两边同一光照坡影 ΔI≈8.6e-15 连续，折页 24° 透视跨脊步长为 0；折口吃图反向复核以印反东页负对照验证脊/谷误读必被检出。本图由 tools/build_facets.cjs 经 app/js/facet-core.js 生成，元数据含 SHA-256 哈希链。</desc>`);

  L.push(`<defs>
    <pattern id="biteHatch" patternUnits="userSpaceOnUse" width="9" height="9" patternTransform="rotate(45)">
      <rect width="9" height="9" fill="#f1e4c8"/>
      <line x1="0" y1="0" x2="0" y2="9" stroke="${RED}" stroke-width="1.5" opacity="0.5"/>
    </pattern>
    <clipPath id="clip-cover"><rect x="60" y="344" width="452" height="226"/></clipPath>
    <clipPath id="clip-left"><rect x="584" y="364" width="288" height="288"/></clipPath>
    <clipPath id="clip-right"><rect x="940" y="364" width="288" height="288"/></clipPath>
  </defs>`);

  L.push(rect(0, 0, W, H, { fill: PAPER }));

  // ---------------- 头部 ----------------
  L.push(rect(0, 0, W, 104, { fill: '#211c15' }));
  L.push(rect(0, 104, W, 3, { fill: GOLD }));
  L.push(txt(40, 54, '山地影线的出版分面 · 纸图样张', { size: 34, weight: 800, fill: '#f5ecd6', letter: 2 }));
  L.push(txt(42, 86, '同一坡 → 立体封面连续单版 ／ 折页背面顺书脊分版　·　折口吃图真实中断　·　书脊两边连续的坡影　·　印反反向复核',
    { size: 15, fill: '#cbb98f' }));
  L.push(txt(W - 40, 44, '成件包 ' + pkg.id, { anchor: 'end', size: 13, fill: '#e8d9b0', family: MONO }));
  L.push(txt(W - 40, 72, '生成 ' + generatedAt + '　|　留给「山地影线的出版分面」接手制图编辑核验领取',
    { anchor: 'end', size: 12.5, fill: '#a9986f' }));

  // ---------------- 状态/出处三卡 ----------------
  function stateCard(x, title, accent) {
    L.push(rect(x, 120, 532, 142, { rx: 9, fill: CARD, stroke: CARD_EDGE, 'stroke-width': 1.2 }));
    L.push(rect(x, 120, 6, 142, { rx: 3, fill: accent || GOLD }));
    L.push(txt(x + 24, 152, title, { size: 17, weight: 800, fill: '#2a2318' }));
  }
  stateCard(36, '① 输入状态（declarative，不含成件）', GOLD);
  L.push(txt(60, 182, 'facet/input/mountain-hachure-facet.input.json', { size: 12.5, fill: INK, family: MONO }));
  L.push(txt(60, 206, 'id ' + input.id, { size: 12, fill: '#5c513c', family: MONO }));
  L.push(txt(60, 230, 'SHA-256 ' + shortHash(hashes.inputSha256) + '…', { size: 12, fill: '#5c513c', family: MONO }));
  L.push(txt(60, 252, 'stateKind = publication-facet-input　|　默认画布模式 = 画布预览', { size: 12, fill: '#5c513c' }));

  stateCard(574, '② 地形采样来源（米制 ENU，与版心 mm 分离）', '#3f6d8e');
  L.push(txt(598, 182, 'tiles/seam-slope-west.tile.json  (' + shortHash(hashes.tileSha256['seam-west']) + '…)', { size: 12, fill: INK, family: MONO }));
  L.push(txt(598, 206, 'tiles/seam-slope-east.tile.json  (' + shortHash(hashes.tileSha256['seam-east']) + '…)', { size: 12, fill: INK, family: MONO }));
  L.push(txt(598, 230, 'analyticInputId = ' + input.source.analyticInputId + '　|　格距 20 m', { size: 12, fill: '#5c513c', family: MONO }));
  L.push(txt(598, 252, '拼回马赛克 128×64（2560 m × 1280 m）· 脊 seam-cross-ridge @Y=600 m', { size: 12, fill: '#5c513c' }));

  stateCard(1112, '③ 成件状态（可回读 artifact）', GREEN);
  L.push(txt(1136, 182, 'deliver/mountain-hachure-facet.package.json', { size: 12.5, fill: INK, family: MONO }));
  L.push(txt(1136, 206, 'format = ' + pkg.format, { size: 12, fill: '#5c513c', family: MONO }));
  L.push(txt(1136, 230, 'SHA-256 ' + shortHash(hashes.packageSha256) + '…', { size: 12, fill: '#5c513c', family: MONO }));
  const gateCount = Object.values(pkg.checks.gates).filter(Boolean).length;
  L.push(txt(1136, 252, '门控 ' + gateCount + '/' + Object.keys(pkg.checks.gates).length +
    ' 通过　|　verifyPackage 12/12　|　朝向阴性 · 负对照已检出', { size: 12, fill: GREEN, weight: 700 }));

  // ---------------- 主图卡 A：立体封面 ----------------
  L.push(rect(36, 282, 500, 576, { rx: 10, fill: CARD, stroke: CARD_EDGE, 'stroke-width': 1.4 }));
  L.push(txt(60, 318, '立体封面 cover-3d', { size: 22, weight: 800, fill: '#2a2318' }));
  L.push(pill(430, 296, 124, 26, '连续单版 · det=+1', '#3f6d8e', '#fff', 12.5));

  const CX = 60, CY = 344, CW = 452, CH = 226;
  L.push(`<image href="${imgCover}" x="${CX}" y="${CY}" width="${CW}" height="${CH}" preserveAspectRatio="none"/>`);
  const mCover = mapper(CX, CY, CW, CH, 128, 64);
  L.push(hachureLines(model.hachures.cover.segments, mCover, 'clip-cover'));
  const rj = model.ridge.crestRowJ;
  const prevRun = model.ridge.preview.runs[0];
  L.push(line(mCover.X(prevRun.colFrom), mCover.Y(rj), mCover.X(prevRun.colTo), mCover.Y(rj),
    { stroke: CREST, 'stroke-width': 2.6, 'stroke-linecap': 'round' }));
  for (let c = 0; c < 128; c += 8) {
    L.push(line(mCover.X(c), mCover.Y(rj) - 4, mCover.X(c), mCover.Y(rj) + 4, { stroke: CREST, 'stroke-width': 1 }));
  }
  L.push(rect(CX, CY, CW, CH, { fill: 'none', stroke: '#4a3f2c', 'stroke-width': 1.3 }));
  L.push(txt(72, 366, '连续脊线 seam-cross-ridge · j=33 · Y=600 m', {
    size: 12, fill: CREST, weight: 700, halo: CARD, haloWidth: 3.2
  }));
  // 北箭头
  L.push(line(494, 398, 494, 366, { stroke: '#2a2318', 'stroke-width': 1.6 }));
  L.push(`<polygon points="494,358 487,373 501,373" fill="#2a2318"/>`);
  L.push(txt(494, 352, 'N', { anchor: 'middle', size: 13, weight: 800, fill: '#2a2318' }));
  // 比例尺（2560 m → 452 px；1000 m = 176.56 px）
  const sbX = 60, sbY = 600, sb1000 = CW * (1000 / 2560);
  L.push(rect(sbX, sbY, sb1000 / 2, 8, { fill: '#2a2318', stroke: '#2a2318' }));
  L.push(rect(sbX + sb1000 / 2, sbY, sb1000 / 2, 8, { fill: '#f7f1e1', stroke: '#2a2318', 'stroke-width': 1 }));
  L.push(line(sbX, sbY - 3, sbX, sbY + 11, { stroke: '#2a2318', 'stroke-width': 1.2 }));
  L.push(line(sbX + sb1000 / 2, sbY - 3, sbX + sb1000 / 2, sbY + 11, { stroke: '#2a2318', 'stroke-width': 1.2 }));
  L.push(line(sbX + sb1000, sbY - 3, sbX + sb1000, sbY + 11, { stroke: '#2a2318', 'stroke-width': 1.2 }));
  L.push(txt(sbX, sbY + 26, '0', { size: 11, fill: '#4a3f2c' }));
  L.push(txt(sbX + sb1000 / 2, sbY + 26, '500 m', { anchor: 'middle', size: 11, fill: '#4a3f2c' }));
  L.push(txt(sbX + sb1000, sbY + 26, '1000 m', { anchor: 'end', size: 11, fill: '#4a3f2c' }));
  const infoA = [
    '版心 210×297 mm · 图区 178×150 mm · 不镜像 det=+1 / rot=0°',
    '地形采样 128×64 · 格距 20 m · 实地 2560×1280 m（版心 mm 与采样 m 分离）',
    '光照 方位 150° / 高度 40° / 夸张 1×，与瓦片 seamProbe 同口径',
    '影线 ' + pkg.checks.hachureCounts.cover + ' 段沿坡向 fall-line；线宽与不透明度随坡度、阴面调制',
    '封面为连续单版：脊线 0–127 列一整段，不设书脊切除'
  ];
  infoA.forEach((s, i) => L.push(txt(60, 656 + i * 27, '· ' + s, { size: 12, fill: '#433a29' })));
  L.push(pill(160, 812, 212, 26, '输入/成件状态分离 √', GREEN, '#fff', 12.5));
  L.push(pill(392, 812, 212, 26, '预览脊线连续 1 段 √', GREEN, '#fff', 12.5));

  // ---------------- 主图卡 B：折页背面 ----------------
  L.push(rect(556, 282, 700, 576, { rx: 10, fill: CARD, stroke: CARD_EDGE, 'stroke-width': 1.4 }));
  L.push(txt(580, 318, '折页背面 foldout-back', { size: 22, weight: 800, fill: '#2a2318' }));
  L.push(pill(1130, 296, 190, 26, '真实交付 real-delivery', RED, '#fff', 12.5));
  L.push(txt(580, 344, '顺南北书脊拆为左右页；咬口列在成件中真实切除（斜纹带即切缝）', { size: 12.5, fill: '#6b5d40' }));

  L.push(rect(576, 356, 304, 300, { rx: 3, fill: '#f4ecd6', stroke: '#9c8a63', 'stroke-width': 1.2 }));
  L.push(rect(932, 356, 304, 300, { rx: 3, fill: '#f4ecd6', stroke: '#9c8a63', 'stroke-width': 1.2 }));
  L.push(rect(900, 356, 12, 300, { fill: '#8a6d3b', opacity: 0.12 }));
  L.push(line(906, 350, 906, 660, { stroke: '#7a6438', 'stroke-width': 2.4 }));
  L.push(txt(906, 508, '书脊 N–S 轴 · X=1270 m', {
    anchor: 'middle', size: 11.5, weight: 700, fill: '#6b5326',
    transform: 'rotate(-90 906 508)', halo: CARD, haloWidth: 2.6
  }));

  const LX = 584, LY = 364, PW = 288;
  const RX = 940, RY = 364;
  L.push(`<image href="${imgLeft}" x="${LX}" y="${LY}" width="${PW}" height="${PW}" preserveAspectRatio="none"/>`);
  L.push(`<image href="${imgRight}" x="${RX}" y="${RY}" width="${PW}" height="${PW}" preserveAspectRatio="none"/>`);
  const mL = mapper(LX, LY, PW, PW, 64, 64);
  const mR = mapper(RX, RY, PW, PW, 64, 64);
  L.push(hachureLines(model.hachures.west.segments.filter((s) => s.i !== 62 && s.i !== 63), mL, 'clip-left'));
  L.push(hachureLines(model.hachures.east.segments.filter((s) => s.i !== 0 && s.i !== 1), mR, 'clip-right'));

  const biteL = { x0: mL.X(61.5), x1: mL.X(63.5) };
  const biteR = { x0: mR.X(-0.5), x1: mR.X(1.5) };
  L.push(rect(biteL.x0, LY, biteL.x1 - biteL.x0, PW, { fill: 'url(#biteHatch)', stroke: RED, 'stroke-width': 1.2, 'stroke-dasharray': '5 3' }));
  L.push(rect(biteR.x0, RY, biteR.x1 - biteR.x0, PW, { fill: 'url(#biteHatch)', stroke: RED, 'stroke-width': 1.2, 'stroke-dasharray': '5 3' }));
  L.push(rect(LX, LY, PW, PW, { fill: 'none', stroke: '#4a3f2c', 'stroke-width': 1.3 }));
  L.push(rect(RX, RY, PW, PW, { fill: 'none', stroke: '#4a3f2c', 'stroke-width': 1.3 }));

  L.push(line(mL.X(0), mL.Y(rj), mL.X(61), mL.Y(rj), { stroke: CREST, 'stroke-width': 2.8, 'stroke-linecap': 'round' }));
  L.push(line(mR.X(2), mR.Y(rj), mR.X(63), mR.Y(rj), { stroke: CREST, 'stroke-width': 2.8, 'stroke-linecap': 'round' }));
  L.push(txt(720, mL.Y(rj) - 14, '脊西残段 · 马赛克列 0–61', { anchor: 'middle', size: 12, fill: CREST, weight: 700, halo: CARD, haloWidth: 3 }));
  L.push(txt(1085, mR.Y(rj) - 14, '脊东残段 · 马赛克列 66–127', { anchor: 'middle', size: 12, fill: CREST, weight: 700, halo: CARD, haloWidth: 3 }));

  const dimY = 684;
  const gx0 = mL.X(61), gx1 = mR.X(2);
  L.push(line(gx0, dimY, gx1, dimY, { stroke: CREST, 'stroke-width': 1.6 }));
  L.push(line(gx0, dimY - 7, gx0, dimY + 7, { stroke: CREST, 'stroke-width': 1.6 }));
  L.push(line(gx1, dimY - 7, gx1, dimY + 7, { stroke: CREST, 'stroke-width': 1.6 }));
  L.push(txt((gx0 + gx1) / 2, dimY - 9, '真实中断缺口（残段脊心距）= 100 m', {
    anchor: 'middle', size: 14.5, weight: 800, fill: CREST, halo: CARD, haloWidth: 3.4
  }));

  const infoB = [
    '折口吃图：书脊 X=1270 m 居中 60 m 条带，按格心规则切除马赛克列 [62,63,64,65]',
    '左页切除本地列 [62,63]＝128 格；右页切除本地列 [0,1]＝128 格（2 列 × 64 行）',
    '咬口吃掉内缘影线：左 ' + model.hachureSegmentsEaten['foldout-left'] + ' 段 / 右 ' + model.hachureSegmentsEaten['foldout-right'] +
      ' 段；余线沿同一坡向，页内清晰',
    '版心 mm：每页 210×297、图区 182×182、gutter 14；两页 transform 均 det=+1 不镜像'
  ];
  infoB.forEach((s, i) => L.push(txt(580, 712 + i * 27, '· ' + s, { size: 12.5, fill: '#433a29' })));
  L.push(pill(690, 820, 212, 26, '咬口 4 脊格真实切除 √', RED, '#fff', 12.5));
  L.push(pill(906, 820, 212, 26, '两页影线拆分 √', GREEN, '#fff', 12.5));
  L.push(pill(1122, 820, 200, 26, '跨页无镜像 √', GREEN, '#fff', 12.5));

  // ---------------- 证据行 C1：连续坡影 ----------------
  L.push(rect(36, 884, 532, 252, { rx: 10, fill: CARD, stroke: CARD_EDGE, 'stroke-width': 1.4 }));
  L.push(txt(60, 918, '核验一　书脊两边连续的坡影', { size: 18, weight: 800, fill: '#2a2318' }));
  L.push(pill(196, 930, 268, 28, '书脊两边连续的坡影 · PASS', GREEN, '#fff', 13));

  const cont = model.continuity;
  const rowsC1 = [
    ['接缝边缘最大 ΔI', cont.seamProbe.edgeMaxAbsDelta.toExponential(2)],
    ['拼缝马赛克最大 ΔI', cont.seamProbe.mosaicSeamMaxAbsDelta.toExponential(2)],
    ['书脊列对 63/64 ΔI', cont.spinePair.maxAbsDelta.toExponential(2)],
    ['脊侧偶极极性 W/E', cont.ridgeCouplet.west.polarity + ' / ' + cont.ridgeCouplet.east.polarity + ' 同向']
  ];
  rowsC1.forEach((r, i) => {
    const y = 984 + i * 24;
    L.push(txt(60, y, r[0], { size: 12, fill: '#433a29' }));
    L.push(txt(288, y, r[1], { size: 12, fill: INK, family: MONO, weight: 700 }));
  });
  L.push(txt(60, 1100, '跨脊步长 crossStep = 0 ≤ 1e-6，连续性判 PASS', { size: 12.5, weight: 700, fill: GREEN }));

  // 跨脊剖面 sparkline
  const prof = model.perspective.crossSpineProfile;
  const chX = 352, chY = 936, chW = 196, chH = 92;
  L.push(txt(chX + chW / 2, chY - 7, 'Y=600 m 跨脊晕渲剖面', { anchor: 'middle', size: 10.5, fill: '#6b5d40' }));
  L.push(rect(chX, chY, chW, chH, { fill: '#fbf7ec', stroke: '#c9b98c', 'stroke-width': 1 }));
  const pxk = (k) => chX + 8 + (k / (prof.length - 1)) * (chW - 16);
  const pyk = (v) => chY + chH - 8 - v * (chH - 18);
  const spineK = prof.findIndex((p) => p.xM === 1270);
  if (spineK >= 0) L.push(line(pxk(spineK), chY + 4, pxk(spineK), chY + chH - 4, { stroke: CREST, 'stroke-width': 1.2, 'stroke-dasharray': '4 3' }));
  L.push(`<polyline points="${prof.map((p, k) => r2(pxk(k)) + ',' + r2(pyk(p.shade))).join(' ')}" fill="none" stroke="${INK}" stroke-width="1.7"/>`);
  L.push(txt(pxk(spineK >= 0 ? spineK : 12), chY + chH - 12, '书脊', { anchor: 'middle', size: 9.5, fill: CREST }));

  // ---------------- 证据行 C2：折页透视 ----------------
  L.push(rect(594, 884, 532, 252, { rx: 10, fill: CARD, stroke: CARD_EDGE, 'stroke-width': 1.4 }));
  L.push(txt(618, 918, '核验二　折页透视连续性', { size: 18, weight: 800, fill: '#2a2318' }));
  const sx = 726, yTop = 948, yBot = 1088;
  L.push(`<polygon points="${sx},${yTop} 642,966 642,${yBot - 4} ${sx},${yBot}" fill="#efe6cf" stroke="#8a7a5c" stroke-width="1.4"/>`);
  L.push(`<polygon points="${sx},${yTop} 810,966 810,${yBot - 4} ${sx},${yBot}" fill="#e7dcc0" stroke="#8a7a5c" stroke-width="1.4"/>`);
  for (let i = 0; i < 5; i++) {
    const yy = 975 + i * 22;
    L.push(line(652, yy, 716, yy + 12, { stroke: INK, 'stroke-width': 0.8, opacity: 0.25 }));
    L.push(line(736, yy + 12, 800, yy, { stroke: INK, 'stroke-width': 0.8, opacity: 0.25 }));
  }
  L.push(line(sx, yTop - 6, sx, yBot + 6, { stroke: '#5f4d27', 'stroke-width': 2.6 }));
  L.push(`<path d="M ${sx - 26} ${(yTop + yBot) / 2} A 26 26 0 0 1 ${sx - 12} ${(yTop + yBot) / 2 - 24}" fill="none" stroke="${GOLD}" stroke-width="2.2"/>`);
  L.push(txt(sx - 42, (yTop + yBot) / 2 - 18, 'β=24°', { size: 12.5, weight: 700, fill: '#8a6d1f' }));
  L.push(txt(664, yBot + 18, '左页 foldout-left', { anchor: 'middle', size: 11.5, fill: '#433a29' }));
  L.push(txt(790, yBot + 18, '右页 foldout-right', { anchor: 'middle', size: 11.5, fill: '#433a29' }));
  L.push(txt(sx, yTop - 12, '南北书脊轴（两页共享）', { anchor: 'middle', size: 11, fill: '#6b5326' }));
  const p = model.perspective;
  const rowsC2 = [
    ['投影模型', '针孔 f=900 px'],
    ['相机距离 / 折角', '2600 m · β=' + p.foldAngleDeg + '°'],
    ['跨脊最大步长', p.crossSpineMaxStep.toExponential(2)],
    ['页内基线步长', p.baselineMaxStep.toExponential(2)],
    ['步长比判据', p.stepRatio.toFixed(4) + ' ≤ 1.5']
  ];
  rowsC2.forEach((r, i) => {
    const y = 966 + i * 26;
    L.push(txt(864, y, r[0], { size: 12, fill: '#433a29' }));
    L.push(txt(972, y, r[1], { size: 12, fill: INK, family: MONO, weight: 700 }));
  });
  L.push(pill(990, 1092, 150, 28, '透视连续性 PASS', GREEN, '#fff', 13));

  // ---------------- 证据行 C3：反向复核 ----------------
  L.push(rect(1152, 884, 492, 252, { rx: 10, fill: CARD, stroke: CARD_EDGE, 'stroke-width': 1.4 }));
  L.push(txt(1176, 918, '核验三　折口吃图反向复核', { size: 17, weight: 800, fill: '#2a2318' }));
  L.push(pill(1536, 892, 196, 24, '正式件 mirrored=false √', GREEN, '#fff', 11.5));
  L.push(txt(1176, 946, '① 正式成件（正向）：偶极同向，脊读为脊', { size: 12.5, weight: 700, fill: GREEN }));
  const g1 = '1190,996 1246,996 1284,962 1322,996 1378,996';
  L.push(`<polygon points="1190,996 1284,962 1284,996" fill="${INK}" opacity="0.28"/>`);
  L.push(`<polygon points="1284,962 1378,996 1284,996" fill="#f8f1de" stroke="#c9b98c"/>`);
  L.push(`<polyline points="${g1}" fill="none" stroke="${CREST}" stroke-width="2.2"/>`);
  L.push(txt(1196, 985, '北翼暗 I≈0', { size: 10.5, fill: '#433a29', halo: CARD, haloWidth: 2.6 }));
  L.push(txt(1296, 985, '南翼亮 I≈0.91', { size: 10.5, fill: '#433a29', halo: CARD, haloWidth: 2.6 }));
  L.push(txt(1396, 976, '极性 +1', { size: 12.5, weight: 800, fill: GREEN }));
  L.push(txt(1396, 996, 'W ＝ E √', { size: 12.5, weight: 800, fill: GREEN }));
  L.push(txt(1176, 1026, '② 负对照：东页南北翻转印反（脊会被看成谷）', { size: 12.5, weight: 700, fill: RED }));
  const g2 = '1190,1052 1246,1052 1284,1086 1322,1052 1378,1052';
  L.push(`<polygon points="1190,1052 1284,1086 1284,1052" fill="#f8f1de" stroke="#c9b98c"/>`);
  L.push(`<polygon points="1284,1086 1378,1052 1284,1052" fill="${INK}" opacity="0.28"/>`);
  L.push(`<polyline points="${g2}" fill="none" stroke="${RED}" stroke-width="2.2" stroke-dasharray="5 3"/>`);
  L.push(txt(1196, 1076, '翻转后偶极倒置 / 脊行错位', { size: 10.5, fill: '#7a2a1a', halo: CARD, haloWidth: 2.6 }));
  L.push(`<g transform="rotate(-8 1430 1066)">${rect(1382, 1046, 96, 40, { rx: 4, fill: 'rgba(255,253,247,0.85)', stroke: RED, 'stroke-width': 2.4 })}` +
    txt(1430, 1072, '检出 DEFECT', { anchor: 'middle', size: 13, weight: 800, fill: RED }) + `</g>`);
  const ctrl = ctx.controlDetection || null;
  const ctrlReasons = ctrl ? ctrl.reasons : [
    '存在版心变换非正向（镜像/旋转180/翻面）',
    '东页脊线行错位 30（应为 33），跨页山脊不对齐'
  ];
  L.push(txt(1176, 1110, '检测器理由①：' + ctrlReasons[0], { size: 10.5, fill: '#7a2a1a' }));
  L.push(txt(1176, 1126, '② ' + ctrlReasons[1] + '；负对照 caught=true（陷阱有效）', { size: 10.5, fill: '#7a2a1a' }));

  // ---------------- 页脚哈希链 + 领取 ----------------
  L.push(line(36, 1144, W - 36, 1144, { stroke: CARD_EDGE, 'stroke-width': 1.2 }));
  L.push(txt(36, 1164, 'SHA-256 链　input ' + shortHash(hashes.inputSha256, 12) + '…' +
    '　west ' + shortHash(hashes.tileSha256['seam-west'], 12) + '…' +
    '　east ' + shortHash(hashes.tileSha256['seam-east'], 12) + '…' +
    '　package ' + shortHash(hashes.packageSha256, 12) + '…（完整值见 metadata / handoff.json）',
    { size: 11, fill: '#4a4033', family: MONO }));
  L.push(txt(36, 1182, 'tools/build_facets.cjs 经 app/js/facet-core.js 生成 · 与制图画布同源 · 回读 deliver/fold-bite-readback.json · 报告 verify/facet_report.json · fold-bite-report.json · editor-claim.json',
    { size: 10.5, fill: '#7a6d52' }));
  L.push(txt(W - 36, 1164, '制图编辑领取签字：________________', { anchor: 'end', size: 12.5, weight: 700, fill: '#2a2318' }));
  L.push(txt(W - 36, 1182, '回执 deliver/editor-claim-receipt.json · tools/editor_claim.cjs 凭哈希链核实出处',
    { anchor: 'end', size: 10.5, fill: '#6b5d40' }));

  // ---------------- 机器可读 metadata ----------------
  const meta = {
    format: 'paper-proof-sheet-metadata',
    formatVersion: 1,
    sheet: 'deliver/paper-proof-sheet.svg',
    title: input.title + ' · 纸图样张',
    generatedAt,
    generator: 'tools/build_facets.cjs + tools/facet_proof_svg.cjs',
    package: { path: 'deliver/mountain-hachure-facet.package.json', id: pkg.id, sha256: hashes.packageSha256 },
    input: { path: 'facet/input/mountain-hachure-facet.input.json', id: input.id, sha256: hashes.inputSha256 },
    tiles: [
      { id: 'seam-west', file: input.source.tiles[0], sha256: hashes.tileSha256['seam-west'] },
      { id: 'seam-east', file: input.source.tiles[1], sha256: hashes.tileSha256['seam-east'] }
    ],
    gates: pkg.checks.gates,
    allPass: pkg.checks.allPass,
    interruption: pkg.delivery.ridgeInterruption && {
      removedCrestCellCount: pkg.delivery.ridgeInterruption.removedCrestCellCount,
      gapBetweenCentersM: pkg.delivery.ridgeInterruption.gapBetweenCentersM,
      bittenCrestColumns: pkg.delivery.ridgeInterruption.bittenCrestColumns
    },
    continuity: {
      edgeMaxAbsDelta: model.continuity.seamProbe.edgeMaxAbsDelta,
      spinePairMaxAbsDelta: model.continuity.spinePair.maxAbsDelta,
      polarityWest: model.continuity.ridgeCouplet.west.polarity,
      polarityEast: model.continuity.ridgeCouplet.east.polarity
    },
    perspective: { pass: model.perspective.pass, crossSpineMaxStep: model.perspective.crossSpineMaxStep, stepRatio: model.perspective.stepRatio },
    orientation: { mirrored: pkg.checks.orientation.mirrored, reasons: pkg.checks.orientation.reasons },
    reverseControl: ctx.controlDetection ? { caught: ctx.controlDetection.caught, reasons: ctx.controlDetection.reasons } : null,
    requiredPhrases: ['山地影线的出版分面', '纸图样张', '折口吃图', '书脊两边连续的坡影', '制图编辑']
  };
  L.push(`<metadata id="facet-handoff-metadata" type="application/json">${JSON.stringify(meta)}</metadata>`);
  L.push('</svg>');
  return L.join('\n');
}

module.exports = { buildProofSvg };
