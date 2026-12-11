// 思维导图插件主逻辑。
//
// 数据全部经宿主代理读写（postMessage → plugin-host.js 带 token 代发），插件本身
// 不持有任何凭据。写操作一律带 expected_rev，冲突时宿主回 409，这里提示并用
// 服务端回吐的最新整图刷新——双窗口同时编辑不会把树写坏。

import { METRICS, estimateNodeSize, layoutTree } from "./layout.js";
import {
  activeMention,
  insertRef,
  parseRefs,
  parseWikiLinks,
  plainPreview,
  renderInline,
} from "./inline-md.js";
import { createHistory } from "./history.js";
import { buildAnnotationTree } from "./outline-tree.js";
import {
  BOARD_SIDES, BOARD_PORT_R, boardBox, sidePoint, nearestSide, curvePath,
  boardMoveChanges, snapBoardMove, groupBoxFromBoxes,
} from "./board-geometry.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const SAVE_DELAY = 400;
const SWEEP_TITLE = "批注全景";

const el = {
  bar: document.querySelector(".mm-bar"),
  graphSelect: document.getElementById("graph-select"),
  picker: document.getElementById("graph-picker"),
  pickerToggle: document.getElementById("graph-picker-toggle"),
  pickerLabel: document.getElementById("graph-picker-label"),
  pickerMenu: document.getElementById("graph-picker-menu"),
  graphNew: document.getElementById("graph-new"),
  graphSweep: document.getElementById("graph-sweep"),
  graphManage: document.getElementById("graph-manage"),
  graphExport: document.getElementById("graph-export"),
  boardImageExport: document.getElementById("board-image-export"),
  cardAnkiExport: document.getElementById("card-anki-export"),
  ankiDialog: document.getElementById("anki-export-dialog"),
  ankiForm: document.getElementById("anki-export-form"),
  ankiSummary: document.getElementById("anki-export-summary"),
  ankiDeck: document.getElementById("anki-deck-name"),
  ankiCancel: document.getElementById("anki-export-cancel"),
  graphMeta: document.getElementById("graph-meta"),
  status: document.getElementById("status"),
  stage: document.getElementById("stage"),
  canvas: document.getElementById("canvas"),
  viewport: document.getElementById("viewport"),
  boardGroups: document.getElementById("board-groups"),
  edges: document.getElementById("edges"),
  nodes: document.getElementById("nodes"),
  boardOverlay: document.getElementById("board-overlay"),
  boardGuides: document.getElementById("board-guides"),
  boardSnapToggle: document.getElementById("board-snap-toggle"),
  boardLayoutBtn: document.getElementById("board-layout-toggle"),
  boardGroupBtn: document.getElementById("board-add-group"),
  boardDeleteBtn: document.getElementById("board-delete"),
  boardHint: document.getElementById("board-hint"),
  mention: document.getElementById("mention"),
  emptyHint: document.getElementById("empty-hint"),
  annoSearch: document.getElementById("anno-search"),
  annoCount: document.getElementById("anno-count"),
  annoList: document.getElementById("anno-list"),
  detail: document.getElementById("detail"),
  dialog: document.getElementById("graph-dialog"),
  dialogForm: document.getElementById("graph-form"),
  dialogTitle: document.getElementById("graph-title"),
  dialogScope: document.getElementById("graph-scope"),
  dialogChapter: document.getElementById("graph-chapter"),
  dialogChapterField: document.getElementById("chapter-field"),
  dialogCancel: document.getElementById("graph-cancel"),
  dialogSubmit: document.getElementById("graph-submit"),
  dialogDelete: document.getElementById("graph-delete"),
  nodeSearch: document.getElementById("node-search"),
  searchCount: document.getElementById("search-count"),
  searchPrev: document.getElementById("search-prev"),
  searchNext: document.getElementById("search-next"),
  undo: document.getElementById("undo"),
  redo: document.getElementById("redo"),
};

const state = {
  context: null,
  revisionId: null,
  graphs: [],
  graphId: null,
  nodes: new Map(),
  refs: [],
  rev: 0,
  layout: null,
  selectedId: null,
  editing: null,      // { nodeId, editor, original, mention }
  annotations: [],
  annoQuery: "",
  view: { x: 60, y: 60, scale: 1 },
  saveTimer: null,
  busy: false,
  pending: new Map(),
  seq: 0,
  blockRenderer: undefined,  // undefined=未加载, false=不可用, function=可用
  dialogMode: "create",
  search: { query: "", hits: [], cursor: -1 },
  cardBackShown: new Set(),
  pendingCards: [],
  // 白板：自由坐标存服务端，这里只缓存整图返回的连线与分组
  layoutMode: "TREE",
  edges: [],
  groups: [],
  selectedEdgeId: null,
  selectedGroupId: null,
  boardSelection: new Set(),
};

/* ---------------------------------------------------------------- 历史 */

function captureFrame() {
  return {
    nodes: [...state.nodes.values()].map((node) => ({
      id: node.id,
      parent_id: node.parent_id,
      order_index: node.order_index,
      text: node.text,
      collapsed: Boolean(node.collapsed),
      color: node.color || null,
      kind: node.kind || "NODE",
      back: node.back || "",
      tags: node.tags || "",
      x: node.x ?? null,
      y: node.y ?? null,
      w: node.w ?? null,
      h: node.h ?? null,
      group_id: node.group_id ?? null,
    })),
    edges: state.edges.map((edge) => ({ ...edge })),
    groups: state.groups.map((group) => ({ ...group })),
  };
}

const history = createHistory({ snapshot: captureFrame, apply: restoreFrame });

function updateHistoryButtons() {
  el.undo.disabled = !history.canUndo();
  el.redo.disabled = !history.canRedo();
}

async function restoreFrame(frame) {
  if (!state.graphId) return false;
  try {
    // 旧快照是纯数组；新快照带 edges / groups，兼容两种形状
    const snapshot = Array.isArray(frame) ? { nodes: frame } : (frame || {});
    const payload = await request(`/api/mindmaps/${state.graphId}/restore`, {
      method: "POST",
      body: {
        nodes: snapshot.nodes || [],
        edges: snapshot.edges,
        groups: snapshot.groups,
        expected_rev: state.rev,
      },
    });
    applyGraph(payload);
    return true;
  } catch (error) {
    if (error.status === 409) {
      // 别人先改了：不覆盖，重载后由用户决定要不要再撤一次
      await openGraph(state.graphId);
      say("这张图在另一个窗口被改过，撤销没有执行。", true);
      return false;
    }
    say(error.message, true);
    return false;
  }
}

async function doUndo() {
  await commitEdit();
  if (!history.canUndo()) {
    say("没有可撤销的操作。");
    return;
  }
  if (await history.undo()) {
    say("已撤销");
    updateHistoryButtons();
  }
}

async function doRedo() {
  await commitEdit();
  if (!history.canRedo()) {
    say("没有可重做的操作。");
    return;
  }
  if (await history.redo()) {
    say("已重做");
    updateHistoryButtons();
  }
}

/* ---------------------------------------------------------------- 宿主通信 */

function request(path, { method = "GET", body, timeout = 15000 } = {}) {
  const id = `mm${++state.seq}`;
  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    parent.postMessage({ type: "lt-plugin-request", id, method, path, body }, "*");
    // timeout=0 表示不限时：系统「另存为」对话框可能停留很久
    if (!timeout) return;
    setTimeout(() => {
      const task = state.pending.get(id);
      if (!task) return;
      state.pending.delete(id);
      task.reject(new Error("宿主没有响应，请重试。"));
    }, timeout);
  });
}

function notify(event, payload = {}) {
  parent.postMessage({ type: "lt-plugin-event", event, ...payload }, "*");
}

function say(message, error = false) {
  el.status.textContent = message || "";
  el.status.classList.toggle("is-error", Boolean(error));
  clearTimeout(say.timer);
  if (message) say.timer = setTimeout(() => { el.status.textContent = ""; }, 4000);
}

/* ---------------------------------------------------------------- 卡片工具 */

// 标签配色只取一个确定性色号，真正的颜色写在样式表里，别把主题色写死在 JS。
function tagTone(tag) {
  let hash = 0;
  for (const char of String(tag || "")) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return hash % 5;
}

// 卡片正文里的「出处：书名 · 第 N 页」是建卡时写进去的；批注弱引用能补页码。
function cardSource(node) {
  const text = String(node.text || "");
  const match = text.match(/出处：([^\n]+?)\s*·\s*第\s*(\d+)\s*页/);
  const ref = state.refs.find((item) => item.node_id === node.id
    && item.anchor_state !== "MISSING");
  const page = match ? Number(match[2]) - 1
    : ref && Number.isFinite(Number(ref.page_index)) ? Number(ref.page_index) : NaN;
  const label = match ? `出处：${match[1]} · 第 ${match[2]} 页`
    : Number.isFinite(page) ? `出处：本书 · 第 ${page + 1} 页` : "";
  return {
    label,
    page,
    action: Number.isFinite(page) ? () => notify("reveal-page", { page, offset: 0 }) : null,
  };
}

// 建卡时正文第一行是 > 摘录，后面是 @{批注id|…} 弱引用与出处行。
// 出处单独有一条可点的来源条，正文里就别再重复一遍。
function cardFaceText(node) {
  return String(node.text || "").split("\n")
    .filter((line) => !/^出处：/.test(line.trim()))
    .join("\n").trim();
}

function cardFront(node) {
  const quote = String(node.text || "").split("\n")
    .filter((line) => line.startsWith("> "))
    .map((line) => line.slice(2))
    .join("\n")
    .replace(/@\{[^}]*\|([^}]*)\}/g, "$1")
    .replace(/[{}]/g, "")
    .trim();
  return quote || plainPreview(node.text).slice(0, 300);
}

// 只更新数据与画布，不重建详情面板：背面/标签是带防抖的输入框，
// 一整次 renderAll 会把用户手里的光标和焦点冲掉。
function applyGraphQuiet(payload) {
  if (!payload?.graph) return;
  state.nodes = new Map((payload.nodes || []).map((node) => [node.id, node]));
  state.refs = payload.refs || [];
  state.edges = payload.edges || [];
  state.groups = payload.groups || [];
  state.rev = payload.graph.rev;
  renderCanvas();
  renderMeta();
}

async function saveCardField(nodeId, body) {
  try {
    const payload = await request(`/api/mindmaps/${state.graphId}/nodes/${nodeId}`, {
      method: "PATCH", body: { ...body, expected_rev: state.rev },
    });
    applyGraphQuiet(payload);
    return payload;
  } catch (error) {
    say(error.message, true);
    return null;
  }
}

window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "lt-plugin-context") {
    onContext(data);
    return;
  }
  if (data.type === "lt-cardmap-add") {
    // lt-cardmap-ready 早于宿主的 lt-plugin-context：书还没就绪时先攒着，
    // 直接丢掉会让用户第一次「加入卡片导图」静默失败。
    if (!state.revisionId) {
      state.pendingCards.push(data);
      if (state.pendingCards.length > 20) state.pendingCards.shift();
    } else {
      void addCardFromSelection(data);
    }
    return;
  }
  /*
    宿主说"批注集合变了"（2026-12-11）。

    原来插件只在收到 lt-plugin-context 时读一次批注，
    用户在 PDF 里增删批注后，左侧列表一直不变。
    现在宿主在 upsert / 删除 / 撤销 时都会发这条，
    这里只重载批注列表（不动导图本身，避免打断正在编辑的画布）。
  */
  if (data.type === "lt-annotations-changed") {
    void loadAnnotations();
    return;
  }
  if (data.type !== "lt-plugin-response") return;
  const task = state.pending.get(data.id);
  if (!task) return;
  state.pending.delete(data.id);
  if (data.ok) {
    task.resolve(data.data);
    return;
  }
  const error = new Error(data.error || "请求失败。");
  error.status = data.status || 0;
  error.code = data.code || null;
  task.reject(error);
});

async function onContext(context) {
  state.context = context;
  document.body.dataset.theme = context.theme === "dark" ? "dark" : "light";
  const revisionId = context.selection?.revisionId || null;
  if (revisionId !== state.revisionId) {
    state.revisionId = revisionId;
    state.annotations = [];
    state.graphs = [];
    state.graphId = null;
    state.nodes.clear();
    state.refs = [];
    history.reset();
    resetSearch();
    renderAll();
    updateHistoryButtons();
    say("");
    await Promise.all([loadGraphs(), loadAnnotations()]);
  } else if (revisionId) {
    /*
      同一本书重新收到上下文（关掉面板再打开、切回本窗口等）：也要重读批注。
      原来只在 revisionId 变化时才加载，导致"关掉再打开还停在旧列表"。
      导图本身不重载，避免把用户当前看的图重置掉。
    */
    await loadAnnotations();
  }
  if (!state.revisionId || !state.pendingCards.length) return;
  const queued = state.pendingCards.splice(0);
  for (const item of queued) await addCardFromSelection(item);
}

/* ---------------------------------------------------------------- 数据 */

async function loadGraphs() {
  if (!state.revisionId) {
    el.emptyHint.textContent = "先在书库里打开一本书，再回来建导图。";
    el.emptyHint.hidden = false;
    return;
  }
  try {
    const payload = await request(`/api/mindmaps?revision_id=${state.revisionId}`);
    state.graphs = payload?.graphs || [];
    renderGraphSelect();
    if (!state.graphs.length) {
      el.emptyHint.textContent = "这本书还没有导图，点左上角「＋ 新图」开始。";
      el.emptyHint.hidden = false;
      return;
    }
    const keep = state.graphs.some((item) => item.id === state.graphId);
    await openGraph(keep ? state.graphId : state.graphs[0].id);
  } catch (error) {
    say(error.message, true);
  }
}

async function openGraph(graphId) {
  try {
    const payload = await request(`/api/mindmaps/${graphId}`);
    if (graphId !== state.graphId) history.reset();
    state.graphId = graphId;
    applyGraph(payload);
    renderGraphSelect();
    resetSearch();
  } catch (error) {
    say(error.message, true);
  }
}

function applyGraph(payload) {
  if (!payload?.graph) return;
  state.nodes = new Map((payload.nodes || []).map((node) => [node.id, node]));
  state.refs = payload.refs || [];
  state.edges = payload.edges || [];
  state.groups = payload.groups || [];
  state.layoutMode = payload.graph.layout_mode || "TREE";
  state.rev = payload.graph.rev;
  const active = state.selectedId && state.nodes.has(state.selectedId);
  if (!active) state.selectedId = null;
  renderAll();
  updateHistoryButtons();
}

function applyConflict(error, payload) {
  if (payload?.graph) {
    applyGraph(payload);
    say("这张图在另一个窗口被改过，已载入最新内容。", true);
    return;
  }
  say(error.message, true);
}

