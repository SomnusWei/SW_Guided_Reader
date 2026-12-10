/* 顶栏自适应布局：任意窗口宽度 / 系统显示缩放下都不重叠、不裁字。
 *
 * 历史问题：页码组用 left:50% 绝对居中，右侧按钮组又限宽 calc(50% - 90px)
 * 且允许被 flex 压缩，窗口一窄（或系统缩放让 CSS 视口变小），按钮被压得比
 * 文字还窄，文字就溢出叠到相邻按钮和页码输入框上。
 *
 * 现在：页码组参与 flex 流、按钮禁止压缩（screens.css 末尾）；真的放不下时
 * 这里把低频按钮隐藏并在「···」弹出菜单里生成等价的代理按钮（点击转发到原
 * 按钮，功能与状态完全不丢），最常用的书库 / 书名 / 页码 / 缩放 / 设置常驻。
 */
(() => {
  // 从最不重要到最重要，依次收进「···」。都是「收起来仍能从菜单点到」，
  // 不是禁用功能；id 不存在的（例如未启用问 AI）会自动跳过。
  const COLLAPSIBLE_IDS = [
    'annotation-textbox', 'annotation-region', 'annotation-sticky',
    'visual-select-toggle', 'preparation-status', 'notes-toggle',
    'marks-toggle', 'annotations-toggle', 'search-toggle',
    'outline-toggle', 'assistant-toggle',
  ];
  const FIT_CLASS = 'is-fit';
  const COLLAPSED_ATTR = 'data-toolbar-collapsed';
  const PROXY_CLASS = 'toolbar-overflow-proxy';

  const $ = (selector, root = document) => root.querySelector(selector);
  let mutations = null;
  let resizes = null;
  let pending = false;
  let running = false;

  function context() {
    const bar = $('#reader .toolbar');
    if (!bar) return null;
    const menu = $('#reader-more-menu', bar);
    const controls = $('.reader-controls', bar);
    if (!menu || !controls) return null;
    return {
      bar, menu, controls,
      heading: $('.book-heading', bar),
      page: $('.reader-page-controls', bar),
      zoom: $('.reader-zoom-settings', bar),
      more: $('.reader-more', bar),
    };
  }

  function clear(ctx) {
    if (ctx.bar.classList.contains(FIT_CLASS)) ctx.bar.classList.remove(FIT_CLASS);
    // 只在确实存在时才改 DOM，避免稳定状态下 MutationObserver 反复触发。
    const collapsed = document.querySelectorAll('[' + COLLAPSED_ATTR + ']');
    if (collapsed.length) collapsed.forEach((el) => el.removeAttribute(COLLAPSED_ATTR));
    const proxies = ctx.menu.querySelectorAll('.' + PROXY_CLASS);
    if (proxies.length) proxies.forEach((el) => el.remove());
  }

  function overflowing(ctx) {
    const { bar, heading, page, controls, zoom } = ctx;
    if (!heading || !page || !zoom || !bar.getClientRects().length) return false;
    const rect = (el) => el.getBoundingClientRect();
    const b = rect(bar), h = rect(heading), p = rect(page);
    const c = rect(controls), z = rect(zoom);
    const style = getComputedStyle(bar);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    if (h.left < b.left + padLeft - 1) return true;
    if (h.right > p.left + 1) return true;       // 书名压到页码组
    if (p.right > c.left + 1) return true;       // 页码组压到右侧按钮（老问题的核心）
    if (c.right > z.left - 1) return true;       // 右侧按钮压到缩放组
    if (z.right > b.right - padRight + 1) return true;
    if (controls.scrollWidth > controls.clientWidth + 1) return true;
    for (const el of controls.querySelectorAll('button, input')) {
      if (!el.getClientRects().length || el.hidden || el.hasAttribute(COLLAPSED_ATTR)) continue;
      // 这两处本来就是设计成可省略的提示文字（自带 ellipsis），不算挤压。
      if (el.classList.contains('preparation-status') || el.id === 'inline-open') continue;
      if (el.scrollWidth > el.clientWidth + 1) return true; // 文字被压到容器外
    }
    return false;
  }

  function labelOf(el) {
    return (el.title || el.getAttribute('aria-label') || el.textContent || '').trim() || '工具';
  }

  function addProxy(el, ctx) {
    const label = labelOf(el);
    const proxy = document.createElement('button');
    proxy.type = 'button';
    proxy.className = PROXY_CLASS;
    proxy.textContent = label;
    proxy.title = label;
    proxy.dataset.toolbarProxyFor = el.id;
    proxy.addEventListener('click', () => {
      // 从菜单里选一项后收起菜单，行为与直接点工具栏按钮一致。
      ctx.more?.classList.remove('open');
      const toggle = $('#reader-more-toggle', ctx.bar);
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
      el.click();
    });
    ctx.menu.appendChild(proxy);
  }

  function watch(ctx) {
    if (!mutations) mutations = new MutationObserver(schedule);
    mutations.disconnect();
    const options = {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['hidden', 'class', 'style'],
    };
    mutations.observe(ctx.controls, options);
    mutations.observe(ctx.menu, options);
    mutations.observe(ctx.bar, { attributes: true, attributeFilter: ['class'] });
    const reader = document.getElementById('reader');
    if (reader) mutations.observe(reader, { attributes: true, attributeFilter: ['hidden'] });
  }

  function fit() {
    const ctx = context();
    if (!ctx || !ctx.bar.getClientRects().length) return; // 阅读器还没打开
    mutations?.disconnect();                              // 自己的改动不要再触发一轮
    try {
      clear(ctx);
      if (!overflowing(ctx)) return;                      // 够宽：保持原来的平铺
      ctx.bar.classList.add(FIT_CLASS);                   // 插件文字入口收进「···」
      for (const id of COLLAPSIBLE_IDS) {
        if (!overflowing(ctx)) break;
        const el = document.getElementById(id);
        if (!el || el.hidden || !el.getClientRects().length) continue;
        el.setAttribute(COLLAPSED_ATTR, 'true');
        addProxy(el, ctx);
      }
    } finally {
      watch(ctx);
    }
  }

  function schedule() {
    if (running || pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      if (running) return;
      running = true;
      try { fit(); } finally { running = false; }
    });
  }

  function init() {
    const ctx = context();
    if (!ctx) return;
    resizes = new ResizeObserver(schedule);
    resizes.observe(ctx.bar);
    const reader = document.getElementById('reader');
    if (reader) resizes.observe(reader);       // 打开书 / 关闭书时重新计算
    window.addEventListener('resize', schedule);
    watch(ctx);
    schedule();
  }

  init();
})();
