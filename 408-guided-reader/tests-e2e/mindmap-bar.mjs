// 思维导图插件顶部工具条回归：任意宽度不竖排、深色与宿主同色板、「···」代理可用。
// 把插件页当顶层页面打开，用本地静态服务提供 site-ui.css / canvas.js。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PLUGINS = path.join(ROOT, 'plugins');
const SHOTS = path.join(ROOT, '..', '成品', '界面预览');
const PORT = 8994;
const TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript',
};

function chromePath() {
  const candidates = [process.env.READER_CHROMIUM,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error('需要 Chrome 或 Edge 才能跑这条 e2e');
  return found;
}

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  const rel = name === '/' ? 'index.html' : name.replace(/^\//, '');
  const candidates = [
    path.join(PLUGINS, 'mindmap', rel),
    path.join(PLUGINS, rel),
    path.join(STATIC, rel),
  ];
  const file = candidates.find((p) => existsSync(p) && !statSync(p).isDirectory());
  if (!file) { res.writeHead(404); res.end('未找到'); return; }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(file));
});

const LONG_STATUS =
  '全书总结 · 白板 · 2 个节点 · 2 条引用 · 1 条连线 · 0 个分组';

const measure = (page) => page.evaluate(() => {
  // canvas.js 会异步改写状态；每次测量前重置成长文本，确保真的验证「长状态不撑高」。
  document.getElementById('status').textContent =
    '全书总结 · 白板 · 2 个节点 · 2 条引用 · 1 条连线 · 0 个分组';
  const bar = document.querySelector('.mm-bar');
  const r = bar.getBoundingClientRect();
  const visible = [...bar.children].filter((el) => !el.hidden && getComputedStyle(el).display !== 'none');
  const buttons = visible.filter((el) => el.tagName === 'BUTTON' && !el.classList.contains('is-collapsed'));
  const tall = buttons.filter((el) => el.getBoundingClientRect().height > 36)
    .map((el) => el.textContent.trim());
  const wrapped = buttons.filter((el) => el.scrollHeight > el.clientHeight + 2)
    .map((el) => el.textContent.trim());
  const sr = document.getElementById('status').getBoundingClientRect();
  return {
    barH: Math.round(r.height), barW: Math.round(r.width), tall, wrapped,
    statusH: Math.round(sr.height), statusW: Math.round(sr.width),
    statusEllipsis: document.getElementById('status').scrollWidth > document.getElementById('status').clientWidth + 1,
    moreVisible: !document.getElementById('mm-more').hidden,
    proxyCount: document.querySelectorAll('#mm-more-menu .mm-more-proxy').length,
    collapsedCount: bar.querySelectorAll('.is-collapsed').length,
    overflow: document.documentElement.scrollWidth > innerWidth + 1,
    htmlTheme: document.documentElement.dataset.theme,
    barBg: getComputedStyle(bar).backgroundColor,
    buttonBg: getComputedStyle(document.getElementById('graph-new')).backgroundColor,
  };
});

