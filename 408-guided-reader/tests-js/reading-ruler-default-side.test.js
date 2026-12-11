// 阅读尺滑轨的默认位置（2026-12-11 用户要求：默认贴 PDF 右边）。
//
// 这件事有两份实现，必须同步：
//   · plugins-ui.js     → 决定「设置 → 插件 → 阅读尺 → 浮标位置」的选中态
//   · plugin-overlay.js → 决定滑轨实际画在纸面哪一侧
// 只改一处的话，会出现"设置页显示右边、滑轨还在左边"，比不改更迷惑人。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const read = (p) => fs.readFileSync(
  new URL(`../src/reader_service/static/${p}`, import.meta.url), 'utf8');

const codeOf = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*\/\//.test(line))
  .join('\n');

const grabSideBody = (source) => {
  const code = codeOf(source);
  const start = code.indexOf('function readGrabSide()');
  assert.ok(start >= 0, '找不到 readGrabSide');
  const end = code.indexOf('\n}', start);
  return code.slice(start, end);
};

for (const file of ['plugins-ui.js', 'plugin-overlay.js']) {
  test(`${file}：阅读尺默认贴右边`, () => {
    const body = grabSideBody(read(file));
    // 判断式应把 "left" 当作例外值，其余一律 right
    assert.match(body, /=== "left" \? "left" : "right"/,
      `${file} 的默认值不是右侧：未设置时应返回 "right"`);
    assert.doesNotMatch(body, /=== "right" \? "right" : "left"/,
      `${file} 还是旧的「默认左边」写法`);
  });

  test(`${file}：catch 兜底也是右边`, () => {
    const body = grabSideBody(read(file));
    const catchPart = body.slice(body.indexOf('catch'));
    assert.match(catchPart, /return "right"/,
      `${file} 的 catch 兜底没改成 right —— localStorage 不可用时会退回左边`);
  });
}

test('两份 readGrabSide 的默认值保持一致', () => {
  const a = grabSideBody(read('plugins-ui.js'));
  const b = grabSideBody(read('plugin-overlay.js'));
  const pick = (s) => (s.match(/=== "(\w+)" \? "(\w+)" : "(\w+)"/) || []).slice(1).join('|');
  assert.equal(pick(a), pick(b),
    '设置页与滑轨两个 readGrabSide 判定不一致，会出现"设置说右边、滑轨在左边"');
});

test('插件说明文字也写的是右边', () => {
  const html = fs.readFileSync(
    new URL('../plugins/reading-ruler/index.html', import.meta.url), 'utf8');
  assert.match(html, /默认贴右边/,
    '阅读尺内置说明还写着「默认贴左边」，与实际行为不符');
});
