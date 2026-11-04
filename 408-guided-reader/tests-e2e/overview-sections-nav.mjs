// 总览页（BOOK OVERVIEW）回归：2.0 已删除知识点/学习地图（KP），
// 总览右侧必须退化为纯小节导航，不得再请求 knowledge-map / learning，
// 也就不得再出现「Not found. 重试」（2026-10-31 真机反馈）。
//
// 用法：node tests-e2e/overview-sections-nav.mjs
// 没装样本 PDF 时用 READER_PDF 指定；都没有就跳过，不会去动用户真实书库。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const sourcePdf = process.env.READER_PDF || "D:\\system\\Downloads\\《黄帝内经素问》校释 第二版 上册.pdf";
const chromeCandidates = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];
const executablePath = process.env.READER_CHROMIUM || chromeCandidates.find((item) => existsSync(item));
if (!executablePath) throw new Error("Set READER_CHROMIUM to Chrome or Edge executable");
if (!existsSync(sourcePdf)) {
  console.log(`SKIP  找不到样本 PDF：${sourcePdf}`);
  process.exit(0);
}

const python = process.env.READER_PYTHON || path.join(process.cwd(), ".venv", "Scripts", "python.exe");
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-overview-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });

const samplePdf = path.join(acceptanceRoot, "sample.pdf");
const extracted = spawnSync(python, ["-c", `
import sys
from pypdf import PdfReader, PdfWriter
r = PdfReader(sys.argv[1]); w = PdfWriter()
for i in range(min(4, len(r.pages))): w.add_page(r.pages[i])
with open(sys.argv[2], "wb") as f: w.write(f)
`, sourcePdf, samplePdf], { encoding: "utf-8" });
if (extracted.status !== 0) {
  console.log(`SKIP  抽页失败：${extracted.stderr}`);
  process.exit(0);
}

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

  const token = new URL(url).searchParams.get("token") || "";
  const upload = await page.request.post(new URL("/api/books", url).href, {
    data: await readFile(samplePdf),
    headers: {
      "X-Reader-Token": token,
      "X-File-Name": encodeURIComponent("总览回归样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  if (!upload.ok()) throw new Error(`上传样本失败：${upload.status()} ${await upload.text()}`);

  // 记录所有 knowledge-map / learning 请求：一个都不许发
  const forbiddenRequests = [];
  await page.route("**/knowledge-map*", (route) => {
    forbiddenRequests.push(route.request().url());
    return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
  });
  await page.route("**/learning*", (route) => {
    forbiddenRequests.push(route.request().url());
    return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
  });

  service.child.stderr.on("data", (d) => console.log("SVC STDERR:", d.toString().slice(0, 400)));
  service.child.on("exit", (code, sig) => console.log("SVC EXIT:", code, sig));
  page.on("pageerror", (e) => console.log("PAGEEXCEPTION:", String(e).slice(0, 300)));

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".book-card", { timeout: 30_000 });
  await page.locator(".book-card .book-open").first().click();

  // 总览出现（不进阅读器）
  await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30_000 });
  check(true, "从书库打开教材进入总览页");

  // 等地图区稳定（不再有「正在读取」类文案）
  await page.waitForTimeout(2500);

  const mapState = await page.evaluate(() => {
    const map = document.querySelector(".overview-map");
    return {
      text: (map?.textContent || "").trim(),
      hasLocalError: !!document.querySelector(".overview-map .local-error"),
      sections: document.querySelectorAll(".overview-section").length,
    };
  });
  check(!mapState.hasLocalError, "总览地图区没有「Not found. 重试」错误", mapState.text.slice(0, 60));
  check(!/Not found/i.test(mapState.text), "页面文案不含 Not found", mapState.text.slice(0, 60));
  check(forbiddenRequests.length === 0, "没有发出 knowledge-map / learning 请求",
    forbiddenRequests.join(", "));

  // 小节导航可用（样本 PDF 无目录时也应给出可理解的空态而不是报错）
  check(mapState.text.length > 0, "地图区有内容（章节标题或空态说明）", mapState.text.slice(0, 80));

  // 继续 PDF 按钮存在
  const resumeText = await page.locator(".overview-book-heading .primary-action").textContent();
  check(/PDF|打开/.test(resumeText || ""), "「继续 PDF」入口正常", resumeText);

  // 出处弹窗关着时同样不可见（与 citation-dialog-visibility 互为补充）
  const dialogDisplay = await page.evaluate(() => getComputedStyle(document.getElementById("citation-dialog")).display);
  check(dialogDisplay === "none", "总览页顶部没有凭空出现的「教材原文」弹窗", dialogDisplay);

  await page.screenshot({ path: "test-results/overview-sections-nav.png", fullPage: false });
  assert.equal(failures, 0, "存在失败项");
  console.log("PASS  总览页回归全部通过");
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (service.child.exitCode === null) {
    service.child.kill();
    await new Promise((resolve) => service.child.once("exit", resolve));
  }
  await rm(acceptanceRoot, { recursive: true, force: true }).catch(() => {});
}
