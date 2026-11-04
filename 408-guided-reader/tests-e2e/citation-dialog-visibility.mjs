// 出处弹窗（教材原文）关着时必须不可见。
//
// 回归背景（2026-10-31 真机反馈）：.citation-dialog 的 display:flex 顶掉了浏览器
// 「未打开的 dialog 不显示」的默认规则，关着的弹窗以绝对定位常驻页面顶部，
// 从书库进总览时看起来像凭空多出一个空的「教材原文」窗口。
//
// 用法：node tests-e2e/citation-dialog-visibility.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-dialog-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });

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

const service = startService();
let browser;
let failures = 0;
const check = (pass, label, extra = "") => {
  if (!pass) failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${extra ? ` — ${extra}` : ""}`);
};

try {
  const url = await service.url;
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".book-card, #library-home", { timeout: 30_000 });

  // 1) 初始页面上，关着的出处弹窗必须不渲染任何盒子
  const hiddenState = await page.evaluate(() => {
    const dialog = document.getElementById("citation-dialog");
    const style = getComputedStyle(dialog);
    return { open: dialog.open, display: style.display, rect: dialog.getBoundingClientRect() };
  });
  check(hiddenState.open === false, "弹窗初始为关闭态");
  check(hiddenState.display === "none", "关闭态 display:none（不被 display:flex 顶掉）");
  check(hiddenState.rect.width === 0 && hiddenState.rect.height === 0,
    "关闭态不占布局盒子", JSON.stringify(hiddenState.rect));

  // 2) showModal 打开后可见、可读，且为纵向 flex 布局
  await page.evaluate(() => document.getElementById("citation-dialog").showModal());
  const openState = await page.evaluate(() => {
    const dialog = document.getElementById("citation-dialog");
    const style = getComputedStyle(dialog);
    return { open: dialog.open, display: style.display, flexDirection: style.flexDirection };
  });
  check(openState.open === true && openState.display === "flex", "打开后正常显示");
  check(openState.flexDirection === "column", "打开后保持纵向 flex 布局");

  // 3) 关闭后再次不可见
  await page.evaluate(() => document.getElementById("citation-dialog").close());
  const closedAgain = await page.evaluate(() => getComputedStyle(document.getElementById("citation-dialog")).display);
  check(closedAgain === "none", "关闭后再次 display:none");

  assert.equal(failures, 0, "存在失败项");
  console.log("PASS  citation-dialog 可见性验收全部通过");
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  service.child.kill();
  await rm(acceptanceRoot, { recursive: true, force: true }).catch(() => {});
}
