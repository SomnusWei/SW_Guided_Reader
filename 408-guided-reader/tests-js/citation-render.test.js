// 出处呈现（方案 §13.6–13.8）：回答里的 [n] chip、下方出处条、点开看原文。
//
// 这里用真实浏览器跑：enhanceCitations 依赖 TreeWalker / NodeFilter / Range，
// 手搓 DOM 桩测不出"插 chip 之后 annotateSourceText 的区间映射是否还成立"——
// 而那正是最容易回归的一处（chip 的 textContent 必须与原文 "[n]" 完全一致）。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const staticDir = new URL('../src/reader_service/static/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, staticDir), 'utf8');

const strip = (source) => source
  .replace(/^import .*$/gm, '')
  .replaceAll('export function', 'function')
  .replaceAll('export const', 'const');

// assistant-render.js 顶部依赖 vendor 的三件套。测试里用最小替身：
// marked.parse 只需把已转义的正文按空行分段（prepareMarkdownAndMath 已经做过转义），
// purifier 直接放行（模板内容本来就是自己生成的）。
const VENDOR_STUB = `
  window.marked = {
    Renderer: class { constructor() {} },
    setOptions() {},
    parse(md) {
      const blocks = [];
      for (const part of String(md).split(/\\n{2,}/)) {
        const fenced = part.match(/^\`\`\`[\\s\\S]*?\\n([\\s\\S]*?)\`\`\`$/);
        if (fenced) { blocks.push('<pre><code>' + fenced[1].replace(/\\n$/, '') + '</code></pre>'); continue; }
        const text = part.trim();
        if (text) blocks.push('<p>' + text + '</p>');
      }
      return blocks.join('');
    },
  };
  window.createDOMPurify = () => ({ sanitize: (fragment) => fragment });
  window.katex = { renderToString: () => '' };
  if (!window.crypto?.randomUUID) {
    window.crypto.randomUUID = () => '00000000-0000-4000-8000-000000000000';
  }
`;

const CITATIONS = [
  {
    index: 1,
    chunk_id: 1024,
    title: '伤寒论',
    heading: '辨太阳病脉证并治上 > 桂枝汤证',
    category: '经典',
    path: '中医教材/001-伤寒论.txt',
  },
  {
    index: 2,
    chunk_id: 1025,
    title: '伤寒论',
    heading: '辨太阳病脉证并治上 > 桂枝加葛根汤证',
    category: '经典',
    path: '中医教材/001-伤寒论.txt',
  },
];

let browser;

test.before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.READER_CHROMIUM
      || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true,
  });
});

test.after(async () => {
  await browser?.close();
});

async function mountPage() {
  const page = await browser.newPage();
  await page.setContent('<div id="host"></div>');
  await page.addScriptTag({ content: VENDOR_STUB });
  await page.addScriptTag({ content: strip(read('assistant-render.js')) });
  await page.addScriptTag({ content: strip(read('citation-panel.js')) });
  await page.addScriptTag({ content: strip(read('textbook-ui.js')) });
  return page;
}

