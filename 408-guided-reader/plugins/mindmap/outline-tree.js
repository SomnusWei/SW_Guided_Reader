// 「把本书批注摊成导图」的纯逻辑：批注 → 章节分桶 → 三层节点树。
//
// 输出直接喂给 /api/mindmaps/<id>/batch 的 nodes 数组（tmp_id + parent_tmp）。
// 这一层不碰 DOM、不碰网络，便于单测；也刻意不依赖 PDF 页码标签——大纲里的
// start_page 就是 pdf_page_index，批注也是，两边直接比。

export const PAGE_GROUP_SIZE = 20;
export const DEFAULT_MAX_NODES = 400;
const UNCAGED = "未归章批注";

function pageOf(annotation) {
  const page = Number(annotation?.pdf_page_index);
  return Number.isFinite(page) ? page : null;
}

function quoteOf(annotation) {
  const quote = String(annotation?.quote || "").replace(/\s+/g, " ").trim();
  if (quote) return quote;
  const body = String(annotation?.body || "")
    .replace(/[#>*`_~[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return body;
}

export function refLabel(text, limit = 42) {
  const value = String(text || "").replace(/[}\r\n]/g, " ").trim();
  if (!value) return "批注";
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** 章节区间：[start_page, end_page)，缺 end 时用下一个章节的起点兜底。 */
export function chapterRanges(chapters = []) {
  const rows = chapters
    .filter((item) => item && Number.isFinite(Number(item.start_page)))
    .filter((item) => !item.kind || item.kind === "CHAPTER")
    .map((item) => ({
      title: String(item.title || "").trim() || "未命名章节",
      start: Number(item.start_page),
      end: Number.isFinite(Number(item.end_page)) ? Number(item.end_page) : null,
    }))
    .sort((a, b) => a.start - b.start);
  return rows.map((row, index) => ({
    ...row,
    end: row.end ?? (rows[index + 1] ? rows[index + 1].start : Number.POSITIVE_INFINITY),
  }));
}

/**
 * 把批注按章节分桶；没有可用章节时按页段分组（每 20 页一桶）。
 * 返回 `[{ title, items, start, end }]`，按起始页升序，未归章固定排最后。
 */
export function groupAnnotations(annotations = [], chapters = [], { pageGroupSize = PAGE_GROUP_SIZE } = {}) {
  const valid = annotations
    .filter((item) => item && item.id && pageOf(item) !== null)
    .slice()
    .sort((a, b) => pageOf(a) - pageOf(b));
  const ranges = chapterRanges(chapters);
  const buckets = [];
  if (!ranges.length) {
    const groups = new Map();
    for (const annotation of valid) {
      const page = pageOf(annotation);
      const start = Math.floor(page / pageGroupSize) * pageGroupSize;
      const key = start;
      if (!groups.has(key)) {
        groups.set(key, {
          title: `第 ${start + 1}–${start + pageGroupSize} 页`,
          items: [],
          start,
          end: start + pageGroupSize,
        });
      }
      groups.get(key).items.push(annotation);
    }
    return [...groups.values()].sort((a, b) => a.start - b.start);
  }
  for (const range of ranges) {
    buckets.push({ title: range.title, items: [], start: range.start, end: range.end });
  }
  const uncaged = { title: UNCAGED, items: [], start: Number.MAX_SAFE_INTEGER, end: Infinity };
  for (const annotation of valid) {
    const page = pageOf(annotation);
    const hit = buckets.find((item) => page >= item.start && page < item.end);
    (hit || uncaged).items.push(annotation);
  }
  const result = buckets.filter((item) => item.items.length);
  if (uncaged.items.length) result.push(uncaged);
  return result;
}

/**
 * 生成三层节点树：根（书名）→ 章节 → 批注。
 *
 * `maxNodes` 是硬上限（服务端单图 5000、批量 500，这里默认 400 留余量）。
 * 超出时按页序截断批注，并在根节点与返回值里留下明确提示——静默丢数据
 * 比报错更糟。
 */
export function buildAnnotationTree({
  bookTitle = "",
  chapters = [],
  annotations = [],
  maxNodes = DEFAULT_MAX_NODES,
  pageGroupSize = PAGE_GROUP_SIZE,
} = {}) {
  const groups = groupAnnotations(annotations, chapters, { pageGroupSize });
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  const book = String(bookTitle || "").trim() || "本书";
  const nodes = [];
  const capacity = Math.max(1, maxNodes - 1); // 先给根留位
  let used = 0;
  let skipped = 0;
  const rootText = [`**${book}** 批注全景`, "", `共 ${total} 条批注，按章节分组。`];
  let rootIndex = nodes.length;
  // 注意：tmp_id 不能叫 "root"——服务端 batch 把 parent_tmp=="root" 当成「挂到
  // 一级」，用它当根会让章节节点全部掉到顶层（导出时层级就是平的）。
  nodes.push({ tmp_id: "book", parent_tmp: null, text: rootText.join("\n") });
  let chapterNo = 0;
  for (const group of groups) {
    if (used >= capacity) {
      skipped += group.items.length;
      continue;
    }
    chapterNo += 1;
    const chapterId = `ch${chapterNo}`;
    nodes.push({
      tmp_id: chapterId,
      parent_tmp: "book",
      text: `**${group.title}**（${group.items.length} 条）`,
    });
    used += 1;
    for (const annotation of group.items) {
      if (used >= capacity) {
        skipped += 1;
        continue;
      }
      const quote = quoteOf(annotation);
      const label = refLabel(quote);
      const body = String(annotation.body || "").trim();
      const parts = [];
      if (quote) parts.push(`> ${quote}`);
      if (body && body !== quote) parts.push(body);
      parts.push(`@{${annotation.id}|「${label}」}`);
      nodes.push({
        tmp_id: `n${nodes.length}`,
        parent_tmp: chapterId,
        text: parts.join("\n\n"),
      });
      used += 1;
    }
  }
  if (skipped) {
    nodes[rootIndex].text = [
      `**${book}** 批注全景`,
      "",
      `共 ${total} 条批注，已导入 ${total - skipped} 条；其余 ${skipped} 条超出单图上限。`,
    ].join("\n");
  }
  return {
    nodes,
    total,
    imported: total - skipped,
    skipped,
    chapters: chapterNo,
    warning: skipped
      ? `已导入 ${total - skipped} 条，${skipped} 条因超出单图上限被略过。`
      : "",
  };
}
