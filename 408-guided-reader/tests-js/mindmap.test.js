// 思维导图插件护栏：布局、@ 引用语法、清单权限、宿主代理约定。
//
// 布局是纯函数，能在这里挡住三类回退：
//   1. 兄弟节点纵向重叠（子节点高度没参与父节点定位）；
//   2. 折叠后子节点还在画（折叠只改 collapsed 却忘了剪枝）；
//   3. 深度优先顺序错乱（x 不递增，连线往回折）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { METRICS, estimateNodeSize, layoutTree } from "../plugins/mindmap/layout.js";
import {
  activeMention,
  insertRef,
  parseRefs,
  plainPreview,
} from "../plugins/mindmap/inline-md.js";
import { createHistory } from "../plugins/mindmap/history.js";
import {
  buildAnnotationTree,
  groupAnnotations,
} from "../plugins/mindmap/outline-tree.js";

const root = path.resolve(process.cwd());
const read = (relative) => readFile(path.join(root, relative), "utf8");

const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function tree() {
  return [
    { id: "r", parent_id: null, order_index: 1024, text: "全书总结" },
    { id: "a", parent_id: "r", order_index: 1024, text: "经络总论" },
    { id: "b", parent_id: "r", order_index: 2048, text: "腧穴总论" },
    { id: "a1", parent_id: "a", order_index: 1024, text: "十二经脉" },
    { id: "a2", parent_id: "a", order_index: 2048, text: "奇经八脉" },
  ];
}

test("布局：空树不炸，宽高为 0", () => {
  const layout = layoutTree([]);
  assert.equal(layout.positions.size, 0);
  assert.equal(layout.width, 0);
  assert.equal(layout.height, 0);
  assert.deepEqual(layout.roots, []);
});

test("布局：单根落在原点", () => {
  const layout = layoutTree([{ id: "r", parent_id: null, order_index: 1, text: "根" }]);
  const box = layout.positions.get("r");
  assert.equal(box.x, 0);
  assert.equal(box.y, 0);
  assert.equal(box.w, METRICS.nodeWidth);
});

test("布局：每一层都比父级更靠右，子节点在父右侧留出 hGap", () => {
  const layout = layoutTree(tree());
  const r = layout.positions.get("r");
  const a = layout.positions.get("a");
  const a1 = layout.positions.get("a1");
  assert.ok(a.x > r.x, "一级子节点必须在父右侧");
  assert.equal(a.x, r.x + r.w + METRICS.hGap);
  assert.equal(a1.x, a.x + a.w + METRICS.hGap);
});

test("布局：兄弟节点纵向不重叠", () => {
  const layout = layoutTree(tree());
  const a = layout.positions.get("a");
  const b = layout.positions.get("b");
  assert.ok(b.y >= a.y + a.h, `兄弟重叠：a 底 ${a.y + a.h}，b 顶 ${b.y}`);
  const a1 = layout.positions.get("a1");
  const a2 = layout.positions.get("a2");
  assert.ok(a2.y >= a1.y + a1.h);
});

test("布局：根垂直居中于子树", () => {
  const layout = layoutTree(tree());
  const r = layout.positions.get("r");
  const a = layout.positions.get("a");
  const b = layout.positions.get("b");
  const top = Math.min(a.y, b.y);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  const center = (top + bottom) / 2;
  assert.ok(Math.abs((r.y + r.h / 2) - center) < 1.5, "父节点应垂直居中于子节点整体");
});

test("布局：折叠后子节点不参与排布", () => {
  const nodes = tree().map((node) => (node.id === "a" ? { ...node, collapsed: true } : node));
  const layout = layoutTree(nodes);
  assert.ok(!layout.positions.has("a1"));
  assert.ok(!layout.positions.has("a2"));
  // 只剩 根→a、根→b 两条：a 的两个子节点被剪掉，兄弟 b 不受影响
  assert.equal(layout.edges.length, 2);
  assert.ok(!layout.edges.some((edge) => edge.parentId === "a"));
});

test("布局：多根纵向排开，互不重叠", () => {
  const layout = layoutTree([
    { id: "r1", parent_id: null, order_index: 1, text: "第一张" },
    { id: "r2", parent_id: null, order_index: 2, text: "第二张" },
  ]);
  const first = layout.positions.get("r1");
  const second = layout.positions.get("r2");
  assert.ok(second.y >= first.y + first.h);
});

