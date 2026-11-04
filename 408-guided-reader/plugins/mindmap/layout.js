// 思维导图布局：tidy tree（Reingold–Tilford 的简化版），纯函数、无 DOM。
//
// 只做一件事：把「结构」算成「坐标」。坐标不入库——结构才是真相，改父级之后
// 从结构重算一遍即可，不会留下脏坐标。
//
// 为什么不用力导向：思维导图要的是「同一层的兄弟排整齐、父在子的左边」，力导向
// 会漂、会随节点数变乱，读者每打开一次都要重新找位置。

export const METRICS = {
  nodeWidth: 240,
  lineHeight: 20,
  paddingY: 12,
  hGap: 64,
  vGap: 18,
  maxLines: 6,
  charsPerLine: 13,
  minHeight: 40,
};

export function estimateNodeSize(text, metrics = METRICS) {
  const source = String(text || "").trim();
  if (!source) {
    return { w: metrics.nodeWidth, h: metrics.minHeight, lines: 1 };
  }
  let lines = 0;
  for (const raw of source.split("\n")) {
    const visible = stripInlineMarks(raw).length;
    lines += Math.max(1, Math.ceil(visible / metrics.charsPerLine));
  }
  lines = Math.min(Math.max(lines, 1), metrics.maxLines);
  const height = Math.max(
    metrics.minHeight,
    lines * metrics.lineHeight + metrics.paddingY * 2,
  );
  return { w: metrics.nodeWidth, h: height, lines };
}

// 估算宽度时不该把 ** 与 ` 这类标记算进去，否则节点会被误判成要多一行
function stripInlineMarks(value) {
  return String(value)
    .replace(/@\{[0-9a-fA-F-]{36}\|([^}\n]*)\}/g, (_all, label) => label || "引用")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1");
}

export function buildForest(nodes) {
  const byId = new Map();
  const children = new Map();
  for (const node of nodes) {
    byId.set(node.id, node);
    children.set(node.id, []);
  }
  const roots = [];
  for (const node of nodes) {
    const parent = node.parent_id && byId.has(node.parent_id) ? node.parent_id : null;
    if (parent) children.get(parent).push(node);
    else roots.push(node);
  }
  for (const list of children.values()) {
    list.sort((left, right) => (
      (left.order_index || 0) - (right.order_index || 0)
      || String(left.id).localeCompare(String(right.id))
    ));
  }
  roots.sort((left, right) => (
    (left.order_index || 0) - (right.order_index || 0)
    || String(left.id).localeCompare(String(right.id))
  ));
  return { roots, children, byId };
}

/**
 * @param {Array} nodes 服务端返回的扁平节点
 * @param {(node) => {w:number,h:number}} [measure]
 * @returns {{positions: Map<string,{x:number,y:number,w:number,h:number}>,
 *            sizes: Map<string,{w:number,h:number}>, edges: Array, width:number, height:number}}
 */
export function layoutTree(nodes, measure = null, metrics = METRICS) {
  const { roots, children } = buildForest(nodes);
  const sizes = new Map();
  const positions = new Map();
  const edges = [];
  const sizeOf = (node) => {
    if (!sizes.has(node.id)) {
      const raw = measure ? measure(node) : estimateNodeSize(node.text, metrics);
      sizes.set(node.id, {
        w: netWidth(raw.w, metrics),
        h: Math.max(raw.h || metrics.minHeight, metrics.minHeight),
      });
    }
    return sizes.get(node.id);
  };

  const heights = new Map();
  const subtreeHeight = (node) => {
    if (heights.has(node.id)) return heights.get(node.id);
    const own = sizeOf(node).h;
    const kids = node.collapsed ? [] : children.get(node.id) || [];
    let total = own;
    if (kids.length) {
      let stacked = 0;
      for (const kid of kids) stacked += subtreeHeight(kid);
      stacked += metrics.vGap * (kids.length - 1);
      total = Math.max(own, stacked);
    }
    heights.set(node.id, total);
    return total;
  };

  // 两阶段：先把子树按子树高度排下去（决定每个子节点的 y），再由**子节点盒子**
  // 的中点回填父节点 y。父节点要跟直接子节点对齐，而不是跟"子树占位区间"对齐——
  // 后者会让父节点在长子树旁边明显偏高。
  const place = (node, x, top) => {
    const size = sizeOf(node);
    const kids = node.collapsed ? [] : children.get(node.id) || [];
    if (!kids.length) {
      const height = subtreeHeight(node);
      positions.set(node.id, { x, y: top + (height - size.h) / 2, w: size.w, h: size.h });
      return positions.get(node.id);
    }
    const childX = x + size.w + metrics.hGap;
    let cursor = top;
    const boxes = [];
    for (const kid of kids) {
      boxes.push(place(kid, childX, cursor));
      cursor += subtreeHeight(kid) + metrics.vGap;
    }
    const first = boxes[0];
    const last = boxes[boxes.length - 1];
    const center = ((first.y + first.h / 2) + (last.y + last.h / 2)) / 2;
    const box = { x, y: center - size.h / 2, w: size.w, h: size.h };
    positions.set(node.id, box);
    for (const kid of kids) {
      const kidBox = positions.get(kid.id);
      edges.push({
        from: { x: x + size.w, y: box.y + size.h / 2 },
        to: { x: kidBox.x, y: kidBox.y + kidBox.h / 2 },
        parentId: node.id,
        childId: kid.id,
      });
    }
    return box;
  };

  let cursor = 0;
  for (const root of roots) {
    place(root, 0, cursor);
    cursor += subtreeHeight(root) + metrics.vGap * 2;
  }

  let width = 0;
  let height = 0;
  for (const box of positions.values()) {
    width = Math.max(width, box.x + box.w);
    height = Math.max(height, box.y + box.h);
  }
  return {
    positions,
    sizes,
    edges,
    width: Math.ceil(width),
    height: Math.ceil(height),
    roots: roots.map((node) => node.id),
  };
}

function netWidth(width, metrics) {
  const value = Number(width);
  return Number.isFinite(value) && value > 0 ? value : metrics.nodeWidth;
}