test('回答里的 [n] 变成可点 chip，文字与原文完全一致', async () => {
  const page = await mountPage();
  try {
    const result = await page.evaluate((citations) => {
      const host = document.getElementById('host');
      renderAssistantAnswer(
        host,
        '太阳病的主方是桂枝汤[1]，兼项背强几几时用桂枝加葛根汤[2]。\n\n另有旁证[9]。',
        citations,
      );
      return {
        chips: [...host.querySelectorAll('.assistant-citation')].map((chip) => ({
          text: chip.textContent,
          index: chip.dataset.citationIndex,
          chunkId: chip.dataset.chunkId,
          title: chip.title,
          label: chip.getAttribute('aria-label'),
          tag: chip.tagName,
          type: chip.type,
        })),
        plain: host.textContent,
        mapped: [...host.querySelectorAll('.assistant-source-text')].every(
          (span) => span.dataset.assistantSourceStart !== undefined,
        ),
      };
    }, CITATIONS);

    assert.equal(result.chips.length, 2, '只应把 1、2 变 chip');
    assert.deepEqual(result.chips.map((chip) => chip.text), ['[1]', '[2]'], 'chip 文字必须保留方括号');
    assert.deepEqual(result.chips.map((chip) => chip.index), ['1', '2']);
    assert.deepEqual(result.chips.map((chip) => chip.chunkId), ['1024', '1025']);
    assert.equal(result.chips[0].tag, 'BUTTON');
    assert.equal(result.chips[0].type, 'button', 'chip 不能是提交按钮');
    assert.equal(result.chips[0].title, '《伤寒论》 · 辨太阳病脉证并治上 · 桂枝汤证');
    assert.match(result.chips[0].label, /^查看出处 1：/);
    assert.ok(result.plain.includes('另有旁证[9]'), '越界编号应保持普通文字');
    assert.equal(result.plain.includes('[9]'), true);
    assert.ok(result.mapped, '每个可见文本节点都应带源码区间');
  } finally {
    await page.close();
  }
});

test('代码块里的 [1] 不变成 chip', async () => {
  const page = await mountPage();
  try {
    const chips = await page.evaluate((citations) => {
      const host = document.getElementById('host');
      renderAssistantAnswer(host, '正文引用[1]。\n\n```\nprint("[1] [2]")\n```', citations);
      return {
        count: host.querySelectorAll('.assistant-citation').length,
        code: host.querySelector('pre code')?.textContent || '',
      };
    }, CITATIONS);
    assert.equal(chips.count, 1, '代码块里的方括号不应被 chip 化');
    assert.equal(chips.code.includes('[2]'), true);
  } finally {
    await page.close();
  }
});

test('带 chip 的回答仍能摘录：可见文本与源码区间一致，markdown 保留编号', async () => {
  const page = await mountPage();
  try {
    const outcome = await page.evaluate((citations) => {
      const host = document.getElementById('host');
      renderAssistantAnswer(host, '太阳病的主方是桂枝汤[1]，兼见表证用桂枝加葛根汤[2]。', citations);
      const bubble = host;
      const range = document.createRange();
      range.selectNodeContents(host);
      return {
        visible: range.toString().trim(),
        raw: renderedSelectionToRaw(range, bubble),
        markdown: selectionToMarkdown(range, bubble),
      };
    }, CITATIONS);

    assert.ok(outcome.raw, '带 chip 的回答选区应能还原为源码文本');
    assert.equal(outcome.raw.blocked, false);
    assert.equal(outcome.raw.selectedText, outcome.visible, '可见文本与还原文本必须逐字一致');
    assert.ok(outcome.raw.selectedText.includes('[1]'), '编号应留在摘录里');
    assert.ok(outcome.markdown.includes('桂枝汤[1]'), outcome.markdown);
  } finally {
    await page.close();
  }
});

test('出处条一行一条，点击带出完整出处元数据', async () => {
  const page = await mountPage();
  try {
    const result = await page.evaluate((citations) => {
      window.opened = [];
      const bar = renderCitationBar(citations, (citation) => window.opened.push(citation));
      document.getElementById('host').append(bar);
      const items = [...bar.querySelectorAll('.assistant-citation-item')];
      items[1].click();
      return {
        className: bar.className,
        labels: items.map((item) => item.querySelector('.assistant-citation-label').textContent),
        indexes: items.map((item) => item.querySelector('.assistant-citation-index').textContent),
        path: items[0].title,
        opened: window.opened,
      };
    }, CITATIONS);

    assert.equal(result.className, 'assistant-citation-bar');
    assert.deepEqual(result.indexes, ['1', '2']);
    assert.deepEqual(result.labels, [
      '《伤寒论》 · 桂枝汤证',
      '《伤寒论》 · 桂枝加葛根汤证',
    ]);
    assert.equal(result.path, '中医教材/001-伤寒论.txt');
    assert.deepEqual(result.opened.map((item) => item.chunk_id), [1025]);
  } finally {
    await page.close();
  }
});

