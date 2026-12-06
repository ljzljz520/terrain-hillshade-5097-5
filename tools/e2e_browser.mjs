#!/usr/bin/env node
/*
 * e2e_browser.mjs — 真实 Chromium 端到端核验制图画布：
 *   启动 tools/serve.cjs → 打开 app/index.html →
 *   首屏瓦片/剖线数值与 verify/node_measure.json 比对 →
 *   调光照方位到 205°、拖动/缩放地图、剖线悬停读数 →
 *   雪线/小路两张底图切换 → 核验模态原值回查 → 跨瓦片核验模态 →
 *   采样迷你图像素 → 导出瓦片下载 → 重载验证 localStorage 原位恢复 →
 *   清 localStorage 后用导出文件重开（canvasEdit 闭环）→ 平面跨图瓦片打开。
 * 产物： verify/e2e_report.json + verify/e2e-*.png 截图。
 *
 * 运行： node tools/e2e_browser.mjs
 */
import puppeteer from 'puppeteer';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERIFY = path.join(ROOT, 'verify');
const PORT = Number(process.env.E2E_PORT || 8123);
const BASE = `http://127.0.0.1:${PORT}/app/index.html`;
const SHOT = (name) => path.join(VERIFY, `e2e-${name}.png`);

fs.mkdirSync(VERIFY, { recursive: true });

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

function maxAbsDiff(a, b) {
  if (!a || !b || a.length !== b.length) return { diff: null, lenA: a?.length, lenB: b?.length };
  let m = 0;
  for (let k = 0; k < a.length; k++) m = Math.max(m, Math.abs(a[k] - b[k]));
  return { diff: m, lenA: a.length, lenB: b.length };
}

async function canvasPixelStats(page, selector) {
  return page.evaluate((sel) => {
    const c = document.querySelector(sel);
    const x = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let min = 255, max = 0, sum = 0, dark = 0;
    for (let k = 0; k < x.length; k += 4) {
      const v = x[k];
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      if (v < 90) dark++;
    }
    return { width: c.width, height: c.height, min, max, mean: sum / (x.length / 4), darkPixels: dark };
  }, selector);
}

