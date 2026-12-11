// 插件浮层宿主（surface: "overlay"）：把插件页铺在正文上方，但**不吃指针事件**。
//
// 为什么要这么绕：
//   * 插件页在 iframe 里（与 Reader 同源但拿不到 token，保持既有安全边界）；
//   * iframe 一旦 pointer-events:auto，就会挡住选字、划线、翻页——阅读尺这类浮层
//     恰恰要求"看得见但不碍事"；
//   * iframe 设 pointer-events:none 后，里面所有交互都收不到事件，所以只留一条
//     竖直拖动条（manifest 的 overlay.grab）由宿主接住，再用 postMessage 把
//     指针位置转发进插件页。插件页只负责画。
const HOST_ID = "plugin-overlay-host";
const GRAB_CLASS = "plugin-overlay-grab";
// 阅读尺浮标贴哪一侧 PDF 纸边。偏好存在本地，设置页与浮层宿主共用同一把钥匙。
const GRAB_SIDE_KEY = "reading-ruler-grab-side";
const GRAB_SIDE_EVENT = "lt-ruler-side-change";

function readGrabSide() {
  try {
    /*
      默认贴页面右边（2026-12-11 用户要求，原来默认在左边）。
      与 plugins-ui.js 里的同名函数保持一致 —— 那边决定设置页的选中态，
      这边决定滑轨实际画在哪边，两处不同步会"设置说右边、滑轨在左边"。
    */
    return localStorage.getItem(GRAB_SIDE_KEY) === "left" ? "left" : "right";
  } catch {
    return "right";
  }
}

