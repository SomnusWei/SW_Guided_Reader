// 词典 / 拼音插件的主题统一（2026-12-10 用户要求）。
//
// 背景：这两个插件原来是独立硬编码的配色 ——
//   深色 #1b1b1f + #8f88e8 紫，浅色 #faf8f3 米黄 + #5a4fcf 紫，
// 和宿主界面（亮色白/浅灰 + #1976d2 蓝，深色 #1e1e1e + #7f6df2 紫）
// 完全不是一路，看着像另一个软件的窗口。
//
// 这个测试锁定「插件配色 = 宿主令牌」这条契约：
//   1) 深色下底色 #1e1e1e、正文 #dcddde
//   2) 浅色下底色 #ffffff、正文 #1a1a2e
//   3) 两套主题的强调色分别是 #7f6df2 / #1976d2
//   4) 页面里不再有硬编码的深色块（#1b1b1f / #24242a / #2c2c34 这类）
//
// 自带静态 server：npm run test:e2e:plugin-theme
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS = path.join(ROOT, 'plugins');
const PORT = 9019;
const TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml',
};

// 宿主的两套主题令牌（site-ui.css）
const HOST = {
  dark: { bg: 'rgb(30, 30, 30)', text: 'rgb(220, 221, 222)', accent: 'rgb(127, 109, 242)' },
  light: { bg: 'rgb(255, 255, 255)', text: 'rgb(26, 26, 46)', accent: 'rgb(25, 118, 210)' },
};

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  const file = path.join(PLUGINS, name.replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

async function checkPlugin(browser, label, urlPath) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${PORT}${urlPath}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);

  for (const theme of ['dark', 'light']) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    await page.waitForTimeout(280);

    const c = await page.evaluate(() => {
      const body = getComputedStyle(document.body);
      const root = getComputedStyle(document.documentElement);
      // 强调色：两个插件变量名不同，各取自己对的那个
      const accent = root.getPropertyValue('--accent').trim()
        || root.getPropertyValue('--lt-accent').trim();
      const accentRgb = (() => {
        const probe = document.createElement('span');
        probe.style.color = accent;
        document.body.append(probe);
        const v = getComputedStyle(probe).color;
        probe.remove();
        return v;
      })();
      return {
        bg: body.backgroundColor,
        text: body.color,
        accent: accentRgb,
      };
    });

    const expect = HOST[theme];
    assert.equal(c.bg, expect.bg, `${label} ${theme}: 底色应为 ${expect.bg}，实际 ${c.bg}`);
    assert.equal(c.text, expect.text, `${label} ${theme}: 正文色应为 ${expect.text}，实际 ${c.text}`);
    assert.equal(c.accent, expect.accent, `${label} ${theme}: 强调色应为 ${expect.accent}，实际 ${c.accent}`);
  }
  console.log(`  ${label}: 深色/浅色均与宿主令牌一致 → 通过`);

  const realErrors = errors.filter((e) => !/Failed to fetch|net::|404/i.test(e));
  assert.equal(realErrors.length, 0, `${label} 有未处理错误：\n${realErrors.join('\n')}`);

  await page.close();
}

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  // 先做静态检查：源码里不该再有那批旧深色硬编码
  const stale = ['#1b1b1f', '#8f88e8', '#24242a', '#2c2c34', '#3a3a44', '#faf8f3', '#5a4fcf'];
  for (const file of ['dict/index.html', 'pinyin/index.html']) {
    const source = readFileSync(path.join(PLUGINS, file), 'utf8');
    /*
      先把 CSS 块注释整段剥掉，再查色值。
      只在注释里提到旧配色是允许的（那里记录了"原来是什么"），
      真正的样式声明里出现才算没改干净。
      注意不能按行过滤——多行注释的续行不以 * 或 /* 开头，会被漏掉。
    */
    const declarations = source.replace(/\/\*[\s\S]*?\*\//g, '').toLowerCase();
    for (const color of stale) {
      assert.ok(!declarations.includes(color),
        `${file} 里仍有旧的硬编码配色 ${color}（应改用主题变量）`);
    }
  }
  console.log('  源码: 无残留的旧深色/米黄硬编码 → 通过');

  const browser = await chromium.launch({
    channel: process.env.READER_CHROMIUM ? undefined : 'msedge',
    executablePath: process.env.READER_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });

  await checkPlugin(browser, '词典', '/dict/index.html');
  await checkPlugin(browser, '拼音', '/pinyin/index.html');

  await browser.close();
  server.close();
  console.log('\n插件主题统一回归全部通过 ✓');
}

main().catch((error) => {
  console.error('\n失败：', error.message);
  server.close();
  process.exit(1);
});