async function write(path, { method, body, track = true }) {
  if (track) history.record();
  try {
    const payload = await request(path, { method, body: { ...body, expected_rev: state.rev } });
    applyGraph(payload);
    return payload;
  } catch (error) {
    if (track) history.discard();
    if (error.status === 409) {
      // 409 的 current 在宿主的错误信息里没有结构化回传，重新拉一次拿到最新整图
      try { await openGraph(state.graphId); } catch { /* 打开失败时保持原状 */ }
      say("这张图在另一个窗口被改过，已载入最新内容。", true);
      return null;
    }
    say(error.message, true);
    return null;
  }
}

async function loadAnnotations() {
  if (!state.revisionId) {
    renderAnnotations();
    return;
  }
  try {
    const payload = await request(`/api/revisions/${state.revisionId}/annotations`);
    state.annotations = payload?.annotations || [];
  } catch (error) {
    state.annotations = [];
    say(`批注读取失败：${error.message}`, true);
  }
  renderAnnotations();
}

/* ---------------------------------------------------------------- 渲染：画布 */

function renderAll() {
  renderGraphSelect();
  syncBoardUI();
  renderCanvas();
  renderAnnotations();
  renderDetail();
  renderMeta();
}

function renderMeta() {
  const graph = currentGraph();
  if (!graph) {
    el.graphMeta.textContent = "";
    return;
  }
  const missing = state.refs.filter((ref) => ref.anchor_state === "MISSING").length;
  const parts = [
    graph.scope === "CHAPTER" ? "章节总结" : "全书总结",
    isBoard() ? "白板" : "树状",
    `${state.nodes.size} 个节点`,
    `${state.refs.length} 条引用`,
  ];
  if (isBoard()) parts.push(`${state.edges.length} 条连线`, `${state.groups.length} 个分组`);
  if (missing) parts.push(`${missing} 条原文已失效`);
  el.graphMeta.textContent = parts.join(" · ");
}

function currentGraph() {
  return state.graphs.find((item) => item.id === state.graphId) || null;
}

/*
  导图切换下拉（2026-12-11 改成自定义）。

  原生 <select> 的 option 里塞不了按钮，没法在每张导图右侧放删除。
  现在改成"按钮 + 列表"：列表每行左侧切图、右侧垃圾桶。

  原来的 <select> 保留但 hidden —— 少量代码可能在读它的 value，
  这里同步维护，避免连带改动。
*/
function graphLabel(graph) {
  return `${graph.title}（${graph.scope === "CHAPTER" ? "章节" : "全书"}）`;
}

function closePicker() {
  el.pickerMenu.hidden = true;
  el.pickerToggle.setAttribute("aria-expanded", "false");
}

function openPicker() {
  if (!state.graphs.length) return;
  el.pickerMenu.hidden = false;
  el.pickerToggle.setAttribute("aria-expanded", "true");
}

function renderGraphSelect() {
  const current = state.graphs.find((item) => item.id === state.graphId);

  // 按钮上显示当前导图名
  el.pickerLabel.textContent = current ? graphLabel(current) : "（还没有导图）";
  el.pickerToggle.disabled = !state.graphs.length;
  el.pickerToggle.title = current ? `当前：${graphLabel(current)}` : "还没有导图";

  // 同步隐藏的原生 select，兼容可能读取它的旧代码
  el.graphSelect.replaceChildren();
  if (!state.graphs.length) {
    const option = document.createElement("option");
    option.textContent = "（还没有导图）";
    option.value = "";
    el.graphSelect.append(option);
    el.graphSelect.disabled = true;
  } else {
    el.graphSelect.disabled = false;
    for (const graph of state.graphs) {
      const option = document.createElement("option");
      option.value = graph.id;
      option.textContent = graphLabel(graph);
      option.selected = graph.id === state.graphId;
      el.graphSelect.append(option);
    }
  }

  // 列表
  el.pickerMenu.replaceChildren();
  for (const graph of state.graphs) {
    const row = document.createElement("div");
    row.className = "mm-graph-row"
      + (graph.id === state.graphId ? " is-current" : "");
    row.dataset.graphId = graph.id;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(graph.id === state.graphId));

    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "mm-graph-pick";
    pick.textContent = graphLabel(graph);
    pick.title = `切换到「${graph.title}」`;
    pick.addEventListener("click", () => {
      closePicker();
      if (graph.id !== state.graphId) void openGraph(graph.id);
    });

    /*
      删除：放在每行右端，平时透明、悬停该行才显出来。
      点删除不切图，所以要做 stopPropagation —— 否则会先触发行的选中逻辑。
      确认框复用的是 deleteGraphById 里那句，和「管理」弹窗删除口径一致。
    */
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mm-graph-del";
    del.dataset.graphDelete = graph.id;
    del.textContent = "🗑";
    del.title = `删除「${graph.title}」`;
    del.setAttribute("aria-label", `删除「${graph.title}」`);
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteGraphById(graph.id).then((removed) => {
        if (removed) closePicker();
      });
    });

    row.append(pick, del);
    el.pickerMenu.append(row);
  }
}

function renderCanvas() {
  if (state.layoutMode === "CANVAS") { renderBoard(); return; }
  el.boardGroups.replaceChildren();
  el.boardOverlay.replaceChildren();
  el.edges.replaceChildren();
  el.nodes.replaceChildren();
  const nodes = [...state.nodes.values()];
  el.emptyHint.hidden = nodes.length > 0 || !state.graphId;
  if (!nodes.length) {
    if (state.graphId) el.emptyHint.textContent = "双击空白处，或用 Tab 建第一个分支。";
    return;
  }
  const layout = layoutTree(nodes, (node) => estimateNodeSize(node.text, METRICS), METRICS);
  state.layout = layout;
  applyView();

  const missing = new Set(
    state.refs.filter((ref) => ref.anchor_state === "MISSING").map((ref) => ref.annotation_id),
  );
  for (const edge of layout.edges) {
    const path = document.createElementNS(SVG_NS, "path");
    const dx = Math.max(28, (edge.to.x - edge.from.x) * 0.5);
    path.setAttribute("d", `M${edge.from.x},${edge.from.y} C${edge.from.x + dx},${edge.from.y} `
      + `${edge.to.x - dx},${edge.to.y} ${edge.to.x},${edge.to.y}`);
    path.setAttribute("class", "mm-edge");
    el.edges.append(path);
  }

  const roots = new Set(layout.roots);
  const hitSet = new Set(state.search.hits);
  const currentHit = state.search.hits[state.search.cursor] || null;
  for (const node of nodes) {
    const box = layout.positions.get(node.id);
    if (!box) continue;
    const group = document.createElementNS(SVG_NS, "g");
    group.setAttribute("class", "mm-node"
      + (node.id === state.selectedId ? " is-selected" : "")
      + (roots.has(node.id) ? " is-root" : "")
      + (hitSet.has(node.id) ? " is-hit" : "")
      + (node.id === currentHit ? " is-hit-current" : ""));
    group.setAttribute("transform", `translate(${box.x},${box.y})`);
    group.dataset.nodeId = node.id;

    const foreign = document.createElementNS(SVG_NS, "foreignObject");
    foreign.setAttribute("width", String(box.w));
    foreign.setAttribute("height", String(box.h));
    const body = document.createElement("div");
    const isCard = node.kind === "CARD";
    body.className = "mm-node-body" + (isCard ? " is-card" : "");
    body.dataset.nodeId = node.id;
    if (node.color) body.style.borderColor = node.color;
    const inlineOptions = {
      onRef: (annotationId) => revealAnnotation(annotationId, missing),
      onWiki: (title) => focusNodeByTitle(title),
      empty: "（空节点，双击输入）",
    };
    if (isCard) {
      const flipped = state.cardBackShown.has(node.id);
      const flip = document.createElement("button");
      flip.type = "button";
      flip.className = "mm-card-flip";
      flip.textContent = flipped ? "正面" : "背面";
      flip.title = "切换卡片正反面";
      flip.addEventListener("click", (event) => {
        event.stopPropagation();
        if (flipped) state.cardBackShown.delete(node.id);
        else state.cardBackShown.add(node.id);
        renderAll();
      });
      body.append(flip);
      body.append(flipped
        ? renderInline(node.back || "（背面还没写内容）", inlineOptions)
        : renderInline(cardFaceText(node), inlineOptions));
      if (!flipped) {
        const source = cardSource(node);
        if (source.label) {
          const row = document.createElement("div");
          row.className = "mm-card-source";
          const label = document.createElement("span");
          label.textContent = source.label;
          row.append(label);
          if (source.action) {
            const jump = document.createElement("button");
            jump.type = "button";
            jump.className = "mm-card-jump";
            jump.textContent = "↗ 回原文";
            jump.title = "跳回 PDF 对应页（导图面板不会关）";
            jump.addEventListener("click", (event) => {
              event.stopPropagation();
              source.action();
            });
            row.append(jump);
          }
          body.append(row);
        }
        if (node.tags) {
          const tags = document.createElement("div");
          tags.className = "mm-card-tags";
          for (const tag of node.tags.split(",").filter(Boolean)) {
            const chip = document.createElement("span");
            chip.className = `mm-card-tag tone-${tagTone(tag)}`;
            chip.textContent = tag.trim();
            tags.append(chip);
          }
          body.append(tags);
        }
      }
    } else {
      body.append(renderInline(node.text, inlineOptions));
    }
    foreign.append(body);
    group.append(foreign);

    const childCount = nodes.filter((item) => item.parent_id === node.id).length;
    if (childCount) {
      const knob = document.createElementNS(SVG_NS, "circle");
      knob.setAttribute("class", "mm-collapse");
      knob.setAttribute("cx", String(box.w + 12));
      knob.setAttribute("cy", String(box.h / 2));
      knob.setAttribute("r", "9");
      knob.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleCollapse(node);
      });
      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("class", "mm-collapse-label");
      label.setAttribute("x", String(box.w + 12));
      label.setAttribute("y", String(box.h / 2));
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("dominant-baseline", "central");
      label.textContent = node.collapsed ? String(childCount) : "−";
      group.append(knob, label);
    }
    el.nodes.append(group);
  }
}

function applyView() {
  const { x, y, scale } = state.view;
  el.viewport.setAttribute("transform", `translate(${x},${y}) scale(${scale})`);
  if (state.layoutMode === "CANVAS") syncDots();
}

/* ---------------------------------------------------------------- 搜索 */

function resetSearch() {
  state.search = { query: "", hits: [], cursor: -1 };
  if (el.nodeSearch) el.nodeSearch.value = "";
  renderSearchCount();
}

function updateSearch(query) {
  const needle = String(query || "").trim().toLowerCase();
  state.search.query = needle;
  state.search.hits = [];
  state.search.cursor = -1;
  if (needle) {
    const hits = [];
    for (const node of state.nodes.values()) {
      if (`${node.text}\n${plainPreview(node.text, 999)}`.toLowerCase().includes(needle)) {
        hits.push(node.id);
      }
    }
    // 按阅读顺序排：先比较 x（层级），同层再比 y，符合「从上往下读」的直觉
    const positions = state.layout?.positions;
    hits.sort((left, right) => {
      const a = positions?.get(left);
      const b = positions?.get(right);
      if (!a || !b) return 0;
      return a.x - b.x || a.y - b.y;
    });
    state.search.hits = hits;
    state.search.cursor = hits.length ? 0 : -1;
  }
  applySearchCursor();
}

function applySearchCursor() {
  const { hits, cursor } = state.search;
  const current = cursor >= 0 ? hits[cursor] || null : null;
  if (current) state.selectedId = current;
  renderSearchCount();
  renderCanvas();
  renderDetail();
  if (current) centerOn(current);
}

function renderSearchCount() {
  const { hits, cursor, query } = state.search;
  const active = Boolean(query);
  el.searchPrev.hidden = !active;
  el.searchNext.hidden = !active;
  if (!active) {
    el.searchCount.textContent = "";
    return;
  }
  el.searchCount.textContent = hits.length ? `${cursor + 1}/${hits.length}` : "无";
}

function stepSearch(delta) {
  const { hits } = state.search;
  if (!hits.length) {
    say("没有匹配的节点。");
    return;
  }
  state.search.cursor = (state.search.cursor + delta + hits.length) % hits.length;
  applySearchCursor();
}

function centerOn(nodeId) {
  const box = state.layout?.positions.get(nodeId);
  if (!box) return;
  const width = el.stage.clientWidth;
  const height = el.stage.clientHeight;
  const { scale } = state.view;
  state.view.x = width / 2 - (box.x + box.w / 2) * scale;
  state.view.y = height / 2 - (box.y + box.h / 2) * scale;
  applyView();
}

