#!/usr/bin/env node
/*
 * e2e_facet.mjs — 真实 Chromium 端到端核验「山地影线的出版分面」交付台：
 *   启动 tools/serve.cjs（默认 8124）→ 打开 app/index.html?facet=1 →
 *   交付台自动打开并回读 deliver/mountain-hachure-facet.package.json →
 *   七门控/侧栏事实/与磁盘包计数一致 →
 *   画布预览 ↔ 真实交付切换，咬口带像素级变化 + 100 m 缺口文案 →
 *   立体封面视图 → 制图编辑领取面板（20 项哈希链出处 + 7 步 provenance）→
 *   导出成件包（canvasSession= delivery/fold）→ 下载 → 经文件输入重开，
 *   断言 mode/view 恢复为 delivery/fold 且同源 verifyPackage 全过 →
 *   直接打开 paper-proof-sheet.svg 截图并核对规定短语 →
 *   主画布 #tileSelect 仍为 5 项（回归保护）→ 控制台无应用级错误。
 * 产物： verify/facet_e2e_report.json + verify/facet-e2e-*.png + verify/facet-downloads/。
 *
 * 运行： node tools/e2e_facet.mjs   （可用 E2E_PORT 覆盖端口、CHROME_BIN 指定 Chrome）
 */
import puppeteer from 'puppeteer';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERIFY = path.join(ROOT, 'verify');
const DELIVER = path.join(ROOT, 'deliver');
const PORT = Number(process.env.E2E_PORT || 8124);
const BASE = `http://127.0.0.1:${PORT}/app/index.html?facet=1`;
const SVG_URL = `http://127.0.0.1:${PORT}/deliver/paper-proof-sheet.svg`;
const SHOT = (name) => path.join(VERIFY, `facet-e2e-${name}.png`);

fs.mkdirSync(VERIFY, { recursive: true });
const dlDir = path.join(VERIFY, 'facet-downloads');
fs.rmSync(dlDir, { recursive: true, force: true });
fs.mkdirSync(dlDir, { recursive: true });
for (const f of fs.readdirSync(VERIFY).filter((n) => n.startsWith('facet-e2e-') && n.endsWith('.png'))) {
  fs.rmSync(path.join(VERIFY, f), { force: true });
}

const checks = [];
function check(name, cond, detail) {
  checks.push({ name, pass: !!cond, detail: detail === undefined ? null : detail });
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'serve.cjs'), String(PORT)], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    child.on('error', reject);
    const deadline = Date.now() + 8000;
    (async function poll() {
      while (Date.now() < deadline) {
        try {
          const r = await fetch(BASE, { cache: 'no-store' });
          if (r.ok) return resolve(child);
        } catch (_) { /* 服务器尚未起来 */ }
        await sleep(120);
      }
      reject(new Error('static server did not start:\n' + log));
    })();
  });
}

async function canvasFullStats(page) {
  return page.evaluate(() => {
    const c = document.getElementById('facetCanvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let min = 255, max = 0, sum = 0, dark = 0;
    for (let k = 0; k < d.length; k += 4) {
      const v = (d[k] + d[k + 1] + d[k + 2]) / 3;
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      if (v < 90) dark++;
    }
    return { width: c.width, height: c.height, min: Math.round(min), max: Math.round(max),
      mean: Math.round((sum / (d.length / 4)) * 10) / 10, darkPixels: dark };
  });
}

function pickChrome() {
  const homeDir = process.env.HOME || '/home/node';
  const localCft = path.join(homeDir, '.local', 'chrome-cft-arm64', 'chrome-linux-arm64', 'chrome');
  const localPrefix = path.join(homeDir, '.local', 'chromium-arm64');
  const launchOpts = {
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--disable-gpu', '--force-color-profile=srgb', '--lang=zh-CN']
  };
  if (process.env.CHROME_BIN) {
    launchOpts.executablePath = process.env.CHROME_BIN;
  } else if (fs.existsSync(localCft)) {
    launchOpts.executablePath = localCft;
  }
  if (launchOpts.executablePath && fs.existsSync(localPrefix)) {
    const libDirs = [
      path.join(localPrefix, 'lib', 'aarch64-linux-gnu'),
      path.join(localPrefix, 'usr', 'lib', 'aarch64-linux-gnu'),
      path.join(localPrefix, 'lib'),
      path.join(localPrefix, 'usr', 'lib'),
      path.dirname(launchOpts.executablePath)
    ].filter((d) => fs.existsSync(d));
    launchOpts.env = {
      ...process.env,
      LD_LIBRARY_PATH: libDirs.join(':') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : ''),
      FONTCONFIG_FILE: path.join(localPrefix, 'etc', 'fonts', 'fonts.conf')
    };
  }
  return launchOpts;
}

