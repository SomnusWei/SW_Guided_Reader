// 导图插件顶部工具条护栏：补强样式顺序、任意宽度不竖排、主题镜像与代理按钮。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.cwd());
const read = (relative) => readFile(path.join(root, relative), "utf8");

test("导图工具条：补强样式必须在 site-ui.css 之后引入", async () => {
  const html = await read("plugins/mindmap/index.html");
  const link = html.indexOf('href="/site-ui.css"');
  const patch = html.indexOf("工具条补强");
  assert.ok(link > 0 && patch > link,
    "site-ui.css 会给 .mm-bar 刷成浅色背景，补强规则必须排在它后面才能压住");
  assert.ok(html.indexOf("html[data-theme=\"dark\"] .mm-bar") > link,
    "深色同色板规则也要在 site-ui.css 之后");
});

test("导图工具条：按钮禁止压缩、状态文字禁止撑高、深色与宿主同色板", async () => {
  const html = await read("plugins/mindmap/index.html");
  assert.match(html, /\.mm-bar\s*\{[^}]*flex-wrap:\s*wrap/, "工具条必须允许折行，不能硬挤一行");
  assert.match(html, /\.mm-bar\s*>\s*button[^{]*\{[^}]*flex:\s*0 0 auto/,
    "中文按钮不能被 flex 压到比文字还窄");
  assert.match(html, /\.mm-bar\s*>\s*button[^{]*\{[^}]*white-space:\s*nowrap/);
  assert.match(html, /\.mm-bar\s*>\s*#status\s*\{[^}]*text-overflow:\s*ellipsis/,
    "长状态文字必须单行省略，否则会逐字换行把工具条撑成竖排");
  assert.match(html, /html\[data-theme="dark"\]\s+\.mm-bar\s*\{[^}]*var\(--ui-surface\)/);
  assert.match(html, /button\.is-collapsed\s*\{[^}]*display:\s*none\s*!important/, "折叠项要有强制隐藏规则");
  assert.ok(!/body\.compact[\s\S]{0,240}#graph-manage[\s\S]{0,120}display:\s*none/.test(html),
    "窄屏不能直接把「管理 / 导出 / 从批注生成」隐藏掉，必须走「···」代理");
});

test("导图工具条：主题镜像到 html、代理按钮转发点击、常用按钮常驻", async () => {
  const html = await read("plugins/mindmap/index.html");
  assert.match(html, /document\.documentElement\.dataset\.theme\s*=/,
    "site-ui.css 的深色规则挂在 html[data-theme]，只设 body 会白底黑按钮");
  assert.match(html, /attributeFilter:\s*\["data-theme"\]/, "主题变化要持续镜像");
  assert.match(html, /proxy\.dataset\.proxyFor\s*=\s*id/, "代理按钮要带原按钮 id");
  assert.match(html, /el\.click\(\)/, "代理按钮必须把点击转发给原按钮");
  assert.match(html, /proxy\.disabled\s*=\s*Boolean\(el\.disabled\)/, "禁用状态要同步");
  const list = html.slice(html.indexOf("const ids ="), html.indexOf("const ONE_ROW"));
  for (const permanent of ["graph-new", "board-layout-toggle", "graph-select", "node-search"]) {
    assert.ok(!list.includes(`"${permanent}"`), `${permanent} 必须常驻工具条，不能进折叠名单`);
  }
  assert.match(html, /syncCompact/, "窄面板侧栏/详情抽屉逻辑要保留");
  assert.match(html, /new MutationObserver\(schedule\)/, "动态显示的按钮要触发重算");
});