export function createPluginOverlayHost({
  request,
  getTheme = () => "light",
  getViewer = () => document.getElementById("viewer"),
  getReader = () => document.getElementById("reader"),
} = {}) {
  const state = {
    plugins: [],
    frames: new Map(),   // id -> { wrap, frame, grab, position }
    hidden: new Set(),   // 本次会话里被用户临时关掉的插件
    loaded: false,
  };

  function overlayPlugins() {
    return state.plugins.filter((plugin) => (
      plugin
      && !plugin.problem
      && plugin.enabled !== false
      && plugin.overlay_url
      && (plugin.surfaces || []).includes("overlay")
    ));
  }

  function host() {
    let element = document.getElementById(HOST_ID);
    if (element) return element;
    element = document.createElement("div");
    element.id = HOST_ID;
    element.className = "plugin-overlay-host";
    element.setAttribute("aria-hidden", "true");
    document.body.append(element);
    return element;
  }

  function teardown() {
    for (const entry of state.frames.values()) {
      entry.frame.src = "about:blank";
      entry.wrap.remove();
    }
    state.frames.clear();
  }

  function mount(plugin) {
    if (state.frames.has(plugin.id)) return state.frames.get(plugin.id);
    const wrap = document.createElement("div");
    wrap.className = "plugin-overlay-item";
    wrap.dataset.plugin = plugin.id;

    const frame = document.createElement("iframe");
    frame.className = "plugin-overlay-frame";
    frame.title = `${plugin.name || plugin.id}（浮层）`;
    frame.dataset.plugin = plugin.id;
    frame.tabIndex = -1;
    frame.src = overlaySrc(plugin);
    frame.addEventListener("load", () => pushHostContext(plugin.id));

    const grab = document.createElement("div");
    grab.className = GRAB_CLASS;
    grab.dataset.plugin = plugin.id;
    bindDrag(plugin.id, grab);

    wrap.append(frame, grab);
    host().append(wrap);
    const entry = { wrap, frame, grab, plugin, position: null };
    state.frames.set(plugin.id, entry);
    return entry;
  }

  function overlaySrc(plugin) {
    const theme = getTheme() === "dark" ? "dark" : "light";
    const base = plugin.overlay_url;
    return `${base}${base.includes("?") ? "&" : "?"}theme=${theme}&surface=overlay`;
  }

  // 拖动条宽度来自 manifest；横向位置跟**PDF 纸面边缘**走，而不是 #viewer 外框。
  // 宽屏下纸面居中，固定在 viewer 左边会让浮标离正文很远（用户实测不方便）。
  // 左侧：整条 56px 落在纸边外侧，滑块中心距纸边约 28px；
  // 右侧：同理落在右边纸边外侧。缩放 / 双页 / 停靠面板后由 sync() 重算。
  function applyGrab(entry) {
    const grab = entry.plugin.overlay?.grab || {};
    const width = Number.isFinite(Number(grab.width)) ? Number(grab.width) : 56;
    const fallback = Number.isFinite(Number(grab.left)) ? Number(grab.left) : 0;
    const viewer = getViewer();
    const viewerRect = viewer?.getBoundingClientRect();
    const side = readGrabSide();
    let left = fallback;
    if (viewerRect && viewerRect.width > 40) {
      const pages = [...(viewer.querySelectorAll?.(".page") || [])]
        .map((page) => page.getBoundingClientRect())
        .filter((rect) => rect.width > 40 && rect.height > 40
          && rect.bottom > viewerRect.top && rect.top < viewerRect.bottom);
      if (pages.length) {
        if (side === "right") {
          const rightEdge = Math.max(...pages.map((rect) => rect.right));
          left = rightEdge - viewerRect.left;
        } else {
          const leftEdge = Math.min(...pages.map((rect) => rect.left));
          left = leftEdge - viewerRect.left - width;
        }
      } else if (side === "right") {
        left = viewerRect.width - width;
      }
      left = Math.max(0, Math.min(viewerRect.width - width, left));
    }
    entry.grab.style.left = `${Math.round(left)}px`;
    entry.grab.style.width = `${width}px`;
    entry.grab.dataset.side = side;
    entry.grabWidth = width;
  }

  function bindDrag(pluginId, element) {
    let active = null;
    const send = (phase, event) => {
      const entry = state.frames.get(pluginId);
      if (!entry) return;
      const rect = entry.wrap.getBoundingClientRect();
      const y = event.clientY - rect.top;
      try {
        entry.frame.contentWindow?.postMessage({
          type: "lt-overlay-drag", phase, y, height: rect.height,
        }, "*");
      } catch { /* 插件页还没 ready，下一次 move 会补上 */ }
    };
    element.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      active = event.pointerId;
      element.setPointerCapture?.(event.pointerId);
      element.classList.add("is-dragging");
      send("start", event);
    });
    element.addEventListener("pointermove", (event) => {
      if (active === null || event.pointerId !== active) return;
      send("move", event);
    });
    const finish = (event) => {
      if (active === null || event.pointerId !== active) return;
      send("end", event);
      element.releasePointerCapture?.(event.pointerId);
      element.classList.remove("is-dragging");
      active = null;
    };
    element.addEventListener("pointerup", finish);
    element.addEventListener("pointercancel", finish);
    // 拖动条自己吃掉双击/右键，避免落到底下的 PDF 上
    element.addEventListener("contextmenu", (event) => event.preventDefault());
    element.addEventListener("dblclick", (event) => event.preventDefault());
  }

  function pushHostContext(pluginId) {
    const entry = state.frames.get(pluginId);
    if (!entry) return;
    const rect = entry.wrap.getBoundingClientRect();
    try {
      entry.frame.contentWindow?.postMessage({
        type: "lt-overlay-host",
        theme: getTheme() === "dark" ? "dark" : "light",
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        grab: entry.grabWidth || 56,
        // 滑块画在 iframe 里，必须知道宿主把捕获条挪到了哪里，否则视觉还在 viewer 左边
        grabLeft: Math.round(parseFloat(entry.grab.style.left) || 0),
      }, "*");
    } catch { /* 忽略：下次 resize 再推 */ }
  }

  // 浮层跟着 #viewer 的盒子走；阅读器收起或没有页面时整层隐藏
  function sync() {
    const element = host();
    const reader = getReader();
    const viewer = getViewer();
    const visible = Boolean(
      viewer
      && reader && !reader.hidden
      && viewer.getBoundingClientRect().width > 40
      && viewer.getBoundingClientRect().height > 40
      && state.frames.size > 0,
    );
    element.hidden = !visible;
    if (!visible) return;
    const rect = viewer.getBoundingClientRect();
    element.style.left = `${rect.left}px`;
    element.style.top = `${rect.top}px`;
    element.style.width = `${rect.width}px`;
    element.style.height = `${rect.height}px`;
    for (const [id, entry] of state.frames) {
      applyGrab(entry);
      pushHostContext(id);
    }
  }

  async function refresh() {
    try {
      const payload = await request("/api/plugins");
      state.plugins = payload?.plugins || [];
      state.loaded = true;
    } catch {
      state.plugins = [];
      state.loaded = false;
    }
    teardown();
    for (const plugin of overlayPlugins()) {
      if (state.hidden.has(plugin.id)) continue;
      const entry = mount(plugin);
      applyGrab(entry);
    }
    sync();
    syncToggle();
    return overlayPlugins();
  }

  function setVisible(visible) {
    for (const plugin of overlayPlugins()) {
      if (visible) state.hidden.delete(plugin.id);
      else state.hidden.add(plugin.id);
    }
    return refresh();
  }

  function isVisible() {
    const ids = overlayPlugins().map((plugin) => plugin.id);
    return ids.length > 0 && ids.some((id) => !state.hidden.has(id));
  }

  // 「···」菜单里的开关：只对浮层插件出现，文案取 manifest 的 overlay.label
  function syncToggle() {
    const menu = document.getElementById("reader-more-menu");
    if (!menu) return;
    const plugins = overlayPlugins();
    let button = document.getElementById("plugin-overlay-toggle");
    if (!plugins.length) {
      button?.remove();
      return;
    }
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.id = "plugin-overlay-toggle";
      // 套用工具栏既有按钮样式（marks-toggle），免得在宽屏工具栏里换行错位
      button.className = "marks-toggle";
      button.addEventListener("click", () => {
        setVisible(!isVisible());
        syncToggle();
        document.getElementById("reader-more")?.classList.remove("open");
        document.getElementById("reader-more-toggle")?.setAttribute("aria-expanded", "false");
      });
      menu.prepend(button);
    }
    const label = plugins[0].overlay?.label || plugins[0].name || "浮层";
    button.textContent = isVisible() ? `收起${label}` : `${label}：开`;
    button.setAttribute("aria-pressed", String(isVisible()));
    button.title = isVisible() ? `临时收起${label}（设置 → 插件 可停用）` : `显示${label}`;
  }

  let observer = null;
  let resizeObserver = null;

  function bind() {
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    // 设置页改左/右后立即重排，不用重开阅读器
    window.addEventListener(GRAB_SIDE_EVENT, sync);
    const reader = getReader();
    if (reader && typeof MutationObserver === "function") {
      observer = new MutationObserver(sync);
      observer.observe(reader, { attributes: true, attributeFilter: ["hidden", "class"] });
    }
    const viewer = getViewer();
    if (viewer && typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(sync);
      resizeObserver.observe(viewer);
    }
    // 页面渲染完成 / 缩放改变 .page 尺寸时，纸边位置会变，浮标要跟着重算
    if (viewer && typeof MutationObserver === "function") {
      const pagesObserver = new MutationObserver(sync);
      pagesObserver.observe(viewer, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["style", "class", "hidden"],
      });
    }
    // 主题切换时把新的主题推给插件页（插件页自己不会再读 Reader 的 data-theme）
    if (typeof MutationObserver === "function") {
      const themeObserver = new MutationObserver(() => {
        for (const id of state.frames.keys()) pushHostContext(id);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true, attributeFilter: ["data-theme"],
      });
    }
  }

  return {
    bind,
    refresh,
    sync,
    setVisible,
    isVisible,
    syncToggle,
    get plugins() { return overlayPlugins(); },
    get loaded() { return state.loaded; },
    get mounted() { return [...state.frames.keys()]; },
  };
}
