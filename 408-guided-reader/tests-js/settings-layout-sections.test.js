// 设置面板不再提供「问 AI 面板位置」「卡片导图位置」两栏（2026-12-11 用户要求）。
//
// 注意区分两件事：
//   · 设置**界面**要删掉 —— 用户不想在这里调位置
//   · 运行时**能力**要保留 —— 面板仍要能切停靠/浮层、记宽度
//     靠的是 assistant-layout.js / cardmap-layout.js 里的读写函数，
//     以及各面板自己的 UI（分屏按钮、拖分割线、📌 置顶）
//
// 所以这里锁两件事：settings-ui.js 不再挂这两栏；两个 layout 模块的导出仍在。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const SETTINGS = fs.readFileSync(
  new URL('../src/reader_service/static/settings-ui.js', import.meta.url), 'utf8');

const codeOf = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*\/\//.test(line))
  .join('\n');

test('设置面板不再挂「问 AI 面板位置」', () => {
  const code = codeOf(SETTINGS);
  assert.doesNotMatch(code, /createAssistantLayoutSettings/,
    'settings-ui.js 还在引用 createAssistantLayoutSettings');
  assert.doesNotMatch(code, /assistantLayoutSection/,
    'settings-ui.js 还在挂 assistantLayoutSection');
});

test('设置面板不再挂「卡片导图位置」', () => {
  const code = codeOf(SETTINGS);
  assert.doesNotMatch(code, /createCardMapSettings/,
    'settings-ui.js 还在引用 createCardMapSettings');
  assert.doesNotMatch(code, /cardMapSection/,
    'settings-ui.js 还在挂 cardMapSection');
});

test('通用页仍保留外观 / 同步 / 存储三块', () => {
  const code = codeOf(SETTINGS);
  assert.match(code, /addTab\("general"/,
    '通用页不见了');
  for (const section of ['appearanceSection', 'syncSection', 'storageSection']) {
    assert.match(code, new RegExp(`panel\\.append\\([^)]*${section}`),
      `通用页缺 ${section}`);
  }
});

test('运行时仍能读写面板偏好（能力不能跟着界面一起删）', () => {
  /*
    这两对函数是面板位置记忆的底座：
      assistant-layout.js  → readLayout / writeLayout / normalizeLayout
      cardmap-layout.js    → readCardLayout / writeCardLayout / normalizeCardLayout
    删设置只是不暴露开关，不能把运行时也拆了。
  */
  const read = (p) => fs.readFileSync(new URL(`../src/reader_service/static/${p}`, import.meta.url), 'utf8');

  const assistant = read('assistant-layout.js');
  for (const fn of ['readLayout', 'writeLayout', 'normalizeLayout']) {
    assert.match(assistant, new RegExp(`export function ${fn}\\(`),
      `assistant-layout.js 缺 ${fn}`);
  }

  const cardmap = read('cardmap-layout.js');
  for (const fn of ['readCardLayout', 'writeCardLayout', 'normalizeCardLayout']) {
    assert.match(cardmap, new RegExp(`export function ${fn}\\(`),
      `cardmap-layout.js 缺 ${fn}`);
  }
});