/** 卡片标题取正文首行：[[标题]] 就按这个文本匹配，不做自动重命名同步。 */
function nodeTitle(node) {
  const first = String(node?.text || "").split("\n").find((line) => line.trim());
  return (first || "未命名卡片")
    .replace(/^#{1,6}\s*/, "")
    .replace(/[*_`~]/g, "")
    .trim()
    .slice(0, 60);
}

function focusNodeById(id) {
  if (!state.nodes.has(id)) return;
  state.selectedId = id;
  state.boardSelection = new Set([id]);
  if (isBoard()) {
    centerOn(id);
    renderAll();
  } else {
    renderAll();
    el.nodes.querySelector(`[data-node-id="${id}"]`)
      ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  renderDetail();
}

function focusNodeByTitle(title) {
  const key = String(title || "").trim().toLowerCase();
  if (!key) return;
  const found = [...state.nodes.values()].find((node) =>
    nodeTitle(node).toLowerCase() === key);
  if (!found) {
    say(`没有找到卡片「${title}」`, true);
    return;
  }
  focusNodeById(found.id);
}

/* ---------------------------------------------------------------- 渲染：批注池 */

function renderAnnotations() {
  el.annoList.replaceChildren();
  const query = state.annoQuery.trim().toLowerCase();
  const list = state.annotations.filter((item) => {
    if (!query) return true;
    return String(item.quote || "").toLowerCase().includes(query)
      || String(item.body || "").toLowerCase().includes(query)
      || String(item.pdf_page_index + 1).includes(query);
  });
  el.annoCount.textContent = state.annotations.length ? String(state.annotations.length) : "";
  if (!state.annotations.length) {
    const empty = document.createElement("p");
    empty.className = "mm-side-empty";
    empty.textContent = state.revisionId ? "这本书还没有批注。" : "先打开一本书。";
    el.annoList.append(empty);
    return;
  }
  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "mm-side-empty";
    empty.textContent = "没有匹配的批注。";
    el.annoList.append(empty);
    return;
  }
  for (const annotation of list) {
    const item = document.createElement("div");
    item.className = "mm-anno";
    /*
      AI 解答单独标记（2026-12-11 用户反馈"列表里看不到这条 AI 批注"）。

      数据其实一直在列表里，但和普通高亮长得一模一样 ——
      只有右下角一行小字写「AI 解释」，混在十几条划线里根本认不出来。
      所以给 AI 条目加一条左侧绿色竖条 + 「AI」徽章，
      颜色与 PDF 上那段 #00f91a 高亮呼应，扫一眼就能定位。
    */
    const isAi = annotation.kind === "AI_NOTE";
    if (isAi) {
      item.classList.add("is-ai");
      item.title = "这条是保存的 AI 解答。点一下：插进当前节点";
    } else {
      item.title = "点一下：插进当前节点（没有选中就新建一个）";
    }
    const quote = document.createElement("span");
    quote.className = "mm-anno-quote";
    quote.textContent = annotationText(annotation);
    const meta = document.createElement("span");
    meta.className = "mm-anno-meta";
    if (isAi) {
      const badge = document.createElement("span");
      badge.className = "mm-anno-badge";
      badge.textContent = "AI";
      meta.append(badge);
    }
    meta.append(document.createTextNode(
      `第 ${Number(annotation.pdf_page_index) + 1} 页 · ${kindLabel(annotation.kind)}`,
    ));
    item.append(quote, meta);
    item.addEventListener("click", () => insertAnnotation(annotation));
    el.annoList.append(item);
  }
}

function annotationText(annotation) {
  /*
    保存的 AI 解答（2026-12-11 用户要求）。

    原来这里一律优先取 quote —— 对普通批注 quote 就是被划的原文，没问题；
    但 AI_NOTE 的 quote 只是那句提问（「虚邪贼风?」），
    AI 到底写了什么在列表里完全看不到。

    所以 AI_NOTE 单独走一条：优先显示回答正文的纯文本预览
    （payload.answer → body → 最后才退回提问），和全书批注面板口径一致。
  */
  if (annotation.kind === "AI_NOTE") {
    const answer = plainPreview(annotation.payload?.answer || annotation.body, 60);
    if (answer) return answer;
    const question = String(annotation.payload?.question || annotation.quote || "").trim();
    if (question) return question.length > 60 ? `${question.slice(0, 60)}…` : question;
    return "（AI 解答）";
  }
  const quote = String(annotation.quote || "").trim();
  if (quote) return quote.length > 60 ? `${quote.slice(0, 60)}…` : quote;
  const body = plainPreview(annotation.body, 60);
  return body || "（空白批注）";
}

function kindLabel(kind) {
  return ({
    HIGHLIGHT: "划线", UNDERLINE: "下划线", TEXTBOX: "文本框",
    REGION: "区域", NOTE: "便签", AI_NOTE: "AI 解释",
  })[kind] || "批注";
}

/* ---------------------------------------------------------------- 渲染：详情 */

async function renderDetail() {
  const node = state.selectedId ? state.nodes.get(state.selectedId) : null;
  el.detail.hidden = !node;
  if (!node) return;
  el.detail.replaceChildren();

  const heading = document.createElement("h3");
  heading.textContent = "节点详情";
  el.detail.append(heading);

  const body = document.createElement("div");
  body.className = "mm-detail-body";
  await fillBlock(body, node.kind === "CARD" ? cardFaceText(node) : node.text);
  el.detail.append(body);

  /*
    详情栏按钮（2026-12-11 用户要求精简）。

    原来一行四个：编辑 / 加子节点 / 加兄弟 / 删除，
    「移出分组」被挤到下一行、和颜色块混在一起。
    用户明确要去掉「加子节点」「加兄弟」（白板上直接拉线/双击就能加，重复了），
    现在第一行只留 编辑 / 删除 / 移出分组，颜色块独立一行。
  */
  const actions = document.createElement("div");
  actions.className = "mm-detail-actions";
  actions.append(
    actionButton("编辑", () => startEdit(node.id)),
    actionButton("删除", () => deleteNode(node)),
  );
  if (node.group_id) {
    actions.append(actionButton("移出分组", () => {
      void saveBoardChanges({ nodes: [{ id: node.id, group_id: null }] });
    }));
  }
  el.detail.append(actions);

  /*
    颜色色块单独占一行（2026-12-11 用户要求）。

    原来五个色块和其它按钮挤在同一个 flex-wrap 容器里，
    窄栏下第一个色块被挤到「删除」右边、剩下四个才换行，
    看起来像是"红色跟删除绑在一起"。这里给色块自己的容器，
    固定一整行放五个，不再参与外层换行。
  */
  const colors = document.createElement("div");
  colors.className = "mm-detail-colors";
  for (const color of ["#c0392b", "#1d9e75", "#378add", "#ba7517", "#888780"]) {
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.className = "mm-swatch";
    swatch.title = "标记颜色";
    swatch.setAttribute("aria-label", `标记为 ${color}`);
    swatch.style.background = color;
    swatch.style.borderColor = color;
    if (node.color === color) swatch.classList.add("is-active");
    swatch.addEventListener("click", () => setColor(node, color));
    colors.append(swatch);
  }
  el.detail.append(colors);

  if (node.kind === "CARD") {
    const source = cardSource(node);
    if (source.label) {
      const sourceRow = document.createElement("div");
      sourceRow.className = "mm-card-source is-detail";
      const sourceLabel = document.createElement("span");
      sourceLabel.textContent = source.label;
      sourceRow.append(sourceLabel);
      if (source.action) {
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "mm-card-jump";
        jump.textContent = "↗ 回原文";
        jump.addEventListener("click", source.action);
        sourceRow.append(jump);
      }
      el.detail.append(sourceRow);
    }

    const backHeading = document.createElement("h3");
    backHeading.textContent = "卡片背面（自己的理解）";
    el.detail.append(backHeading);
    const backInput = document.createElement("textarea");
    backInput.className = "mm-card-input";
    backInput.value = node.back || "";
    backInput.placeholder = "写下你对这段原文的理解…";
    let backTimer = null;
    backInput.addEventListener("input", () => {
      clearTimeout(backTimer);
      backTimer = setTimeout(() => {
        void saveCardField(node.id, { back: backInput.value });
      }, SAVE_DELAY);
    });
    el.detail.append(backInput);

    const tagHeading = document.createElement("h3");
    tagHeading.textContent = "标签";
    el.detail.append(tagHeading);
    const tagInput = document.createElement("input");
    tagInput.type = "text";
    tagInput.className = "mm-card-input mm-card-tag-input";
    tagInput.value = node.tags || "";
    tagInput.placeholder = "用逗号分隔，例如：重点,经络";
    let tagTimer = null;
    tagInput.addEventListener("input", () => {
      clearTimeout(tagTimer);
      tagTimer = setTimeout(() => {
        void saveCardField(node.id, { tags: tagInput.value });
      }, SAVE_DELAY);
    });
    el.detail.append(tagInput);

    // 常用标签一键加/去：写回后端后只重绘画布，输入框焦点不丢。
    const presets = document.createElement("div");
    presets.className = "mm-tag-presets";
    for (const name of ["重点", "疑问", "待查", "已掌握"]) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `mm-card-tag tone-${tagTone(name)}`;
      chip.textContent = name;
      chip.title = "点击添加或移除这个标签";
      chip.addEventListener("click", async () => {
        const current = tagInput.value.split(/[,，;；]/)
          .map((item) => item.trim()).filter(Boolean);
        const at = current.indexOf(name);
        if (at >= 0) current.splice(at, 1);
        else current.push(name);
        tagInput.value = current.join(", ");
        await saveCardField(node.id, { tags: tagInput.value });
        say("标签已更新");
      });
      presets.append(chip);
    }
    el.detail.append(presets);
  }

  // 反向链接：扫描全图的 [[标题]]，只按标题文本匹配，不同名卡片不会串。
  const title = nodeTitle(node);
  const backlinks = [...state.nodes.values()].filter((other) => {
    if (other.id === node.id) return false;
    const texts = [other.text || "", other.back || ""];
    return texts.some((text) => parseWikiLinks(text)
      .some((link) => link.label.toLowerCase() === title.toLowerCase()));
  });
  if (backlinks.length) {
    const heading = document.createElement("h3");
    heading.textContent = "被这些卡片引用";
    el.detail.append(heading);
    const list = document.createElement("div");
    list.className = "mm-backlinks";
    for (const other of backlinks) {
      list.append(actionButton(nodeTitle(other), () => focusNodeById(other.id)));
    }
    el.detail.append(list);
  }

  const refHeading = document.createElement("h3");
  refHeading.textContent = "关联批注";
  el.detail.append(refHeading);

  const refs = state.refs.filter((ref) => ref.node_id === node.id);
  if (!refs.length) {
    const empty = document.createElement("p");
    empty.className = "mm-detail-empty";
    empty.textContent = "编辑节点时输入 @ 可以引用本书批注。";
    el.detail.append(empty);
    return;
  }
  /*
    关联批注：默认只显示「第 N 页 + 一句摘要」，原文折叠（2026-12-11 用户要求）。

    原来每条把 quote_snapshot 整段铺出来，同一段原文在详情里会重复三四遍
    （正文一次、每个引用徽章一次、这里再一次）。现在收成一行，
    点一下展开原文；再点收起。带 ▸/▾ 提示可折。
  */
  const list = document.createElement("div");
  list.className = "mm-ref-list";
  for (const ref of refs) {
    const quote = String(ref.quote_snapshot || "").replace(/\s+/g, " ").trim();
    const pageInfo = Number.isFinite(Number(ref.page_index))
      ? `第 ${Number(ref.page_index) + 1} 页` : "";
    const summary = quote
      ? (quote.length > 24 ? `${quote.slice(0, 24)}…` : quote)
      : ref.annotation_id.slice(0, 8);

    const item = document.createElement("div");
    item.className = "mm-ref-item" + (ref.anchor_state === "MISSING" ? " is-missing" : "");

    const head = document.createElement("button");
    head.type = "button";
    head.className = "mm-ref-head";
    head.setAttribute("aria-expanded", "false");
    head.title = quote ? "展开/收起原文" : "跳到这条批注";
    const caret = document.createElement("span");
    caret.className = "mm-ref-caret";
    caret.textContent = "▸";
    const text = document.createElement("span");
    text.className = "mm-ref-summary";
    text.textContent = pageInfo ? `${summary} · ${pageInfo}` : summary;
    head.append(caret, text);

    const body = document.createElement("div");
    body.className = "mm-ref-quote";
    body.hidden = true;
    body.textContent = quote || "（这条批注没有保存原文）";

    head.addEventListener("click", (event) => {
      event.stopPropagation();
      // MISSING 的引用点开只展开原文（已经不能跳转了）
      const willOpen = body.hidden;
      body.hidden = !willOpen;
      caret.textContent = willOpen ? "▾" : "▸";
      head.setAttribute("aria-expanded", String(willOpen));
      if (willOpen && ref.anchor_state !== "MISSING") {
        // 展开时顺手跳到原文位置，省一次点击
        revealAnnotation(ref.annotation_id, new Set());
      }
    });

    item.append(head, body);
    if (ref.anchor_state === "MISSING") item.title = "原批注已删除，引用内容仍保留";
    list.append(item);
  }
  el.detail.append(list);
}

function actionButton(label, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", handler);
  return button;
}

async function blockRenderer() {
  if (state.blockRenderer !== undefined) return state.blockRenderer;
  try {
    const [markedModule, purifyModule] = await Promise.all([
      import("/vendor/marked.esm.js"),
      import("/vendor/purify.es.mjs"),
    ]);
    const marked = markedModule.marked || markedModule.default;
    const purifier = purifyModule.default(window);
    state.blockRenderer = (text) => {
      const holder = document.createElement("div");
      holder.innerHTML = purifier.sanitize(marked.parse(text), {
        FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "a"],
        FORBID_ATTR: ["style", "srcset", "onerror", "onload"],
        ADD_ATTR: ["src", "alt", "title"],
      });
      // 图片只认插件自己上传的同源链接，杜绝外链追踪与 javascript: 协议。
      for (const image of holder.querySelectorAll("img")) {
        let url = null;
        try { url = new URL(image.getAttribute("src") || "", location.href); } catch { /* 丢掉 */ }
        if (!url || url.origin !== location.origin
            || !url.pathname.startsWith("/api/mindmaps/images/")) image.remove();
        else image.setAttribute("src", url.pathname + url.search);
      }
      return holder.innerHTML;
    };
  } catch {
    state.blockRenderer = false;
  }
  return state.blockRenderer;
}

/*
  @{uuid|label} 引用在详情栏里也要收成小徽章（2026-12-11 用户要求）。

  详情栏走的是 marked 渲染，它不认识这个标记，会当普通文本整段铺出来 ——
  这就是详情里同一段原文出现三四遍的直接原因（正文一遍、引用各一遍）。

  做法：渲染前先把标记换成不冲突的占位符，marked 完成后按占位符
  就地替换成 chip 节点。用占位符而不是直接塞 HTML，是为了不绕开
  DOMPurify 的净化（引用原文来自批注，属于外部内容）。
*/
/*
  占位符（2026-12-11）。

  最早想用 \u0000 包裹，结果被 marked / DOMPurify 直接剥掉，
  页面上只剩 "REF0" 几个字（实测）。改成一段普通但绝不冲突的可见文本：
  用 ❪❫ 这对不常见的括号 + ltref 前缀，用户原文里几乎不可能出现。
*/
const REF_PLACEHOLDER = (index) => `❪ltref${index}❫`;
const REF_PLACEHOLDER_RE = /❪ltref(\d+)❫/;

function refChipText(label) {
  const clean = String(label || "").replace(/\s+/g, " ").trim();
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return "引用";
  const head = clean.slice(0, 12);
  return clean.length > 12 ? `引用 · ${head}…` : `引用 · ${head}`;
}

function hydrateRefChips(container, refs) {
  if (!refs.length) return;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const targets = [];
  while (walker.nextNode()) {
    if (REF_PLACEHOLDER_RE.test(walker.currentNode.nodeValue)) targets.push(walker.currentNode);
  }
  for (const textNode of targets) {
    const parts = textNode.nodeValue.split(REF_PLACEHOLDER_RE);
    const fragment = document.createDocumentFragment();
    parts.forEach((part, index) => {
      if (index % 2 === 0) {
        if (part) fragment.append(document.createTextNode(part));
        return;
      }
      const ref = refs[Number(part)];
      if (!ref) return;
      const chip = document.createElement("span");
      chip.className = "mm-ref";
      chip.dataset.ann = ref.id;
      chip.setAttribute("role", "button");
      chip.setAttribute("tabindex", "0");
      chip.title = ref.label ? `跳到这条批注：${ref.label.slice(0, 120)}` : "跳到这条批注";
      chip.textContent = refChipText(ref.label);
      const fire = (event) => {
        event.preventDefault();
        event.stopPropagation();
        revealAnnotation(ref.id, new Set());
      };
      chip.addEventListener("click", fire);
      chip.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") fire(event);
      });
      fragment.append(chip);
    });
    textNode.replaceWith(fragment);
  }
}

async function fillBlock(container, text) {
  const source = String(text || "").trim();
  if (!source) {
    const empty = document.createElement("p");
    empty.className = "mm-detail-empty";
    empty.textContent = "（空节点）";
    container.append(empty);
    return;
  }
  /*
    先把 @ 引用抽出来换成占位符，渲染完再补成徽章。

    注意必须**从后往前**替换：每个 ref 的 start/end 是相对原始字符串算的，
    从前向后替换会让前面变短的字符串把后面的索引整体带偏，
    结果后面的占位符插到错误位置、徽章也就生成不出来（踩过）。
  */
  const refs = parseRefs(source);
  let prepared = source;
  for (let index = refs.length - 1; index >= 0; index -= 1) {
    const ref = refs[index];
    prepared = prepared.slice(0, ref.start) + REF_PLACEHOLDER(index) + prepared.slice(ref.end);
  }

  const render = await blockRenderer();
  if (typeof render === "function") {
    container.innerHTML = render(prepared);
    hydrateRefChips(container, refs);
    return;
  }
  container.append(renderInline(prepared, {
    onWiki: (title) => focusNodeByTitle(title), empty: "（空节点）",
  }));
  hydrateRefChips(container, refs);
}

/* ---------------------------------------------------------------- 图操作 */

function openGraphDialog(mode) {
  const graph = mode === "edit" ? currentGraph() : null;
  if (mode === "edit" && !graph) {
    say("还没有可管理的导图。", true);
    return;
  }
  state.dialogMode = mode;
  el.dialogTitle.value = graph ? graph.title : "全书总结";
  el.dialogScope.value = graph ? graph.scope : "BOOK";
  el.dialogChapter.value = (graph && graph.chapter_title_snapshot) || "";
  el.dialogChapterField.hidden = (graph ? graph.scope : "BOOK") !== "CHAPTER";
  el.dialogSubmit.textContent = graph ? "保存" : "创建";
  el.dialogDelete.hidden = !graph;
  el.dialog.showModal();
}

async function createGraph({ title, scope, chapter }) {
  if (!state.revisionId) {
    say("先在书库里打开一本书。", true);
    return;
  }
  try {
    const payload = await request("/api/mindmaps", {
      method: "POST",
      body: {
        title: title || undefined,
        scope,
        book_source_revision_id: state.revisionId,
        chapter_title: chapter || null,
      },
    });
    history.reset();
    state.graphId = payload.graph.id;
    applyGraph(payload);
    await loadGraphs();
    say("已新建导图");
  } catch (error) {
    say(error.message, true);
  }
}

async function updateGraph({ title, scope, chapter }) {
  const graph = currentGraph();
  if (!graph) return;
  try {
    const payload = await request(`/api/mindmaps/${graph.id}`, {
      method: "PATCH",
      body: {
        title,
        scope,
        chapter_title: scope === "CHAPTER" ? (chapter || null) : null,
        expected_rev: state.rev,
      },
    });
    applyGraph(payload);
    const index = state.graphs.findIndex((item) => item.id === graph.id);
    if (index >= 0) state.graphs[index] = { ...state.graphs[index], ...payload.graph };
    renderGraphSelect();
    renderMeta();
    say("已保存导图设置");
  } catch (error) {
    if (error.status === 409) {
      await openGraph(graph.id);
      say("这张图在另一个窗口被改过，已载入最新内容。", true);
      return;
    }
    say(error.message, true);
  }
}

/*
  按 id 删导图（2026-12-11）。

  原来只有一个 deleteCurrentGraph（删"当前这张"），但下拉列表里要能删任意一张，
  所以抽成按 id 的通用版本；deleteCurrentGraph 变成它的薄封装。
*/
async function deleteGraphById(graphId, { fromDialog = false } = {}) {
  const graph = state.graphs.find((item) => item.id === graphId) || (fromDialog ? currentGraph() : null);
  if (!graph) return false;
  if (!window.confirm(`删除「${graph.title}」？节点和引用会一起删掉。`)) return false;
  try {
    await request(`/api/mindmaps/${graph.id}`, { method: "DELETE" });
    const wasCurrent = state.graphId === graph.id;
    if (wasCurrent) {
      history.reset();
      state.graphId = null;
      state.nodes = new Map();
      state.refs = [];
      resetSearch();
    }
    if (fromDialog) el.dialog.close();
    await loadGraphs();
    /*
      删掉当前图后，自动落到剩下的第一张上 —— 否则界面会停在"空"状态，
      用户得再手动选一次。没有任何图时保持空白即可。
    */
    if (wasCurrent && state.graphs.length) {
      await openGraph(state.graphs[0].id);
    }
    renderAll();
    say("已删除导图");
    return true;
  } catch (error) {
    say(error.message, true);
    return false;
  }
}

async function deleteCurrentGraph() {
  const graph = currentGraph();
  if (!graph) return;
  await deleteGraphById(graph.id, { fromDialog: true });
}

async function sweepAnnotations() {
  if (!state.revisionId) {
    say("先在书库里打开一本书。", true);
    return;
  }
  if (!state.annotations.length) {
    say("这本书还没有批注，没什么可摊的。", true);
    return;
  }
  let chapters = [];
  try {
    const outline = await request(`/api/revisions/${state.revisionId}/outline?stored=1`);
    chapters = outline?.nodes || [];
  } catch {
    chapters = [];  // 目录读不到就按页段分组，不拦流程
  }
  const tree = buildAnnotationTree({
    bookTitle: currentGraph()?.book_title_snapshot
      || state.context?.selection?.bookTitle || "",
    chapters,
    annotations: state.annotations,
  });
  const book = currentGraph()?.book_title_snapshot || "本书";
  const hint = tree.chapters
    ? `按 ${tree.chapters} 个章节分组，共 ${tree.total} 条批注。`
    : `按每 20 页一段分组，共 ${tree.total} 条批注。`;
  if (!window.confirm(`《${book}》\n${hint}\n\n会新建一张「${SWEEP_TITLE}」，不影响现有导图。继续？`)) {
    return;
  }
  let title = SWEEP_TITLE;
  for (let index = 2; state.graphs.some((item) => item.title === title); index += 1) {
    title = `${SWEEP_TITLE} ${index}`;
  }
  try {
    const created = await request("/api/mindmaps", {
      method: "POST",
      body: {
        title,
        scope: "BOOK",
        book_source_revision_id: state.revisionId,
      },
    });
    const graphId = created.graph.id;
    const result = await request(`/api/mindmaps/${graphId}/batch`, {
      method: "POST",
      body: { nodes: tree.nodes, expected_rev: created.graph.rev },
    });
    history.reset();
    state.graphId = graphId;
    applyGraph(result);
    await loadGraphs();
    say(tree.warning || `已生成「${title}」，含 ${tree.imported} 条批注。`);
  } catch (error) {
    say(error.message, true);
  }
}

async function exportGraph() {
  const graph = currentGraph();
  if (!graph) {
    say("先新建或选择一张导图。", true);
    return;
  }
  try {
    say("正在准备导出…");
    const result = await request(
      `/api/mindmaps/${graph.id}/export?save=1&dialog=1`, { timeout: 0 },
    );
    if (result?.cancelled) {
      say("已取消导出。");
    } else if (result?.path) {
      say(`已导出：${result.filename || result.path}`);
    } else {
      say("已导出到「下载」文件夹。");
    }
  } catch (error) {
    say(error.message, true);
  }
}

async function exportBoardImage() {
  const graph = currentGraph();
  if (!graph || state.layoutMode !== "CANVAS") {
    say("先切到白板再导出图片。", true);
    return;
  }
  const boxes = [...state.nodes.values()].map((node) => boardBox(node));
  if (!boxes.length) {
    say("白板还是空的，没有可导出的内容。", true);
    return;
  }
  const xs = boxes.flatMap((box) => [box.x, box.x + box.w]);
  const ys = boxes.flatMap((box) => [box.y, box.y + box.h]);
  for (const group of state.groups) {
    xs.push(group.x, group.x + group.w);
    ys.push(group.y, group.y + group.h);
  }
  for (const edge of state.edges) {
    const a = state.nodes.get(edge.from_id);
    const b = state.nodes.get(edge.to_id);
    if (!a || !b) continue;
    const pa = sidePoint(boardBox(a), edge.from_side);
    const pb = sidePoint(boardBox(b), edge.to_side);
    xs.push(pa.x, pb.x); ys.push(pa.y, pb.y);
  }
  const padding = 24;
  const minX = Math.min(...xs) - padding;
  const minY = Math.min(...ys) - padding;
  const width = Math.max(1, Math.ceil(Math.max(...xs) + padding - minX));
  const height = Math.max(1, Math.ceil(Math.max(...ys) + padding - minY));

  const clone = el.canvas.cloneNode(true);
  clone.setAttribute("xmlns", SVG_NS);
  clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  const rootStyle = getComputedStyle(document.documentElement);
  const tokens = ["--bg", "--panel", "--line", "--ink", "--muted", "--accent",
    "--accent-soft", "--node", "--node-border", "--edge", "--chip", "--danger",
    "--ui-surface", "--ui-bg", "--ui-text", "--ui-border", "--ui-primary"];
  const declarations = tokens
    .map((name) => `${name}:${rootStyle.getPropertyValue(name).trim()}`).join(";");
  const style = document.createElementNS(SVG_NS, "style");
  style.textContent = `:root{${declarations}}\n`
    + [...document.querySelectorAll("style")].map((item) => item.textContent).join("\n");
  clone.insertBefore(style, clone.firstChild);
  // SVG 转成 <img> 后再画进 canvas 时，外链资源会污染画布、toBlob 直接报错。
  // 把已加载的同源图片转成 data URL 内联；没加载好的宁可丢掉，也不能让导出失败。
  const inlined = await Promise.all([...el.canvas.querySelectorAll("img")].map(async (image) => {
    try {
      if (!image.complete || !image.naturalWidth) return null;
      const holder = document.createElement("canvas");
      holder.width = image.naturalWidth;
      holder.height = image.naturalHeight;
      holder.getContext("2d").drawImage(image, 0, 0);
      return holder.toDataURL("image/png");
    } catch { return null; }
  }));
  [...clone.querySelectorAll("img")].forEach((image, index) => {
    if (inlined[index]) image.setAttribute("src", inlined[index]);
    else image.remove();
  });
  const background = document.createElementNS(SVG_NS, "rect");
  background.setAttribute("x", String(minX));
  background.setAttribute("y", String(minY));
  background.setAttribute("width", String(width));
  background.setAttribute("height", String(height));
  background.setAttribute("fill", "var(--bg)");
  clone.insertBefore(background, clone.querySelector("#viewport") || null);
  clone.setAttribute("viewBox", `${minX} ${minY} ${width} ${height}`);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));

  say("正在生成图片…");
  const source = new XMLSerializer().serializeToString(clone);
  // Chromium 下用 blob: URL 加载含 foreignObject 的 SVG，drawImage 会污染画布、toBlob 直接报错；
  // 换 data: URL 加载同一份 SVG 则不会。base64 比 encodeURIComponent 更省，中文也不会膨胀。
  const url = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(new Blob([source], { type: "image/svg+xml;charset=utf-8" }));
  });
  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement("canvas");
    const scale = 2;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const context = canvas.getContext("2d");
    context.scale(scale, scale);
    context.drawImage(image, 0, 0);
    canvas.toBlob(async (blob) => {
      if (!blob) { say("图片生成失败，请重试。", true); return; }
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(blob);
      });
      try {
        const result = await request(`/api/mindmaps/${graph.id}/export-image`, {
          method: "POST", timeout: 0,
          body: { data: dataUrl, filename: `${graph.title || "白板"}.png` },
        });
        say(result?.saved ? `已导出：${result.path}` : "已取消导出。");
      } catch (error) {
        say(error.message, true);
      }
    }, "image/png");
  };
  image.onerror = () => {
    say("图片生成失败，请重试。", true);
  };
  image.src = url;
}

async function createNode({ parentId = null, siblingOf = null, text = "" } = {}) {
  if (!state.graphId) {
    say("先新建一张导图。", true);
    return null;
  }
  let parent = parentId;
  let after = null;
  if (siblingOf) {
    const sibling = state.nodes.get(siblingOf);
    parent = sibling?.parent_id ?? null;
    after = siblingOf;
  }
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes`, {
    method: "POST",
    body: {
      parent_id: parent,
      after_id: after,
      text,
      // 白板下新节点不能没有坐标，否则会全叠在原点
      ...(isBoard() ? boardPlacement() : {}),
    },
  });
  if (!payload) return null;
  const created = payload.node_id;
  state.selectedId = created;
  renderAll();
  startEdit(created);
  return created;
}

async function deleteNode(node) {
  const children = [...state.nodes.values()].filter((item) => item.parent_id === node.id);
  if (children.length && !window.confirm(`连同 ${children.length} 个子分支一起删除？`)) return;
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes/${node.id}`, {
    method: "DELETE",
  });
  if (!payload) return;
  state.selectedId = null;
  renderAll();
}

async function toggleCollapse(node) {
  await write(`/api/mindmaps/${state.graphId}/nodes/${node.id}`, {
    method: "PATCH",
    body: { collapsed: !node.collapsed },
  });
}

async function setColor(node, color) {
  await write(`/api/mindmaps/${state.graphId}/nodes/${node.id}`, {
    method: "PATCH",
    body: { color: color === node.color ? null : color },
  });
}

// 拖到目标节点上：中间=挂成子节点，上/下 30%=插到它前面/后面当兄弟。
// 服务端 PATCH 支持 parent_id + after_id，所以排序也是一次请求就能落库。
async function moveNode(nodeId, drop) {
  const target = state.nodes.get(drop.targetId);
  const node = state.nodes.get(nodeId);
  if (!target || !node || nodeId === target.id) return;
  let cursor = target;
  while (cursor) {
    if (cursor.id === nodeId) {
      say("不能移到自己的子树里。", true);
      return;
    }
    cursor = state.nodes.get(cursor.parent_id);
  }
  const body = { parent_id: target.parent_id ?? null };
  if (drop.kind === "child") {
    body.parent_id = target.id;
  } else {
    const siblings = [...state.nodes.values()]
      .filter((item) => (item.parent_id ?? null) === (target.parent_id ?? null)
        && item.id !== nodeId)
      .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
    const at = siblings.findIndex((item) => item.id === target.id);
    // after_id:"" 是服务端的「插到最前面」，其余按目标或前一个兄弟定位。
    body.after_id = drop.kind === "after" ? target.id
      : at > 0 ? siblings[at - 1].id : "";
  }
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes/${nodeId}`, {
    method: "PATCH", body,
  });
  if (payload) say(drop.kind === "child" ? "已挂到该节点下" : "已调整顺序");
}

async function insertAnnotation(annotation) {
  const label = annotationText(annotation).replace(/[}\n]/g, " ").trim();
  const marker = `@{${annotation.id}|${label}}`;
  const quote = String(annotation.quote || "").trim();
  const chunk = quote ? `> 「${quote}」\n\n${marker}` : marker;
  const target = state.selectedId ? state.nodes.get(state.selectedId) : null;
  if (!target) {
    await createNode({ text: chunk, parentId: null });
    return;
  }
  const text = target.text ? `${target.text}\n\n${chunk}` : chunk;
  await saveText(target.id, text);
  state.selectedId = target.id;
  renderAll();
}

