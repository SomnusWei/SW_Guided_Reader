// 阅读尺浮标贴 PDF 纸边 + 左/右设置的浏览器回归。
// 自带静态 server 与 API 桩，不需要真实书库：npm run test:e2e:ruler-page-edge
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 8997;
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};

const HARNESS = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="/styles.css">
<style>
  body { margin:0; background:#eee; }
  #reader { position:fixed; inset:0; }
  #viewer { position:absolute; left:240px; top:40px; width:900px; height:760px; overflow:auto; background:#d8d8d8; }
  #pages { padding:8px 32px; }
  #paper { position:relative; width:540px; height:680px; margin:20px auto; background:#fff; box-shadow:0 3px 18px #0003; }
  #settings-slot { position:fixed; left:0; bottom:0; width:100%; background:#fff; z-index:99; }
</style></head><body>
<div id="reader"><div id="viewer"><div id="pages"><div id="paper" class="page"></div></div></div></div>
<div id="settings-slot"></div>
<script type="module">
  import { createPluginOverlayHost } from "/plugin-overlay.js";
  import { createPluginsSettings } from "/plugins-ui.js";
  const PLUGINS = [{
    id:'reading-ruler', name:'阅读尺', version:'1.0.0', description:'阅读尺',
    enabled:true, problem:null, removable:false, surfaces:['overlay','window'],
    overlay_url:'/plugins/reading-ruler/overlay.html',
    overlay:{ entry:'overlay.html', grab:{ left:0, width:56 }, label:'阅读尺' },
    window:{ width:620, height:520, title:'阅读尺' },
  }];
  const request = async () => ({ plugins: PLUGINS, roots: {} });
  const host = createPluginOverlayHost({
    request,
    getViewer: () => document.getElementById('viewer'),
    getReader: () => document.getElementById('reader'),
  });
  host.bind();
  await host.refresh();
  const settings = createPluginsSettings({ api: request });
  await settings.refresh();
  document.getElementById('settings-slot').append(settings.element);
  window.__host = host;
  window.__ready = true;
</script></body></html>`;

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  if (name === '/harness.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HARNESS);
    return;
  }
  const isPlugin = name.startsWith('/plugins/');
  const base = isPlugin ? PLUGINS : STATIC;
  const file = path.join(base, (isPlugin ? name.replace(/^\/plugins\//, '') : name.replace(/^\//, '')));
  if (!existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

function chromePath() {
  const candidates = [process.env.READER_CHROMIUM,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('需要 Chrome 或 Edge 才能跑这条 e2e');
  return found;
}

const measure = (page) => page.evaluate(() => {
  const v = document.getElementById('viewer').getBoundingClientRect();
  const p = document.querySelector('.page').getBoundingClientRect();
  const grab = document.querySelector('.plugin-overlay-grab');
  const g = grab.getBoundingClientRect();
  return {
    viewer: { left: v.left, right: v.right, width: v.width },
    page: { left: p.left, right: p.right, width: p.width },
    grab: { left: g.left, right: g.right, width: g.width, side: grab.dataset.side },
    stored: (() => { try { return localStorage.getItem('reading-ruler-grab-side'); } catch { return null; } })(),
  };
});

let browser;
try {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${PORT}/harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ready === true, { timeout: 15_000 });
  await page.waitForTimeout(250);

  const frame = page.frameLocator('iframe.plugin-overlay-frame');
  /*
    默认贴右边（2026-12-11 用户要求，原来默认贴左边）。
    harness 里没写过偏好，所以这里测的就是"用户从未选过"时的默认行为。
  */
  const initial = await measure(page);
  assert.equal(initial.grab.side, 'right', '默认贴右边');
  assert.ok(Math.abs(initial.grab.left - initial.page.right) <= 2,
    `右侧 56px 拖动条应从纸边外起：条左=${initial.grab.left}, 纸右=${initial.page.right}`);
  const knobInit = await frame.locator('#knob').boundingBox();
  const knobCenterInit = knobInit.x + knobInit.width / 2;
  assert.ok(knobCenterInit > initial.page.right && knobCenterInit - initial.page.right < 40,
    `浮标应在纸右边线旁：浮标中心=${knobCenterInit}, 纸右=${initial.page.right}`);
  if (process.env.READER_RULER_SHOTS) {
    await page.screenshot({
      path: path.join(ROOT, '..', '成品', '界面预览', '阅读尺浮标-默认贴右边.png'),
      clip: { x: 840, y: 320, width: 300, height: 200 },
    });
  }
  const left = initial;

  // 设置页里的真实按钮：切到右边，宿主应立刻重排，不用重开阅读器
  /*
    默认已是右边，所以先主动切到左边，验完左侧几何再切回右边。
    （原来这段的顺序是反的：默认左 → 切右 → 切左。）
  */
  const leftButton = page.locator('.plugin-side-picker button[data-side="left"]');
  assert.equal(await leftButton.count(), 1, '设置页要有「页面左边」按钮');
  await leftButton.click();
  await page.waitForTimeout(200);
  const leftSide = await measure(page);
  assert.equal(leftSide.grab.side, 'left', '可切到页面左边');
  assert.equal(leftSide.stored, 'left', '偏好要写入 localStorage');
  assert.ok(Math.abs(leftSide.grab.right - leftSide.page.left) <= 2,
    `左侧 56px 拖动条应整条落在纸边外：条右=${leftSide.grab.right}, 纸左=${leftSide.page.left}`);

  const rightButton = page.locator('.plugin-side-picker button[data-side="right"]');
  assert.equal(await rightButton.count(), 1, '设置页要有「页面右边」按钮');
  await rightButton.click();
  await page.waitForTimeout(200);
  const right = await measure(page);
  assert.equal(right.grab.side, 'right');
  assert.equal(right.stored, 'right', '偏好要写入 localStorage');
  assert.ok(Math.abs(right.grab.left - right.page.right) <= 2,
    `右侧拖动条应从纸边外起：条左=${right.grab.left}, 纸右=${right.page.right}`);
  const knobRight = await frame.locator('#knob').boundingBox();
  const knobCenterRight = knobRight.x + knobRight.width / 2;
  assert.ok(knobCenterRight > right.page.right && knobCenterRight - right.page.right < 40,
    `浮标应在纸右边线旁：浮标中心=${knobCenterRight}, 纸右=${right.page.right}`);
  if (process.env.READER_RULER_SHOTS) {
    await page.screenshot({
      path: path.join(ROOT, '..', '成品', '界面预览', '阅读尺浮标-贴右边.png'),
      clip: { x: 840, y: 320, width: 300, height: 200 },
    });
  }
  assert.equal(await rightButton.getAttribute('aria-pressed'), 'true', '选中态要跟上');

  // 缩放 / 双页导致纸边变化后，浮标继续贴边
  await page.evaluate(() => {
    const paper = document.querySelector('.page');
    paper.style.width = '420px';
    paper.style.marginLeft = '0px';
    paper.style.marginRight = 'auto';
  });
  await page.waitForTimeout(250);
  const zoomed = await measure(page);
  assert.ok(Math.abs(zoomed.grab.left - zoomed.page.right) <= 2,
    `纸宽变化后仍要贴右边：条左=${zoomed.grab.left}, 纸右=${zoomed.page.right}`);

  // 切回左边：偏好与几何都复原
  await page.locator('.plugin-side-picker button[data-side="left"]').click();
  await page.waitForTimeout(200);
  const back = await measure(page);
  assert.equal(back.stored, 'left');
  // 纸面贴着 viewer 左边缘时捕获条会被夹在 0，此时看滑块中心而不是条的右端
  const knobBack = await frame.locator('#knob').boundingBox();
  const knobBackCenter = knobBack.x + knobBack.width / 2;
  assert.ok(knobBackCenter < back.page.left && back.page.left - knobBackCenter < 40,
    `切回左边后滑块仍贴纸边：中心=${knobBackCenter}, 纸左=${back.page.left}`);

  assert.deepEqual(pageErrors, [], '页面不应有脚本错误');
  console.log('PASS  阅读尺浮标贴纸边 / 左右设置 / 缩放重排全部通过');
} catch (error) {
  console.error('FAIL', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
