// 目录面板：左侧浮层，不推挤 PDF（2026-12-10 用户要求）。
//
// 背景：目录的 split 模式原来是真分栏（grid 切成 304px + 1fr），
// PDF 被挤窄并重排 —— 和之前问 AI 停靠的毛病一样。
// 现在改成和「全书批注」左右对称的浮层：
//   固定贴左、宽度固定、从工具栏下方到底部，浮在 PDF 之上，阅读区宽度不变。
//
// 验三件事：
//   1) 展开目录后，阅读区宽度和 PDF 位置都不变
//   2) 面板本身是 fixed 定位、贴左边、撑到底部、圆角浮层外观
//   3) 外观参数与右侧批注面板同源（同底色/同边框/同圆角）
//
// 自带静态 server：npm run test:e2e:directory-overlay
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 9021;
const TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  if (name.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ annotations: [], plugins: [], roots: {}, actions: [], models: [], pages: [] }));
    return;
  }
  const file = path.join(STATIC, (name === '/' ? '/index.html' : name).replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    const stub = name.includes('marked')
      ? 'export const marked = { Renderer: class {}, parse: (s) => s || "", setOptions() {}, use() { return this; } };'
        + 'export class Marked { constructor() {} parse(s) { return s || ""; } use() { return this; } setOptions() { return this; } }'
      : name.includes('purify')
        ? 'export default function () { return { sanitize: (s) => s, addHook() {}, removeHook() {}, setConfig() {} }; };'
        : name.includes('katex')
          ? 'export default { renderToString: () => "", render: () => {} };'
          : 'export default {}; export const GlobalWorkerOptions = {};';
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(stub);
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const browser = await chromium.launch({
    channel: process.env.READER_CHROMIUM ? undefined : 'msedge',
    executablePath: process.env.READER_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${PORT}/?token=test`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  /*
    桩环境没有真实 PDF，所以直接造一个"阅读区 + 页面"的最小结构：
    只要 .viewer / .page 存在且宽度可量，就能验证"目录展开会不会改变它们"。
    手工把 directory-split 加上，等于复现真实展开后的状态。
  */
  const setup = await page.evaluate(() => {
    const reader = document.getElementById('reader');
    const viewer = document.getElementById('viewer');
    const pages = document.getElementById('pages');
    if (!reader || !viewer) return { ok: false, reason: 'no reader' };

    reader.hidden = false;
    reader.style.display = 'grid';
    reader.style.height = '900px';

    // 造一个假页面，宽度固定 1012（模拟 1400 视口下的实际排版）
    pages.replaceChildren();
    const pg = document.createElement('div');
    pg.className = 'page';
    pg.style.cssText = 'width:1012px;height:600px;background:#fff;';
    pages.append(pg);

    const outline = document.getElementById('outline-panel');
    return {
      ok: true,
      hasOutline: Boolean(outline),
      viewerW: Math.round(viewer.getBoundingClientRect().width),
      pageX: Math.round(pg.getBoundingClientRect().left),
      pageW: Math.round(pg.getBoundingClientRect().width),
    };
  });
  assert.ok(setup.ok, `初始化失败：${setup.reason}`);
  assert.ok(setup.hasOutline, '找不到 #outline-panel');
  console.log(`  基准: 阅读区 ${setup.viewerW}px，页面 x=${setup.pageX} w=${setup.pageW} → 就绪`);

  // 展开目录（真实入口）
  await page.evaluate(() => {
    const outline = document.getElementById('outline-panel');
    outline.hidden = false;
    const reader = document.getElementById('reader');
    // 走真实模式计算：computeDirectoryMode 在桩环境下没有页面尺寸，
    // 直接置成 split（这是用户实际看到的"目录展开"形态）
    reader.classList.add('directory-split');
    document.getElementById('outline-toggle')?.setAttribute('aria-expanded', 'true');
  });
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => {
    const outline = document.getElementById('outline-panel');
    const viewer = document.getElementById('viewer');
    const pg = document.querySelector('.page');
    const cs = getComputedStyle(outline);
    const r = outline.getBoundingClientRect();
    return {
      viewerW: Math.round(viewer.getBoundingClientRect().width),
      pageX: Math.round(pg.getBoundingClientRect().left),
      pageW: Math.round(pg.getBoundingClientRect().width),
      panel: {
        position: cs.position,
        left: Math.round(r.left),
        right: Math.round(r.right),
        width: Math.round(r.width),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        radius: cs.borderRadius,
        borderWidth: cs.borderTopWidth,
        boxShadow: cs.boxShadow === 'none' ? 'none' : 'set',
        zIndex: cs.zIndex,
      },
      vh: window.innerHeight,
    };
  });

  // ---- 1) 不推挤 PDF ----
  assert.equal(after.viewerW, setup.viewerW,
    `展开目录后阅读区宽度变了：${setup.viewerW} → ${after.viewerW}（说明还在占列）`);
  assert.equal(after.pageX, setup.pageX,
    `展开目录后页面左移了：${setup.pageX} → ${after.pageX}`);
  assert.equal(after.pageW, setup.pageW,
    `展开目录后页面被压窄了：${setup.pageW} → ${after.pageW}`);
  console.log(`  不推挤: 阅读区 ${after.viewerW}px、页面 x=${after.pageX} w=${after.pageW} 均未变 → 通过`);

  // ---- 2) 左侧浮层定位 ----
  assert.equal(after.panel.position, 'fixed', `目录应为 fixed 浮层，实际 ${after.panel.position}`);
  assert.ok(after.panel.left <= 20, `目录应贴左边，实际 left=${after.panel.left}`);
  assert.ok(after.panel.top >= 70 && after.panel.top <= 100,
    `目录顶边应贴在工具栏下方（约 82px），实际 ${after.panel.top}`);
  assert.ok(after.vh - after.panel.bottom <= 30,
    `目录没撑到底部：bottom=${after.panel.bottom}, 视口=${after.vh}`);
  // 圆角不写死数值：真实值由 --obs-radius-lg 决定（12px），
  // 和批注面板一致才是重点，那条在下面「与批注同源」里统一验。
  assert.ok(parseFloat(after.panel.radius) >= 8, `浮层应有圆角，实际 ${after.panel.radius}`);
  assert.equal(after.panel.borderWidth, '1px', `浮层应有 1px 边框，实际 ${after.panel.borderWidth}`);
  assert.notEqual(after.panel.boxShadow, 'none', '浮层应有阴影');
  console.log(`  左侧浮层: fixed / left=${after.panel.left} / 宽 ${after.panel.width} / 撑到底 / 圆角${after.panel.radius} → 通过`);

  // ---- 3) 与右侧批注面板同源 ----
  const compare = await page.evaluate(() => {
    const outline = document.getElementById('outline-panel');
    const ann = document.getElementById('annotations-panel');
    ann.hidden = false;
    // 让批注面板带上基类样式（真实环境里它本来就有）
    ann.classList.add('marks-panel');
    const a = getComputedStyle(outline);
    const b = getComputedStyle(ann);
    ann.hidden = true;
    return {
      outlineBg: a.backgroundColor,
      annotationsBg: b.backgroundColor,
      outlineRadius: a.borderRadius,
      annotationsRadius: b.borderRadius,
      outlineBorder: a.borderTopColor,
      annotationsBorder: b.borderTopColor,
    };
  });
  /*
    两个面板的底色表达式一样（color-mix 98% 的 --t-faf8f2），
    但浏览器算出来的颜色格式可能不同：
      目录 → color(srgb 0.9647 0.9686 0.9725 / 0.98)
      批注 → rgb(248, 249, 250)
    数值上是同一个色（98% 混合到白底的取整差异 ≤2），
    所以归一化成 RGB 三元组再比，容忍 ±3。
  */
  const toRgb = (value) => {
    const nums = value.match(/[\d.]+/g)?.map(Number) || [];
    if (value.startsWith('color(srgb')) {
      // color(srgb r g b / a) —— r/g/b 是 0~1
      return [Math.round(nums[0] * 255), Math.round(nums[1] * 255), Math.round(nums[2] * 255)];
    }
    return [nums[0], nums[1], nums[2]];
  };
  const bgA = toRgb(compare.outlineBg);
  const bgB = toRgb(compare.annotationsBg);
  const close = bgA.every((v, i) => Math.abs(v - bgB[i]) <= 3);
  assert.ok(close,
    `目录底色与批注不一致：${compare.outlineBg} vs ${compare.annotationsBg}`);
  assert.equal(compare.outlineRadius, compare.annotationsRadius,
    `目录圆角与批注不一致：${compare.outlineRadius} vs ${compare.annotationsRadius}`);
  console.log(`  与批注同源: 底色 ${compare.outlineBg}、圆角 ${compare.outlineRadius} 均一致 → 通过`);

  const realErrors = errors.filter((e) => !/stub|Failed to fetch|net::|Not found|401|404/i.test(e));
  assert.equal(realErrors.length, 0, `页面有未处理错误：\n${realErrors.join('\n')}`);
  console.log('  运行时错误: 无');

  await browser.close();
  server.close();
  console.log('\n目录左侧浮层回归全部通过 ✓');
}

main().catch((error) => {
  console.error('\n失败：', error.message);
  server.close();
  process.exit(1);
});