// 一键成卡始终落到本书专属的「卡片导图」里，不污染用户已有的批注全景图。
async function ensureCardGraph() {
  await loadGraphs();
  const wanted = state.graphs.find((item) => item.title === "卡片导图");
  if (!wanted) {
    await request("/api/mindmaps", {
      method: "POST",
      body: {
        scope: "BOOK", title: "卡片导图", layout_mode: "CANVAS",
        book_source_revision_id: state.revisionId,
      },
    });
    await loadGraphs();
  }
  const target = state.graphs.find((item) => item.title === "卡片导图");
  if (target && target.id !== state.graphId) await openGraph(target.id);
}

// 宿主（Reader）把选区推过来：先已落一条高亮批注，这里只负责建卡片节点。
// 节点正文用 > 摘录 + @{批注id|…}，出处与回跳都复用既有弱引用体系。
async function addCardFromSelection(data) {
  const quote = String(data.quote || "").replace(/\s+/g, " ").trim();
  if (!quote) { say("没有可加入的文字。", true); return; }
  if (!state.revisionId) { say("请先在书库里打开一本书。", true); return; }
  try {
    await ensureCardGraph();
    if (!state.graphId) { say("导图还没准备好，请再试一次。", true); return; }
    const annotationId = String(data.annotation?.id || "");
    const label = quote.slice(0, 40).replace(/[}\r\n]/g, " ");
    const ref = annotationId ? `\n@{${annotationId}|「${label}」}` : "";
    const page = Number(data.page);
    const source = Number.isFinite(page)
      ? `\n\n出处：${data.bookTitle || "本书"} · 第 ${page + 1} 页` : "";
    const payload = await write(`/api/mindmaps/${state.graphId}/nodes`, {
      method: "POST",
      body: {
        kind: "CARD",
        text: `> ${quote}${ref}${source}`,
        back: "",
        tags: "",
        // 一键成卡默认摊在根层，别串成一条越来越深的链；要归类再拖到分支下面。
        parent_id: null,
        ...(isBoard() ? boardPlacement() : {}),
      },
    });
    state.selectedId = payload?.node_id || state.selectedId;
    renderAll();
    say("已加入卡片导图");
  } catch (error) {
    say(error.message, true);
  }
}

