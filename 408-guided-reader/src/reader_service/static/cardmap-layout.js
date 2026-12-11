// 卡片导图面板的显示偏好：只存本机 localStorage，不进书库、不上传。
// 与问 AI 面板同构但互不干扰（各自独立的 key 与事件），拖动/写几何时用 silent。

export const CARD_LAYOUT_KEY = "cardmap-panel-layout";
export const CARD_LAYOUT_EVENT = "cardmap-layout-change";
export const CARD_DOCK_MIN_RATIO = 0.2;
export const CARD_DOCK_MAX_RATIO = 0.8;
export const CARD_DOCK_DEFAULT_RATIO = 0.42;
const clampRatio = (value) => Math.min(CARD_DOCK_MAX_RATIO,
  Math.max(CARD_DOCK_MIN_RATIO, value));
const viewportWidth = () => (typeof window !== "undefined" && window.innerWidth > 0
  ? window.innerWidth : 1280);

export const CARD_LAYOUT_MODES = Object.freeze([
  {
    value: "dock-right",
    label: "固定在右侧",
    hint: "原文在左、导图在右，阅读时不用来回切换窗口。",
  },
  {
    value: "dock-left",
    label: "固定在左侧",
    hint: "导图在左、原文在右，适合宽屏对照。",
  },
  {
    value: "float",
    label: "悬浮窗口",
    hint: "像笔记抽屉一样浮在阅读内容之上：拖标题栏移动、拖右下角缩放、📌 可置顶。",
  },
]);

/*
  默认改成悬浮弹窗（2026-12-11 用户要求：和笔记一样）。

  原来默认 dock-right，会把 #reader 整体收窄一列给面板让位 ——
  PDF 被挤压重排，和之前问 AI / 目录的问题同源。
  悬浮窗完全不碰阅读区宽度，只是浮在上面，和笔记面板一致。
  想停靠的用户仍可在设置里切换，dock-* 分支都保留。
*/
const DEFAULT_LAYOUT = Object.freeze({
  mode: "float",
  pinned: false,
  geometry: null,
  dockRatio: CARD_DOCK_DEFAULT_RATIO,
});

export function isCardFloat(layout) {
  return layout?.mode === "float";
}

export function isCardLeft(layout) {
  return layout?.mode === "dock-left";
}

export function normalizeCardLayout(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const mode = CARD_LAYOUT_MODES.some((item) => item.value === source.mode)
    ? source.mode : DEFAULT_LAYOUT.mode;
  const geometry = source.geometry && typeof source.geometry === "object"
    ? source.geometry : null;
  const clean = {};
  for (const key of ["left", "top", "width", "height"]) {
    const value = Number(geometry?.[key]);
    if (Number.isFinite(value)) clean[key] = value;
  }
  const rawRatio = Number(source.dockRatio);
  const rawWidth = Number(source.dockWidth);
  const ratio = Number.isFinite(rawRatio) && rawRatio > 0
    ? clampRatio(rawRatio)
    : Number.isFinite(rawWidth) && rawWidth > 0
      ? clampRatio(rawWidth / viewportWidth())
      : DEFAULT_LAYOUT.dockRatio;
  const dockRatio = Math.round(ratio * 100) / 100;
  return {
    mode,
    pinned: Boolean(source.pinned),
    geometry: Object.keys(clean).length === 4 ? clean : null,
    // 保留派生像素值给旧调用/测试读取，唯一真值是 dockRatio。
    dockWidth: Math.round(dockRatio * viewportWidth()),
    dockRatio,
  };
}

export function readCardLayout() {
  try {
    return normalizeCardLayout(JSON.parse(localStorage.getItem(CARD_LAYOUT_KEY) || "null"));
  } catch (_error) {
    return normalizeCardLayout(null);
  }
}

export function writeCardLayout(patch, { silent = false } = {}) {
  const next = normalizeCardLayout({ ...readCardLayout(), ...(patch || {}) });
  try {
    localStorage.setItem(CARD_LAYOUT_KEY, JSON.stringify(next));
  } catch (_error) { /* 隐私模式下存不下就算了 */ }
  if (!silent && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CARD_LAYOUT_EVENT, { detail: next }));
  }
  return next;
}

// 设置 → 通用 → 「卡片导图」一段。返回 element 供 settings-ui.js 挂载。
export function createCardMapSettings() {
  const section = document.createElement("section");
  section.className = "settings-section";
  const heading = document.createElement("h3");
  heading.textContent = "卡片导图";
  const hint = document.createElement("p");
  hint.className = "settings-hint";
  hint.textContent = "读 PDF 时导图可与原文同屏；切换后立即生效，位置与大小记在这台电脑上。";
  const group = document.createElement("fieldset");
  group.className = "settings-fieldset";
  const legend = document.createElement("legend");
  legend.textContent = "显示方式";
  group.append(legend);

  const radios = new Map();
  for (const choice of CARD_LAYOUT_MODES) {
    const label = document.createElement("label");
    label.className = "settings-radio";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "cardmap-panel-mode";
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
      writeCardLayout({ mode: radio.value });
      sync();
    });
  }

  const pinLabel = document.createElement("label");
  pinLabel.className = "settings-check";
  const pin = document.createElement("input");
  pin.type = "checkbox";
  pin.id = "cardmap-layout-pin";
  const pinText = document.createElement("span");
  pinText.textContent = "悬浮窗口打开时默认置顶";
  pinLabel.append(pin, pinText);
  pin.addEventListener("change", () => {
    writeCardLayout({ pinned: pin.checked });
    sync();
  });

  // 停靠比例：也能直接拖面板内侧边缘，滑块按窗口宽度的 20~80% 调节。
  const widthLabel = document.createElement("label");
  widthLabel.className = "settings-check";
  widthLabel.htmlFor = "cardmap-layout-width";
  const widthText = document.createElement("span");
  widthText.textContent = "导图占窗口宽度";
  const width = document.createElement("input");
  width.type = "range";
  width.id = "cardmap-layout-width";
  width.min = String(Math.round(CARD_DOCK_MIN_RATIO * 100));
  width.max = String(Math.round(CARD_DOCK_MAX_RATIO * 100));
  width.step = "5";
  const widthValue = document.createElement("output");
  widthValue.className = "cardmap-width-value";
  widthLabel.append(widthText, width, widthValue);
  width.addEventListener("input", () => {
    widthValue.textContent = `${width.value}%`;
    writeCardLayout({ dockRatio: Number(width.value) / 100 });
  });

  const status = document.createElement("p");
  status.className = "settings-status";
  status.setAttribute("role", "status");

  section.append(heading, hint, group, pinLabel, widthLabel, status);

  function sync() {
    const layout = readCardLayout();
    for (const [value, radio] of radios) radio.checked = value === layout.mode;
    pin.checked = Boolean(layout.pinned);
    pin.disabled = !isCardFloat(layout);
    width.value = String(Math.round(layout.dockRatio * 100));
    width.disabled = isCardFloat(layout);
    widthValue.textContent = `${Math.round(layout.dockRatio * 100)}%`;
    status.textContent = isCardFloat(layout)
      ? (layout.pinned ? "悬浮窗口将以置顶状态打开。" : "悬浮窗口可随时用面板上的 📌 置顶。")
      : isCardLeft(layout) ? "当前：固定在左侧。" : "当前：固定在右侧。";
  }

  sync();
  return { element: section, refresh: sync };
}
