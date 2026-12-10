// 白板画布护栏：纯几何 + 关键接线的静态守卫。
//
// 几何部分用真值断言，挡住三类容易回退的 bug：
//   1. 没手动摆过的卡片（x/y/w/h 为 null）不能变成 0 宽 0 高；
//   2. 控制点必须从「各自边的外法线」伸出，否则连线会穿卡；
//   3. 批量拖动落库要用卡片中心判断归组，且不能把未知 id 写进请求。
// 接线部分用源码断言，保证几何模块真的被画布用上、白板 DOM 骨架没被删。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { METRICS } from "../plugins/mindmap/layout.js";
import {
  BOARD_SIDES, BOARD_PORT_R,
  boardBox, sidePoint, nearestSide, curvePath, boardMoveChanges,
} from "../plugins/mindmap/board-geometry.js";

const root = path.resolve(process.cwd());
const read = (relative) => readFile(path.join(root, relative), "utf8");

const BOX = { x: 100, y: 50, w: 240, h: 80 };

test("白板：手动摆过的卡片用服务端坐标，不再走树布局", () => {
  assert.deepEqual(boardBox({ text: "很长很长的内容", x: 12, y: -8, w: 300, h: 120 }),
    { x: 12, y: -8, w: 300, h: 120 });
});

test("白板：没摆过 / 没拉伸过的卡片回落到估算尺寸，不会出现 0 宽", () => {
  const box = boardBox({ text: "足三里", x: null, y: null, w: null, h: null });
  assert.equal(box.x, 0);
  assert.equal(box.y, 0);
  assert.equal(box.w, METRICS.nodeWidth);
  assert.ok(box.h >= METRICS.minHeight);
  // 只摆了位置、没拉伸过：尺寸仍要自适应文本
  const placed = boardBox({ text: "多行\n文本", x: 40, y: 60, w: null, h: null });
  assert.equal(placed.x, 40);
  assert.equal(placed.y, 60);
  assert.ok(placed.h > METRICS.minHeight);
  assert.ok(boardBox({ x: 1, y: 2, w: 3, h: 4 }).w === 3, "缺 text 也不能抛异常");
});

test("白板：四边连接点落在各边中点", () => {
  assert.equal(BOARD_SIDES.length, 4);
  assert.ok(BOARD_PORT_R > 0);
  assert.deepEqual(sidePoint(BOX, "top"), { x: 220, y: 50 });
  assert.deepEqual(sidePoint(BOX, "bottom"), { x: 220, y: 130 });
  assert.deepEqual(sidePoint(BOX, "left"), { x: 100, y: 90 });
  assert.deepEqual(sidePoint(BOX, "right"), { x: 340, y: 90 });
  assert.deepEqual(sidePoint(BOX, "未知"), { x: 340, y: 90 }, "未知方向回落右缘");
});

test("白板：落点离哪条边最近就贴哪条边", () => {
  assert.equal(nearestSide(BOX, 96, 90), "left");
  assert.equal(nearestSide(BOX, 344, 90), "right");
  assert.equal(nearestSide(BOX, 220, 46), "top");
  assert.equal(nearestSide(BOX, 220, 134), "bottom");
});

test("白板：贝塞尔控制点从各自边的外法线方向伸出", () => {
  const from = { x: 340, y: 90 };
  const to = { x: 600, y: 90 };
  const d = curvePath(from, to, "right", "left");
  const nums = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  const [mx, my, c1x, c1y, c2x, c2y, ex, ey] = nums;
  assert.deepEqual([mx, my], [340, 90], "起点是源卡右缘中点");
  assert.deepEqual([ex, ey], [600, 90], "终点是目标卡左缘中点");
  assert.ok(c1x > mx && c1y === my, "源卡控制点向右伸出");
  assert.ok(c2x < ex && c2y === ey, "目标卡控制点向左伸出");
  assert.ok(c1x - mx >= 36, "最短伸出距离保底 36，短线才不会打结");
  // 上下方向只改 y，不改 x
  const vertical = curvePath({ x: 0, y: 0 }, { x: 0, y: 300 }, "bottom", "top");
  const v = vertical.match(/-?\d+(?:\.\d+)?/g).map(Number);
  assert.ok(v[3] > v[1], "bottom 的控制点向下");
  assert.ok(v[5] < v[7], "top 的控制点向上（朝终点回推）");
  assert.equal(v[2], v[0]);
});

test("白板：批量拖动按卡片中心判定归组，未知 id 不进请求", () => {
  const origins = new Map([
    ["a", { x: 0, y: 0, w: 240, h: 80 }],
    ["b", { x: 400, y: 0, w: 240, h: 80 }],
  ]);
  const groupAt = (x, y) => (x > 500 && y > 0 ? "group-1" : null);
  const changes = boardMoveChanges(["a", "b", "missing"], origins, 20, 30, groupAt);
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[0], { id: "a", x: 20, y: 30, group_id: null });
  assert.deepEqual(changes[1],
    { id: "b", x: 420, y: 30, group_id: "group-1" });
  const noGroup = boardMoveChanges(["a"], origins, 0, 0, null);
  assert.equal(noGroup[0].group_id, null);
});

/* ------------------------------------------------------------ 接线护栏 */