test("布局：长文本按行增高，但有上限", () => {
  const short = estimateNodeSize("短");
  const long = estimateNodeSize("很长".repeat(80));
  assert.ok(long.h > short.h);
  assert.ok(long.h <= METRICS.maxLines * METRICS.lineHeight + METRICS.paddingY * 2);
});

test("@ 引用：只认标准 uuid，去重且保序", () => {
  const text = `@{${A_ID}|甲} @{${B_ID}|乙} @{${A_ID}|甲又说一次} @{not-a-uuid|忽略}`;
  const refs = parseRefs(text);
  assert.equal(refs.length, 2);
  assert.equal(refs[0].id, A_ID);
  assert.equal(refs[1].id, B_ID);
});

test("@ 引用：确认输入弹窗只在光标紧跟 @ 时出现", () => {
  assert.deepEqual(activeMention("写 @足三", 5), { start: 2, query: "足三" });
  assert.deepEqual(activeMention("@", 1), { start: 0, query: "" });
  assert.equal(activeMention("邮箱 a@b", 7), null, "邮箱里的 @ 不该触发");
  assert.equal(activeMention("换行 @\n内容", 8), null);
  assert.equal(activeMention("没有 at", 6), null);
});

test("@ 引用：插入后光标落在标记之后，且把 @ 查询替换干净", () => {
  const result = insertRef("写在 @足三 后面", { start: 3, query: "足三" }, {
    id: A_ID, label: "足三里", page: 63,
  });
  assert.ok(result.text.startsWith("写在 @{"));
  assert.ok(result.text.includes(`@{${A_ID}|足三里 p.64}`));
  assert.ok(!result.text.includes("@足三 "));
  assert.equal(result.caret, result.text.indexOf("}") + 1);
});

test("@ 引用：标签里的换行和右花括号会被清理，不会破坏标记", () => {
  const result = insertRef("", null, { id: B_ID, label: "合谷}\n下一行", page: 0 });
  assert.equal((result.text.match(/\}/g) || []).length, 1, "标记内不能出现游离的右括号");
  assert.ok(!result.text.includes("\n"));
});

test("纯文本摘要：去标记、截断", () => {
  const preview = plainPreview(`> 「原文」\n\n**重点** @{${A_ID}|足三里 p.64}`, 12);
  assert.ok(!preview.includes("@{")); 
  assert.ok(!preview.includes("**"));
  assert.ok(preview.endsWith("…"));
});

test("清单：声明了四项数据权限，窗口够大", async () => {
  const manifest = JSON.parse(await read("plugins/mindmap/plugin.json"));
  assert.equal(manifest.id, "mindmap");
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ["anki:write", "annotations:read", "mindmap:write", "outline:read"],
  );
  assert.ok(manifest.window.width >= 1000, "画布需要至少 1000px 宽");
  assert.ok(manifest.window.height >= 700);
  assert.equal(manifest.entry, "index.html");
});

test("插件页：全走宿主代理，不自己 fetch、不碰 token", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  assert.ok(source.includes("lt-plugin-request"), "数据请求必须经宿主代理");
  assert.ok(!/fetch\(/.test(source), "插件页不该自己发 HTTP 请求");
  assert.ok(!/X-Reader-Token/.test(source), "插件页拿不到也不该提 token");
  assert.ok(source.includes("reveal-page"), "点引用要能回跳 PDF");
});

test("宿主：请求代理默认拒绝，且导图写操作要求 mindmap:write", async () => {
  const host = await read("src/reader_service/static/plugin-host.js");
  assert.ok(host.includes("lt-plugin-request"));
  assert.ok(host.includes("lt-plugin-response"));
  assert.ok(host.includes("PERMISSION_RULES"));
  assert.ok(host.includes("mindmap:write"));
  assert.ok(host.includes("annotations:read"));
  assert.ok(host.includes("applyDialogSize"), "弹窗尺寸要读 manifest");
  assert.ok(host.includes("这条接口不对插件开放"), "未匹配的路径必须拒绝");
});

test("样式：插件弹窗尺寸走 CSS 变量，回落 980×720", async () => {
  const css = await read("src/reader_service/static/styles.css");
  assert.ok(css.includes("--plugin-dialog-width"));
  assert.ok(css.includes("--plugin-dialog-height"));
  assert.ok(css.includes("var(--plugin-dialog-width, 980px)"));
});

/* ------------------------------------------------------------ 撤销/重做 */

function fakeHistory() {
  let current = { nodes: [] };
  const applied = [];
  const history = createHistory({
    limit: 3,
    snapshot: () => JSON.parse(JSON.stringify(current)),
    apply: async (frame) => {
      if (frame.fail) return false;
      current = JSON.parse(JSON.stringify(frame));
      applied.push(current.nodes.length);
      return true;
    },
  });
  return { history, applied, set: (value) => { current = value; }, get: () => current };
}

