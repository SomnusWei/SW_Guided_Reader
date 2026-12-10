// 顶栏防挤压护栏：接线顺序、CSS 不重叠规则、自适应折叠器的关键不变量。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(process.cwd());
const read = (relative) => readFile(path.join(root, relative), "utf8");

test("顶栏：toolbar-fit.js 在 app.js 之后引入，且四个页面样式顺序不受影响", async () => {
  const html = await read("src/reader_service/static/index.html");
  const app = html.indexOf('src="/app.js"');
  const fit = html.indexOf('src="/toolbar-fit.js"');
  assert.ok(app > 0 && fit > app, "自适应脚本必须在 app.js 之后，等宿主渲染完菜单再计算");
  assert.ok(html.indexOf("/site-ui.css") > html.indexOf("/screens.css"));
});

test("顶栏：页码组回到 flex 流、按钮禁止压缩、折叠项与代理按钮有样式", async () => {
  const css = await read("src/reader_service/static/screens.css");
  assert.match(css, /\.reader-page-controls\s*\{[^}]*position:static/, "页码组不能再绝对居中压到按钮上");
  assert.match(css, /\.reader-page-controls\s*\{[^}]*margin-inline:auto/);
  assert.match(css, /\.reader-controls\s*\{[^}]*max-width:none/, "按钮组不能再被限宽 50%");
  assert.match(css, /\.reader-controls\s*>\s*\*,\s*\n?#reader \.toolbar \.reader-more-menu\s*>\s*\*\s*\{\s*flex:0 0 auto/,
    "所有按钮禁止被 flex 压到比文字还窄");
  assert.match(css, /\[data-toolbar-collapsed="true"\]\s*\{\s*display:none\s*!important/);
  assert.match(css, /\.toolbar\.is-fit \.reader-more\.open/, "要有 is-fit 弹出菜单规则");
  assert.match(css, /\.toolbar-overflow-proxy/, "折叠项必须有等价的菜单代理按钮样式");
  assert.match(css, /\.reader-more\.open > #reader-more-menu > button \{ font-size:12px/,
    "菜单里字号要回到 12px，不能沿用顶栏 11px");
});

test("顶栏：自适应脚本保留常驻控件，并同时守宽度与几何重叠", async () => {
  const js = await read("src/reader_service/static/toolbar-fit.js");
  // 缩放与设置、页码、书库返回绝不能进折叠名单
  const list = js.slice(js.indexOf("COLLAPSIBLE_IDS"), js.indexOf("const FIT_CLASS"));
  for (const permanent of ["reader-zoom-settings", "zoom-value", "reader-settings",
    "reader-page-controls", "back-to-library", "reader-more-toggle"]) {
    assert.ok(!list.includes(`'${permanent}'`), `${permanent} 必须常驻，不能被折叠`);
  }
  assert.match(js, /p\.right > c\.left/, "必须检查页码组压到按钮组");
  assert.match(js, /c\.right > z\.left/, "必须检查按钮组压到缩放组");
  assert.match(js, /controls\.scrollWidth > controls\.clientWidth/, "必须检查按钮组内容溢出");
  assert.match(js, /el\.scrollWidth > el\.clientWidth \+ 1/, "必须检查单个按钮文字被压");
  assert.match(js, /new ResizeObserver/, "窗口/阅读器尺寸变化要重算");
  assert.match(js, /new MutationObserver/, "宿主动态渲染菜单后要重算");
  assert.match(js, /el\.click\(\)/, "代理按钮必须把点击转发给原按钮");
  assert.match(js, /toolbarProxyFor/, "代理按钮要带上原按钮 id，便于回归断言");
});
