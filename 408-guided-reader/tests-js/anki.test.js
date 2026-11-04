// Anki 制卡插件护栏：挖空纯函数 + 清单约定 + 宿主权限规则 + 「···」菜单入口。
//
// 回归背景（2026-11-02）：anki 是第一个走「···」menu.label 入口的 window 插件；
// Alt+Q toggle 与预览是纯函数（cloze.js），必须与服务端 cloze.py 同一口径。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (relative) => readFile(path.join(root, relative), "utf8");

const { clozeGroups, toggleCloze, renderPreview, validateCloze } = await import(
  pathToFileURL(path.join(root, "plugins", "anki", "cloze.js")).href
);

test("清单：anki 插件声明 window+selection、menu.label、anki:write", async () => {
  const manifest = JSON.parse(await read("plugins/anki/plugin.json"));
  assert.equal(manifest.id, "anki");
  assert.deepEqual(manifest.surface, ["window", "selection"]);
  assert.equal(manifest.menu.label, "Anki 制卡");
  assert.deepEqual(manifest.permissions, ["anki:write"]);
  const action = manifest.selection.actions[0];
  assert.equal(action.id, "make-card");
  assert.equal(action.label, "制卡");
  assert.equal(action.maxChars, 2000);
});

test("clozeGroups：组号升序去重", () => {
  assert.deepEqual(clozeGroups("{{c2::b}}{{c1::a}}{{c2::c}}"), [1, 2]);
  assert.deepEqual(clozeGroups("没有挖空"), []);
  assert.deepEqual(clozeGroups("{{c1::a::提示}}"), [1]);
});

test("toggleCloze：包上再解开（Alt+Q toggle 语义）", () => {
  const wrap = toggleCloze("太阳病的主脉是脉浮。", 7, 9, 1);
  assert.equal(wrap.text, "太阳病的主脉是{{c1::脉浮}}。");
  assert.equal(wrap.unwrapped, false);
  const unwrap = toggleCloze(wrap.text, wrap.start, wrap.end, 1);
  assert.equal(unwrap.text, "太阳病的主脉是脉浮。");
  assert.equal(unwrap.unwrapped, true);
});

test("toggleCloze：组号边界（1–99 之外夹取）与空选区拒绝", () => {
  assert.equal(toggleCloze("abc", 0, 3, 100).text, "{{c99::abc}}");
  assert.equal(toggleCloze("abc", 0, 3, 0).text, "{{c1::abc}}");
  assert.throws(() => toggleCloze("abc", 1, 1, 1), /选中/);
});

test("renderPreview：正面该组显省略号、其余组显原文", () => {
  const preview = renderPreview("主脉{{c1::脉浮::寸口}}，主症{{c2::恶寒}}。");
  assert.equal(preview.length, 2);
  const front1 = preview[0].front;
  assert.ok(front1.includes("<mark>寸口</mark>"), "有提示显提示");
  assert.ok(front1.includes("恶寒"), "其他组显原文");
  assert.ok(preview[1].front.includes("<mark>……</mark>"));
  assert.ok(preview[0].back.includes("<u>脉浮</u>"), "背面展开");
  assert.equal(preview[0].front.includes("<script"), false, "HTML 转义");
});

test("validateCloze 与服务端 cloze.py 同口径拦截", () => {
  assert.equal(validateCloze("{{c1::a}}"), null);
  assert.match(validateCloze("{{c1::"), /不完整/);
  assert.match(validateCloze("abc}}"), /多余/);
  assert.match(validateCloze("{{c100::a}}"), /不完整|组号/);
  assert.match(validateCloze(""), /不能为空/);
});

test("宿主权限规则：anki 只放行 /api/anki/* 的白名单方法", async () => {
  const host = await read("src/reader_service/static/plugin-host.js");
  assert.ok(host.includes('need: "anki:write"'), "缺少 anki:write 规则");
  // 代理按完整 path+query 匹配（mindmaps 规则同款教训）：锚定要留 \? 分支
  assert.ok(host.includes("/^\\/api\\/anki\\/cards(\\?|$)/"), "cards 列表规则要锚定行尾并容纳 query");
  assert.ok(host.includes("/^\\/api\\/anki\\/cards\\/[0-9a-f-]+(\\?|$)/"), "单卡规则要在位");
  assert.ok(host.includes("/^\\/api\\/anki\\/export$/"), "导出规则要在位");
});

test("宿主菜单入口：renderMenuEntries 按 menu.label 渲染且停用不出现", async () => {
  const host = await read("src/reader_service/static/plugin-host.js");
  assert.ok(host.includes("renderMenuEntries"), "缺少菜单渲染函数");
  assert.ok(host.includes("plugin.enabled && !plugin.problem"), "停用/损坏插件要过滤");
  assert.ok(host.includes("openWindow(plugin.id)"), "点击要开插件窗口");
  const styles = await read("src/reader_service/static/styles.css");
  assert.ok(
    styles.includes("#reader .toolbar #reader-more-menu .plugin-menu-entry"),
    "菜单项要套三级选择器（32px 方盒溢出的教训）",
  );
});

test("插件页：color-scheme 声明在位（WebView2 白屏教训）", async () => {
  const html = await read("plugins/anki/index.html");
  assert.ok(html.includes('name="color-scheme"'), "缺 color-scheme meta");
  const style = await read("plugins/anki/style.css");
  assert.ok(style.includes('[data-theme="dark"]'), "要支持宿主深色主题");
});