test("白板：画布真的引用了几何模块，且撤销快照带上 edges / groups", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  assert.ok(source.includes('from "./board-geometry.js"'), "几何必须走独立模块");
  assert.ok(source.includes("boardMoveChanges("), "拖动落库复用几何函数");
  const frame = source.slice(source.indexOf("function captureFrame()"),
    source.indexOf("const history = createHistory"));
  for (const field of ["edges:", "groups:", "x:", "y:", "w:", "h:", "group_id:"]) {
    assert.ok(frame.includes(field), `撤销快照漏了 ${field}`);
  }
  assert.ok(source.includes("function restoreFrame("));
  assert.ok(/Array\.isArray\(frame\)/.test(source), "要兼容旧版纯数组快照");
});

test("白板：树状→白板烘焙坐标与初始连线，切换后不改树模式行为", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  assert.ok(source.includes("async function switchLayout("));
  assert.ok(source.includes("`/api/mindmaps/${state.graphId}/board`"));
  assert.ok(source.includes("layoutTree("), "首次切换要复用树布局坐标");
  assert.ok(source.includes("layout_mode: mode"));
  const render = source.slice(source.indexOf("function renderCanvas()"),
    source.indexOf("function renderCanvas()") + 260);
  assert.ok(render.includes('state.layoutMode === "CANVAS"'), "CANVAS 才分流到白板");
  assert.ok(/if \(event.button !== 0\) return;\s*\n\s*if \(state.layoutMode === "CANVAS"\)/
    .test(source), "树模式的 pointerdown 分支必须保持原样");
});

test("白板：拖动 / 缩放 / 组移动不能在 write() 之前改 state.nodes", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  const commit = source.slice(source.indexOf("async function saveBoardChanges("),
    source.indexOf("function boardPointerDown("));
  assert.ok(commit.includes("write("));
  assert.ok(!/state\.nodes\.get\([\s\S]{0,80}\)\.\w+\s*=/.test(commit),
    "乐观改写写在 write() 之前会让撤销撤回拖动后的位置");
  assert.ok(commit.includes("if (!payload) renderAll()"), "写失败要把画面拉回旧坐标");
});

test("白板：点阵、四边连接点、分组层、箭头与连线命中区都在页面里", async () => {
  const html = await read("plugins/mindmap/index.html");
  for (const id of ["board-layout-toggle", "board-add-group", "board-hint",
    "board-groups", "edges", "nodes", "board-overlay", "mm-arrow"]) {
    assert.ok(html.includes(`id="${id}"`), `页面少了 #${id}`);
  }
  for (const cls of ["has-dots", "mm-board-edge", "mm-edge-hit", "mm-edge-label",
    "mm-link-draft", "mm-marquee", "mm-port", "mm-resize", "mm-board-group",
    "mm-group-label", "mm-edge-input", "mm-board-hint"]) {
    assert.ok(html.includes(cls), `样式少了 .${cls}`);
  }
  assert.ok(html.includes("pointer-events: none"), "拖拽虚线/框选不能挡住落点命中");
  assert.ok(html.includes("pointer-events: stroke"), "细连线要有加宽命中区");
});

test("白板：pointerdown 只改选中样式，不能重建画布吞掉 click / dblclick", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  const handler = source.slice(source.indexOf("function syncBoardSelection()"),
    source.indexOf("function startBoardDrag("));
  assert.ok(handler.includes("function syncBoardSelection()"),
    "选中态要就地改 class");
  assert.ok(!/\brenderBoard\(\);/.test(handler),
    "重建画布会让双击编辑卡片 / 双击连线标签失效");
  assert.ok(handler.includes("syncBoardSelection()"));
});

test("白板：连线标签也带 edge id，双击文字才能改说明而不是新建卡片", async () => {
  const source = await read("plugins/mindmap/canvas.js");
  const draw = source.slice(source.indexOf("function drawBoardEdges("),
    source.indexOf("function renderBoard("));
  assert.ok(draw.includes("label.dataset.edgeId = edge.id"),
    "标签少了 data-edge-id 会被 dblclick 当成空白处");
  assert.ok(draw.includes("path.dataset.edgeId = edge.id"),
    "可见连线本身也要能被选中");
  assert.ok(draw.includes("hit.dataset.edgeId = edge.id"),
    "加宽命中区也要能被选中");
});

test("白板：新增接口仍落在 /api/mindmaps 权限通配内", async () => {
  const host = await read("src/reader_service/static/plugin-host.js");
  const manifest = await read("plugins/mindmap/plugin.json");
  assert.ok(/pattern: \/\^\\\/api\\\/mindmaps\(\\\/\|\$\|\\\?\)\//.test(host),
    "edges / groups / board 必须被通配规则覆盖");
  assert.ok(host.includes('"DELETE"'), "删除连线 / 分组要走 DELETE");
  assert.ok(manifest.includes('"mindmap:write"'));
});

test("白板：migration 36 已注册，且边/组只级联到图而不级联到节点", async () => {
  const database = await read("src/reader_service/library/database.py");
  const schema = await read("src/reader_service/canvas_schema.py");
  assert.ok(database.includes("(36, CANVAS_SCHEMA)"));
  assert.ok(schema.includes("REFERENCES mindmap_graphs(id) ON DELETE CASCADE"));
  assert.ok(!schema.includes("REFERENCES mindmap_nodes(id) ON DELETE CASCADE"),
    "给节点建级联外键会在 restore 删节点时把连线清空");
  assert.ok(schema.includes("CHECK (from_id <> to_id)"), "禁止自环");
});