function revealAnnotation(annotationId, missing = new Set()) {
  if (missing.has(annotationId)) {
    say("这条批注已删除，引用内容仍在节点里。", true);
    return;
  }
  const annotation = state.annotations.find((item) => item.id === annotationId);
  const page = annotation ? Number(annotation.pdf_page_index) : NaN;
  if (!Number.isFinite(page)) {
    say("找不到这条批注的页码。", true);
    return;
  }
  notify("reveal-page", { page, offset: 0 });
}

/* ---------------------------------------------------------------- Anki 批量导出 */

const ANKI_DECK_KEY = "mm-anki-deck";
const CARD_MARK = /cardmap:([0-9a-f-]+)/;

function cardNodes() {
  return [...state.nodes.values()].filter((node) => node.kind === "CARD");
}

// 摘录卡的正面是原文，背面（自己的理解）做成一个 c1 填空：
// 在 Anki 里就是「看到原文 → 回忆自己的理解 → 翻开对答案」。
function buildAnkiCard(node, deck) {
  const front = cardFront(node).slice(0, 2000);
  const understanding = String(node.back || "")
    .replace(/[{}]/g, "").replace(/::/g, "：").trim().slice(0, 2000);
  const text = understanding
    ? `${front}\n\n{{c1::${understanding}::我的理解}}`
    : `{{c1::${front || "（空卡片）"}}}`;
  const source = cardSource(node);
  const extra = [
    source.label,
    node.tags ? `标签：${node.tags}` : "",
    `cardmap:${node.id}`,
  ].filter(Boolean).join("\n");
  const tags = ["卡片导图", ...String(node.tags || "").split(",")
    .map((item) => item.trim().replace(/\s+/g, "_")).filter(Boolean)].join(" ");
  return {
    text,
    extra,
    tags,
    deck_name: deck,
    book_source_revision_id: state.revisionId,
  };
}

async function exportCardsToAnki(deckInput) {
  const cards = cardNodes();
  if (!cards.length) { say("这张图里还没有卡片。", true); return; }
  if (!state.revisionId) { say("请先在书库里打开一本书。", true); return; }
  const deck = deckInput.trim()
    || state.context?.selection?.bookTitle || "卡片导图";
  say("正在准备 Anki 卡片…");
  try {
    // 同一节点重复导出时更新原卡，不新建：extra 里的 cardmap:<nodeId> 是幂等标记。
    const existing = await request(
      `/api/anki/cards?revision_id=${encodeURIComponent(state.revisionId)}`,
    );
    const byNode = new Map();
    for (const item of existing?.cards || []) {
      const mark = String(item.extra || "").match(CARD_MARK);
      if (mark) byNode.set(mark[1], item.id);
    }
    const ids = [];
    for (const node of cards) {
      const body = buildAnkiCard(node, deck);
      const known = byNode.get(node.id);
      if (known) {
        await request(`/api/anki/cards/${known}`, { method: "PATCH", body });
        ids.push(known);
      } else {
        const created = await request("/api/anki/cards", { method: "POST", body });
        if (created?.card?.id) ids.push(created.card.id);
      }
    }
    if (!ids.length) { say("卡片生成失败，请重试。", true); return; }
    const filename = `${deck.replace(/::+/g, "_")
      .replace(/[\\/:*?"<>|]/g, " ").trim() || "cardmap"}.apkg`;
    const result = await request("/api/anki/export", {
      method: "POST", body: { card_ids: ids, deck_name: deck, filename }, timeout: 0,
    });
    if (result?.saved) say(`已保存 ${ids.length} 张卡片：${result.path}`);
    else if (result?.cancelled) say("");
    else say("导出结果未知，请重试。", true);
  } catch (error) {
    say(error.message, true);
  }
}

/* ---------------------------------------------------------------- 编辑 */

function startEdit(nodeId) {
  const node = state.nodes.get(nodeId);
  const box = state.layout?.positions.get(nodeId);
  if (!node || !box) return;
  commitEdit();
  state.selectedId = nodeId;
  const rect = el.stage.getBoundingClientRect();
  const editorLeft = state.view.x + box.x * state.view.scale;
  const editorTop = state.view.y + box.y * state.view.scale;
  const editorWidth = Math.max(260, box.w * state.view.scale);
  const editor = document.createElement("textarea");
  editor.className = "mm-editor";
  editor.value = node.text;
  editor.spellcheck = false;
  editor.style.left = `${editorLeft}px`;
  editor.style.top = `${editorTop}px`;
  editor.style.width = `${editorWidth}px`;
  editor.style.minHeight = `${box.h * state.view.scale}px`;

  // Markdown 即时预览 + 图片插入：按钮、粘贴、拖入都能把图片存进本机书库。
  const preview = document.createElement("div");
  preview.className = "mm-edit-preview";
  preview.style.left = `${editorLeft + editorWidth + 10}px`;
  preview.style.top = `${editorTop}px`;
  const tools = document.createElement("div");
  tools.className = "mm-edit-tools";
  tools.style.left = `${editorLeft}px`;
  tools.style.top = `${editorTop - 32}px`;
  const imageBtn = document.createElement("button");
  imageBtn.type = "button";
  imageBtn.textContent = "🖼 插入图片";
  imageBtn.title = "也可以直接粘贴或拖入图片";
  imageBtn.addEventListener("mousedown", (event) => event.preventDefault());
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/*";
  fileInput.hidden = true;
  tools.append(imageBtn, fileInput);
  el.stage.append(tools, preview, editor);

  const editing = {
    nodeId, editor, preview, tools, fileInput,
    original: node.text, mention: null, previewTimer: null,
  };
  state.editing = editing;
  const refreshPreview = () => {
    clearTimeout(editing.previewTimer);
    editing.previewTimer = setTimeout(() => {
      preview.replaceChildren();
      void fillBlock(preview, editor.value);
    }, 200);
  };
  const uploadImage = async (file) => {
    if (!file || !file.type.startsWith("image/")) return;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const result = await request(`/api/mindmaps/${state.graphId}/images`, {
      method: "POST",
      body: { data: dataUrl, name: file.name || "image.png" },
    });
    if (!result?.url) { say("图片上传失败", true); return; }
    const markdown = `![](${result.url})`;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    editor.value = editor.value.slice(0, start) + markdown + editor.value.slice(end);
    editor.setSelectionRange(start + markdown.length, start + markdown.length);
    autoGrow(editor);
    refreshPreview();
  };
  imageBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    fileInput.click();
  });
  fileInput.addEventListener("change", () => {
    void uploadImage(fileInput.files?.[0]);
    fileInput.value = "";
  });
  editor.addEventListener("paste", (event) => {
    const file = [...(event.clipboardData?.files || [])]
      .find((item) => item.type.startsWith("image/"));
    if (!file) return;
    event.preventDefault();
    void uploadImage(file);
  });
  editor.addEventListener("dragover", (event) => {
    if ([...(event.dataTransfer?.types || [])].includes("Files")) event.preventDefault();
  });
  editor.addEventListener("drop", (event) => {
    const file = [...(event.dataTransfer?.files || [])]
      .find((item) => item.type.startsWith("image/"));
    if (!file) return;
    event.preventDefault();
    void uploadImage(file);
  });

  // 双击派发完可能还有一次焦点回落；等一帧再允许 blur 提交，避免刚打开就关掉。
  let focusReady = false;
  setTimeout(() => { focusReady = true; editor.focus(); }, 0);
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
  autoGrow(editor);
  refreshPreview();

  editor.addEventListener("input", () => {
    autoGrow(editor);
    updateMention();
    refreshPreview();
  });
  editor.addEventListener("click", updateMention);
  editor.addEventListener("keydown", onEditorKey);
  editor.addEventListener("blur", () => {
    setTimeout(() => {
      if (focusReady && state.editing?.editor === editor) commitEdit();
    }, 0);
  });
  renderCanvas();
  el.nodes.querySelector(`[data-node-id="${nodeId}"]`)?.classList.add("is-editing");
  return rect;
}

function autoGrow(editor) {
  editor.style.height = "auto";
  editor.style.height = `${Math.max(44, editor.scrollHeight)}px`;
}

function onEditorKey(event) {
  const editing = state.editing;
  if (!editing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    cancelEdit();
    return;
  }
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    commitEdit();
    return;
  }
  if (editing.mention && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    moveMentionCursor(event.key === "ArrowDown" ? 1 : -1);
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    const nodeId = editing.nodeId;
    commitEdit();
    setTimeout(() => createNode({ parentId: nodeId }), 0);
  }
}

function cancelEdit() {
  const editing = state.editing;
  if (!editing) return;
  state.editing = null;
  hideMention();
  clearTimeout(editing.previewTimer);
  editing.editor.remove();
  editing.preview?.remove();
  editing.tools?.remove();
  editing.fileInput?.remove();
  renderCanvas();
  renderDetail();
}

async function commitEdit() {
  const editing = state.editing;
  if (!editing) return;
  state.editing = null;
  hideMention();
  clearTimeout(editing.previewTimer);
  const value = editing.editor.value;
  editing.editor.remove();
  editing.preview?.remove();
  editing.tools?.remove();
  editing.fileInput?.remove();
  if (value === editing.original) {
    renderCanvas();
    renderDetail();
    return;
  }
  await saveText(editing.nodeId, value);
}

function saveText(nodeId, text) {
  clearTimeout(state.saveTimer);
  return new Promise((resolve) => {
    state.saveTimer = setTimeout(async () => {
      await write(`/api/mindmaps/${state.graphId}/nodes/${nodeId}`, {
        method: "PATCH",
        body: { text },
      });
      resolve();
    }, SAVE_DELAY);
  });
}

/* ---------------------------------------------------------------- @ 候选 */

function updateMention() {
  const editing = state.editing;
  if (!editing) return;
  const editor = editing.editor;
  const caret = editor.selectionStart ?? editor.value.length;
  const mention = activeMention(editor.value, caret);
  editing.mention = mention ? { ...mention, caret, cursor: 0 } : null;
  if (!mention) {
    hideMention();
    return;
  }
  renderMention();
}

function mentionCandidates(query) {
  const needle = String(query || "").toLowerCase();
  const list = state.annotations.filter((item) => {
    if (!needle) return true;
    return String(item.quote || "").toLowerCase().includes(needle)
      || String(item.body || "").toLowerCase().includes(needle)
      || String(item.pdf_page_index + 1) === needle;
  });
  return list.slice(0, 40);
}

function renderMention() {
  const editing = state.editing;
  if (!editing?.mention) return;
  const items = mentionCandidates(editing.mention.query);
  el.mention.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "mm-mention-empty";
    empty.textContent = "没有匹配的批注";
    el.mention.append(empty);
  }
  const editorRect = editing.editor.getBoundingClientRect();
  const stageRect = el.stage.getBoundingClientRect();
  el.mention.hidden = false;
  el.mention.style.left = `${Math.max(4, editorRect.left - stageRect.left)}px`;
  el.mention.style.top = `${editorRect.bottom - stageRect.top + 4}px`;
  items.forEach((annotation, index) => {
    const item = document.createElement("div");
    item.className = "mm-mention-item" + (index === editing.mention.cursor ? " is-active" : "");
    const title = document.createElement("div");
    title.textContent = annotationText(annotation);
    const meta = document.createElement("small");
    meta.textContent = `第 ${Number(annotation.pdf_page_index) + 1} 页 · ${kindLabel(annotation.kind)}`;
    item.append(title, meta);
    item.addEventListener("mousedown", (event) => {
      event.preventDefault();
      pickMention(annotation);
    });
    el.mention.append(item);
  });
  editing.mention.items = items;
}

