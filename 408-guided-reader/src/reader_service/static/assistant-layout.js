// 问 AI 面板的显示偏好：只存本机 localStorage，不进书库、不上传。
// app.js 监听 LAYOUT_EVENT 即时重排；拖动/缩放写回时用 silent 避免打断手势。

export const LAYOUT_KEY = "assistant-panel-layout";
export const LAYOUT_EVENT = "assistant-layout-change";

export const LAYOUT_MODES = Object.freeze([
  {
    value: "dock-right",
    label: "固定在右侧",
    hint: "沿用原来的停靠方式，阅读区自动让出右侧一列；拖动左边可有限调整宽度。",
  },
  {
    value: "dock-left",
    label: "固定在左侧",
    hint: "停靠到屏幕左侧，阅读区自动让出左侧一列；拖动右边可有限调整宽度。",
  },
  /*
    贴右浮层（2026-12-10 新增，用户要求，并设为默认）。

    原来的 dock-right 会占掉阅读区一整列，PDF 被挤窄——
    读长文档时页面反复重排，视线和滚动位置都被打乱。

    这个模式改成和「全书批注」面板完全一样的形态：
    固定贴右侧、宽度固定、高度到底，浮在 PDF 之上，PDF 位置和宽度完全不动。
    不能拖动、不能缩放（要自由摆放就用下面的「悬浮窗口」）。
  */
  {
    value: "overlay-right",
    label: "浮在右侧（不挤压阅读区）",
    hint: "和「全书批注」一样浮在阅读内容之上，PDF 不会被推窄或重排。宽度固定，不可拖动。",
  },
  {
    value: "float",
    label: "悬浮窗口",
    hint: "像笔记抽屉一样浮在阅读内容之上：拖标题栏移动、拖边缘缩放、📌 可置顶。",
  },
]);

const DEFAULT_LAYOUT = Object.freeze({
  mode: "overlay-right",
  pinned: false,
  geometry: null,
});

/*
  isFloatLayout：可拖拽的自由悬浮窗。
  isOverlayLayout：贴右固定浮层（不推 PDF、不可拖），形态同「全书批注」。
  两者共同点是"都不占阅读区列"，所以凡是判断"会不会推窄 PDF"的地方
  应该用 isOverlayOrFloat。
*/
export function isFloatLayout(layout) {
  return layout?.mode === "float";
}

export function isOverlayLayout(layout) {
  return layout?.mode === "overlay-right";
}

/** 不占阅读区列的所有模式（浮层 + 贴右浮层）。 */
export function isOverlayOrFloat(layout) {
  return isFloatLayout(layout) || isOverlayLayout(layout);
}

export function isLeftDock(layout) {
  return layout?.mode === "dock-left";
}

export function normalizeLayout(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const mode = LAYOUT_MODES.some((item) => item.value === source.mode)
    ? source.mode : DEFAULT_LAYOUT.mode;
  const geometry = source.geometry && typeof source.geometry === "object"
    ? source.geometry : null;
  const clean = {};
  for (const key of ["left", "top", "width", "height"]) {
    const value = Number(geometry?.[key]);
    if (Number.isFinite(value)) clean[key] = value;
  }
  return {
    mode,
    pinned: Boolean(source.pinned),
    geometry: Object.keys(clean).length === 4 ? clean : null,
  };
}

export function readLayout() {
  try {
    return normalizeLayout(JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null"));
  } catch (_error) {
    return normalizeLayout(null);
  }
}

export function writeLayout(patch, { silent = false } = {}) {
  const next = normalizeLayout({ ...readLayout(), ...(patch || {}) });
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
  } catch (_error) { /* 隐私模式下存不下就算了 */ }
  if (!silent && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(LAYOUT_EVENT, { detail: next }));
  }
  return next;
}

// 设置 → 通用 → 「问 AI 面板」一段。返回 element 供 settings-ui.js 挂载。
export function createAssistantLayoutSettings() {
  const section = document.createElement("section");
  section.className = "settings-section";
  const heading = document.createElement("h3");
  heading.textContent = "问 AI 面板";
  const hint = document.createElement("p");
  hint.className = "settings-hint";
  hint.textContent = "切换后立即生效；面板位置与大小会记在这台电脑上。";
  const group = document.createElement("fieldset");
  group.className = "settings-fieldset";
  const legend = document.createElement("legend");
  legend.textContent = "显示方式";
  group.append(legend);

  const radios = new Map();
  for (const choice of LAYOUT_MODES) {
    const label = document.createElement("label");
    label.className = "settings-radio";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "assistant-panel-mode";
    radio.value = choice.value;
    const text = document.createElement("span");
    text.innerHTML = "<strong></strong><small></small>";
    text.querySelector("strong").textContent = choice.label;
    text.querySelector("small").textContent = choice.hint;
    label.append(radio, text);
    group.append(label);
    radios.set(choice.value, radio);
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      writeLayout({ mode: radio.value });
      sync();
    });
  }

  const pinLabel = document.createElement("label");
  pinLabel.className = "settings-check";
  const pin = document.createElement("input");
  pin.type = "checkbox";
  pin.id = "assistant-layout-pin";
  const pinText = document.createElement("span");
  pinText.textContent = "悬浮窗口打开时默认置顶";
  pinLabel.append(pin, pinText);
  pin.addEventListener("change", () => {
    writeLayout({ pinned: pin.checked });
    sync();
  });

  const status = document.createElement("p");
  status.className = "settings-status";
  status.setAttribute("role", "status");

  section.append(heading, hint, group, pinLabel, status);

  function sync() {
    const layout = readLayout();
    for (const [value, radio] of radios) radio.checked = value === layout.mode;
    pin.checked = Boolean(layout.pinned);
    pin.disabled = !isFloatLayout(layout);
    status.textContent = isFloatLayout(layout)
      ? (layout.pinned ? "悬浮窗口将以置顶状态打开。" : "悬浮窗口可随时用面板上的 📌 置顶。")
      : isLeftDock(layout) ? "当前：固定在左侧。" : "当前：固定在右侧。";
  }

  sync();
  return { element: section, refresh: sync };
}
