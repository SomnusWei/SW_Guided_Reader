// 白板拖拽对齐护栏：边/中心吸附、阈值、多选整体平移、参考线范围。
import test from "node:test";
import assert from "node:assert/strict";

import { snapBoardMove } from "../plugins/mindmap/board-geometry.js";

const box = (x, y, w = 100, h = 40) => ({ x, y, w, h });
const origins = (...boxes) => new Map(boxes.map((item, index) => [String(index), item]));

test("对齐：没有目标、没有拖动项或阈值无效时原样返回", () => {
  const one = origins(box(0, 0));
  assert.deepEqual(snapBoardMove(one, [], 12, 8, 6), { dx: 12, dy: 8, guides: [] });
  assert.deepEqual(snapBoardMove(one, [box(100, 100)], 12, 8, 0), { dx: 12, dy: 8, guides: [] });
  assert.deepEqual(snapBoardMove(new Map(), [box(100, 100)], 12, 8, 6), { dx: 12, dy: 8, guides: [] });
});

test("对齐：左边缘靠近时吸附并给竖参考线", () => {
  const result = snapBoardMove(origins(box(100, 100)), [box(106, 300)], 0, 0, 6);
  assert.equal(result.dx, 6);
  assert.equal(result.dy, 0);
  assert.deepEqual(result.guides, [{ axis: "x", at: 106, from: 100, to: 340 }]);
});

test("对齐：水平居中命中目标的中心，而不是边缘", () => {
  const result = snapBoardMove(origins(box(100, 100)), [box(180, 300, 140)], 94, 0, 6);
  assert.equal(result.dx, 100);
  assert.equal(result.guides[0].axis, "x");
  assert.equal(result.guides[0].at, 250);
});

test("对齐：顶边靠近时吸附并给横参考线", () => {
  const result = snapBoardMove(origins(box(100, 100)), [box(300, 94)], 0, 0, 6);
  assert.equal(result.dx, 0);
  assert.equal(result.dy, -6);
  assert.equal(result.guides[0].axis, "y");
  assert.equal(result.guides[0].at, 94);
});

test("对齐：超过阈值不吸附", () => {
  const result = snapBoardMove(origins(box(100, 100)), [box(108, 300)], 0, 0, 6);
  assert.equal(result.dx, 0);
  assert.equal(result.guides.length, 0);
});

test("对齐：阈值按缩放后的画布坐标传入", () => {
  const one = origins(box(100, 100));
  assert.equal(snapBoardMove(one, [box(102.5, 300)], 0, 0, 2).dx, 0);
  assert.equal(snapBoardMove(one, [box(102.5, 300)], 0, 0, 2.5).dx, 2.5);
});

test("对齐：多选按整体包围盒一起吸，内部相对位置不变", () => {
  const result = snapBoardMove(
    origins(box(100, 100), box(300, 100)),
    [box(6, 300)],
    -90, 0, 6,
  );
  assert.equal(result.dx, -94);
  assert.equal(result.dy, 0);
  assert.equal(result.guides[0].at, 6);
});

test("对齐：横向和纵向可同时命中，给出两条参考线", () => {
  const result = snapBoardMove(origins(box(100, 100)), [box(106, 94)], 0, 0, 6);
  assert.equal(result.dx, 6);
  assert.equal(result.dy, -6);
  assert.deepEqual(result.guides.map((item) => item.axis), ["x", "y"]);
});

test("对齐：同时靠近多张卡时选最近的那张", () => {
  const result = snapBoardMove(
    origins(box(100, 100)),
    [box(300, 300), box(105, 300)],
    0, 0, 6,
  );
  assert.equal(result.dx, 5);
  assert.equal(result.guides[0].at, 105);
});
