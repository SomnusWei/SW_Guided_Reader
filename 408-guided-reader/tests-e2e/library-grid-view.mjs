// 书库视图：默认「表格」（一行 6 列封面网格），切换后跨次启动持久化。
//
// 回归背景（2026-11-01 用户要求）：
//   ① 表格模式 = 封面网格，文件名在封面下方居中，点文件名即打开；
//   ② 书库默认就用该模式；
//   ③ 切换后要真的记住——sidecar 每次启动端口随机（free_port），origin 变了
//      localStorage 就失效，所以真相存在服务端 settings.json 的 library.view，
//      首屏由服务端注入 <html data-library-view>。本脚本因此要**重启服务**验证。
//
// 用法：node tests-e2e/library-grid-view.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const chromeCandidates = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];
const executablePath = process.env.READER_CHROMIUM || chromeCandidates.find((item) => existsSync(item));
if (!executablePath) throw new Error("Set READER_CHROMIUM to Chrome or Edge executable");

const python = process.env.READER_PYTHON || path.join(process.cwd(), ".venv", "Scripts", "python.exe");
const sourcePdf = "D:\\system\\Downloads\\《黄帝内经素问》校释 第二版 上册.pdf";
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-grid-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });
const samplePdf = path.join(acceptanceRoot, "sample.pdf");
spawnSync(python, ["-c", [
  "import sys",
  "from pypdf import PdfReader, PdfWriter",
  "r = PdfReader(sys.argv[1]); w = PdfWriter()",
  "for i in range(min(4, len(r.pages))):",
  "    w.add_page(r.pages[i])",
  "with open(sys.argv[2], 'wb') as f:",
  "    w.write(f)",
].join("\n"), sourcePdf, samplePdf]);

function startService() {
  const child = spawn(
    python,
    ["-m", "reader_service", "--no-open", "--port", "0", "--data-dir", dataDir],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PYTHONPATH: path.join(process.cwd(), "src") },
    },
  );
  let errors = "";
  child.stderr.on("data", (data) => { errors += data.toString(); });
  const url = new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Core Service 没起来 ${errors}`)), 25_000);
    child.once("exit", (code) => reject(new Error(`Core Service 退出 ${code} ${errors}`)));
    child.stdout.on("data", (data) => {
      output += data.toString();
      const match = output.match(/READY (http:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  return { child, url };
}

const services = [];
let browser;
let failures = 0;
const check = (pass, label, extra = "") => {
  if (!pass) failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${extra ? ` — ${extra}` : ""}`);
};
async function stopService() {
  const child = services.pop();
  if (!child) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
}

try {
  const first = startService(); services.push(first.child);
  const url = await first.url;
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const token = new URL(url).searchParams.get("token") || "";
  const up = await page.request.post(new URL("/api/books", url).href, {
    data: await readFile(samplePdf),
    headers: {
      "X-Reader-Token": token,
      "X-File-Name": encodeURIComponent("网格模式样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  check(up.ok(), "样本 PDF 上传成功", `status=${up.status()}`);

  await page.goto(url, { waitUntil: "domcontentloaded" });
  // 1) 默认就是网格（不用切换）
  await page.waitForSelector("#book-list .book-grid", { timeout: 30_000 });
  check(true, "首次进入默认是网格模式");
  const injected = await page.evaluate(() => document.documentElement.dataset.libraryView);
  check(injected === "grid", "服务端注入 data-library-view=grid", String(injected));

  // 2) 6 列 + 结构
  const columns = await page.evaluate(() => {
    const grid = document.querySelector("#book-list .book-grid");
    return getComputedStyle(grid).gridTemplateColumns.split(" ").length;
  });
  check(columns === 6, "网格为 6 列", `columns=${columns}`);
  const card = await page.evaluate(() => {
    const cell = document.querySelector("#book-list .book-grid-cell");
    const cover = cell.querySelector(".book-grid-cover");
    const title = cell.querySelector(".book-grid-title");
    return {
      hasCover: Boolean(cover),
      hasTitle: Boolean(title),
      titleIsButton: title.tagName === "BUTTON",
      titleBelowCover: title.getBoundingClientRect().top >= cover.getBoundingClientRect().bottom,
      titleText: title.textContent.trim(),
      titleCentered: getComputedStyle(title).textAlign === "center",
    };
  });
  check(card.hasCover && card.hasTitle, "卡片含封面与文件名");
  check(card.titleIsButton, "文件名是可点击按钮");
  check(card.titleBelowCover, "文件名位于封面下方");
  check(card.titleCentered, "文件名水平居中");
  check(card.titleText === "网格模式样本", "文件名与书名一致（去掉 .pdf 后缀）", card.titleText);

  // 3) 切到列表 → 立刻生效且写进 settings.json
  await page.getByRole("button", { name: "列表" }).click();
  await page.waitForSelector("#book-list .book-card", { timeout: 10_000 });
  await page.waitForTimeout(800);
  check((await page.locator("#book-list .book-grid").count()) === 0, "切到列表后网格消失");
  const afterList = await page.request.get(new URL("/api/settings/appearance", url).href, {
    headers: { "X-Reader-Token": token },
  });
  check((await afterList.json()).library_view === "list", "服务端已记录 list");

  // 4) 重启服务（端口变化 = origin 变化，localStorage 必然失效）仍记得列表
  await stopService();
  const second = startService(); services.push(second.child);
  const url2 = await second.url;
  check(new URL(url2).port !== new URL(url).port, "新服务换了端口",
    `${new URL(url).port} → ${new URL(url2).port}`);
  await page.goto(url2, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-card", { timeout: 30_000 });
  const afterRestart = await page.evaluate(() => document.documentElement.dataset.libraryView);
  check(afterRestart === "list", "重启后仍是列表模式（不靠 localStorage）", String(afterRestart));

  // 5) 切回表格 → 再次重启仍记得
  await page.getByRole("button", { name: "表格" }).click();
  await page.waitForSelector("#book-list .book-grid", { timeout: 10_000 });
  await page.waitForTimeout(800);
  await stopService();
  const third = startService(); services.push(third.child);
  const url3 = await third.url;
  await page.goto(url3, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#book-list .book-grid", { timeout: 30_000 });
  check(true, "切回网格后再次重启仍是网格");

  // 6) 点文件名 = 打开教材
  await page.locator("#book-list .book-grid-title").first().click();
  await page.waitForTimeout(1_200);
  const opened = await page.evaluate(() => ({
    libraryHidden: document.getElementById("library-home").hidden,
    overviewShown: !document.getElementById("book-overview").hidden,
  }));
  check(opened.libraryHidden && opened.overviewShown, "点击文件名打开教材（总览页出现）");

  assert.equal(failures, 0, "存在失败项");
  console.log("PASS  书库网格模式与视图持久化验收全部通过");
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  while (services.length) await stopService();
  await rm(acceptanceRoot, { recursive: true, force: true }).catch(() => {});
}