async function waitDownload(pattern, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const files = fs.readdirSync(dlDir).filter((f) => pattern.test(f));
    if (files.length) {
      const p = path.join(dlDir, files[0]);
      const s1 = fs.statSync(p).size;
      await sleep(250);
      const s2 = fs.statSync(p).size;
      if (s1 === s2 && s1 > 1000) return p;
      last = p;
    }
    await sleep(200);
  }
  throw new Error('download not found in ' + dlDir + ' (last=' + last + ')');
}

async function main() {
  const startedAt = new Date().toISOString();
  const server = await startServer();
  const consoleErrors = [];
  const pageErrors = [];
  const svgConsoleErrors = [];
  const svgPageErrors = [];
  let browser;
  let page = null;
  try {
    browser = await puppeteer.launch(pickChrome());
    console.log('[facet-e2e] Chrome:', (await browser.version()).split(' ')[0]);
    page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
    await page.browserContext().setDownloadBehavior({ policy: 'allow', downloadPath: dlDir });
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

    // ---- 1. ?facet=1 自动打开交付台并回读默认成件包 ----
    await page.goto(BASE, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.waitForFunction(() => window.__FACET__ && typeof window.__FACET__.whenReady === 'function', { timeout: 15000 });
    const ready = await page.evaluate(() => window.__FACET__.whenReady());
    await sleep(700);

    const modalOpen = await page.$eval('#facetModal', (el) => !el.hidden);
    check('?facet=1 自动打开出版分面交付台模态', modalOpen, { ready });
    check('默认成件包经 fetch 回读成功（ready.ok）', ready && ready.ok === true, ready);

    const st0 = await page.evaluate(() => window.__FACET__.getState());
    check('交付台状态：已加载、fold/preview 默认、模型七门控全过',
      st0.ready && st0.allPass === true && st0.view === 'fold' && st0.mode === 'preview' &&
      Object.values(st0.gates || {}).every(Boolean), st0);
    const hookKeys = ['getState', 'setMode', 'setView', 'loadPackageObject', 'openPackageUrl', 'verify', 'claim', 'biteZoneStats', 'whenReady'];
    const hooksOk = await page.evaluate((keys) => keys.every((k) => typeof window.__FACET__[k] === 'function'), hookKeys);
    const hookNames = await page.evaluate(() => Object.keys(window.__FACET__));
    check('交付台暴露 window.__FACET__ 全套测试钩子', hooksOk, hookNames);

    const h2 = await page.$eval('#facetModal h2', (el) => el.textContent);
    check('模态标题含任务名「山地影线的出版分面」', h2.includes('山地影线的出版分面'), h2);
    const okBadges = await page.$$eval('#facetBadges .facet-badge.ok', (els) => els.length);
    check('七项门控全部渲染为绿色 √ 徽章（7 枚）', okBadges === 7, { okBadges });

    const pkgOnDisk = JSON.parse(fs.readFileSync(path.join(DELIVER, 'mountain-hachure-facet.package.json'), 'utf8'));
    check('画布打开的是磁盘同一成件包（id 一致、影线计数一致）',
      st0.pkgId === pkgOnDisk.id &&
      st0.counts.cover === pkgOnDisk.checks.hachureCounts.cover &&
      st0.counts.west === pkgOnDisk.checks.hachureCounts.west &&
      st0.counts.east === pkgOnDisk.checks.hachureCounts.east &&
      st0.counts.eatenLeft === pkgOnDisk.delivery.hachureSegmentsEaten['foldout-left'] &&
      st0.counts.eatenRight === pkgOnDisk.delivery.hachureSegmentsEaten['foldout-right'],
      { desk: st0.counts, disk: pkgOnDisk.checks.hachureCounts });

    const liveVerify = await page.evaluate(() => window.__FACET__.verify());
    check('画布内同源 FC.verifyPackage 12 断言全过',
      liveVerify.allPass === true && liveVerify.checks.length === 12 &&
      liveVerify.checks.every((c) => c.pass),
      { passed: liveVerify.checks.filter((c) => c.pass).length, total: liveVerify.checks.length,
        failed: liveVerify.checks.filter((c) => !c.pass).map((c) => c.name) });

    const statusText = await page.$eval('#facetStatusBody', (el) => el.textContent);
    const biteText0 = await page.$eval('#facetBiteBody', (el) => el.textContent);
    check('状态面板给出书脊 X=1270、咬口列 62,63,64,65 与 mm/米分离说明',
      statusText.includes('1270') && statusText.includes('62,63,64,65') &&
      statusText.includes('210×297') && statusText.includes('182×182') && statusText.includes('128×64'),
      statusText.slice(0, 260));
    check('咬口面板给出每页 128 切除格、各 128 段被吃、缺口 100 m 与残段区间',
      biteText0.includes('100 m') && biteText0.includes('128') &&
      biteText0.includes('[0–61]') && biteText0.includes('[66–127]') &&
      biteText0.includes('62,63') && biteText0.includes('0,1'),
      biteText0.slice(0, 400));

    const perspText = await page.$eval('#foldPerspectiveMini', (el) => el.textContent);
    check('透视面板含 24° 折角、跨脊步长与门控短语「书脊两边连续的坡影」',
      perspText.includes('24°') && perspText.includes('书脊两边连续的坡影') &&
      perspText.includes('同向 √'), perspText.slice(0, 300));

    const canvasStats0 = await canvasFullStats(page);
    check('分面画布已绘制（约 942×520 后备缓冲，含暗影线与宽色域）',
      canvasStats0.width > 800 && canvasStats0.height >= 480 &&
      canvasStats0.darkPixels > 800 && canvasStats0.max - canvasStats0.min > 80, canvasStats0);

    const previewBite = await page.evaluate(() => window.__FACET__.biteZoneStats());
    check('预览态咬口带几何已记录（左右两条带）且像素非空',
      previewBite.perPage.length === 2 && previewBite.combined && previewBite.combined.count > 500,
      previewBite.perPage.map((p) => ({ page: p.page, mean: p.mean && { r: Math.round(p.mean.r), g: Math.round(p.mean.g), b: Math.round(p.mean.b) } })));

    await page.screenshot({ path: SHOT('01-preview-fold') });
    const canvasShot0 = await page.$('#facetCanvas');
    await canvasShot0.screenshot({ path: SHOT('02-canvas-preview-fold') });

    // ---- 2. 切换到真实交付：咬口像素变化 + 文案/按钮状态 ----
    await page.click('#facetModeDelivery');
    await page.waitForFunction(() => window.__FACET__.getState().mode === 'delivery', { timeout: 5000 });
    await sleep(500);
    const stD = await page.evaluate(() => window.__FACET__.getState());
    const deliveryBtnActive = await page.$eval('#facetModeDelivery', (b) => b.classList.contains('active'));
    const previewBtnActive = await page.$eval('#facetModePreview', (b) => b.classList.contains('active'));
    check('点击「真实交付」后状态= delivery 且分段按钮高亮切换',
      stD.mode === 'delivery' && deliveryBtnActive && !previewBtnActive, { stD: stD.mode, deliveryBtnActive });
    check('交付提示含「山脊真实中断」「100 m」与列 62–65 事实',
      stD.hint.includes('山脊真实中断') && stD.hint.includes('100 m') &&
      stD.hint.includes('62–65') && stD.hint.includes('128'), stD.hint.slice(0, 200));
    check('交付徽章出现红色「真实交付 · 折口吃图」',
      await page.$eval('#facetBadges', (el) => el.textContent.includes('真实交付 · 折口吃图')));

    const deliveryBite = await page.evaluate(() => window.__FACET__.biteZoneStats());
    const dr = deliveryBite.combined, pr = previewBite.combined;
    const meanShift = Math.abs(dr.r - pr.r) + Math.abs(dr.g - pr.g) + Math.abs(dr.b - pr.b);
    const brightnessShift = ((dr.r + dr.g + dr.b) - (pr.r + pr.g + pr.b)) / 3;
    check('交付态咬口带像素与预览显著不同（纸张遮蔽+斜纹取代红色导览叠加，通道均值位移>60）',
      meanShift > 60 && brightnessShift > 25,
      { preview: { r: Math.round(pr.r), g: Math.round(pr.g), b: Math.round(pr.b) },
        delivery: { r: Math.round(dr.r), g: Math.round(dr.g), b: Math.round(dr.b) },
        meanShift: Math.round(meanShift), brightnessShift: Math.round(brightnessShift) });

    const canvasStatsD = await canvasFullStats(page);
    check('交付画布仍含大量暗影线/脊线（未整块清空）', canvasStatsD.darkPixels > 500, canvasStatsD);
    await page.screenshot({ path: SHOT('03-delivery-fold') });
    const canvasShotD = await page.$('#facetCanvas');
    await canvasShotD.screenshot({ path: SHOT('04-canvas-delivery-fold') });

    // ---- 3. 立体封面视图：同一坡连续单版 ----
    await page.click('#facetViewCover');
    await page.waitForFunction(() => window.__FACET__.getState().view === 'cover', { timeout: 5000 });
    await sleep(500);
    const stC = await page.evaluate(() => window.__FACET__.getState());
    const coverActive = await page.$eval('#facetViewCover', (b) => b.classList.contains('active'));
    check('切到立体封面视图（模式仍 delivery，按钮高亮）',
      stC.view === 'cover' && stC.mode === 'delivery' && coverActive, { view: stC.view, mode: stC.mode });
    check('封面提示说明 128×64 连续整幅、封面不切咬口',
      stC.hint.includes('128×64') && stC.hint.includes('封面仍是连续单版'), stC.hint.slice(0, 160));
    const coverLayout = stC.layout;
    check('封面布局为单帧 128×64 且无咬口带',
      coverLayout && coverLayout.view === 'cover' && coverLayout.frames.cover.nx === 128 &&
      coverLayout.biteRects.length === 0, coverLayout && { view: coverLayout.view, nx: coverLayout.frames.cover.nx });
    const coverStats = await canvasFullStats(page);
    check('封面画布已绘制连续马赛克与影线', coverStats.darkPixels > 800 && coverStats.max - coverStats.min > 80, coverStats);
    await page.screenshot({ path: SHOT('05-cover') });
    const canvasShotC = await page.$('#facetCanvas');
    await canvasShotC.screenshot({ path: SHOT('06-canvas-cover') });

    // 回到折页交付，准备领取与导出
    await page.click('#facetViewFold');
    await page.waitForFunction(() => {
      const s = window.__FACET__.getState();
      return s.view === 'fold' && s.mode === 'delivery';
    }, { timeout: 5000 });
    await sleep(300);

    // ---- 4. 制图编辑领取面板（磁盘报告 + 现场复核） ----
    const claimReport = JSON.parse(fs.readFileSync(path.join(VERIFY, 'editor-claim.json'), 'utf8'));
    check('磁盘领取报告 allPass 且含 7 步 provenance',
      claimReport.allPass === true && claimReport.provenance.length === 7 &&
      claimReport.checks.every((c) => c.pass),
      { checks: claimReport.checks.length, provenance: claimReport.provenance.length });
    await page.evaluate(() => document.getElementById('facetClaimBody').scrollIntoView({ block: 'center' }));
    await sleep(300);
    await page.click('#facetClaimBtn');
    await page.waitForFunction(() => {
      const b = document.querySelector('#facetClaimBody .facet-claim-banner');
      const lis = document.querySelectorAll('#facetClaimBody .facet-provenance li');
      return b && lis.length === 7;
    }, { timeout: 15000 });
    await sleep(400);
    const claimText = await page.$eval('#facetClaimBody', (el) => el.textContent);
    const stClaim = await page.evaluate(() => window.__FACET__.getState());
    check('领取面板显示制图编辑已领取、20 项核验通过与 7 步出处链',
      claimText.includes('制图编辑') && claimText.includes('项出处/哈希核验通过') &&
      claimText.includes('mountain-hachure-facet.package.json') &&
      claimText.includes('paper-proof-sheet.svg') && claimText.includes('fold-bite-readback.json') &&
      stClaim.claim && stClaim.claim.allPass === true && stClaim.receipt === true,
      { claim: stClaim.claim, receipt: stClaim.receipt, banner: claimText.match(/√[\s\S]{0,60}/)?.[0] });
    await page.evaluate(() => document.getElementById('facetClaimBody').scrollIntoView({ block: 'start' }));
    await sleep(350);
    await page.screenshot({ path: SHOT('07-claim-panel') });
    const claimBodyHandle = await page.$('#facetClaimBody');
    await claimBodyHandle.screenshot({ path: SHOT('07b-claim-body') });

    // 顶栏纸图样张链接指向正确产物
    const proofHref = await page.$eval('#paperProofLink', (a) => a.href);
    check('顶栏「纸图样张」链接指向 /deliver/paper-proof-sheet.svg',
      proofHref === SVG_URL, { proofHref });

    // ---- 5. 导出当前成件包（delivery/fold 写入 canvasSession）→ 下载 ----
    await page.evaluate(() => document.getElementById('facetModal').scrollTop = 0);
    await page.click('#facetExportPkgBtn');
    const dlPath = await waitDownload(/\.facet-package\.json$/);
    const exported = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
    check('导出文件为成件包且 canvasSession 记录 delivery/fold/导出时间',
      exported.format === 'mountain-hachure-publication-facet' &&
      exported.canvasSession && exported.canvasSession.mode === 'delivery' &&
      exported.canvasSession.view === 'fold' && !!exported.canvasSession.exportedAt &&
      exported.id === pkgOnDisk.id,
      { session: exported.canvasSession, id: exported.id });
    fs.copyFileSync(dlPath, path.join(VERIFY, 'facet-e2e-exported.facet-package.json'));

    // ---- 6. 经「打开成件包…」文件输入回开导出件：往返恢复 ----
    const fileInput = await page.$('#facetPkgInput');
    await fileInput.uploadFile(dlPath);
    await page.waitForFunction(() => {
      const s = window.__FACET__.getState();
      return s.ready && s.mode === 'delivery' && s.view === 'fold' && s.sourceName.includes('facet-package.json');
    }, { timeout: 10000 });
    await sleep(600);
    const stRound = await page.evaluate(() => window.__FACET__.getState());
    check('导出→上传往返后画布恢复 mode=delivery / view=fold（canvasSession 闭环）',
      stRound.mode === 'delivery' && stRound.view === 'fold' && stRound.allPass === true, stRound);
    const roundVerify = await page.evaluate(() => window.__FACET__.verify());
    check('回开的导出包在画布同源核心下 12 断言仍全过', roundVerify.allPass === true,
      { passed: roundVerify.checks.filter((c) => c.pass).length });
    const roundBite = await page.evaluate(() => window.__FACET__.biteZoneStats());
    check('回开后交付咬口带仍按真实切除布局渲染（两条带）',
      roundBite.perPage.length === 2 && roundBite.mode === 'delivery', roundBite.mode);
    const toastAfterOpen = await page.$eval('#toast', (el) => el.textContent).catch(() => '');
    check('重开出现成功提示（含恢复模式）', toastAfterOpen.includes('已在交付台打开成件包') &&
      toastAfterOpen.includes('delivery'), toastAfterOpen);
    await page.screenshot({ path: SHOT('08-after-roundtrip-delivery') });
    const rtCanvas = await page.$('#facetCanvas');
    await rtCanvas.screenshot({ path: SHOT('09-canvas-after-roundtrip') });

    // ---- 7. 直接打开纸图样张 SVG ----
    const svgPage = await browser.newPage();
    svgPage.on('console', (msg) => { if (msg.type() === 'error') svgConsoleErrors.push(msg.text()); });
    svgPage.on('pageerror', (err) => svgPageErrors.push(String(err && err.stack || err)));
    await svgPage.goto(SVG_URL, { waitUntil: 'networkidle0', timeout: 30000 });
    await sleep(800);
    const svgInfo = await svgPage.evaluate(() => {
      const svg = document.querySelector('svg');
      // 直接打开 image/svg+xml 时文档本身就是 SVGDocument，没有 HTML body。
      const text = ((document.body && document.body.textContent) ||
        (document.documentElement && document.documentElement.textContent) || '');
      const meta = document.querySelector('metadata[type="application/json"]');
      let metaOk = false, metaGates = null;
      if (meta) { try { const j = JSON.parse(meta.textContent.trim()); metaOk = j.allPass === true; metaGates = j.gates; } catch (e) {} }
      return {
        hasSvg: !!svg,
        w: svg && svg.getAttribute('width'), h: svg && svg.getAttribute('height'),
        phrases: ['山地影线的出版分面', '纸图样张', '折口吃图', '书脊两边连续的坡影', '制图编辑',
          'fold-bite-readback.json', 'editor-claim-receipt.json'].map((p) => text.includes(p)),
        metaOk, metaGates
      };
    });
    check('纸图样张 SVG 可直接打开（1680×1188）且七项规定短语/文件名齐全',
      svgInfo.hasSvg && svgInfo.w === '1680' && svgInfo.h === '1188' && svgInfo.phrases.every(Boolean),
      svgInfo);
    check('SVG metadata 机器可读且 allPass、七门控全 true',
      svgInfo.metaOk === true && svgInfo.metaGates && Object.values(svgInfo.metaGates).every(Boolean), svgInfo.metaGates);
    await svgPage.screenshot({ path: SHOT('10-paper-proof-svg'), fullPage: true });
    await svgPage.close();

    // ---- 8. 主画布回归保护：tileSelect 仍恰为 5 项 ----
    const selectCount = await page.$$eval('#tileSelect option', (os) => os.length);
    check('制图画布主瓦片下拉仍为 5 个选项（分面接入未破坏既有 e2e 契约）', selectCount === 5, { selectCount });
    const facetBtnExists = await page.$eval('#facetDeskBtn', (b) => !!b && b.textContent.includes('出版分面'));
    check('顶栏「山地影线 · 出版分面交付台」入口存在', facetBtnExists);

    // ---- 8b. 关闭交付台（复用 app.js 通用 [data-close] 接线）后从顶栏入口重开 ----
    await page.click('#facetModal .modal-close');
    await page.waitForFunction(() => document.getElementById('facetModal').hidden === true, { timeout: 3000 });
    await sleep(200);
    await page.click('#facetDeskBtn');
    await page.waitForFunction(() => {
      const m = document.getElementById('facetModal');
      const s = window.__FACET__.getState();
      return !m.hidden && s.ready && s.pkgId === 'mountain-hachure-facet-package-v1';
    }, { timeout: 6000 });
    await sleep(450);
    const reopened = await page.evaluate(() => window.__FACET__.getState());
    const reopenedModalOpen = await page.$eval('#facetModal', (el) => !el.hidden);
    check('关闭后点顶栏交付台按钮可重新打开同一成件且状态保留（真实用户入口）',
      reopenedModalOpen && reopened.ready && reopened.pkgId === pkgOnDisk.id &&
      reopened.mode === 'delivery' && reopened.view === 'fold' && reopened.allPass,
      { open: reopenedModalOpen, state: { mode: reopened.mode, view: reopened.view, pkgId: reopened.pkgId } });
    await page.screenshot({ path: SHOT('11-reopened-from-topbar') });

    // ---- 9. 控制台健康 ----
    await sleep(300);
    check('交付台页面无未捕获页面异常', pageErrors.length === 0, pageErrors.slice(0, 5));
    const meaningful = consoleErrors.filter((t) => !/favicon|Failed to load resource.*404/.test(t));
    check('交付台页面无应用级 console error（favicon/404 除外）', meaningful.length === 0, meaningful.slice(0, 6));
    check('纸图样张 SVG 页无页面异常/控制台错误',
      svgPageErrors.length === 0 && svgConsoleErrors.filter((t) => !/favicon|404/.test(t)).length === 0,
      { pageErrors: svgPageErrors.slice(0, 3), console: svgConsoleErrors.slice(0, 3) });

    browser && await browser.close();
    browser = null;
  } catch (err) {
    check('facet e2e 执行未抛出致命异常', false, String(err && err.stack || err));
    try { await page?.screenshot({ path: SHOT('99-fatal-error') }); } catch (_) {}
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }

  const passed = checks.filter((c) => c.pass).length;
  const screenshots = fs.readdirSync(VERIFY).filter((f) => f.startsWith('facet-e2e-') && f.endsWith('.png')).sort();
  const report = {
    tool: 'tools/e2e_facet.mjs',
    startedAt,
    finishedAt: new Date().toISOString(),
    url: BASE,
    svgUrl: SVG_URL,
    viewport: { width: 1600, height: 1000 },
    total: checks.length, passed, failed: checks.length - passed,
    allPass: checks.every((c) => c.pass),
    checks,
    consoleErrors,
    pageErrors,
    svgConsoleErrors,
    svgPageErrors,
    downloads: fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : [],
    screenshots
  };
  fs.writeFileSync(path.join(VERIFY, 'facet_e2e_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`\n[facet-e2e] ${passed}/${checks.length} checks passed; report → verify/facet_e2e_report.json`);
  console.log(`[facet-e2e] screenshots → verify/facet-e2e-*.png (${screenshots.length})`);
  process.exit(report.allPass ? 0 : 1);
}

main().catch((err) => {
  console.error('[facet-e2e] fatal', err);
  process.exit(2);
});