function moveMentionCursor(delta) {
  const editing = state.editing;
  if (!editing?.mention?.items?.length) return;
  const size = editing.mention.items.length;
  editing.mention.cursor = (editing.mention.cursor + delta + size) % size;
  renderMention();
}

function pickMention(annotation) {
  const editing = state.editing;
  if (!editing?.mention) return;
  const label = annotationText(annotation);
  const result = insertRef(editing.editor.value, editing.mention, {
    id: annotation.id,
    label,
    page: annotation.pdf_page_index,
  });
  editing.editor.value = result.text;
  editing.editor.setSelectionRange(result.caret, result.caret);
  editing.mention = null;
  hideMention();
  autoGrow(editing.editor);
  editing.editor.focus();
}

function hideMention() {
  el.mention.hidden = true;
  el.mention.replaceChildren();
}

/* ---------------------------------------------------------------- 事件 */

el.graphSelect.addEventListener("change", () => {
  const graphId = el.graphSelect.value;
  if (graphId && graphId !== state.graphId) openGraph(graphId);
});

// 自定义下拉的开关
el.pickerToggle.addEventListener("click", () => {
  if (el.pickerMenu.hidden) openPicker();
  else closePicker();
});
// 点别处 / Esc 收起
document.addEventListener("pointerdown", (event) => {
  if (el.pickerMenu.hidden) return;
  if (!el.picker.contains(event.target)) closePicker();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !el.pickerMenu.hidden) {
    closePicker();
    el.pickerToggle.focus();
  }
});

el.graphNew.addEventListener("click", () => openGraphDialog("create"));

el.graphManage.addEventListener("click", () => openGraphDialog("edit"));

el.graphSweep.addEventListener("click", () => { sweepAnnotations(); });

el.graphExport.addEventListener("click", () => { exportGraph(); });
el.boardImageExport.addEventListener("click", () => { void exportBoardImage(); });

el.boardLayoutBtn.addEventListener("click", () => {
  void switchLayout(state.layoutMode === "CANVAS" ? "TREE" : "CANVAS");
});

el.boardGroupBtn.addEventListener("click", () => { void createBoardGroup(); });
el.boardDeleteBtn.addEventListener("click", () => { void deleteBoardSelectionFromButton(); });

el.cardAnkiExport.addEventListener("click", () => {
  const cards = cardNodes();
  if (!cards.length) { say("这张图里还没有卡片。", true); return; }
  const withBack = cards.filter((node) => String(node.back || "").trim()).length;
  el.ankiSummary.textContent = `本图共 ${cards.length} 张卡片，其中 ${withBack} 张已写背面。`;
  try { el.ankiDeck.value = localStorage.getItem(ANKI_DECK_KEY) || ""; }
  catch { el.ankiDeck.value = ""; }
  if (typeof el.ankiDialog.showModal === "function") el.ankiDialog.showModal();
  else el.ankiDialog.setAttribute("open", "");
});

el.ankiCancel.addEventListener("click", () => el.ankiDialog.close());

el.ankiForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const deck = el.ankiDeck.value.trim();
  try { localStorage.setItem(ANKI_DECK_KEY, deck); } catch { /* 隐私模式忽略 */ }
  el.ankiDialog.close();
  void exportCardsToAnki(deck);
});

el.dialogDelete.addEventListener("click", () => { deleteCurrentGraph(); });

el.undo.addEventListener("click", () => { doUndo(); });

el.redo.addEventListener("click", () => { doRedo(); });

el.dialogScope.addEventListener("change", () => {
  const isChapter = el.dialogScope.value === "CHAPTER";
  el.dialogChapterField.hidden = !isChapter;
  // 编辑已有图时不要覆盖用户填的标题
  if (state.dialogMode !== "create") return;
  el.dialogTitle.value = isChapter ? "章节总结" : "全书总结";
});

el.dialogCancel.addEventListener("click", () => el.dialog.close());

el.dialogForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const scope = el.dialogScope.value;
  const chapter = el.dialogChapter.value.trim();
  const title = el.dialogTitle.value.trim() || (scope === "CHAPTER" ? "章节总结" : "全书总结");
  if (state.dialogMode === "edit") updateGraph({ title, scope, chapter });
  else createGraph({ title, scope, chapter });
  el.dialog.close();
});

el.nodeSearch.addEventListener("input", () => updateSearch(el.nodeSearch.value));

el.nodeSearch.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    stepSearch(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    resetSearch();
    renderCanvas();
    renderDetail();
  }
});

el.searchNext.addEventListener("click", () => stepSearch(1));

el.searchPrev.addEventListener("click", () => stepSearch(-1));

el.annoSearch.addEventListener("input", () => {
  state.annoQuery = el.annoSearch.value;
  renderAnnotations();
});

el.canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  if (state.layoutMode === "CANVAS") { boardPointerDown(event); return; }
  // 引用 chip 与卡片按钮自己处理点击：这里如果重建画布，原先的按钮会被移除，
  // 浏览器就不会再派发 click 给它（"点了没反应"就是这么来的）。
  if (event.target.closest?.(".mm-ref, .mm-card-flip, .mm-card-jump")) return;
  const target = event.target.closest?.("[data-node-id]");
  if (!target) {
    state.selectedId = null;
    commitEdit();
    renderCanvas();
    renderDetail();
    startPan(event);
    return;
  }
  const nodeId = target.dataset.nodeId;
  state.selectedId = nodeId;
  renderCanvas();
  renderDetail();
  startDragNode(event, nodeId);
});

el.canvas.addEventListener("dblclick", (event) => {
  if (state.layoutMode === "CANVAS") { void boardDblClick(event); return; }
  const target = event.target.closest?.("[data-node-id]");
  if (target) {
    event.preventDefault();
    startEdit(target.dataset.nodeId);
    return;
  }
  if (state.graphId) createNode({ parentId: null });
});

el.canvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  if (event.ctrlKey || event.metaKey) {
    const factor = event.deltaY > 0 ? 0.92 : 1.08;
    state.view.scale = Math.max(0.3, Math.min(2.4, state.view.scale * factor));
  } else {
    state.view.x -= event.shiftKey ? event.deltaY : event.deltaX;
    state.view.y -= event.shiftKey ? 0 : event.deltaY;
  }
  applyView();
  if (state.editing) {
    cancelEdit();
  }
}, { passive: false });