test('chip 点击走事件委托：有出处数据用完整信息，没有则退化为 chunk_id', async () => {
  const page = await mountPage();
  try {
    const result = await page.evaluate((citations) => {
      window.opened = [];
      const host = document.getElementById('host');
      host.className = 'assistant-answer-bubble';
      host.innerHTML =
        '<p>甲<button type="button" class="assistant-citation" data-citation-index="2"'
        + ' data-chunk-id="1025" title="《伤寒论》">[2]</button>'
        + '<button type="button" class="assistant-citation" data-citation-index="7"'
        + ' data-chunk-id="" title="">[7]</button></p>';
      bindCitationChips(host, (citation) => window.opened.push(citation));

      host.querySelectorAll('.assistant-citation')[0].click();
      const withoutData = window.opened[0];
      host.dataset.citations = JSON.stringify(citations);
      host.querySelectorAll('.assistant-citation')[0].click();
      const withData = window.opened[1];
      host.querySelectorAll('.assistant-citation')[1].click();
      return { withoutData, withData, total: window.opened.length };
    }, CITATIONS);

    assert.equal(result.withoutData.chunk_id, 1025, '无元数据时退化为 chip 自带的 chunk_id');
    assert.equal(result.withoutData.title, '');
    assert.equal(result.withData.index, 2);
    assert.equal(result.withData.heading, '辨太阳病脉证并治上 > 桂枝加葛根汤证');
    assert.equal(result.total, 2, '没有 chunk_id 的 chip 不应触发面板');
  } finally {
    await page.close();
  }
});

test('检索状态映射成中文提示条，用上了就不打扰', () => {
  // 纯函数，不需要浏览器
  const source = strip(read('textbook-ui.js'));
  const sandbox = { document: { createElement: () => ({}) }, Set, Map, Number, String };
  const fn = new Function(
    'document',
    `${source}\n return citationStatusHint;`,
  );
  const citationStatusHint = fn(sandbox.document);

  assert.equal(citationStatusHint('used'), null, '正常用到教材时不出提示');
  assert.equal(citationStatusHint(''), null);
  assert.equal(citationStatusHint(undefined), null);
  assert.deepEqual(citationStatusHint('not_indexed'), {
    text: '资料库未建索引，正在使用通用知识作答',
    action: '去建立索引',
  });
  assert.deepEqual(citationStatusHint('not_mounted'), {
    text: '未挂载教材资料库，本次未使用本地教材',
    action: '去挂载',
  });
  assert.equal(citationStatusHint('building').action, '');
  assert.equal(citationStatusHint('none').text, '本地教材中未检索到相关内容');
  assert.equal(citationStatusHint('index_broken').text, '索引文件损坏，需要重建');
  assert.equal(citationStatusHint('谁知道呢').text, '本次未使用本地教材', '未知状态也要有兜底文案');
});