test("撤销：回到上一帧，重做再前进", async () => {
  const { history, set, get } = fakeHistory();
  history.record();
  set({ nodes: [1] });
  history.record();
  set({ nodes: [1, 2] });

  assert.equal(history.canUndo(), true);
  assert.equal(await history.undo(), true);
  assert.deepEqual(get().nodes, [1]);
  assert.equal(await history.undo(), true);
  assert.deepEqual(get().nodes, []);
  assert.equal(history.canUndo(), false);

  assert.equal(await history.redo(), true);
  assert.deepEqual(get().nodes, [1]);
});

test("撤销：apply 失败不消耗栈，可以再试", async () => {
  const { history, set, get } = fakeHistory();
  set({ nodes: ["当前"] });
  history.record();
  set({ nodes: ["改后"] });
  // 制造一帧恢复失败：栈顶帧带 fail 标记
  const frame = { nodes: ["坏帧"], fail: true };
  set(frame);
  history.record();
  set({ nodes: ["又来"] });
  // 第一次 undo 要恢复的是「坏帧」，apply 返回 false
  assert.equal(await history.undo(), false);
  assert.equal(history.canUndo(), true, "失败的撤销不能吞掉这一帧");
  assert.deepEqual(get().nodes, ["又来"], "失败时当前内容保持不动");
});

test("撤销：record 会清掉 redo 分支，栈深按 limit 截断", async () => {
  const { history, set } = fakeHistory();
  for (let index = 0; index < 5; index += 1) {
    history.record();
    set({ nodes: [index] });
  }
  assert.equal(history.depth().undo, 3, "limit=3，只留最近三帧");
  history.reset();
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
});

/* ------------------------------------------------------------ 批注摊平 */

function annotation(id, page, quote, body = "") {
  return { id, pdf_page_index: page, quote, body };
}

const CHAPTERS = [
  { kind: "CHAPTER", title: "第一章 经络总论", start_page: 0, end_page: 40 },
  { kind: "CHAPTER", title: "第二章 腧穴总论", start_page: 40, end_page: 90 },
  { kind: "SECTION", title: "第一节 不该出现", start_page: 10, end_page: 20 },
];

test("摊平：按章节区间分桶，未归章排最后", () => {
  const groups = groupAnnotations(
    [
      annotation(A_ID, 63, "足三里"),
      annotation(B_ID, 12, "经络定义"),
      annotation(A_ID, 300, "超出所有章节"),
    ],
    CHAPTERS,
  );
  assert.deepEqual(groups.map((group) => group.title), [
    "第一章 经络总论",
    "第二章 腧穴总论",
    "未归章批注",
  ]);
  assert.equal(groups[0].items[0].quote, "经络定义");
});

test("摊平：没有章节时按 20 页一段分组", () => {
  const groups = groupAnnotations(
    [annotation(A_ID, 0, "甲"), annotation(B_ID, 25, "乙")],
    [],
  );
  assert.deepEqual(groups.map((group) => group.title), ["第 1–20 页", "第 21–40 页"]);
});

test("摊平：三层树结构正确，引用标记可被服务端解析", () => {
  const result = buildAnnotationTree({
    bookTitle: "针灸学",
    chapters: CHAPTERS,
    annotations: [annotation(A_ID, 12, "经络定义", "**重点**"), annotation(B_ID, 63, "足三里")],
  });
  const root = result.nodes[0];
  assert.equal(root.parent_tmp, null);
  assert.equal(root.tmp_id, "book", "根节点的 tmp_id 不能叫 root（那是保留字）");
  assert.ok(root.text.includes("针灸学"));
  const chapters = result.nodes.filter((node) => node.parent_tmp === "book");
  assert.equal(chapters.length, 2);
  const leaves = result.nodes.filter(
    (node) => node.parent_tmp && node.parent_tmp !== "book");
  assert.equal(leaves.length, 2);
  assert.ok(leaves[0].text.includes(`@{${A_ID}|「经络定义」}`));
  assert.ok(leaves[0].text.includes("**重点**"), "批注正文保留 markdown");
  assert.equal(result.total, 2);
  assert.equal(result.skipped, 0);
});