function startPan(event) {
  const start = { x: event.clientX, y: event.clientY, vx: state.view.x, vy: state.view.y };
  el.canvas.classList.add("is-panning");
  const move = (moveEvent) => {
    state.view.x = start.vx + (moveEvent.clientX - start.x);
    state.view.y = start.vy + (moveEvent.clientY - start.y);
    applyView();
  };
  const up = () => {
    el.canvas.classList.remove("is-panning");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startDragNode(event, nodeId) {
  const start = { x: event.clientX, y: event.clientY };
  let dragged = false;
  let hint = null;
  const clearHint = () => {
    if (!hint) return;
    hint.body.classList.remove("is-drop-before", "is-drop-after", "is-drop-child");
    hint = null;
  };
  const probe = (clientX, clientY) => {
    const group = document.elementFromPoint(clientX, clientY)?.closest?.("g.mm-node");
    const body = group?.querySelector(".mm-node-body");
    const targetId = body?.dataset.nodeId;
    if (!body || !targetId || targetId === nodeId) return null;
    const rect = body.getBoundingClientRect();
    const ratio = (clientY - rect.top) / Math.max(1, rect.height);
    const kind = ratio < 0.3 ? "before" : ratio > 0.7 ? "after" : "child";
    return { body, targetId, kind };
  };
  const move = (moveEvent) => {
    if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) > 8) dragged = true;
    if (!dragged) return;
    clearHint();
    hint = probe(moveEvent.clientX, moveEvent.clientY);
    if (hint) hint.body.classList.add(`is-drop-${hint.kind}`);
  };
  const up = (upEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    const target = dragged ? probe(upEvent.clientX, upEvent.clientY) : null;
    clearHint();
    if (target) void moveNode(nodeId, target);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

window.addEventListener("keydown", (event) => {
  if (state.editing) return;
  const target = event.target;
  if (target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
  const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
  if (mod) {
    const key = String(event.key || "").toLowerCase();
    if (key === "z") {
      event.preventDefault();
      if (event.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (key === "y") {
      event.preventDefault();
      doRedo();
      return;
    }
  }
  if (state.layoutMode === "CANVAS"
      && (event.key === "Delete" || event.key === "Backspace")
      && boardDeleteSelection()) {
    event.preventDefault();
    return;
  }
  if (!state.selectedId) return;
  const node = state.nodes.get(state.selectedId);
  if (!node) return;
  if (event.key === "Tab") {
    event.preventDefault();
    createNode({ parentId: node.id });
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    createNode({ siblingOf: node.id });
    return;
  }
  if (event.key === "F2") {
    event.preventDefault();
    startEdit(node.id);
    return;
  }
  if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    deleteNode(node);
  }
});

window.addEventListener("resize", () => {
  if (state.editing) cancelEdit();
});

/* ---------------------------------------------------------------- 白板画布 */

function isBoard() {
  return state.layoutMode === "CANVAS";
}

function pointFromClient(clientX, clientY) {
  const rect = el.canvas.getBoundingClientRect();
  return {
    x: (clientX - rect.left - state.view.x) / state.view.scale,
    y: (clientY - rect.top - state.view.y) / state.view.scale,
  };
}

function boardViewCenter() {
  const rect = el.canvas.getBoundingClientRect();
  return pointFromClient(rect.left + rect.width / 2, rect.top + rect.height / 2);
}

function syncDots() {
  if (!isBoard()) return;
  const gap = 20 * state.view.scale;
  el.stage.style.backgroundSize = `${gap}px ${gap}px`;
  el.stage.style.backgroundPosition = `${state.view.x}px ${state.view.y}px`;
}

/*
  删除按钮只有在"白板模式 + 选中了东西"时才出现。
  一直挂着会让工具条显得拥挤，也容易误以为能点。
*/
function syncBoardDeleteButton() {
  const btn = el.boardDeleteBtn;
  if (!btn) return;
  const hasSelection = Boolean(state.selectedEdgeId || state.selectedGroupId || state.boardSelection.size);
  btn.hidden = !isBoard() || !hasSelection;
}

function syncBoardUI() {
  const board = isBoard();
  el.stage.classList.toggle("has-dots", board);
  el.boardLayoutBtn.textContent = board ? "切到树状" : "切到白板";
  el.boardGroupBtn.hidden = !board;
  el.boardHint.hidden = !board;
  syncBoardDeleteButton();
  if (board) syncDots();
  else {
    el.stage.style.backgroundSize = "";
    el.stage.style.backgroundPosition = "";
  }
}

// 新建卡片错开摆放，别全叠在视口中心
function boardPlacement() {
  const center = boardViewCenter();
  const offset = (state.nodes.size % 5) * 24;
  return {
    x: Math.round(center.x - 120 + offset),
    y: Math.round(center.y - 30 + offset),
    w: 240,
    h: 72,
  };
}

function boardGroupAt(x, y) {
  let found = null;
  for (const group of state.groups) {
    if (x >= group.x && x <= group.x + group.w
        && y >= group.y && y <= group.y + group.h) found = group.id;
  }
  return found;
}

function buildBoardNodeBody(node, missing) {
  const body = document.createElement("div");
  const isCard = node.kind === "CARD";
  body.className = "mm-node-body" + (isCard ? " is-card" : "");
  body.dataset.nodeId = node.id;
  if (node.color) body.style.borderColor = node.color;
  const inlineOptions = {
    onRef: (annotationId) => revealAnnotation(annotationId, missing),
    empty: "（空节点，双击输入）",
  };
  if (isCard) {
    const flipped = state.cardBackShown.has(node.id);
    const flip = document.createElement("button");
    flip.type = "button";
    flip.className = "mm-card-flip";
    flip.textContent = flipped ? "正面" : "背面";
    flip.title = "切换卡片正反面";
    flip.addEventListener("click", (event) => {
      event.stopPropagation();
      if (flipped) state.cardBackShown.delete(node.id);
      else state.cardBackShown.add(node.id);
      renderAll();
    });
    body.append(flip);
    body.append(flipped
      ? renderInline(node.back || "（背面还没写内容）", inlineOptions)
      : renderInline(cardFaceText(node), inlineOptions));
    if (!flipped) {
      const source = cardSource(node);
      if (source.label) {
        const row = document.createElement("div");
        row.className = "mm-card-source";
        const label = document.createElement("span");
        label.textContent = source.label;
        row.append(label);
        if (source.action) {
          const jump = document.createElement("button");
          jump.type = "button";
          jump.className = "mm-card-jump";
          jump.textContent = "↗ 回原文";
          jump.addEventListener("click", (event) => {
            event.stopPropagation();
            source.action();
          });
          row.append(jump);
        }
        body.append(row);
      }
      if (node.tags) {
        const tags = document.createElement("div");
        tags.className = "mm-card-tags";
        for (const tag of node.tags.split(",").filter(Boolean)) {
          const chip = document.createElement("span");
          chip.className = `mm-card-tag tone-${tagTone(tag)}`;
          chip.textContent = tag.trim();
          tags.append(chip);
        }
        body.append(tags);
      }
    }
  } else {
    body.append(renderInline(node.text, inlineOptions));
  }
  return body;
}

function drawBoardEdges(override) {
  el.edges.replaceChildren();
  const boxOf = (id) => {
    const node = state.nodes.get(id);
    if (!node) return null;
    const box = boardBox(node);
    const moved = override?.get(id);
    return moved ? { x: moved.x, y: moved.y, w: box.w, h: box.h } : box;
  };
  const labels = [];
  for (const edge of state.edges) {
    const from = boxOf(edge.from_id);
    const to = boxOf(edge.to_id);
    if (!from || !to) continue;
    const a = sidePoint(from, edge.from_side);
    const b = sidePoint(to, edge.to_side);
    const d = curvePath(a, b, edge.from_side, edge.to_side);
    const hit = document.createElementNS(SVG_NS, "path");
    hit.setAttribute("d", d);
    hit.setAttribute("class", "mm-edge-hit");
    hit.dataset.edgeId = edge.id;
    el.edges.append(hit);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", "mm-board-edge"
      + (edge.id === state.selectedEdgeId ? " is-selected" : ""));
    path.setAttribute("marker-end", "url(#mm-arrow)");
    path.dataset.edgeId = edge.id;
    el.edges.append(path);
    if (edge.label) {
      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("class", "mm-edge-label");
      label.setAttribute("x", String((a.x + b.x) / 2));
      label.setAttribute("y", String((a.y + b.y) / 2 - 6));
      label.setAttribute("text-anchor", "middle");
      label.textContent = edge.label.slice(0, 28);
      // 标签也要带 edge id：否则双击标签文字会落到空白分支，变成「新建一张卡」
      label.dataset.edgeId = edge.id;
      labels.push(label);
    }
  }
  // 标签统一最后追加：否则后画的连线的 14px 加宽命中区会盖在前面连线的标签上，
  // 双击标签会被那条线截走，变成「点不到说明文字」。
  for (const label of labels) el.edges.append(label);
}

const SNAP_KEY = "cardmap-snap-align";
const SNAP_SCREEN_PX = 6;

function snapEnabled() {
  try { return localStorage.getItem(SNAP_KEY) !== "0"; } catch { return true; }
}

function syncSnapButton() {
  const on = snapEnabled();
  const buttons = [el.boardSnapToggle,
    ...document.querySelectorAll('.mm-more-proxy[data-proxy-for="board-snap-toggle"]')];
  for (const button of buttons) {
    if (!button) continue;
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("is-active", on);
  }
}

if (el.boardSnapToggle) {
  el.boardSnapToggle.addEventListener("click", () => {
    try { localStorage.setItem(SNAP_KEY, snapEnabled() ? "0" : "1"); } catch { /* 隐私模式忽略 */ }
    syncSnapButton();
  });
}

function drawBoardGuides(guides) {
  if (!el.boardGuides) return;
  el.boardGuides.replaceChildren();
  for (const guide of guides || []) {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("class", "mm-guide");
    if (guide.axis === "x") {
      line.setAttribute("x1", String(guide.at));
      line.setAttribute("x2", String(guide.at));
      line.setAttribute("y1", String(guide.from));
      line.setAttribute("y2", String(guide.to));
    } else {
      line.setAttribute("x1", String(guide.from));
      line.setAttribute("x2", String(guide.to));
      line.setAttribute("y1", String(guide.at));
      line.setAttribute("y2", String(guide.at));
    }
    el.boardGuides.append(line);
  }
}

function renderBoard() {
  el.boardGroups.replaceChildren();
  el.boardOverlay.replaceChildren();
  el.edges.replaceChildren();
  el.nodes.replaceChildren();
  const nodes = [...state.nodes.values()];
  const positions = new Map(nodes.map((node) => [node.id, boardBox(node)]));
  // startEdit / centerOn / 搜索都读 state.layout.positions，白板下也给它一份
  state.layout = { positions, edges: [], width: 0, height: 0, roots: [] };
  el.emptyHint.hidden = nodes.length > 0 || !state.graphId;
  if (!nodes.length && state.graphId) el.emptyHint.textContent = "双击空白处建第一张卡片。";
  syncDots();
  applyView();

  const missing = new Set(
    state.refs.filter((ref) => ref.anchor_state === "MISSING")
      .map((ref) => ref.annotation_id),
  );
  for (const group of state.groups) {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "mm-board-group"
      + (group.id === state.selectedGroupId ? " is-selected" : ""));
    g.dataset.groupId = group.id;
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("x", String(group.x));
    rect.setAttribute("y", String(group.y));
    rect.setAttribute("width", String(group.w));
    rect.setAttribute("height", String(group.h));
    rect.setAttribute("rx", "12");
    rect.dataset.groupId = group.id;
    g.append(rect);
    const foreign = document.createElementNS(SVG_NS, "foreignObject");
    foreign.setAttribute("x", String(group.x));
    foreign.setAttribute("y", String(group.y + 2));
    foreign.setAttribute("width", String(Math.max(80, group.w - 20)));
    foreign.setAttribute("height", "24");
    const label = document.createElement("div");
    label.className = "mm-group-label";
    label.dataset.groupId = group.id;
    label.textContent = group.title;
    foreign.append(label);
    g.append(foreign);
    const handle = document.createElementNS(SVG_NS, "rect");
    handle.setAttribute("class", "mm-resize mm-group-resize");
    handle.setAttribute("x", String(group.x + group.w - 10));
    handle.setAttribute("y", String(group.y + group.h - 10));
    handle.setAttribute("width", "10");
    handle.setAttribute("height", "10");
    handle.dataset.groupId = group.id;
    g.append(handle);
    el.boardGroups.append(g);
  }

  drawBoardEdges(null);

  const hitSet = new Set(state.search.hits);
  const currentHit = state.search.hits[state.search.cursor] || null;
  for (const node of nodes) {
    const box = positions.get(node.id);
    const group = document.createElementNS(SVG_NS, "g");
    group.setAttribute("class", "mm-node"
      + (node.id === state.selectedId || state.boardSelection.has(node.id)
        ? " is-selected" : "")
      + (hitSet.has(node.id) ? " is-hit" : "")
      + (node.id === currentHit ? " is-hit-current" : ""));
    group.setAttribute("transform", `translate(${box.x},${box.y})`);
    group.dataset.nodeId = node.id;
    const foreign = document.createElementNS(SVG_NS, "foreignObject");
    foreign.setAttribute("width", String(box.w));
    foreign.setAttribute("height", String(box.h));
    foreign.append(buildBoardNodeBody(node, missing));
    group.append(foreign);
    for (const side of BOARD_SIDES) {
      const point = sidePoint({ x: 0, y: 0, w: box.w, h: box.h }, side);
      const port = document.createElementNS(SVG_NS, "circle");
      port.setAttribute("class", "mm-port");
      port.setAttribute("cx", String(point.x));
      port.setAttribute("cy", String(point.y));
      port.setAttribute("r", String(BOARD_PORT_R));
      port.dataset.nodeId = node.id;
      port.dataset.side = side;
      group.append(port);
    }
    const handle = document.createElementNS(SVG_NS, "rect");
    handle.setAttribute("class", "mm-resize");
    handle.setAttribute("x", String(box.w - 10));
    handle.setAttribute("y", String(box.h - 10));
    handle.setAttribute("width", "10");
    handle.setAttribute("height", "10");
    handle.dataset.nodeId = node.id;
    group.append(handle);
    el.nodes.append(group);
  }
}

async function saveBoardChanges(body) {
  if (!state.graphId) return null;
  // 不在这里做本地乐观改写：write() 一进来就同步压一帧「改动前」快照，
  // 若在它之前改了 state.nodes，撤销就会撤回到「已经拖动完」的位置。
  // 拖动中的即时反馈已经直接改了 DOM transform，服务端返回后由 applyGraph 统一落位。
  const payload = await write(`/api/mindmaps/${state.graphId}/board`, {
    method: "POST", body,
  });
  if (!payload) renderAll(); // 失败时把画面拉回服务端/本地旧坐标
  return payload;
}

function syncBoardSelection() {
  // pointerdown 里绝不能 renderBoard()：重建 DOM 会让浏览器把后续 click / dblclick
  // 派给「已经不存在的元素」，表现为卡片双击编不了、连线标签点不开（历史同款坑）。
  el.nodes.querySelectorAll("g.mm-node").forEach((group) => {
    const id = group.dataset.nodeId;
    group.classList.toggle("is-selected",
      id === state.selectedId || state.boardSelection.has(id));
  });
  el.edges.querySelectorAll(".mm-board-edge").forEach((path) => {
    path.classList.toggle("is-selected", path.dataset.edgeId === state.selectedEdgeId);
  });
  el.boardGroups.querySelectorAll("g.mm-board-group").forEach((group) => {
    group.classList.toggle("is-selected", group.dataset.groupId === state.selectedGroupId);
  });
  // 这里是所有"选中/取消选中"的收口点（点选、框选、清空都过这里），
  // 删除按钮的显隐挂在这儿才不会漏。
  syncBoardDeleteButton();
}

function boardPointerDown(event) {
  const target = event.target;
  if (target.closest?.(".mm-edge-input")) return;
  const edgeHit = target.closest?.("[data-edge-id]");
  if (edgeHit) {
    state.selectedEdgeId = edgeHit.dataset.edgeId;
    state.selectedId = null;
    state.selectedGroupId = null;
    state.boardSelection.clear();
    syncBoardSelection();
    renderDetail();
    return;
  }
  const port = target.closest?.(".mm-port");
  if (port) { startLink(event, port.dataset.nodeId, port.dataset.side); return; }
  const groupResize = target.closest?.(".mm-group-resize");
  if (groupResize) { startGroupResize(event, groupResize.dataset.groupId); return; }
  const groupEl = target.closest?.("[data-group-id]");
  if (groupEl) {
    state.selectedGroupId = groupEl.dataset.groupId;
    state.selectedId = null;
    state.selectedEdgeId = null;
    state.boardSelection.clear();
    syncBoardSelection();
    renderDetail();
    startGroupMove(event, groupEl.dataset.groupId);
    return;
  }
  const resize = target.closest?.(".mm-resize");
  if (resize) { startBoardResize(event, resize.dataset.nodeId); return; }
  const nodeEl = target.closest?.("[data-node-id]");
  if (nodeEl) {
    // 引用 chip / 翻面 / 回原文按钮自己处理点击：重建画布会吞掉 click
    if (target.closest?.(".mm-ref, .mm-card-flip, .mm-card-jump")) return;
    const id = nodeEl.dataset.nodeId;
    if (!state.boardSelection.has(id)) {
      state.boardSelection = new Set([id]);
      state.selectedId = id;
    }
    state.selectedEdgeId = null;
    state.selectedGroupId = null;
    syncBoardSelection();
    renderDetail();
    startBoardDrag(event);
    return;
  }
  state.selectedId = null;
  state.selectedEdgeId = null;
  state.selectedGroupId = null;
  state.boardSelection.clear();
  syncBoardSelection();
  renderDetail();
  if (event.shiftKey || event.altKey) { startPan(event); return; }
  startMarquee(event);
}

function startBoardDrag(event) {
  const ids = [...state.boardSelection];
  if (!ids.length) return;
  const start = { x: event.clientX, y: event.clientY };
  const origins = new Map(ids.map((id) => [id, boardBox(state.nodes.get(id))]));
  const selected = new Set(ids);
  const targets = [...state.nodes.entries()]
    .filter(([id]) => !selected.has(id))
    .map(([, node]) => boardBox(node));
  let dx = 0;
  let dy = 0;
  let finalDx = 0;
  let finalDy = 0;
  let moved = false;
  const move = (ev) => {
    dx = (ev.clientX - start.x) / state.view.scale;
    dy = (ev.clientY - start.y) / state.view.scale;
    if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 3) return;
    moved = true;
    // Alt 临时关掉吸附；阈值按缩放换算，保证屏幕手感恒定 6px。
    const snapped = (snapEnabled() && !ev.altKey)
      ? snapBoardMove(origins, targets, dx, dy, SNAP_SCREEN_PX / state.view.scale)
      : { dx, dy, guides: [] };
    finalDx = snapped.dx;
    finalDy = snapped.dy;
    const override = new Map();
    for (const id of ids) {
      const box = origins.get(id);
      override.set(id, { x: box.x + finalDx, y: box.y + finalDy });
      const g = el.nodes.querySelector(`[data-node-id="${id}"]`);
      if (g) g.setAttribute("transform", `translate(${box.x + finalDx},${box.y + finalDy})`);
    }
    drawBoardEdges(override);
    drawBoardGuides(snapped.guides);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    drawBoardGuides([]);
    if (!moved) return;
    // 吸附后的坐标才落库：看到的参考线位置必须等于保存后的位置。
    const changes = boardMoveChanges(ids, origins, finalDx, finalDy, boardGroupAt)
      .map((change) => ({
        ...change,
        // 已在组内的卡片单拖时保持归属，避免「整体移动不改布局」被悄悄破坏。
        group_id: state.nodes.get(change.id)?.group_id ?? change.group_id,
      }));
    void saveBoardChanges({ nodes: changes });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startBoardResize(event, nodeId) {
  const node = state.nodes.get(nodeId);
  if (!node) return;
  const start = { x: event.clientX, y: event.clientY };
  const box = boardBox(node);
  let w = box.w;
  let h = box.h;
  let moved = false;
  const move = (ev) => {
    w = Math.max(160, Math.min(560, box.w + (ev.clientX - start.x) / state.view.scale));
    h = Math.max(40, Math.min(600, box.h + (ev.clientY - start.y) / state.view.scale));
    if (Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) < 3) return;
    moved = true;
    const g = el.nodes.querySelector(`[data-node-id="${nodeId}"]`);
    const foreign = g?.querySelector("foreignObject");
    if (foreign) {
      foreign.setAttribute("width", String(w));
      foreign.setAttribute("height", String(h));
    }
    const handle = g?.querySelector(".mm-resize");
    if (handle) {
      handle.setAttribute("x", String(w - 10));
      handle.setAttribute("y", String(h - 10));
    }
    const points = {
      top: [w / 2, 0], right: [w, h / 2],
      bottom: [w / 2, h], left: [0, h / 2],
    };
    g?.querySelectorAll(".mm-port").forEach((port) => {
      const point = points[port.dataset.side];
      if (!point) return;
      port.setAttribute("cx", String(point[0]));
      port.setAttribute("cy", String(point[1]));
    });
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) return;
    void saveBoardChanges({ nodes: [{ id: nodeId, w, h }] });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startGroupMove(event, groupId) {
  const group = state.groups.find((item) => item.id === groupId);
  if (!group) return;
  const members = [...state.nodes.values()].filter((node) => node.group_id === groupId);
  const start = { x: event.clientX, y: event.clientY };
  const origin = { x: group.x, y: group.y };
  const memberOrigins = members.map((node) => ({ id: node.id, box: boardBox(node) }));
  let dx = 0;
  let dy = 0;
  let moved = false;
  const move = (ev) => {
    dx = (ev.clientX - start.x) / state.view.scale;
    dy = (ev.clientY - start.y) / state.view.scale;
    if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 3) return;
    moved = true;
    const g = el.boardGroups.querySelector(`[data-group-id="${groupId}"]`);
    if (g) g.setAttribute("transform", `translate(${dx},${dy})`);
    const override = new Map();
    for (const member of memberOrigins) {
      override.set(member.id, { x: member.box.x + dx, y: member.box.y + dy });
      const ng = el.nodes.querySelector(`[data-node-id="${member.id}"]`);
      if (ng) {
        ng.setAttribute("transform",
          `translate(${member.box.x + dx},${member.box.y + dy})`);
      }
    }
    drawBoardEdges(override);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) return;
    const changes = memberOrigins.map((member) => ({
      id: member.id, x: member.box.x + dx, y: member.box.y + dy,
    }));
    void saveBoardChanges({
      nodes: changes,
      groups: [{ id: groupId, x: origin.x + dx, y: origin.y + dy }],
    });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startGroupResize(event, groupId) {
  const group = state.groups.find((item) => item.id === groupId);
  if (!group) return;
  const start = { x: event.clientX, y: event.clientY };
  let w = group.w;
  let h = group.h;
  let moved = false;
  const move = (ev) => {
    w = Math.max(160, Math.min(4000, group.w + (ev.clientX - start.x) / state.view.scale));
    h = Math.max(100, Math.min(4000, group.h + (ev.clientY - start.y) / state.view.scale));
    if (Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) < 3) return;
    moved = true;
    const rect = el.boardGroups.querySelector(`[data-group-id="${groupId}"] rect`);
    if (rect) {
      rect.setAttribute("width", String(w));
      rect.setAttribute("height", String(h));
    }
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) return;
    void saveBoardChanges({ groups: [{ id: groupId, w, h }] });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startMarquee(event) {
  const start = pointFromClient(event.clientX, event.clientY);
  const marquee = document.createElementNS(SVG_NS, "rect");
  marquee.setAttribute("class", "mm-marquee");
  el.boardOverlay.append(marquee);
  let last = { ...start };
  const move = (ev) => {
    last = pointFromClient(ev.clientX, ev.clientY);
    marquee.setAttribute("x", String(Math.min(start.x, last.x)));
    marquee.setAttribute("y", String(Math.min(start.y, last.y)));
    marquee.setAttribute("width", String(Math.abs(last.x - start.x)));
    marquee.setAttribute("height", String(Math.abs(last.y - start.y)));
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    marquee.remove();
    if (Math.abs(last.x - start.x) + Math.abs(last.y - start.y) < 6) return;
    const left = Math.min(start.x, last.x);
    const right = Math.max(start.x, last.x);
    const top = Math.min(start.y, last.y);
    const bottom = Math.max(start.y, last.y);
    state.boardSelection = new Set(
      [...state.nodes.values()]
        .filter((node) => {
          const box = boardBox(node);
          return box.x < right && box.x + box.w > left
            && box.y < bottom && box.y + box.h > top;
        })
        .map((node) => node.id),
    );
    state.selectedId = state.boardSelection.size === 1
      ? [...state.boardSelection][0] : null;
    renderBoard();
    renderDetail();
    if (state.boardSelection.size > 1) say(`已选中 ${state.boardSelection.size} 张卡片`);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function startLink(event, fromId, fromSide) {
  const node = state.nodes.get(fromId);
  if (!node) return;
  const anchor = sidePoint(boardBox(node), fromSide);
  const draft = document.createElementNS(SVG_NS, "path");
  draft.setAttribute("class", "mm-link-draft");
  el.boardOverlay.append(draft);
  const move = (ev) => {
    const point = pointFromClient(ev.clientX, ev.clientY);
    draft.setAttribute("d", curvePath(anchor, point, fromSide, "left"));
  };
  const up = (ev) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    draft.remove();
    const point = pointFromClient(ev.clientX, ev.clientY);
    const hit = document.elementFromPoint(ev.clientX, ev.clientY)
      ?.closest?.("[data-node-id]");
    const toId = hit?.dataset.nodeId;
    if (toId && toId !== fromId) {
      const toSide = nearestSide(boardBox(state.nodes.get(toId)), point.x, point.y);
      void write(`/api/mindmaps/${state.graphId}/edges`, {
        method: "POST",
        body: {
          from_id: fromId, to_id: toId,
          from_side: fromSide, to_side: toSide,
        },
      });
      return;
    }
    void createLinkedNode(fromId, fromSide, point);
  };
  move(event);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// 拖到空白处：直接新建一张卡片并连上，省掉「先建卡再连线」两步
async function createLinkedNode(fromId, fromSide, point) {
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes`, {
    method: "POST",
    body: {
      text: "", parent_id: null,
      x: Math.round(point.x - 120), y: Math.round(point.y - 22),
      w: 240, h: 60,
    },
  });
  const id = payload?.node_id;
  if (!id) return;
  await write(`/api/mindmaps/${state.graphId}/edges`, {
    method: "POST",
    body: { from_id: fromId, to_id: id, from_side: fromSide, to_side: "left" },
  });
  state.selectedId = id;
  renderAll();
  startEdit(id);
}

function editEdgeLabel(edgeId, event) {
  const edge = state.edges.find((item) => item.id === edgeId);
  if (!edge) return;
  const point = pointFromClient(event.clientX, event.clientY);
  const foreign = document.createElementNS(SVG_NS, "foreignObject");
  foreign.setAttribute("x", String(point.x - 110));
  foreign.setAttribute("y", String(point.y - 16));
  foreign.setAttribute("width", "220");
  foreign.setAttribute("height", "32");
  const input = document.createElement("input");
  input.type = "text";
  input.className = "mm-edge-input";
  input.value = edge.label || "";
  input.placeholder = "连线说明，回车保存";
  foreign.append(input);
  el.boardOverlay.append(foreign);
  input.focus();
  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const label = input.value.trim();
    foreign.remove();
    if (label !== (edge.label || "")) {
      await write(`/api/mindmaps/${state.graphId}/edges/${edgeId}`, {
        method: "PATCH", body: { label },
      });
    }
  };
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); void commit(); }
    if (ev.key === "Escape") { done = true; foreign.remove(); }
  });
  input.addEventListener("blur", () => { void commit(); });
}

function renameBoardGroup(groupId) {
  const group = state.groups.find((item) => item.id === groupId);
  if (!group) return;
  const title = window.prompt("分组名称", group.title || "");
  if (title === null) return;
  void write(`/api/mindmaps/${state.graphId}/groups/${groupId}`, {
    method: "PATCH", body: { title: title.trim() || "分组" },
  });
}

async function boardDblClick(event) {
  const target = event.target;
  if (target.closest?.(".mm-edge-input")) return;
  const edgeHit = target.closest?.("[data-edge-id]");
  if (edgeHit) { editEdgeLabel(edgeHit.dataset.edgeId, event); return; }
  const groupEl = target.closest?.("[data-group-id]");
  if (groupEl) { renameBoardGroup(groupEl.dataset.groupId); return; }
  const nodeEl = target.closest?.("[data-node-id]");
  if (nodeEl) {
    event.preventDefault();
    startEdit(nodeEl.dataset.nodeId);
    return;
  }
  if (!state.graphId) return;
  const point = pointFromClient(event.clientX, event.clientY);
  const payload = await write(`/api/mindmaps/${state.graphId}/nodes`, {
    method: "POST",
    body: {
      text: "", parent_id: null,
      x: Math.round(point.x - 120), y: Math.round(point.y - 22),
      w: 240, h: 60,
    },
  });
  const id = payload?.node_id;
  if (!id) return;
  state.selectedId = id;
  renderAll();
  startEdit(id);
}

async function createBoardGroup() {
  if (!state.graphId) return;
  const selected = [...state.boardSelection]
    .map((id) => state.nodes.get(id))
    .filter(Boolean);
  if (selected.length >= 2) {
    // 选中多张卡：按并集包围盒一次建成组，并把它们一起写进新分组。
    const rect = groupBoxFromBoxes(selected.map((node) => boardBox(node)), 24);
    if (!rect) return;
    const groupId = crypto.randomUUID().toLowerCase();
    const payload = await write(`/api/mindmaps/${state.graphId}/board`, {
      method: "POST",
      body: {
        nodes: selected.map((node) => ({ id: node.id, group_id: groupId })),
        groups: [{ id: groupId, title: "分组", ...rect }],
      },
    });
    if (!payload) return;
    say(`已把 ${selected.length} 张卡片组成分组，拖动分组框可整体移动`);
    return;
  }
  const center = boardViewCenter();
  await write(`/api/mindmaps/${state.graphId}/groups`, {
    method: "POST",
    body: {
      title: "新建分组",
      x: Math.round(center.x - 170), y: Math.round(center.y - 110),
      w: 340, h: 220,
    },
  });
  say("已新建分组，选中多张卡片后点「＋ 分组」可直接成组");
}

async function switchLayout(mode) {
  if (!state.graphId || mode === state.layoutMode) return;
  if (mode === "CANVAS") {
    const nodes = [...state.nodes.values()];
    const needBake = nodes.some((node) => !Number.isFinite(node.x) || !Number.isFinite(node.y));
    if (needBake && nodes.length) {
      // 树 → 白板：把自动布局坐标烘进 x/y，并把父子关系转成初始连线
      const layout = layoutTree(
        nodes, (node) => estimateNodeSize(node.text, METRICS), METRICS,
      );
      const boardNodes = nodes.map((node) => {
        const box = layout.positions.get(node.id);
        return {
          id: node.id,
          x: box?.x ?? 0, y: box?.y ?? 0,
          w: box?.w ?? 240, h: box?.h ?? 40,
        };
      });
      const boardEdges = layout.edges.map((edge) => ({
        from_id: edge.parentId, to_id: edge.childId,
        from_side: "right", to_side: "left",
      }));
      const baked = await write(`/api/mindmaps/${state.graphId}/board`, {
        method: "POST", body: { nodes: boardNodes, edges: boardEdges },
      });
      if (!baked) return;
    }
  }
  const payload = await write(`/api/mindmaps/${state.graphId}`, {
    method: "PATCH", body: { layout_mode: mode },
  });
  if (!payload) return;
  state.view = { x: 60, y: 60, scale: 1 };
  state.boardSelection.clear();
  state.selectedEdgeId = null;
  state.selectedGroupId = null;
  renderAll();
  say(mode === "CANVAS"
    ? "已切到白板：拖卡片四边中点可连线" : "已切到树状布局");
}

function boardDeleteSelection() {
  if (state.selectedEdgeId) {
    const id = state.selectedEdgeId;
    state.selectedEdgeId = null;
    void write(`/api/mindmaps/${state.graphId}/edges/${id}?expected_rev=${state.rev}`,
      { method: "DELETE" });
    return true;
  }
  if (state.selectedGroupId) {
    const id = state.selectedGroupId;
    state.selectedGroupId = null;
    void write(`/api/mindmaps/${state.graphId}/groups/${id}?expected_rev=${state.rev}`,
      { method: "DELETE" });
    return true;
  }
  const ids = [...state.boardSelection];
  if (ids.length > 1) {
    if (!window.confirm(`删除选中的 ${ids.length} 张卡片？`)) return true;
    void deleteBoardNodes(ids);
    return true;
  }
  return false;
}

/*
  白板删除：按钮入口（2026-12-11 用户要求）。

  背景：白板原来只能用键盘 Delete/Backspace 删除，
  界面上没有任何入口 —— 用户不知道能删，也不知道怎么删。

  这里把三种删除目标（连线 / 分组 / 卡片）统一到一个入口，
  每一条都先确认再删（用户要求配二次确认）：
    · 连线：一句话确认
    · 分组：说明"只删框，卡片保留"
    · 单卡：带子分支时提示会连带删除
    · 多卡：显示张数，并提示子分支一起删

  confirm() 用系统框而不是气泡：白板是满屏画布，
  卡片位置可能贴着边缘，气泡容易出屏；这里也不需要跟随鼠标。
*/
async function deleteBoardSelectionFromButton() {
  if (!state.graphId) return;

  if (state.selectedEdgeId) {
    if (!window.confirm("删除这条连线？")) return;
    const id = state.selectedEdgeId;
    state.selectedEdgeId = null;
    await write(`/api/mindmaps/${state.graphId}/edges/${id}?expected_rev=${state.rev}`,
      { method: "DELETE" });
    renderAll();
    say("已删除连线");
    return;
  }

  if (state.selectedGroupId) {
    if (!window.confirm("删除这个分组框？框内的卡片会保留，只是不再成组。")) return;
    const id = state.selectedGroupId;
    state.selectedGroupId = null;
    await write(`/api/mindmaps/${state.graphId}/groups/${id}?expected_rev=${state.rev}`,
      { method: "DELETE" });
    renderAll();
    say("已删除分组");
    return;
  }

  const ids = [...state.boardSelection];
  if (!ids.length) return;

  // 统计会连带删掉的子分支，让确认信息说清楚后果
  const all = [...state.nodes.values()];
  const countDescendants = (id) => {
    let total = 0;
    const walk = (parentId) => {
      for (const item of all) {
        if (item.parent_id === parentId) { total += 1; walk(item.id); }
      }
    };
    walk(id);
    return total;
  };
  const extra = ids.reduce((sum, id) => sum + countDescendants(id), 0);

  const question = ids.length === 1
    ? (extra > 0
        ? `删除这张卡片？连同 ${extra} 个子分支一起删掉。`
        : "删除这张卡片？")
    : `删除选中的 ${ids.length} 张卡片${extra > 0 ? `，连同 ${extra} 个子分支` : ""}？`;
  if (!window.confirm(question)) return;

  await deleteBoardNodes(ids);
}

async function deleteBoardNodes(ids) {
  for (const id of ids) {
    await write(`/api/mindmaps/${state.graphId}/nodes/${id}?expected_rev=${state.rev}`,
      { method: "DELETE" });
  }
  state.boardSelection.clear();
  state.selectedId = null;
  renderAll();
  say(`已删除 ${ids.length} 张卡片`);
}

/*
  窄面板自适应（2026-12-11 修）。

  CSS 里早写好了 body.compact 的整套规则（隐藏左栏、详情改覆盖抽屉、工具条折行），
  但 JS 从来没给 body 加过这个类 —— 于是这些规则一直是死代码。

  后果在浮动弹窗里特别明显：面板 620px，
    左栏 256 + 详情 300 = 556，画布只剩 62px（实测），
  白板几乎看不见，底部提示也被挤成一列一个字。

  面板宽度低于 720px 就切 compact：让画布拿回整个宽度。
*/
const COMPACT_BREAKPOINT = 720;
function syncCompactMode() {
  const width = document.documentElement.clientWidth;
  document.body.classList.toggle("compact", width < COMPACT_BREAKPOINT);
}
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => syncCompactMode()).observe(document.documentElement);
}
syncCompactMode();

/* ---------------------------------------------------------------- 启动 */

document.body.dataset.theme = new URLSearchParams(location.search).get("theme") === "dark"
  ? "dark" : "light";
renderAll();
syncSnapButton();
updateHistoryButtons();
say("等待书籍上下文…");

// 宿主等这条消息再把暂存的选区推过来，避免 iframe 未加载完时 postMessage 丢失。
try { parent.postMessage({ type: "lt-cardmap-ready" }, "*"); } catch { /* 独立打开时忽略 */ }