// 回归：出处条/提示条曾经用 answer.after() 挂载，而那时 answer 还没进 article，
// ChildNode.after() 在无父节点时是静默 no-op——界面上出处条整块不见，测试也照样"过"。
// 这条把它钉住：必须按序 append 到 article 上。
test('出处条与提示条按顺序挂在回答之后，不用无父节点的 after()', async () => {
  const source = fs.readFileSync(new URL('app.js', staticDir), 'utf8');
  // 去掉注释再匹配：说明文字里就写着 answer.after() 这个反例
  const app = source.replace(/^\s*\/\/.*$/gm, '');
  assert.match(
    app,
    /article\.append\(answer,\s*\.\.\.trailing,\s*turnActions\)/,
    '回答、出处条、提示条、操作按钮要一次性按序 append',
  );
  assert.doesNotMatch(app, /answer\.after\(/, 'answer 尚未入 DOM，after() 会被静默忽略');
  assert.match(app, /trailing\.push\(renderCitationBar/, '出处条要进 trailing 列表');
});

// ---- 设置页「教材检索」分组（§13.9）------------------------------------------
// 三条硬规则要被界面守住：不自动建索引、未挂载要明说、状态行要能读出体积与时间。

async function mountSettings(page, state) {
  return page.evaluate((initial) => {
    window.calls = [];
    window.confirmed = [];
    const api = async (path, options = {}) => {
      window.calls.push({ path, method: options.method || 'GET', body: options.body || null });
      if (path === '/api/library/index' && (!options.method || options.method === 'GET')) return initial;
      if (path === '/api/library/index/build') {
        return { started: true, progress: { state: 'running', done: 0, total: 35 } };
      }
      if (path === '/api/library/index/settings') {
        return { settings: JSON.parse(options.body || '{}') };
      }
      if (path === '/api/library/index/clean') return { cleaned: true, files: [{ name: 'index-x.sqlite3', bytes: 1024 }] };
      return {};
    };
    window.confirm = () => true;
    const settings = createTextbookSettings({ api, announce: () => {} });
    document.getElementById('host').append(settings.element);
    settings.refresh();
    return settings.statusText;
  }, state);
}

test('未挂载资料库时说明去哪儿挂载，且不给建索引入口', async () => {
  const page = await mountPage();
  try {
    await mountSettings(page, {
      mounted: false, enabled: true, scope: 'slim', index: { built: false }, building: false,
    });
    const view = await page.evaluate(() => ({
      status: document.querySelector('.settings-status').textContent,
      buildDisabled: [...document.querySelectorAll('.settings-action')]
        .find((button) => button.textContent.includes('索引') && button.className.includes('settings-action')).disabled,
      scopes: [...document.querySelectorAll('.textbook-scope strong')].map((node) => node.textContent),
    }));
    assert.match(view.status, /未挂载资料库/);
    assert.match(view.status, /SKILL/);
    assert.equal(view.buildDisabled, true, '没挂载就点不动建索引');
    assert.deepEqual(view.scopes, ['精简（推荐）', '标准', '自定义']);
  } finally {
    await page.close();
  }
});

test('已建索引时状态行给出部数、段数、体积、更新时间与范围', async () => {
  const page = await mountPage();
  try {
    await mountSettings(page, {
      mounted: true, enabled: true, scope: 'slim', building: false,
      index: {
        built: true, documents: 35, chunks: 51493, bytes: 262279168, bytes_wal: 0,
        built_at: 1760000000, scope: 'slim',
      },
    });
    const status = await page.evaluate(() => document.querySelector('.settings-status').textContent);
    assert.match(status, /35 部/);
    assert.match(status, /5\.1 万 段/);
    assert.match(status, /250\.1 MB/);
    assert.match(status, /更新于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    assert.match(status, /范围 slim/);
  } finally {
    await page.close();
  }
});

test('已建索引后按钮变「重建索引」，点击带 rebuild 提交并进入进度态', async () => {
  const page = await mountPage();
  try {
    await mountSettings(page, {
      mounted: true, enabled: true, scope: 'slim', building: false,
      index: { built: true, documents: 35, chunks: 10, bytes: 1024, built_at: 1760000000 },
    });
    const result = await page.evaluate(async () => {
      const button = [...document.querySelectorAll('.settings-action')]
        .find((node) => node.textContent === '重建索引');
      const label = button.textContent;
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        label,
        calls: window.calls,
        text: document.querySelector('.settings-status').textContent,
      };
    });
    assert.equal(result.label, '重建索引');
    const build = result.calls.find((call) => call.path === '/api/library/index/build');
    assert.ok(build, '要发一次建索引请求');
    assert.equal(build.method, 'POST');
    assert.deepEqual(JSON.parse(build.body), { scope: 'slim', rebuild: true });
  } finally {
    await page.close();
  }
});
