// 直连真机 WebView2（CDP）复现阅读尺问题
// 用法：node tests-e2e/ruler-webview2.mjs
import { chromium } from "playwright-core";

const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const contexts = browser.contexts();
console.log("contexts:", contexts.length);
const pages = contexts.flatMap((c) => c.pages());
for (const p of pages) console.log("page:", p.url().slice(0, 90));

const page = pages.find((p) => p.url().includes("127.0.0.1") || p.url().includes("localhost"));
if (!page) { console.log("没找到应用页面"); process.exit(1); }
console.log("using:", page.url());

// 回到书库再进一本书（保证干净状态）
await page.bringToFront();
console.log("url now:", page.url().slice(0, 90));

// 如果在阅读器里，先回书库
const back = page.locator("#back-library, .back-button");
if (await back.count() && await back.first().isVisible().catch(() => false)) {
  await back.first().click();
  await page.waitForTimeout(1500);
}
await page.waitForSelector("#book-list .book-grid-title, #book-list .book-card", { timeout: 20000 });
await page.locator("#book-list .book-grid-title, #book-list .book-card").first().click();
await page.waitForTimeout(1200);
const openBtn = page.getByRole("button", { name: /打开 PDF|继续 PDF/ });
if (await openBtn.count()) { await openBtn.click(); }
await page.locator("#reader").waitFor({ state: "visible", timeout: 45000 });
await page.waitForTimeout(3000);
await page.screenshot({ path: "test-results/wv2-before.png" });

// 工具栏几何
const boxes = await page.evaluate(() => {
  const box = (id) => {
    const el = document.getElementById(id);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), w: Math.round(r.width), text: (el.textContent || "").trim().slice(0, 12) };
  };
  return { assistant: box("assistant-toggle"), overlay: box("plugin-overlay-toggle") };
});
console.log("toolbar boxes:", JSON.stringify(boxes));

// 开关阅读尺：先收再开，模拟用户操作
const overlayToggle = page.locator("#plugin-overlay-toggle");
if (await overlayToggle.count() && await overlayToggle.isVisible().catch(() => false)) {
  await overlayToggle.click();          // 收起
  await page.waitForTimeout(1200);
  await page.screenshot({ path: "test-results/wv2-off.png" });
  await overlayToggle.click();          // 再打开
  await page.waitForTimeout(1500);
}
await page.screenshot({ path: "test-results/wv2-after.png" });

const probe = await page.evaluate(() => {
  const frame = document.querySelector(".plugin-overlay-frame");
  let docInfo = null;
  try {
    const doc = frame?.contentDocument;
    if (doc) docInfo = {
      htmlBg: getComputedStyle(doc.documentElement).backgroundColor,
      bodyBg: getComputedStyle(doc.body).backgroundColor,
      ready: doc.readyState,
    };
  } catch (e) { docInfo = "ERR " + e.message; }
  return {
    frames: document.querySelectorAll(".plugin-overlay-frame").length,
    hostHidden: document.getElementById("plugin-overlay-host")?.hidden,
    canvases: document.querySelectorAll("#pages canvas").length,
    docInfo,
  };
});
console.log("probe:", JSON.stringify(probe, null, 1));
await browser.close();
console.log("done");
