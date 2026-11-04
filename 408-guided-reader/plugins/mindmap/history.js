// 撤销/重做栈。
//
// 为什么用「整图快照」而不是「反向操作」：反向操作要为每一种编辑（改文本、
// 删子树、拖父级、批量导入）各写一套补偿逻辑，删子树还得记住整棵子树的顺序。
// 快照 + restore 端点只有一条路径，服务端一次事务写完，不存在半截状态。
// 代价是每次撤销要重写整张图——按钮级操作下这个代价可以忽略。
//
// 依赖全部注入，便于单测：snapshot() 取当前帧，apply(frame) 执行恢复。

export const HISTORY_LIMIT = 40;

export function createHistory({ limit = HISTORY_LIMIT, snapshot, apply } = {}) {
  if (typeof snapshot !== "function" || typeof apply !== "function") {
    throw new TypeError("createHistory 需要 snapshot 与 apply 两个回调。");
  }
  const past = [];
  const future = [];
  let busy = false;

  const trim = () => {
    while (past.length > limit) past.shift();
    while (future.length > limit) future.shift();
  };

  return {
    /** 写操作之前调用：把「改动前」的一帧压栈，并清掉 redo 分支。 */
    record() {
      if (busy) return;
      past.push(snapshot());
      future.length = 0;
      trim();
    },

    /** 写操作失败时把刚压进去的那帧丢掉，免得撤销出一个没发生过的状态。 */
    discard() {
      past.pop();
    },

    /** 换图/重新载入时清空——跨图的快照恢复没有意义。 */
    reset() {
      past.length = 0;
      future.length = 0;
    },

    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    depth: () => ({ undo: past.length, redo: future.length }),

    async undo() {
      if (busy || !past.length) return false;
      busy = true;
      try {
        const frame = past[past.length - 1];
        const before = snapshot();
        if (!(await apply(frame))) return false;
        past.pop();
        future.push(before);
        trim();
        return true;
      } finally {
        busy = false;
      }
    },

    async redo() {
      if (busy || !future.length) return false;
      busy = true;
      try {
        const frame = future[future.length - 1];
        const before = snapshot();
        if (!(await apply(frame))) return false;
        future.pop();
        past.push(before);
        trim();
        return true;
      } finally {
        busy = false;
      }
    },
  };
}
