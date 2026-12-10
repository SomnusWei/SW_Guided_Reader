// 卡片导图面板：把 #plugin-dialog 变成非模态的停靠/悬浮面板。
// iframe、宿主代理、插件页都不变——这里只管布局、拖动、缩放与置顶。

import {
  readCardLayout,
  writeCardLayout,
  CARD_LAYOUT_EVENT,
  isCardFloat,
  isCardLeft,
  CARD_DOCK_MIN_RATIO,
  CARD_DOCK_MAX_RATIO,
} from "/cardmap-layout.js";

const MIN_W = 360;
const MIN_H = 280;

export function createCardMapPanel({ dialog } = {}) {
  const host = dialog;
  const bar = host?.querySelector(".plugin-dialog-bar");
  if (!host || !bar) {
    return { apply() {}, isOpen: () => false, pin: null };
  }

  const tools = document.createElement("div");
  tools.className = "cardmap-bar-tools";

  const pin = document.createElement("button");
  pin.type = "button";
  pin.className = "cardmap-pin";
  pin.textContent = "📌";
  pin.title = "置顶：始终浮在阅读内容之上";
  pin.setAttribute("aria-label", "置顶卡片导图面板");
  pin.setAttribute("aria-pressed", "false");

  // 「左右分屏」：一键回到「左 PDF / 右导图」，再点回悬浮。原先这里的 ⤢
  // 「切回独立窗口」已按用户要求移除；独立窗口仍可从「···」菜单进入。
  const split = document.createElement("button");
  split.type = "button";
  split.className = "cardmap-split";
  split.textContent = "◧";
  split.title = "左右分屏：左边读 PDF，右边看卡片导图；拖动中间的分屏线可调比例";
  split.setAttribute("aria-label", "左右分屏（左原文、右导图）");
  split.setAttribute("aria-pressed", "false");

  tools.append(pin, split);
  bar.append(tools);

  // 视觉顺序：标题 … [📌] [◧ 分屏] [× 关闭]。关闭按钮本身仍留在 bar 里
  // （普通插件弹窗也要用它），只用 flex order 把它排到最右，见 styles.css。

  // 停靠模式下拖这条内侧边缘改宽度；悬浮模式用原生 resize:both。
  let lastActive = null;
  const edge = document.createElement("div");
  edge.className = "cardmap-dock-resize";
  edge.title = "拖动调整卡片导图宽度";
  edge.setAttribute("role", "separator");
  edge.setAttribute("aria-label", "拖动调整卡片导图宽度");
  host.append(edge);

  function isActive() {
    return Boolean(host.open && host.classList.contains("panel-mode"));
  }

  function apply() {
    const layout = readCardLayout();
    const floating = isCardFloat(layout);
    const active = isActive();
    lastActive = active;

    document.documentElement.style.setProperty("--cardmap-ratio", String(layout.dockRatio));
    // 停靠时让 #reader 真的收窄，PDF 不再被面板压住；悬浮时不改布局。
    document.body.classList.toggle("cardmap-dock-open", active && !floating);
    document.body.classList.toggle("cardmap-dock-left", active && !floating && isCardLeft(layout));

    host.dataset.cardmapLayout = layout.mode;
    host.classList.toggle("is-pinned", Boolean(layout.pinned) && floating);
    pin.setAttribute("aria-pressed", String(Boolean(layout.pinned) && floating));
    pin.hidden = !floating;
    tools.hidden = !host.classList.contains("panel-mode");
    edge.hidden = !active || floating;
    const splitOn = active && layout.mode === "dock-right";
    split.setAttribute("aria-pressed", String(splitOn));
    split.title = splitOn
      ? "退出左右分屏，改回悬浮窗口"
      : "左右分屏：左边读 PDF，右边看卡片导图；拖动中间的分屏线可调比例";

    if (!floating) {
      for (const prop of ["left", "top", "right", "width", "height"]) {
        host.style[prop] = "";
      }
      return;
    }
    const geom = layout.geometry;
    if (!geom) return;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    host.style.left = `${Math.max(0, Math.min(geom.left, vw - MIN_W))}px`;
    host.style.top = `${Math.max(0, Math.min(geom.top, vh - MIN_H))}px`;
    host.style.right = "auto";
    host.style.width = `${Math.max(MIN_W, geom.width)}px`;
    host.style.height = `${Math.max(MIN_H, geom.height)}px`;
  }

  function saveGeometry() {
    if (!isCardFloat(readCardLayout())) return;
    const rect = host.getBoundingClientRect();
    if (rect.width < MIN_W || rect.height < MIN_H) return;
    writeCardLayout({
      geometry: {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    }, { silent: true });
  }

  // 悬浮模式：拖标题栏移动。按钮与输入框不参与拖动。
  let drag = null;
  bar.addEventListener("pointerdown", (event) => {
    if (!isCardFloat(readCardLayout()) || event.target.closest("button")) return;
    const rect = host.getBoundingClientRect();
    drag = {
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
    };
    bar.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  bar.addEventListener("pointermove", (event) => {
    if (!drag) return;
    host.style.left = `${drag.left + event.clientX - drag.startX}px`;
    host.style.top = `${drag.top + event.clientY - drag.startY}px`;
    host.style.right = "auto";
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    saveGeometry();
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", endDrag);

  // CSS 的 resize:both 会用原生手柄改宽高，松手时把几何记下来。
  host.addEventListener("pointerup", () => {
    if (isCardFloat(readCardLayout())) saveGeometry();
  });

  // 停靠宽度：只改 CSS 变量，面板与 #reader 共用同一个值，绝不各算各的。
  let edgeDrag = null;
  edge.addEventListener("pointerdown", (event) => {
    const layout = readCardLayout();
    if (isCardFloat(layout)) return;
    edgeDrag = {
      startX: event.clientX,
      ratio: layout.dockRatio,
      left: isCardLeft(layout),
    };
    edge.setPointerCapture?.(event.pointerId);
    edge.classList.add("is-dragging");
    document.body.classList.add("cardmap-resizing");
    event.preventDefault();
  });
  edge.addEventListener("pointermove", (event) => {
    if (!edgeDrag) return;
    const delta = edgeDrag.left
      ? event.clientX - edgeDrag.startX : edgeDrag.startX - event.clientX;
    const next = Math.max(CARD_DOCK_MIN_RATIO,
      Math.min(CARD_DOCK_MAX_RATIO, edgeDrag.ratio + delta / window.innerWidth));
    document.documentElement.style.setProperty("--cardmap-ratio", String(next));
  });
  const endEdgeDrag = () => {
    if (!edgeDrag) return;
    edgeDrag = null;
    edge.classList.remove("is-dragging");
    document.body.classList.remove("cardmap-resizing");
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue("--cardmap-ratio").trim();
    const value = Number(raw);
    if (Number.isFinite(value)) writeCardLayout({ dockRatio: value }, { silent: true });
  };
  edge.addEventListener("pointerup", endEdgeDrag);
  edge.addEventListener("pointercancel", endEdgeDrag);

  pin.addEventListener("click", () => {
    const next = !host.classList.contains("is-pinned");
    host.classList.toggle("is-pinned", next);
    pin.setAttribute("aria-pressed", String(next));
    writeCardLayout({ pinned: next }, { silent: true });
  });
  split.addEventListener("click", () => {
    // writeCardLayout 会派发 CARD_LAYOUT_EVENT，apply() 自己会重排；这里再
    // 显式调一次，保证键盘触发或事件被打断时按钮状态也不会不同步。
    const next = readCardLayout().mode === "dock-right" ? "float" : "dock-right";
    writeCardLayout({ mode: next });
    apply();
  });

  // 关闭按钮、Esc、Alt+M 都会关掉 dialog；用属性监听统一回收让位，
  // 免得每个关闭入口都要记得通知这里。apply() 自己也会改 class，靠 lastActive 防抖。
  const observer = new MutationObserver(() => {
    const active = isActive();
    if (active === lastActive) return;
    apply();
  });
  observer.observe(host, { attributes: true, attributeFilter: ["open", "class"] });

  window.addEventListener(CARD_LAYOUT_EVENT, apply);
  window.addEventListener("resize", apply);
  apply();

  return {
    apply,
    isOpen: isActive,
    pin,
  };
}
