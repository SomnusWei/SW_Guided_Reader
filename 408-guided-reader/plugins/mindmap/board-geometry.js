// 白板画布的纯几何：连接点、连线贝塞尔路径、卡片包围盒。
//
// 单独成文件是为了能像 layout.js 一样被 node:test 直接覆盖——画布主模块
// canvas.js 一加载就要摸 DOM，几何函数留在里面就只能靠 e2e 间接验证。
// 这里不碰 DOM、不读 state，全是给定输入算输出。

import { METRICS, estimateNodeSize } from "./layout.js";

export const BOARD_SIDES = ["top", "right", "bottom", "left"];
export const BOARD_PORT_R = 5;

/** 卡片在白板上的包围盒；没手动摆过 / 没拉伸过就回落到树布局的估算尺寸。 */
export function boardBox(node, metrics = METRICS) {
  const measured = estimateNodeSize(node.text || "", metrics);
  return {
    x: Number.isFinite(node.x) ? node.x : 0,
    y: Number.isFinite(node.y) ? node.y : 0,
    w: Number.isFinite(node.w) ? node.w : measured.w,
    h: Number.isFinite(node.h) ? node.h : measured.h,
  };
}

/** 四边中点：白板连线的锚点。 */
export function sidePoint(box, side) {
  if (side === "top") return { x: box.x + box.w / 2, y: box.y };
  if (side === "bottom") return { x: box.x + box.w / 2, y: box.y + box.h };
  if (side === "left") return { x: box.x, y: box.y + box.h / 2 };
  return { x: box.x + box.w, y: box.y + box.h / 2 };
}

/** 落点离哪条边最近，就把连线的终点贴到那条边上。 */
export function nearestSide(box, x, y) {
  const gap = {
    left: Math.abs(x - box.x),
    right: Math.abs(x - (box.x + box.w)),
    top: Math.abs(y - box.y),
    bottom: Math.abs(y - (box.y + box.h)),
  };
  return BOARD_SIDES.reduce((best, key) => gap[key] < gap[best] ? key : best, "left");
}

/** 带方向的三次贝塞尔：控制点从各自边法线方向伸出，线才不会从卡片里穿出来。 */
export function curvePath(from, to, fromSide, toSide) {
  const reach = Math.max(36, Math.hypot(to.x - from.x, to.y - from.y) * 0.42);
  const push = (side) => {
    if (side === "right") return { x: reach, y: 0 };
    if (side === "left") return { x: -reach, y: 0 };
    if (side === "bottom") return { x: 0, y: reach };
    return { x: 0, y: -reach };
  };
  const c1 = push(fromSide);
  const c2 = push(toSide);
  return `M${from.x},${from.y} C${from.x + c1.x},${from.y + c1.y} `
    + `${to.x + c2.x},${to.y + c2.y} ${to.x},${to.y}`;
}

/** 拖拽过程中的临时坐标 → 落库用的坐标改动。 */
export function boardMoveChanges(ids, origins, dx, dy, groupAt) {
  return ids.map((id) => {
    const box = origins.get(id);
    if (!box) return null;
    const x = box.x + dx;
    const y = box.y + dy;
    return {
      id, x, y,
      group_id: groupAt ? groupAt(x + box.w / 2, y + box.h / 2) : null,
    };
  }).filter(Boolean);
}

const SNAP_POSITIONS_X = (box) => [box.x, box.x + box.w / 2, box.x + box.w];
const SNAP_POSITIONS_Y = (box) => [box.y, box.y + box.h / 2, box.y + box.h];

function bestSnap(positions, targets, pick, threshold) {
  let best = null;
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    for (const position of positions) {
      for (const value of pick(target)) {
        const delta = value - position;
        const distance = Math.abs(delta);
        if (distance <= threshold && (!best || distance < best.distance - 1e-6)) {
          best = { delta, distance, at: value, target };
        }
      }
    }
  }
  return best;
}

/**
 * 拖拽时的智能对齐：拿被拖卡片的「左/水平居中/右」与「上/垂直居中/下」
 * 去比其它卡片，屏幕阈值内就吸附，并给出要画的参考线。
 *
 * origins 是被拖卡片原始包围盒（多选时按整体包围盒一起吸，内部相对位置不变）；
 * targets 是不含被拖项的其它卡片包围盒；threshold 是画布坐标下的吸附距离
 * （调用方用「屏幕像素 / scale」换算）。返回吸附后的 dx/dy 与参考线：
 * 参考线只覆盖被拖整体与命中的那张卡片，避免画满整屏。
 */
export function snapBoardMove(origins, targets, dx, dy, threshold) {
  const plain = { dx, dy, guides: [] };
  if (!origins || !origins.size || !Array.isArray(targets) || !targets.length || !(threshold > 0)) {
    return plain;
  }
  const boxes = [...origins.values()];
  const minX = Math.min(...boxes.map((box) => box.x)) + dx;
  const maxX = Math.max(...boxes.map((box) => box.x + box.w)) + dx;
  const minY = Math.min(...boxes.map((box) => box.y)) + dy;
  const maxY = Math.max(...boxes.map((box) => box.y + box.h)) + dy;
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  const hitX = bestSnap([minX, centerX, maxX], targets, SNAP_POSITIONS_X, threshold);
  const hitY = bestSnap([minY, centerY, maxY], targets, SNAP_POSITIONS_Y, threshold);
  const finalDx = dx + (hitX?.delta || 0);
  const finalDy = dy + (hitY?.delta || 0);
  const guides = [];
  if (hitX) {
    guides.push({
      axis: "x", at: hitX.at,
      from: Math.min(minY + finalDy, hitX.target.y),
      to: Math.max(maxY + finalDy, hitX.target.y + hitX.target.h),
    });
  }
  if (hitY) {
    guides.push({
      axis: "y", at: hitY.at,
      from: Math.min(minX + finalDx, hitY.target.x),
      to: Math.max(maxX + finalDx, hitY.target.x + hitY.target.w),
    });
  }
  return { dx: finalDx, dy: finalDy, guides };
}

/** 选中卡片的并集包围盒 + padding，用作「选中成组」时新建分组框的几何。 */
export function groupBoxFromBoxes(boxes, padding = 24) {
  const list = [...boxes].filter(Boolean);
  if (!list.length) return null;
  const pad = Math.max(0, Number(padding) || 0);
  const minX = Math.min(...list.map((box) => box.x));
  const minY = Math.min(...list.map((box) => box.y));
  const maxX = Math.max(...list.map((box) => box.x + box.w));
  const maxY = Math.max(...list.map((box) => box.y + box.h));
  return {
    x: Math.round(minX - pad),
    y: Math.round(minY - pad),
    w: Math.round(maxX - minX + pad * 2),
    h: Math.round(maxY - minY + pad * 2),
  };
}
