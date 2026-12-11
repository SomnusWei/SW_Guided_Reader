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
  /*
    assistant-toggle 已从清单移除（2026-12-10）。

    它的入口挪到了右侧标签条（显示为「AI」标签），工具栏里那个按钮
    被 display:none 藏起来保命用（快捷键/选区气泡还会 click 它）。
    但工具栏扫描到一个 display:none 的可折叠项，会判定"需要折叠"
    并给它生成代理按钮塞进「···」菜单——菜单里就多出一个没人要的「问 AI」，
    还挤掉了原本平铺的「卡片导图」。
  */
  const COLLAPSIBLE_IDS = [
    'annotation-textbox', 'annotation-region',
    'visual-select-toggle', 'preparation-status',
    'search-toggle', 'outline-toggle',
  ];
  // 「笔记与标记」「批注管理」「笔记」已移到缩放组左侧常驻（用户 2026-12-10 要求），
  // 与缩放/设置同级，不参与折叠——否则会在最窄的窗口里连入口都找不到。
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
      leading: $('.toolbar-leading', bar),
      marks: $('.reader-marks-actions', bar),
      trailing: $('.toolbar-trailing', bar),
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
    if (!page || !zoom || !bar.getClientRects().length) return false;
    const rect = (el) => el.getBoundingClientRect();
    const b = rect(bar), p = rect(page);
    const c = rect(controls), z = rect(zoom);
    const style = getComputedStyle(bar);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    // padRight 之前漏了定义：undefined 参与算术得到 NaN，
    // 比较结果恒为 false，表现为"右侧越界永远检测不到"，
    // 在严格模式下还会直接抛 ReferenceError。
    const padRight = parseFloat(style.paddingRight) || 0;

    // 书名区可能不存在（顶栏拆两层后书名移到了菜单栏）。
    // 此时 book-heading 被隐藏，getBoundingClientRect 全是 0，
    // 如果还按"书名左边越界"来判，会恒判为溢出，把工具栏按钮全折进「···」。
    const headingShown = heading && heading.getClientRects().length > 0;
    if (headingShown) {
      const h = rect(heading);
      if (h.left < b.left + padLeft - 1) return true;
      if (p && h.right > p.left + 1) return true;  // 书名压到页码组
    }

    if (p.right > c.left + 1) return true;       // 页码组压到右侧按钮（老问题的核心）

    // 工具栏是 grid（左 / 中 / 右三列）。空间不够时中间那列不会撑开，
    // 而是直接压到左右邻居身上、取不到 scrollWidth 溢出，
    // 所以必须逐对比较边界，才能发现"看起来没溢出、其实重叠了"。
    const { leading: lead, marks } = ctx;
    if (lead && lead.getClientRects().length) {
      const lr = rect(lead);
      if (c.left < lr.right - 1) return true;    // 中间组压到左侧组
    }
    if (marks && marks.getClientRects().length) {
      const mr = rect(marks);
      if (c.right > mr.left + 1) return true;    // 中间组压到「批注/笔记」
    }
    if (c.right > z.left + 1) return true;       // 中间组压到缩放组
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
