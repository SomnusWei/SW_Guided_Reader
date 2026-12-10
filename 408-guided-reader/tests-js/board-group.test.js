// 白板成组几何护栏：选中卡片的并集包围盒 + padding。
import test from "node:test";
import assert from "node:assert/strict";

import { groupBoxFromBoxes } from "../plugins/mindmap/board-geometry.js";

const box = (x, y, w = 240, h = 80) => ({ x, y, w, h });

test("成组：两张卡的并集加 24px 内边距", () => {
  assert.deepEqual(groupBoxFromBoxes([box(100, 100), box(500, 100)]), {
    x: 76, y: 76, w: 688, h: 128,
  });
});

test("成组：纵向错开时取完整上下边界", () => {
  assert.deepEqual(groupBoxFromBoxes([box(100, 100), box(500, 300)], 10), {
    x: 90, y: 90, w: 660, h: 300,
  });
});

test("成组：单张卡也能算；空输入返回 null", () => {
  assert.deepEqual(groupBoxFromBoxes([box(100, 100)], 0), {
    x: 100, y: 100, w: 240, h: 80,
  });
  assert.equal(groupBoxFromBoxes([]), null);
});