function brightness(css) {
  const nums = String(css).match(/[\d.]+/g);
  return nums ? (Number(nums[0]) + Number(nums[1]) + Number(nums[2])) / 3 : 255;
}

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 760 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);

  // 复现用户截图：长状态文字 + 深色主题。主题由插件页镜像到 <html> 后，
  // site-ui.css 的深色规则才会命中工具条。
  await page.evaluate(() => {
    document.getElementById('status').textContent =
      '全书总结 · 白板 · 2 个节点 · 2 条引用 · 1 条连线 · 0 个分组';
    document.body.dataset.theme = 'dark';
  });
  await page.waitForTimeout(250);

  console.log('=== 各宽度几何（长状态文字 + 深色） ===');
  for (const width of [1600, 1200, 1000, 800, 660, 620, 560, 480, 360, 320]) {
    await page.setViewportSize({ width, height: 760 });
    await page.waitForTimeout(140);
    const m = await measure(page);
    assert.equal(m.tall.length, 0, `${width}px 出现竖排/超高按钮: ${m.tall.join('、')}`);
    assert.equal(m.wrapped.length, 0, `${width}px 按钮内文字换行: ${m.wrapped.join('、')}`);
    assert.ok(m.statusH <= 26, `${width}px 状态文字被撑成竖排（高 ${m.statusH}px）`);
    assert.ok(m.statusW <= 220, `${width}px 长状态文字占宽 ${m.statusW}px，应省略而非撑开`);
    assert.equal(m.overflow, false, `${width}px 横向溢出`);
    assert.ok(m.barH <= 120, `${width}px 工具条过高 ${m.barH}px`);
    assert.equal(m.htmlTheme, 'dark', '主题应镜像到 <html>，否则深色规则不生效');
    const barL = brightness(m.barBg), btnL = brightness(m.buttonBg);
    assert.ok(barL < 90 && btnL < 90, `${width}px 深色下仍是白底/浅底（工具条 ${m.barBg} / 按钮 ${m.buttonBg}）`);
    assert.ok(Math.abs(barL - btnL) < 45, `${width}px 工具条与按钮配色割裂（${m.barBg} vs ${m.buttonBg}）`);
    console.log(`  ${String(width).padStart(4)}px: 工具条 ${m.barH}px 高 | 菜单=${m.moreVisible} 代理 ${m.proxyCount} 项 | 状态 ${m.statusW}x${m.statusH} | 背景 ${m.barBg}`);
  }

  // 620px：收起来的按钮要能从「···」里点得到，且转发到原按钮。
  await page.setViewportSize({ width: 620, height: 760 });
  await page.waitForTimeout(160);
  await page.evaluate(() => {
    window.__mmClicks = [];
    document.getElementById('graph-manage').addEventListener('click', () => window.__mmClicks.push('graph-manage'));
  });
  const toggle = page.locator('#mm-more-toggle');
  assert.equal(await toggle.isVisible(), true, '620px 应出现「···」按钮');
  await toggle.click();
  assert.equal(await page.locator('#mm-more').evaluate((el) => el.classList.contains('open')), true, '「···」菜单应展开');
  const proxy = page.locator('#mm-more-menu [data-proxy-for="graph-manage"]');
  assert.equal(await proxy.isVisible(), true, '菜单里应有「管理」代理按钮');
  assert.equal((await proxy.textContent()).trim(), '管理', '代理按钮文字应与原按钮一致');
  await proxy.click();
  assert.deepEqual(await page.evaluate(() => window.__mmClicks), ['graph-manage'], '代理点击应转发到原按钮');
  console.log('  「···」代理：展开 / 文字 / 点击转发 全部通过');

  // 拉宽后必须完全复原，不留隐藏按钮与残留代理。
  await page.setViewportSize({ width: 1600, height: 760 });
  await page.waitForTimeout(200);
  const wide = await measure(page);
  assert.equal(wide.moreVisible, false, '宽屏不应再显示「···」');
  assert.equal(wide.collapsedCount, 0, '宽屏不应残留 is-collapsed');
  assert.equal(wide.proxyCount, 0, '宽屏不应残留代理按钮');
  console.log('  拉宽复原：菜单消失、按钮全部归位');

  if (process.env.READER_MINDMAP_SHOTS === '1') {
    mkdirSync(SHOTS, { recursive: true });
    await page.setViewportSize({ width: 620, height: 760 });
    await page.waitForTimeout(180);
    await page.evaluate((text) => { document.getElementById('status').textContent = text; }, LONG_STATUS);
    await page.screenshot({ path: path.join(SHOTS, '导图工具条-620px-深色.png'), clip: { x: 0, y: 0, width: 620, height: 190 } });
    await page.locator('#mm-more-toggle').click();
    await page.waitForTimeout(120);
    await page.screenshot({ path: path.join(SHOTS, '导图工具条-620px-折叠菜单.png'), clip: { x: 0, y: 0, width: 620, height: 330 } });
    await page.evaluate(() => { document.body.dataset.theme = 'light'; });
    await page.setViewportSize({ width: 1600, height: 760 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOTS, '导图工具条-1600px-浅色.png'), clip: { x: 0, y: 0, width: 1600, height: 130 } });
    console.log('  已输出三张预览图到 成品/界面预览/');
  }

  assert.deepEqual(pageErrors, [], `页面报错: ${pageErrors.join(' | ')}`);
  console.log('导图工具条回归：全部通过');
} finally {
  await browser.close();
  server.close();
}