async function main() {
  const startedAt = new Date().toISOString();
  const server = await startServer();
  const consoleErrors = [];
  const pageErrors = [];
  let browser;
  let page = null;
  try {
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
      console.log('[e2e] using local arm64 Chrome:', launchOpts.executablePath);
    }
    browser = await puppeteer.launch(launchOpts);
    page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
    const dlDir = path.join(VERIFY, 'e2e-downloads');
    fs.rmSync(dlDir, { recursive: true, force: true });
    fs.mkdirSync(dlDir, { recursive: true });
    await page.browserContext().setDownloadBehavior({ policy: 'allow', downloadPath: dlDir });
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

    await page.goto(BASE, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.waitForFunction(() => window.__APP__ && window.__APP__.whenReady, { timeout: 15000 });
    await page.evaluate(() => window.__APP__.whenReady());
    await sleep(900);

    // ---- 1. 首屏结构与默认数值 ----
    const selectCount = await page.$$eval('#tileSelect option', (os) => os.length);
    const selectedId = await page.$eval('#tileSelect', (s) => s.value);
    check('瓦片下拉列出 manifest 全部 5 块瓦片且默认选中 sample-main',
      selectCount === 5 && selectedId === 'sample-main', { selectCount, selectedId });

    const cmp = JSON.parse(fs.readFileSync(path.join(VERIFY, 'comparison.json'), 'utf8'));
    check('页面已加载双侧比对结论 overallPass=true（19/19）',
      cmp.overallPass === true && cmp.passedCount === 19,
      { overallPass: cmp.overallPass, passed: cmp.passedCount, items: cmp.itemCount });
    const appCmp = await page.evaluate(() => window.__APP__.getState().comparison);
    check('画布来源说明读到 verify/comparison.json', !!appCmp && appCmp.overallPass === true);

    const nodeReport = JSON.parse(fs.readFileSync(path.join(VERIFY, 'node_measure.json'), 'utf8'));
    let prof = await page.evaluate(() => window.__APP__.getProfileData());
    const d0 = maxAbsDiff(prof.shade, nodeReport.profiles['P0-ridge-junction'].shade);
    check('浏览器首屏 P0 亮度剖线与 Node 实测逐点一致（默认 A=180/α=35）',
      prof.sampleCount === 289 && Math.abs(prof.lengthM - 2880) < 1e-9 && d0.diff <= 1e-9, d0);
    const k144z = prof.z_m[144];
    check('P0 k=144 脊点高程 1871.640445 m（单像素山脊 +60 m）',
      Math.abs(k144z - 1871.640445) < 1e-6, { k144z });

    const mapStats0 = await canvasPixelStats(page, '#mapCanvas');
    check('地图 canvas 已绘制且含晕渲暗像素',
      mapStats0.width > 800 && mapStats0.darkPixels > 500 && mapStats0.max - mapStats0.min > 60, mapStats0);
    await page.screenshot({ path: SHOT('01-main-path-default'), fullPage: false });

    // 采样面板 + 迷你图
    const samplingText = await page.$eval('#samplingBody', (el) => el.textContent);
    check('采样面板给出唯一加密选址且两证人一致',
      samplingText.includes('两证人一致') && samplingText.includes('0 m') &&
      samplingText.includes('0.80'), samplingText.slice(0, 200));
    const miniStats = await page.evaluate(() => {
      function analyze(id) {
        const c = document.getElementById(id);
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let gMin = 255, gMax = 0, grayN = 0, redMark = 0, allMin = 255, allMax = 0, exact72 = 0;
        for (let k = 0; k < d.length; k += 4) {
          const r = d[k], g = d[k + 1], b = d[k + 2];
          allMin = Math.min(allMin, r); allMax = Math.max(allMax, r);
          if (r === 72 && g === 72 && b === 72) exact72++;
          if (Math.max(r, g, b) - Math.min(r, g, b) < 14) {
            grayN++; gMin = Math.min(gMin, r); gMax = Math.max(gMax, r);
          }
          if (r > 150 && g < 100 && b < 100) redMark++;
        }
        return { graySpread: grayN ? gMax - gMin : null, grayN, redMark, allMin, allMax, exact72 };
      }
      return { coarse: analyze('coarseMini'), full: analyze('fullMini') };
    });
    check('粗采样迷你图：重建为均匀平面（36000 像素中 exact=72 占 35000+）且有红色目标标记',
      miniStats.coarse.exact72 > 35000 && miniStats.coarse.redMark >= 5, miniStats.coarse);
    check('全分辨率迷你图：独立日照黑白偶极反差强烈（通道极差>80）且有红色补丁框',
      miniStats.full.allMax - miniStats.full.allMin > 80 && miniStats.full.redMark >= 5,
      miniStats.full);
    await page.screenshot({ path: SHOT('02-sampling-panel'), fullPage: true });

    // ---- 2. 调光照方位到 205（真实 range 输入事件）----
    await page.evaluate(() => {
      const r = document.querySelector('#azRange');
      r.value = '205';
      r.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(700);
    const azUI = await page.evaluate(() => ({
      range: document.querySelector('#azRange').value,
      num: document.querySelector('#azNum').value,
      val: document.querySelector('#azVal').textContent
    }));
    check('光照方位控件双向同步到 205°', azUI.range === '205' && azUI.num === '205' && azUI.val === '205°', azUI);
    prof = await page.evaluate(() => window.__APP__.getProfileData());
    const d205 = maxAbsDiff(prof.shade, nodeReport.profiles['P0-canvas-edit-az205'].shade);
    check('画布调方位后 P0 剖线与核验样例 az205 逐点一致', d205.diff <= 1e-9, d205);

    // ---- 3. 拖动平移 + 滚轮缩放地图 ----
    const mapBox = await page.$eval('#mapCanvas', (c) => {
      const r = c.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    const viewBefore = await page.evaluate(() => window.__APP__.getState().view);
    const cx = mapBox.x + mapBox.w * 0.52, cy = mapBox.y + mapBox.h * 0.5;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 190, cy + 96, { steps: 10 });
    await page.mouse.up();
    await sleep(450);
    const viewAfterDrag = await page.evaluate(() => window.__APP__.getState().view);
    check('拖动地图改变平移视图',
      Math.abs(viewAfterDrag.tx - viewBefore.tx) > 100 && Math.abs(viewAfterDrag.ty - viewBefore.ty) > 40,
      { before: viewBefore, after: viewAfterDrag });

    await page.mouse.move(cx + 30, cy - 40);
    const sBeforeZoom = viewAfterDrag.s;
    await page.mouse.wheel({ deltaY: -260 });
    await sleep(450);
    const viewAfterZoom = await page.evaluate(() => window.__APP__.getState().view);
    check('滚轮缩放改变比例尺（以光标为锚）', viewAfterZoom.s > sBeforeZoom * 1.15,
      { sBeforeZoom, sAfter: viewAfterZoom.s });
    await page.screenshot({ path: SHOT('03-map-pan-zoom-az205') });

    // ---- 4. 剖线悬停读数 + 地图联动点 ----
    const pBox = await page.$eval('#profileCanvas', (c) => {
      const r = c.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    // k=144 位于样本中点 t=0.5；图边距 l=58 / r=16
    const hoverX = pBox.x + 58 + (pBox.w - 74) * 0.5;
    const hoverY = pBox.y + pBox.h * 0.5;
    await page.mouse.move(hoverX, hoverY, { steps: 4 });
    await sleep(300);
    const readout = await page.$eval('#profileReadout', (el) => el.textContent);
    check('剖线悬停 k=144 显示距离/亮度/脊点原值高程',
      readout.includes('k=144') && readout.includes('1440 m') && readout.includes('1871.6404'), readout);
    await page.screenshot({ path: SHOT('04-profile-hover-k144') });
    await page.mouse.move(8, 8);
    await sleep(200);

    // 复位视图后再拍两张主题底图，保证整幅瓦片与雪线/小路布局可见
    const scaleLabelBefore = await page.$eval('#scaleBarLabel', (el) => el.textContent);
    check('比例尺已按当前缩放给出整数米标注', /m|km/.test(scaleLabelBefore), { scaleLabelBefore });
    await page.click('#resetViewBtn');
    await sleep(500);
    await page.mouse.move(12, 12);
    await sleep(200);

    // ---- 5. 两张底图切换 ----
    await page.click('#themeSnow');
    await sleep(450);
    const snowState = await page.evaluate(() => ({
      snow: document.querySelector('#layerSnow').checked,
      path: document.querySelector('#layerPath').checked,
      snowBtnActive: document.querySelector('#themeSnow').classList.contains('active'),
      pathBtnActive: document.querySelector('#themePath').classList.contains('active')
    }));
    check('雪线底图：雪线层开、小路层关、按钮高亮',
      snowState.snow === true && snowState.path === false &&
      snowState.snowBtnActive && !snowState.pathBtnActive, snowState);
    await page.screenshot({ path: SHOT('05-theme-snowline') });

    await page.click('#themePath');
    await sleep(450);
    const pathState = await page.evaluate(() => ({
      snow: document.querySelector('#layerSnow').checked,
      path: document.querySelector('#layerPath').checked,
      pathBtnActive: document.querySelector('#themePath').classList.contains('active')
    }));
    check('阴面小路底图：小路层开、雪线层关、按钮高亮',
      pathState.path === true && pathState.snow === false && pathState.pathBtnActive, pathState);
    await page.screenshot({ path: SHOT('06-theme-path') });

    // ---- 6. 核验模态：解析复核 + 原值回查 ----
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyModal:not([hidden]) #lookupResult', { timeout: 5000 });
    await sleep(300);
    const verifyText = await page.$eval('#verifyBody', (el) => el.textContent);
    check('核验模态显示 analytic 全格点复核通过',
      verifyText.includes('解析复核通过') && verifyText.includes('19200'), verifyText.slice(0, 300));
    check('格点回查默认 (80,60) 给出存储原值 1871.640445 与坡向 0°/坡度 16°/当前亮度',
      verifyText.includes('elevation[60][80] = 1871.640445') &&
      verifyText.includes('坡度=16.0000°') && verifyText.includes('坡向=0.0000°') &&
      verifyText.includes('晕渲亮度 I='), verifyText.match(/格点[\s\S]{0,400}/)?.[0]);
    await page.screenshot({ path: SHOT('07-verify-modal') });
    // 换一个格点查询（雪线附近 j=75,i=40，P1 标记）
    await page.evaluate(() => {
      document.querySelector('#lookupI').value = '40';
      document.querySelector('#lookupJ').value = '75';
      document.querySelector('#lookupBtn').click();
    });
    await sleep(200);
    const lookup2 = await page.$eval('#lookupResult', (el) => el.textContent);
    check('格点查询可切换到 (i=40,j=75) 并回查原值与地理坐标',
      lookup2.includes('elevation[75][40]') && lookup2.includes('lon=') && lookup2.includes('lat='),
      lookup2.slice(0, 260));
    // 定位到画布
    await page.click('#locateBtn');
    await page.waitForSelector('#verifyModal[hidden]', { timeout: 3000 });
    await sleep(300);
    await page.screenshot({ path: SHOT('08-cell-locate-map') });

    // ---- 7. 跨瓦片核验模态 ----
    await page.click('#checksBtn');
    await page.waitForFunction(() => {
      const b = document.querySelector('#checksBody .verify-banner');
      return b && b.textContent.includes('坡向与解析坡度匹配');
    }, { timeout: 15000 });
    await sleep(700);
    const checksText = await page.$eval('#checksBody', (el) => el.textContent);
    check('核验模态含“坡向与解析坡度匹配”预期结论', checksText.includes('坡向与解析坡度匹配'));
    check('核验模态含 45°N 朴素地理域约 9.7° 偏差与纬度尺度表',
      checksText.includes('9.7') && checksText.includes('R·cosφ·Δλ'));
    check('核验模态含拼缝 1e-15 级照明一致结论', checksText.includes('接缝左右照明一致') &&
      /e-1[45]/.test(checksText));
    const seamApi = await page.evaluate(() => window.__APP__.runSeamCheck());
    check('API 拼缝探针 pass 且边缘差 < 1e-10', seamApi.pass && seamApi.edgeMaxAbsDelta < 1e-10,
      { edge: seamApi.edgeMaxAbsDelta, mosaic: seamApi.mosaicSeamMaxAbsDelta });
    const planarApi = await page.evaluate(() => window.__APP__.runPlanarCheck());
    check('API 平面跨图两侧投影域均为 135°/12°',
      Math.abs(planarApi.west.aspectDeg - 135) < 1e-9 && Math.abs(planarApi.west.slopeDeg - 12) < 1e-9 &&
      Math.abs(planarApi.east.aspectDeg - 135) < 1e-9 && Math.abs(planarApi.east.slopeDeg - 12) < 1e-9,
      { west: planarApi.west, east: planarApi.east });
    await page.screenshot({ path: SHOT('09-checks-modal') });
    // 从模态直接打开平面西幅
    await page.click('#checksBody [data-open="planar-cross-west"]');
    await page.waitForFunction(() => window.__APP__.getState().currentId === 'planar-cross-west', { timeout: 10000 });
    await sleep(800);
    const planarTitle = await page.$eval('#mapTitle', (el) => el.textContent);
    const planarFoot = await page.$eval('#mapFoot', (el) => el.textContent);
    check('从核验模态在画布打开 planar-cross-west（48×48, 45°N）',
      planarTitle.includes('平面') || planarFoot.includes('48×48'), { planarTitle, planarFoot });
    await page.screenshot({ path: SHOT('10-planar-west-canvas') });

    // 回到主样例（下拉）
    await page.select('#tileSelect', 'sample-main');
    await page.waitForFunction(() => window.__APP__.getState().currentId === 'sample-main', { timeout: 10000 });
    await sleep(700);

    // ---- 8. 重载：localStorage 原位恢复 ----
    // 再做一次平移并等待防抖保存，使重载恢复的是用户移动后的位置而非初始 fit
    const box2 = await page.$eval('#mapCanvas', (c) => {
      const r = c.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.move(box2.x + box2.w * 0.55, box2.y + box2.h * 0.5);
    await page.mouse.down();
    await page.mouse.move(box2.x + box2.w * 0.32, box2.y + box2.h * 0.38, { steps: 8 });
    await page.mouse.up();
    await sleep(550);
    const preReload = await page.evaluate(() => window.__APP__.getState());
    await page.reload({ waitUntil: 'networkidle0', timeout: 30000 });
    await page.waitForFunction(() => window.__APP__ && window.__APP__.whenReady, { timeout: 15000 });
    await page.evaluate(() => window.__APP__.whenReady());
    await sleep(900);
    const postReload = await page.evaluate(() => window.__APP__.getState());
    check('重载后恢复同一瓦片与光照方位 205°',
      postReload.currentId === 'sample-main' && Math.abs(postReload.light.azimuthDeg - 205) < 1e-9,
      { light: postReload.light });
    check('重载后恢复用户平移后的视图（原位置复核，逐字段一致）',
      postReload.view && Math.abs(postReload.view.s - preReload.view.s) < 1e-9 &&
      Math.abs(postReload.view.tx - preReload.view.tx) < 1e-9 &&
      Math.abs(postReload.view.ty - preReload.view.ty) < 1e-9,
      { pre: preReload.view, post: postReload.view });
    prof = await page.evaluate(() => window.__APP__.getProfileData());
    const dReload = maxAbsDiff(prof.shade, nodeReport.profiles['P0-canvas-edit-az205'].shade);
    check('重载后 P0 剖线在原位置复现 az205 核验样例', dReload.diff <= 1e-9, dReload);
    await page.screenshot({ path: SHOT('11-after-reload-restored') });

    // ---- 9. 真实“保存为瓦片”按钮下载 → 清存储 → 文件重开闭环 ----
    await page.click('#exportTileBtn');
    const dlPath = await (async () => {
      const deadline = Date.now() + 15000;
      let last = '';
      while (Date.now() < deadline) {
        const files = fs.readdirSync(dlDir).filter((f) => f.endsWith('.json'));
        if (files.length) {
          const p = path.join(dlDir, files[0]);
          const size1 = fs.statSync(p).size;
          await sleep(250);
          const size2 = fs.statSync(p).size;
          if (size1 === size2 && size1 > 1000) return p;
          last = p;
        }
        await sleep(200);
      }
      throw new Error('export download not found in ' + dlDir + ' (last=' + last + ')');
    })();
    const dlArchive = path.join(VERIFY, 'e2e-downloaded.tile.json');
    fs.copyFileSync(dlPath, dlArchive);
    const exported = JSON.parse(fs.readFileSync(dlArchive, 'utf8'));
    check('导出瓦片保留完整高程矩阵与 canvasEdit（az205/视图/剖线）',
      exported.format === 'analytic-slope-elevation-tile' &&
      exported.elevation.length === 120 && exported.elevation[0].length === 160 &&
      exported.canvasEdit && exported.canvasEdit.light.azimuthDeg === 205 &&
      exported.canvasEdit.transect.id === 'P0-ridge-junction' && !!exported.canvasEdit.view,
      { rows: exported.elevation.length, cols: exported.elevation[0]?.length,
        canvasEdit: exported.canvasEdit && { light: exported.canvasEdit.light, transect: exported.canvasEdit.transect.id } });

    await page.evaluate(() => localStorage.clear());
    const fileInput = await page.$('#fileInput');
    await fileInput.uploadFile(dlPath);
    await page.waitForFunction(() => {
      const s = window.__APP__.getState();
      return s.currentId === 'sample-main' && s.light.azimuthDeg === 205 &&
        s.profile && s.profile.sampleCount === 289;
    }, { timeout: 10000 });
    await sleep(700);
    prof = await page.evaluate(() => window.__APP__.getProfileData());
    const dFile = maxAbsDiff(prof.shade, nodeReport.profiles['P0-canvas-edit-az205'].shade);
    check('清空 localStorage 后用导出瓦片重开，内嵌 canvasEdit 恢复原光照/剖线且数值一致',
      dFile.diff <= 1e-9, dFile);
    const toastText = await page.$eval('#toast', (el) => el.textContent).catch(() => '');
    check('重开后出现成功提示', toastText.includes('已在制图画布打开'), toastText);
    await page.screenshot({ path: SHOT('12-reopened-from-export-file') });

    // ---- 10. 控制台健康 ----
    check('浏览器无未捕获页面异常', pageErrors.length === 0, pageErrors.slice(0, 5));
    const meaningfulConsoleErrors = consoleErrors.filter((t) =>
      !/favicon|Failed to load resource.*404/.test(t));
    check('浏览器控制台无应用级 error（favicon 404 除外）',
      meaningfulConsoleErrors.length === 0, meaningfulConsoleErrors.slice(0, 5));

    browser && await browser.close();
    browser = null;
  } catch (err) {
    check('e2e 执行未抛出致命异常', false, String(err && err.stack || err));
    try { await page?.screenshot({ path: SHOT('99-fatal-error') }); } catch (_) {}
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }

  const passed = checks.filter((c) => c.pass).length;
  const report = {
    tool: 'tools/e2e_browser.mjs',
    startedAt,
    finishedAt: new Date().toISOString(),
    url: BASE,
    viewport: { width: 1600, height: 1000 },
    total: checks.length, passed, failed: checks.length - passed,
    allPass: checks.every((c) => c.pass),
    checks,
    consoleErrors,
    pageErrors,
    screenshots: fs.readdirSync(VERIFY).filter((f) => f.startsWith('e2e-') && f.endsWith('.png')).sort()
  };
  fs.writeFileSync(path.join(VERIFY, 'e2e_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`\n[e2e] ${passed}/${checks.length} checks passed; report → verify/e2e_report.json`);
  console.log(`[e2e] screenshots → verify/e2e-*.png (${report.screenshots.length})`);
  process.exit(report.allPass ? 0 : 1);
}

main().catch((err) => {
  console.error('[e2e] fatal', err);
  process.exit(2);
});
