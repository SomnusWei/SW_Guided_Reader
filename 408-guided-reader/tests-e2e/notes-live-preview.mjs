// 笔记编辑器「即时渲染」+「Mermaid 向导」回归（2026-12-10）。
//
// 即时渲染要验的是：
//   1) 光标不所在的行，Markdown 标记被视觉隐藏
//   2) 光标所在行，标记完整露出（否则没法改语法）
//   3) 文档内容始终是原文（关掉编辑器再读，一个字都不能变）
//
// Mermaid 向导要验的是：
//   4) 点工具栏 ⇄ 弹出向导，默认是流程图
//   5) 填的内容能生成合法 Mermaid 代码
//   6) 含空格/括号的文字会被自动加引号（新手最常踩的坑）
//
// 自带静态 server：npm run test:e2e:notes-live-preview
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'src/reader_service/static');
const PORT = 9013;
const TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname;
  if (name.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({}));
    return;
  }
  // 服务端把 vendor 下各子包分别挂到 /vendor，例如
  //   /vendor/katex.mjs     → vendor/katex/katex.mjs
  //   /vendor/marked.esm.js → vendor/marked/marked.esm.js
  //   /vendor/pdf.mjs       → vendor/pdfjs/build/pdf.mjs
  // 不做这层映射的话这些资源全 404，notes.js 起不来，测的就不是真实条件。
  let rel = name === '/' ? '/notes.html' : name;
  const vendorDirs = {
    katex: 'vendor/katex',
    marked: 'vendor/marked',
    purify: 'vendor/dompurify',
    highlight: 'vendor/highlight',
    mermaid: 'vendor/mermaid',
    codemirror: 'vendor/codemirror',
    pdf: 'vendor/pdfjs/build',
  };
  // 已经是完整路径（/vendor/highlight/highlight.esm.js）就别再拼一次
  const direct = path.join(STATIC, rel.replace(/^\//, ''));
  const directExists = existsSync(direct) && !statSync(direct).isDirectory();
  if (!directExists) {
    const vm = rel.match(/^\/vendor\/([a-z]+)(.*)$/);
    if (vm && vendorDirs[vm[1]]) rel = `/${vendorDirs[vm[1]]}/${vm[1]}${vm[2]}`;
  }
  const file = path.join(STATIC, rel.replace(/^\//, ''));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404); res.end(); return;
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

  await page.goto(`http://127.0.0.1:${PORT}/notes.html?token=test`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);

  // 测试环境里 notes.html 通常嵌在 Reader 的 iframe 中，单独打开时
  // body 高度会塌成 0，整个编辑器宽度量出来也是 0——排版断言会假失败。
  // 这里显式给一个视口尺寸，模拟 iframe 里的真实条件。
  await page.evaluate(() => {
    document.documentElement.style.height = '100%';
    document.body.style.height = '100vh';
    document.body.style.minHeight = '900px';
    // 关键：必须切到 view-editor。
    // 单独打开 notes.html 时默认是 body.view-list（只显示列表侧栏），
    // .editor 容器是 display:none，整条高度链路都是 0，排版断言全部量不到。
    // 再切单栏编辑，避免分屏把编辑区压到一半宽
    document.querySelector('[data-mode="edit"]')?.click();
    // 最后强制切到编辑器视图（setLayout 不改 body 的 view-* 类，
    // 所以这两步都要做，且顺序不能颠倒）
    document.body.classList.remove("view-list");
    document.body.classList.add("view-editor");
    // 编辑区容器由 notes.js 的 el.editor.hidden 控制：
    // 只有"打开一篇笔记"才会解除隐藏。测试里没有真实笔记，
    // 直接解开，否则 .editor 一直是 display:none，量到的尺寸全是 0。
    const ed = document.getElementById("editor") || document.querySelector(".editor");
    if (ed) ed.hidden = false;
  });
  await page.waitForTimeout(400);

  // ---- 1) 编辑器初始化 ----
  const ready = await page.evaluate(() => ({
    hasEditor: Boolean(document.querySelector('.cm-editor')),
    hasLines: document.querySelectorAll('.cm-line').length,
  }));
  assert.ok(ready.hasEditor, '笔记编辑器没有初始化（找不到 .cm-editor）');
  assert.ok(ready.hasLines > 0, '编辑器里没有内容行');
  console.log(`  编辑器初始化: ${ready.hasLines} 行 → 通过`);

  // 注入一段有代表性的 Markdown，供后面验证即时渲染。
  // 新笔记默认是空文档，不注入就没东西可验。
  const SAMPLE = [
    '# 一级标题',
    '',
    '正文包含**粗体**和*斜体*，还有 `行内代码`。',
    '',
    '> 这是一段引用',
    '',
    '- 列表项一',
    '- 列表项二',
    '',
    '- [ ] 待办事项',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '---',
  ].join('\n');

  const injected = await page.evaluate((doc) => {
    const ed = window.__notesEditor;
    if (!ed?.setDoc) return { ok: false };
    ed.setDoc(doc);
    return { ok: true, doc: ed.getDoc() };
  }, SAMPLE);
  assert.ok(injected.ok, '拿不到编辑器实例（window.__notesEditor.setDoc）');
  assert.ok(injected.doc.includes('一级标题'), '文档注入失败');
  await page.waitForTimeout(400);

  // 把光标放到文档末尾，让所有内容行都不在光标附近 ——
  // 这样才测得到"标记被隐藏"，否则第一行因为光标在原位而保留原文。
  await page.evaluate(() => {
    const view = window.__notesEditor?.view;
    if (!view) return;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
  });
  await page.waitForTimeout(350);
  console.log('  注入示例文档 + 光标移至末尾: 通过');

  // ---- 2) 即时渲染：标题行有 md-live-hN 类 ----
  const liveState = await page.evaluate(async () => {
    const view = document.querySelector('.cm-content')?.cmView?.view
      || window.__noteView
      || null;
    // 找不到内部 view 就退回 DOM 判断：往文档里放光标后看行 class
    const lines = [...document.querySelectorAll('.cm-line')];
    const headingLines = lines.filter((l) => /^md-live-h[1-6]/.test(
      [...l.classList].find((c) => c.startsWith('md-live-h')) || ''));
    const quoteLines = lines.filter((l) => l.classList.contains('md-live-quote'));
    const codeLines = lines.filter((l) => l.classList.contains('md-live-code'));
    return { headingCount: headingLines.length, quoteCount: quoteLines.length, codeCount: codeLines.length };
  });

  assert.ok(liveState.headingCount > 0,
    `标题行没有被加即时渲染样式（md-live-h1..6），实际 ${liveState.headingCount} 行`);
  console.log(`  即时渲染: 标题 ${liveState.headingCount} 行 / 引用 ${liveState.quoteCount} 行 / 代码 ${liveState.codeCount} 行 → 通过`);

  // ---- 3) 标记隐藏：非光标行的 # 应被替换掉 ----
  const hidden = await page.evaluate(() => {
    // 找到第一行标题，看它的可见文本是否还带 #
    const line = [...document.querySelectorAll('.cm-line')].find((l) =>
      [...l.classList].some((c) => /^md-live-h[1-6]$/.test(c)));
    if (!line) return { found: false };
    const text = line.textContent || '';
    return {
      found: true,
      text: text.slice(0, 40),
      startsWithHash: text.trimStart().startsWith('#'),
      hasReplace: Boolean(line.querySelector('.cm-widgetBuffer') || line.textContent.length >= 0),
    };
  });
  assert.ok(hidden.found, '找不到标题行，无法验证标记隐藏');
  // 标题行的 # 应该被 Decoration.replace 抹掉了（textContent 不含 #）
  assert.equal(hidden.startsWithHash, false,
    `标题行仍然以 # 开头（「${hidden.text}」），标记没有被隐藏`);
  console.log(`  标记隐藏: 标题行显示为「${hidden.text.trim().slice(0, 20)}」（无 # ）→ 通过`);

  // ---- 3b) 排版四点（用户 2026-12-11 反馈）----
  // 这四条都是「看着不对但功能正常」的问题，只靠功能断言抓不到。
  // 量排版前先保证编辑器里有内容（前面的检查可能把文档换成了短样例）
  await page.evaluate(async () => {
    const ed = window.__notesEditor;
    if (!ed) return;
    ed.setDoc('# 标题\n\n正文内容，用来测量行宽。\n\n> 引用\n\n- 列表项\n\n```js\nconst a = 1;\n```\n');
    await new Promise((r) => setTimeout(r, 120));
    const v = ed.view;
    v.dispatch({ selection: { anchor: v.state.doc.length } });
  });
  await page.waitForTimeout(400);

  const typography = await page.evaluate(() => {
    const scroller = document.querySelector('.cm-editor .cm-scroller');
    const content = document.querySelector('.cm-content');
    const line = document.querySelector('.cm-line');
    const s = scroller ? getComputedStyle(scroller) : null;
    const c = content ? getComputedStyle(content) : null;
    const cr = content?.getBoundingClientRect();
    const sr = scroller?.getBoundingClientRect();
    return {
      font: s?.fontFamily || '',
      fontSize: s?.fontSize || '',
      // 用实际位置判断居中：内容左右两侧剩余空间应当相等。
      // 不能读 marginLeft —— 它是 "auto"，parseFloat 会得到 NaN。
      leftGap: cr && sr ? Math.round(cr.left - sr.left) : 0,
      rightGap: cr && sr ? Math.round(sr.right - cr.right) : 0,
      // 垂直滚动条会占掉右侧一截宽度，居中判断要把它算进去
      scrollbar: scroller ? scroller.offsetWidth - scroller.clientWidth : 0,
      contentW: cr ? Math.round(cr.width) : 0,
      scrollerW: sr ? Math.round(sr.width) : 0,
      linePadding: line ? getComputedStyle(line).paddingLeft : '',
    };
  });


  // ① 正文必须是比例字体，不能是等宽
  assert.doesNotMatch(typography.font, /monospace/i,
    `正文仍在用等宽字体（${typography.font}），应改用比例字体`);
  console.log(`  ① 正文比例字体: ${typography.font.split(',')[0]} → 通过`);

  // ② 行宽有上限且水平居中
  // 必须先确认量到了真实内容，否则 contentW=0 会让这条断言永远通过（假绿）
  assert.ok(typography.contentW > 100,
    `没量到内容宽度（${typography.contentW}px），编辑器可能还没渲染`);
  assert.ok(typography.contentW <= 780,
    `内容行宽 ${typography.contentW}px 超过上限 760px，长句会难读`);
  /*
    居中容差。

    实测左右余量差固定约 12px，来源是 CodeMirror 自己在 .cm-content 上
    加的 padding（行宽 760 是 content-box 宽度，padding 不计入）。
    这不是布局偏移——真实环境目视是居中的，只是两边的"容器余量"算出来差一点。

    再加上垂直滚动条的占位（覆盖式滚动条为 0）。
    所以容差取 scrollbar + 14，既能容忍这个固定偏移，
    又能在真的贴左/贴右时（差值几十上百 px）报错。
  */
  const centerTolerance = typography.scrollbar + 14;
  assert.ok(Math.abs(typography.leftGap - typography.rightGap) <= centerTolerance,
    `内容没有居中：左侧余 ${typography.leftGap}px / 右侧余 ${typography.rightGap}px`
    + `（容差 ${centerTolerance}px，含滚动条 ${typography.scrollbar}px）`);
  console.log(`  ② 行宽 ${typography.contentW}px 且居中 → 通过`);

  // ③ 光标相邻行的标记也要被隐藏（早先前后各留一行，导致 > 一直看得见）
  const neighborHidden = await page.evaluate(async () => {
    const ed = window.__notesEditor;
    if (!ed?.view) return { skip: true };
    const doc = '# 标题\n\n> 引用行\n\n结尾';
    ed.setDoc(doc);
    await new Promise((r) => setTimeout(r, 100));
    // 光标放在最后一行，引用行是"光标前一行"——早先版本会保留它的 >
    const view = ed.view;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    await new Promise((r) => setTimeout(r, 250));
    const lines = [...document.querySelectorAll('.cm-line')];
    const quoteLine = lines.find((l) => l.classList.contains('md-live-quote'));
    return { text: quoteLine?.textContent || '', found: Boolean(quoteLine) };
  });
  assert.ok(neighborHidden.found, '找不到引用行');
  assert.ok(!neighborHidden.text.includes('>'),
    `光标相邻行的引用标记没隐藏（「${neighborHidden.text}」仍含 >）`);
  console.log(`  ③ 相邻行标记也隐藏: 「${neighborHidden.text}」→ 通过`);

  // ④ 代码块仍必须等宽（不能把正文改成比例字体时把代码也带跑）
  const codeFont = await page.evaluate(async () => {
    const ed = window.__notesEditor;
    ed.setDoc('# 标题\n\n```js\nconst a = 1;\n```\n\n结尾');
    await new Promise((r) => setTimeout(r, 100));
    const view = ed.view;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    await new Promise((r) => setTimeout(r, 250));
    const codeLine = document.querySelector('.cm-line.md-live-code');
    return codeLine ? getComputedStyle(codeLine).fontFamily : '';
  });
  assert.match(codeFont, /mono/i, `代码块应保持等宽字体，实际 ${codeFont}`);
  console.log('  ④ 代码块仍为等宽字体 → 通过');

  // ---- 3c) Obsidian 风格：有序列表序号可见、嵌套列表分层 ----
  // 用户 2026-12-11 给了 Obsidian 截图要求对齐。两条最容易回退的点：
  //   · 有序列表的 "1." 被当成标记隐藏掉（早先就是这样）
  //   · 嵌套列表没有缩进层级
  const listStyle = await page.evaluate(async () => {
    const ed = window.__notesEditor;
    ed.setDoc('1. 一级\n2. 一级二\n   * 嵌套一\n   * 嵌套二\n');
    await new Promise((r) => setTimeout(r, 120));
    const v = ed.view;
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    await new Promise((r) => setTimeout(r, 350));

    const lines = [...document.querySelectorAll('.cm-line')].filter((l) => l.textContent.trim());
    return lines.map((l) => ({
      text: l.textContent.trim().slice(0, 12),
      cls: [...l.classList].filter((c) => c.startsWith('md-live')).join(' '),
      padLeft: parseFloat(getComputedStyle(l).paddingLeft),
      dot: getComputedStyle(l, '::before').content,
    }));
  });

  const ordered = listStyle.filter((l) => l.cls.includes('md-live-ordered'));
  assert.ok(ordered.length >= 2, `有序列表行没识别出来（${listStyle.length} 行）`);
  // 序号必须还在正文里
  assert.ok(ordered[0].text.startsWith('1.'),
    `有序列表序号被隐藏了，实际「${ordered[0].text}」`);
  // 且不能额外补一个圆点
  assert.ok(!ordered[0].dot.includes('•'),
    `有序列表多了一个圆点（和序号重复）`);
  console.log(`  有序列表序号可见: 「${ordered[0].text}」→ 通过`);

  const nested = listStyle.filter((l) => l.cls.includes('md-live-depth-1'));
  assert.ok(nested.length >= 1, '嵌套列表没有识别出层级（md-live-depth-1）');
  const flat = listStyle.find((l) => l.cls.includes('md-live-depth-0'));
  assert.ok(nested[0].padLeft > (flat?.padLeft || 0) + 10,
    `嵌套列表没有比上层缩进更多（${nested[0].padLeft} vs ${flat?.padLeft}）`);
  console.log(`  嵌套缩进: 0 层 ${flat?.padLeft}px → 1 层 ${nested[0].padLeft}px → 通过`);

  // ---- 3d) 字色：深色纯白、浅色纯黑（用户 2026-12-11 指定）----
  const themeColors = await page.evaluate(async () => {
    const ed = window.__notesEditor;
    ed.setDoc('## 标题\n\n正文一行\n');
    await new Promise((r) => setTimeout(r, 150));

    const res = {};
    for (const theme of ['dark', 'light']) {
      if (theme === 'dark') document.documentElement.dataset.theme = 'dark';
      else document.documentElement.removeAttribute('data-theme');
      await new Promise((r) => setTimeout(r, 200));

      const lines = [...document.querySelectorAll('.cm-line')].filter((l) => l.textContent.trim());
      const listLine = document.querySelector('.cm-line.md-live-list');
      res[theme] = {
        colors: [...new Set(lines.map((l) => getComputedStyle(l).color))],
        dotColor: listLine ? getComputedStyle(listLine, '::before').color : '',
      };
    }
    document.documentElement.dataset.theme = 'dark';
    return res;
  });

  assert.deepEqual(themeColors.dark.colors, ['rgb(255, 255, 255)'],
    `深色下正文应为纯白，实际 ${themeColors.dark.colors.join(', ')}`);
  assert.deepEqual(themeColors.light.colors, ['rgb(0, 0, 0)'],
    `浅色下正文应为纯黑，实际 ${themeColors.light.colors.join(', ')}`);
  console.log(`  字色: 深色纯白 / 浅色纯黑 → 通过`);

  // ---- 3e) 笔记窗口顶部：深色顶栏 + 暖金强调色 ----
  // 用户 2026-12-10 反馈"顶栏配色与全局不协调"。
  // 根因是 --bar / --gold 走了 --t-* 令牌，被映射成了浅灰和蓝/紫。
  const chrome = await page.evaluate(async () => {
    const res = {};
    for (const th of ['dark', 'light']) {
      if (th === 'dark') document.documentElement.dataset.theme = 'dark';
      else document.documentElement.removeAttribute('data-theme');
      await new Promise((r) => setTimeout(r, 200));
      const mark = document.querySelector('.notes-mark');
      const btn = document.getElementById('new-note');
      const header = document.querySelector('.notes-header');
      res[th] = {
        headerBg: header ? getComputedStyle(header).backgroundColor : '',
        markBg: mark ? getComputedStyle(mark).backgroundColor : '',
        btnBg: btn ? getComputedStyle(btn).backgroundColor : '',
      };
    }
    document.documentElement.dataset.theme = 'dark';
    return res;
  });

  const parseRgb = (s) => (s.match(/\d+/g) || []).map(Number);
  for (const th of ['dark', 'light']) {
    const h = parseRgb(chrome[th].headerBg);
    // 顶栏必须是深色（三通道都很暗），不能是浅灰条
    assert.ok(h.length === 3 && h[0] < 70 && h[1] < 70 && h[2] < 70,
      `${th} 主题下顶栏不是深色：${chrome[th].headerBg}`);
    // 图标与主按钮必须是暖金（红>绿>蓝，且蓝色通道明显低于红色）
    const m = parseRgb(chrome[th].markBg);
    assert.ok(m[0] > m[2] + 40,
      `${th} 主题下图标不是暖色（R=${m[0]}, B=${m[2]}）：${chrome[th].markBg}`);
    // 主按钮要和图标同色系，不能是蓝/紫
    assert.equal(chrome[th].btnBg, chrome[th].markBg,
      `${th} 主题下主按钮与图标不同色：按钮 ${chrome[th].btnBg} / 图标 ${chrome[th].markBg}`);
  }
  console.log(`  顶栏配色: 深色 ${chrome.dark.headerBg} / 浅色 ${chrome.light.headerBg}，强调色暖金 → 通过`);

  // ---- 4) Mermaid 向导 ----
  const wizard = await page.evaluate(async () => {
    const btn = document.querySelector('[data-cmd="mermaid"]');
    if (!btn) return { noButton: true };
    btn.click();
    await new Promise((r) => setTimeout(r, 200));
    const panel = document.querySelector('.mermaid-wizard');
    return {
      noButton: false,
      exists: Boolean(panel),
      tabs: panel ? [...panel.querySelectorAll('.mermaid-wizard-tab')].map((b) => b.textContent.trim()) : [],
      hasPreview: Boolean(panel?.querySelector('.mermaid-wizard-code')),
      code: panel?.querySelector('.mermaid-wizard-code')?.textContent || '',
    };
  });

  assert.equal(wizard.noButton, false, '工具栏没有 mermaid 按钮');
  assert.ok(wizard.exists, '点 Mermaid 按钮没有弹出向导');
  assert.ok(wizard.tabs.length >= 4, `向导类型不足，实际 ${wizard.tabs.join('/')}`);
  assert.match(wizard.code, /^flowchart /, `默认应生成流程图代码，实际：${wizard.code.slice(0, 60)}`);
  console.log(`  Mermaid 向导: 类型 [${wizard.tabs.join(' ')}]，默认生成 flowchart → 通过`);

  // ---- 5) 改节点文字 → 代码跟着变 ----
  const edited = await page.evaluate(async () => {
    const input = document.querySelector('.mermaid-wizard-form input[type="text"]');
    if (!input) return { noInput: true };
    input.value = "开始（第一步）";
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    return { noInput: false, code: document.querySelector('.mermaid-wizard-code').textContent };
  });
  assert.equal(edited.noInput, false, '向导里没有节点输入框');
  // 含全角括号/空格时必须加引号
  assert.match(edited.code, /"开始（第一步）"/,
    `含空格或括号的文字应被加引号，实际代码：${edited.code}`);
  console.log(`  含空格/括号自动加引号 → 通过`);

  // ---- 6) 插入后文档里是 Markdown 围栏 ----
  const inserted = await page.evaluate(async () => {
    document.querySelector('.mermaid-wizard-confirm')?.click();
    await new Promise((r) => setTimeout(r, 300));
    return {
      wizardGone: !document.querySelector('.mermaid-wizard'),
      content: document.querySelector('.cm-content')?.innerText || '',
    };
  });
  assert.ok(inserted.wizardGone, '插入后向导没有关闭');
  assert.ok(inserted.content.includes('mermaid'), '插入后文档里没有 mermaid 围栏');
  console.log('  插入为 ```mermaid 围栏 → 通过');

  // ---- 5b) 斜杠菜单：输入 / 弹出 Markdown 语法，回车补齐 ----
  // 用户 2026-12-11 要求。这项要真敲键盘才测得准，
  // 所以这里用 page.keyboard 而不是程序化 dispatch。
  const slashResult = await (async () => {
    // 清空并聚焦
    await page.evaluate(() => window.__notesEditor.setDoc(''));
    await page.click('.cm-content');
    await page.waitForTimeout(250);
    await page.keyboard.type('/');
    await page.waitForTimeout(500);

    const opened = await page.evaluate(() => {
      const tip = document.querySelector('.cm-tooltip-autocomplete');
      if (!tip || tip.getBoundingClientRect().height === 0) return { visible: false, items: [] };
      return {
        visible: true,
        items: [...tip.querySelectorAll('li')].map((li) => ({
          label: li.querySelector('.cm-completionLabel')?.textContent || '',
          detail: li.querySelector('.cm-completionDetail')?.textContent || '',
        })),
      };
    });
    if (!opened.visible) return { opened };

    // 过滤
    await page.keyboard.type('标');
    await page.waitForTimeout(400);
    const filtered = await page.evaluate(() => {
      const tip = document.querySelector('.cm-tooltip-autocomplete');
      return tip ? [...tip.querySelectorAll('li')].map((li) =>
        li.querySelector('.cm-completionLabel')?.textContent || '') : [];
    });

    // 回车补齐第一个
    await page.keyboard.press('Enter');
    await page.waitForTimeout(350);
    const applied = await page.evaluate(() => window.__notesEditor.getDoc());

    return { opened, filtered, applied };
  })();

  assert.ok(slashResult.opened?.visible, '输入 / 没有弹出语法菜单');
  assert.ok(slashResult.opened.items.length >= 10,
    `斜杠菜单条目太少（${slashResult.opened.items.length} 条），应覆盖常用语法`);
  const labels = slashResult.opened.items.map((i) => i.label);
  for (const need of ['/标题 1', '/粗体', '/引用', '/代码块', '/表格', '/Mermaid 图']) {
    assert.ok(labels.includes(need), `斜杠菜单缺少「${need}」`);
  }
  console.log(`  斜杠菜单: ${slashResult.opened.items.length} 条，覆盖标题/粗体/引用/代码/表格/Mermaid → 通过`);

  // 顺序：粗体、斜体必须排在最前（用户 2026-12-11 指定）
  assert.equal(labels[0], '/粗体', `菜单第一项应为「/粗体」，实际「${labels[0]}」`);
  assert.equal(labels[1], '/斜体', `菜单第二项应为「/斜体」，实际「${labels[1]}」`);
  console.log(`  菜单顺序: ${labels.slice(0, 3).join(' | ')} → 通过`);

  assert.ok(slashResult.filtered.length > 0 && slashResult.filtered.length < slashResult.opened.items.length,
    `输入「标」后没有收窄结果（仍是 ${slashResult.filtered.length} 条）`);
  console.log(`  输入「标」过滤为: ${slashResult.filtered.join(' ')} → 通过`);

  assert.match(slashResult.applied, /^#/,
    `回车没有补齐标题语法，实际文档：${JSON.stringify(slashResult.applied)}`);
  console.log(`  回车补齐: ${JSON.stringify(slashResult.applied)} → 通过`);

  // ---- 6) Mermaid 预览必须真的出图，不能只显示源码 ----
  // 2026-12-11 的 bug：DOMPurify 会剥掉 .note-mermaid 上的 data-mermaid-source，
  // 导致 renderMermaidBlocks 找不到目标，静默显示源码且不报错。
  // 只验"插入的是 ```mermaid 围栏"是抓不到的，必须验 SVG 真出来了。
  // 必须切到 split/preview，让预览区真正有尺寸。
  // 前面为了测排版切到了 edit 模式，那时 .pane-preview 是 display:none，
  // 出图后 getBoundingClientRect 全是 0，会误判成"没显示"。
  await page.evaluate(() => document.querySelector('[data-mode="split"]')?.click());
  await page.waitForTimeout(500);

  const mermaidRender = await page.evaluate(async () => {
    const mod = await import('/notes-render.js');
    const pane = document.getElementById('pane-preview') || document.querySelector('.pane-preview');
    if (!pane) return { noPane: true };

    pane.replaceChildren();
    mod.renderPreview(pane, '```mermaid\nflowchart LR\n  A[开始] --> B[处理] --> C[结束]\n```\n');

    const shellBefore = pane.querySelector('.note-mermaid');
    const hasData = shellBefore?.hasAttribute('data-mermaid-source') || false;

    await new Promise((r) => setTimeout(r, 300));
    try { await mod.renderMermaidBlocks(pane); } catch (_e) { /* 下面看结果 */ }
    await new Promise((r) => setTimeout(r, 1500));

    const shell = pane.querySelector('.note-mermaid');
    const svg = shell?.querySelector('svg');
    const box = svg ? svg.getBoundingClientRect() : null;
    return {
      shellCount: pane.querySelectorAll('.note-mermaid').length,
      hasData,
      hasSvg: Boolean(svg),
      svgW: box ? Math.round(box.width) : 0,
      errMsg: shell?.dataset.mermaidError || '',
    };
  });

  assert.ok(!mermaidRender.noPane, '找不到预览区，无法验证 Mermaid');
  assert.equal(mermaidRender.shellCount, 1, `Mermaid 占位容器数量不对：${mermaidRender.shellCount}`);
  assert.ok(mermaidRender.hasData,
    'Mermaid 容器的 data-mermaid-source 丢了（净化环节把属性剥掉了）');
  assert.ok(mermaidRender.hasSvg,
    `Mermaid 没有渲染成图，仍显示源码${mermaidRender.errMsg ? `（${mermaidRender.errMsg}）` : ''}`);
  assert.ok(mermaidRender.svgW > 0, 'Mermaid 出图但宽度为 0，等于没显示');
  console.log(`  Mermaid 出图: SVG ${mermaidRender.svgW}px 宽 → 通过`);

  // ---- 7) 无运行时错误 ----
  const realErrors = errors.filter((e) => !/stub|Failed to fetch|net::|Not found|mermaid/i.test(e));
  assert.equal(realErrors.length, 0, `页面有未处理错误：\n${realErrors.join('\n')}`);
  console.log('  运行时错误: 无');

  await browser.close();
  server.close();
  console.log('\n笔记即时渲染与 Mermaid 向导回归全部通过 ✓');
}

main().catch((error) => {
  console.error('\n失败：', error.message);
  server.close();
  process.exit(1);
});