test("摊平：超出上限时截断并给出提示，不静默丢数据", () => {
  const annotations = Array.from({ length: 30 }, (_, index) =>
    annotation(A_ID, index, `第 ${index} 条`));
  const result = buildAnnotationTree({
    bookTitle: "针灸学",
    chapters: [],
    annotations,
    maxNodes: 12,
  });
  assert.ok(result.nodes.length <= 12);
  assert.ok(result.skipped > 0);
  assert.ok(result.warning.includes("略过"));
  assert.ok(result.nodes[0].text.includes("超出单图上限"));
});

test("摊平：空批注不炸，根节点仍然是合法节点", () => {
  const result = buildAnnotationTree({ bookTitle: "", chapters: [], annotations: [] });
  assert.equal(result.nodes.length, 1);
  assert.equal(result.total, 0);
  assert.ok(result.nodes[0].text.includes("本书"));
});

/* ------------------------------------------------------------ 卡片导图 */

test("卡片：撤销快照必须带上 kind / back / tags", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  const frame = source.slice(source.indexOf("function captureFrame()"),
    source.indexOf("const history = createHistory"));
  for (const field of ["kind", "back", "tags"]) {
    assert.ok(frame.includes(`${field}:`), `撤销快照漏了 ${field}`);
  }
  assert.ok(source.includes("lt-cardmap-add"), "选区一键成卡消息要有接收端");
  assert.ok(source.includes("lt-cardmap-ready"), "iframe 加载完成要通知宿主补发卡片");
  assert.ok(source.includes("pendingCards"), "书籍上下文未就绪时卡片不能被丢掉");
});

test("卡片：背面/标签保存走静默刷新，不重建详情输入框", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  assert.ok(source.includes("function applyGraphQuiet"), "需要只重绘画布的写入路径");
  assert.ok(/backInput[\s\S]{0,400}saveCardField/.test(source));
  assert.ok(/tagInput[\s\S]{0,400}saveCardField/.test(source));
  assert.ok(source.includes("cardFaceText"), "出处要有独立来源条，正文不重复");
});

test("卡片：Anki 批量导出走宿主代理、按节点幂等复用", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  assert.ok(source.includes("/api/anki/cards?revision_id="), "先列已有卡片");
  assert.ok(source.includes("cardmap:${node.id}"), "extra 里要有节点幂等标记");
  assert.ok(source.includes('"/api/anki/export"'));
  assert.ok(source.includes("{{c1::"), "导出的是合法填空卡");
  assert.ok(!/fetch\(/.test(source), "导出也必须经宿主代理");
});

test("卡片：拖放排序区分前/后/子级三种落点", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  for (const kind of ["before", "after", "child"]) {
    assert.ok(source.includes(`is-drop-${kind}`) || source.includes(`"${kind}"`));
  }
  assert.ok(source.includes('after_id = drop.kind === "after"'), "兄弟排序用 after_id");
  assert.ok(source.includes('at > 0 ? siblings[at - 1].id : ""'), "首个兄弟之前用空 after_id");
});

test("面板宿主：非模态 show()、面板模式不关闭、回源不关面板", async () => {
  const host = await read("src/reader_service/static/plugin-host.js");
  assert.ok(host.includes("function openPanel("));
  assert.ok(host.includes("function sendToPlugin("));
  assert.ok(/state\.panelMode\)[\s\S]{0,120}element\.show\(\)/.test(host),
    "面板必须走非模态 show()，不能 showModal()");
  assert.ok(/if \(!state\.panelMode\) close\(\)/.test(host),
    "面板模式下点出处跳回原文不能把导图关掉");
  assert.ok(host.includes('element.classList.remove("panel-mode")'),
    "关闭时要回收 panel-mode，否则阅读区一直让位");
});

test("面板：停靠让位、悬浮几何、宽度调节都独立存本机偏好", async () => {
  const panel = await read("src/reader_service/static/cardmap-panel.js");
  const layout = await read("src/reader_service/static/cardmap-layout.js");
  const css = await read("src/reader_service/static/styles.css");
  assert.ok(layout.includes('"cardmap-panel-layout"'));
  assert.ok(layout.includes("dockWidth"));
  assert.ok(layout.includes("dockRatio"), "停靠比例是 20~80% 的唯一真值");
  assert.ok(panel.includes("cardmap-dock-open"), "停靠时要给 #reader 打让位标记");
  assert.ok(panel.includes("MutationObserver"), "任意入口关闭都要回收让位");
  assert.ok(css.includes("body.cardmap-dock-open #reader.reader"));
  assert.ok(css.includes("--cardmap-width: calc(var(--cardmap-ratio) * 100vw)"),
    "面板宽度与阅读区让位必须共用同一表达式");
});

