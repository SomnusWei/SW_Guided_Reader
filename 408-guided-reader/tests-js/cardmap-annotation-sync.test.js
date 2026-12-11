// 卡片导图批注同步（2026-12-11 用户反馈：打开导图后在 PDF 增删批注，导图左侧列表不变）。
//
// 根因：插件只在收到 lt-plugin-context 时 loadAnnotations() 一次，
// 之后宿主增删批注没有任何通知。
//
// 修法三条，这里逐条锁住，避免以后被改回去：
//   1. 宿主有 notifyCardMapAnnotationsChanged()，并且真的会用 sendToPlugin 发
//   2. upsert / 删除 / 撤销 三个收口点都调了它
//   3. 插件收到 lt-annotations-changed 会重新 loadAnnotations
//
// 为什么用源码静态检查而不是跑 e2e：
//   真实增删批注需要选区 + 真书，桩环境造不出来；
//   而这条链路的脆弱点恰恰是"某处忘了调通知"，静态检查最有效。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const APP = fs.readFileSync(
  new URL('../src/reader_service/static/app.js', import.meta.url), 'utf8');
const PLUGIN = fs.readFileSync(
  new URL('../plugins/mindmap/canvas.js', import.meta.url), 'utf8');

test('宿主提供批注变更广播，并走 pluginHost.sendToPlugin', () => {
  assert.match(APP, /function notifyCardMapAnnotationsChanged\(/,
    '缺少 notifyCardMapAnnotationsChanged：批注变了没人告诉卡片导图');
  const body = APP.slice(
    APP.indexOf('function notifyCardMapAnnotationsChanged('),
    APP.indexOf('async function addSelectionToCardMap('),
  );
  assert.match(body, /pluginHost\.isPanelOpen\(\)/,
    '广播前应先判断面板是否开着，否则每改一次批注都白发一条消息');
  assert.match(body, /sendToPlugin\(/,
    '广播必须真的发出去（sendToPlugin）');
  assert.match(body, /lt-annotations-changed/,
    '消息类型应为 lt-annotations-changed');
});

test('所有批注写入都走 writeAnnotations（含 saveAnnotation）', () => {
  /*
    这是第二次踩同一个坑：
      第一次以为 upsertAnnotation 是唯一入口，在它里面挂通知；
      结果 saveAnnotation（保存高亮/笔记/文本框）直接 state.annotationData.set(...)，
      完全绕过钩子 —— 用户在 PDF 加批注，导图列表永远不变。

    现在规定：除"从服务端读回填缓存"外，任何写批注都必须经过 writeAnnotations。
    这里扫描所有 raw 的 annotationData.set，只允许出现在两个包装函数内部。
  */
  // 先把块注释和行注释整段剔掉，否则说明文字里的
  // `state.annotationData.set(...)` 会被误算成真实调用
  const codeOnly = APP
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  const raw = [...codeOnly.matchAll(/state\.annotationData\.set\(/g)];
  assert.ok(raw.length >= 2, '至少应有 writeAnnotations / setAnnotationCache 两处包装');

  const wrappers = codeOnly.slice(
    codeOnly.indexOf('function writeAnnotations('),
    codeOnly.indexOf('function upsertAnnotation('),
  );
  const inside = (wrappers.match(/state\.annotationData\.set\(/g) || []).length;
  assert.equal(raw.length, inside,
    `除两个包装函数外不该再有 raw 的 annotationData.set，`
    + `实际 ${raw.length} 处、包装内 ${inside} 处 —— 说明有地方绕过了 writeAnnotations`);

  // saveAnnotation 必须走 writeAnnotations，这是最早漏掉的那条
  const save = APP.slice(
    APP.indexOf('async function saveAnnotation('),
    APP.indexOf('async function copySelection('),
  );
  assert.match(save, /writeAnnotations\(selection\.pageIndex/,
    'saveAnnotation 保存后没走 writeAnnotations：新增批注不会同步到卡片导图');
  assert.doesNotMatch(save, /state\.annotationData\.set\(/,
    'saveAnnotation 里不该再有直接 set');
});

test('三个收口点都通知了卡片导图', () => {
  /*
    upsertAnnotation 是所有"批注出现或变化"的唯一入口；
    删除有两条路径（正常删除、Ctrl+Z 撤销）。
    漏掉任何一条，对应操作就不会同步。
  */
  /*
    通知不再散落在各个调用点，而是收在 writeAnnotations 里统一发。
    这样新增一条写批注的代码路径时，只要走 writeAnnotations 就自动带通知，
    不会再出现"某个入口忘了调"（这次就是 saveAnnotation 漏了）。
  */
  const count = (APP.match(/notifyCardMapAnnotationsChanged\(/g) || []).length;
  assert.ok(count >= 2,
    `至少应有 1 处定义 + 1 处调用，实际 ${count} 次`);

  const writer = APP.slice(
    APP.indexOf('function writeAnnotations('),
    APP.indexOf('function setAnnotationCache('),
  );
  assert.match(writer, /notifyCardMapAnnotationsChanged/,
    'writeAnnotations 内部没发通知，等于白包一层');
  assert.match(writer, /state\.annotationData\.set/,
    'writeAnnotations 应该真的写数据');

  // 读缓存那条不能发通知，否则翻一页就一条噪音
  const cache = APP.slice(
    APP.indexOf('function setAnnotationCache('),
    APP.indexOf('function upsertAnnotation('),
  );
  assert.doesNotMatch(cache, /notifyCardMapAnnotationsChanged/,
    'setAnnotationCache 不该发通知（它只填缓存，不是用户变更）');
});

test('插件收到 lt-annotations-changed 会重载批注列表', () => {
  assert.match(PLUGIN, /data\.type === "lt-annotations-changed"/,
    '插件没有处理 lt-annotations-changed，列表永远不会刷新');
  // 收到后必须真的去重新拉批注，而不是只改个标记
  const handler = PLUGIN.slice(
    PLUGIN.indexOf('data.type === "lt-annotations-changed"'),
    PLUGIN.indexOf('lt-plugin-response', PLUGIN.indexOf('data.type === "lt-annotations-changed"')),
  );
  assert.match(handler, /loadAnnotations\(\)/,
    '收到通知后应调用 loadAnnotations()');
});

test('同一本书重新收到上下文也会重读批注', () => {
  /*
    关掉卡片导图再打开，revisionId 没变，原来的 if 分支进不去，
    列表就停在关闭前的状态。所以 else if 分支必须补一次 loadAnnotations。
  */
  const onContext = PLUGIN.slice(
    PLUGIN.indexOf('async function onContext('),
    PLUGIN.indexOf('function ', PLUGIN.indexOf('async function onContext(') + 20),
  );
  assert.match(onContext, /else if \(revisionId\)/,
    'onContext 缺少"同一本书"分支');
  const tail = onContext.slice(onContext.indexOf('else if (revisionId)'));
  assert.match(tail, /await loadAnnotations\(\)/,
    'same-book 分支里应重新加载批注');
});

test('详情栏颜色色块独立成行，不跟按钮挤在一起', () => {
  assert.match(PLUGIN, /className = "mm-detail-colors"/,
    '颜色块应放进独立的 mm-detail-colors 容器');
  const colors = PLUGIN.slice(
    PLUGIN.indexOf('className = "mm-detail-colors"'),
    PLUGIN.indexOf('if (node.group_id)', PLUGIN.indexOf('className = "mm-detail-colors"')),
  );
  assert.doesNotMatch(colors, /actions\.append/,
    '色块不该再 append 到按钮组里（会导致第一个色块被挤到「删除」右边）');
  assert.match(colors, /el\.detail\.append\(colors\)/,
    '色块容器要挂到详情栏上');
});
