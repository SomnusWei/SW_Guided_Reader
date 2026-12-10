// 卡片双向链接护栏：[[标题]] 解析、去重、摘要不残留标记。
import test from "node:test";
import assert from "node:assert/strict";

import { parseWikiLinks, plainPreview } from "../plugins/mindmap/inline-md.js";

test("双向链接：提取标题并按大小写去重", () => {
  const links = parseWikiLinks("见 [[甲乙]] 和 [[丙]]，再看 [[甲乙]]");
  assert.deepEqual(links.map((item) => item.label), ["甲乙", "丙"]);
  assert.equal(links[0].end - links[0].start, 6);
});

test("双向链接：空标题不算链接", () => {
  assert.deepEqual(parseWikiLinks("[[ ]] 和 [[正常]]").map((item) => item.label), ["正常"]);
  assert.deepEqual(parseWikiLinks("没有链接"), []);
});

test("双向链接：摘要去掉中括号但保留标题", () => {
  assert.equal(plainPreview("参见 [[针灸学]] **重点**"), "参见 针灸学 重点");
});
