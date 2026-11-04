// 验证 WebView2 原生右键菜单已在页面层禁用：
// 1) 普通区域派发 contextmenu → defaultPrevented === true（原生黑色菜单不再弹出）
// 2) 阅读器的输入控件（页码/搜索）→ defaultPrevented === false（保留系统复制/粘贴菜单）
// 3) 问 AI 面板整块禁用，连追问输入框也不豁免（2026-10-31 用户要求）
// 4) 笔记窗（notes.html，独立文档）整页禁用
// 5) 书页内右键仍能弹应用的摘录工具栏（由 diag-excerpt 全链路覆盖，这里不重复）
//
// 用法：READER_URL=http://127.0.0.1:PORT/?token=XXX node tests-e2e/verify-context-menu.mjs
import { chromium } from "playwright-core";
import { existsSync } from "node:fs";

const chromeCandidates = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];
const executablePath = process.env.READER_CHROMIUM || chromeCandidates.find((item) => existsSync(item));
const url = process.env.READER_URL || "http://127.0.0.1:8902/?token=devfix3";

let ok = true;
const check = (pass, label) => {
  ok = ok && pass;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}`);
};

// 在页面上下文里派发一个可取消的 contextmenu，返回是否被 preventDefault。
// 用字符串传入，避免跨 evaluate 传函数。
const FIRE = `(target) => {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}`;

const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("body", { timeout: 15000 });

  const results = await page.evaluate((fireSource) => {
    const fire = eval(fireSource);
    const probe = (parent, tag = "textarea") => {
      const node = document.createElement(tag);
      (parent || document.body).append(node);
      const prevented = fire(node);
      node.remove();
      return prevented;
    };
    const panel = document.getElementById("assistant-panel");
    const follow = document.getElementById("assistant-question");
    const supplement = document.getElementById("assistant-supplement");
    const turns = document.getElementById("assistant-turns");
    return {
      plain: fire(document.body),
      readerInput: probe(document.body, "input"),
      panelExists: Boolean(panel),
      assistantProbe: panel ? probe(panel) : null,
      assistantInput: follow ? fire(follow) : null,
      assistantSupplement: supplement ? fire(supplement) : null,
      assistantTurns: turns ? fire(turns) : null,
    };
  }, FIRE);

  check(results.plain === true, "空白/普通区域 contextmenu 被拦截（禁用原生菜单）");
  check(results.readerInput === false, "阅读器输入框不拦截（保留系统菜单）");
  check(results.panelExists === true, "问 AI 面板存在");
  check(results.assistantProbe === true, "问 AI 面板里的输入框被拦截（面板整块禁用）");
  check(results.assistantInput === true, "追问输入框 #assistant-question 被拦截");
  check(results.assistantSupplement === true, "补充问题输入框 #assistant-supplement 被拦截");
  check(results.assistantTurns === true, "回答区 #assistant-turns 被拦截");

  // 笔记窗：独立文档，单独打开验证（token 要带过去，否则 401 白页）
  const notesUrl = new URL("notes.html", url);
  const token = new URL(url).searchParams.get("token");
  if (token) notesUrl.searchParams.set("token", token);
  const notesPage = await browser.newPage();
  const notesErrors = [];
  notesPage.on("pageerror", (error) => notesErrors.push(String(error)));
  await notesPage.goto(notesUrl.toString(), { waitUntil: "domcontentloaded" });
  await notesPage.waitForSelector("body", { timeout: 15000 });
  const notes = await notesPage.evaluate((fireSource) => {
    const fire = eval(fireSource);
    const area = document.createElement("textarea");
    document.body.append(area);
    const inArea = fire(area);
    area.remove();
    return { body: fire(document.body), textarea: inArea };
  }, FIRE);
  check(notes.body === true, "笔记窗空白区域被拦截");
  check(notes.textarea === true, "笔记窗输入框也被拦截（整页禁用）");
  check(notesErrors.length === 0, `笔记窗无脚本报错（${notesErrors.join("; ") || "无"}）`);
  await notesPage.close();
} finally {
  await browser.close();
}

if (!ok) process.exit(1);
console.log("ALL PASS");
