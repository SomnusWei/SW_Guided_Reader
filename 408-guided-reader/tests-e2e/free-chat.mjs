// 自由提问的界面验收（离线）：不选任何文字，点「问 AI」就能直接提问。
//
// 这里刻意不连真实模型：`/assistant/ask` 被页面级路由截住，只检查请求体
// 是否真的是 FREE_CHAT、有没有误带选区起止点；随后故意回一个 400，
// 顺带验证「失败后问题不会被清空」这条降级路径。
//
// 用法：node tests-e2e/free-chat.mjs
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

const python = process.env.READER_PYTHON
  || path.join(process.cwd(), ".venv", "Scripts", "python.exe");
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-free-chat-"));
const dataDir = path.join(acceptanceRoot, "data");
await mkdir(dataDir, { recursive: true });
await mkdir(path.resolve("test-results"), { recursive: true });

// 抽 2 页做样本：整本 558 页会让后台 OCR 长时间占 CPU，界面验收不需要。
const samplePdf = path.join(acceptanceRoot, "sample.pdf");
const extracted = spawnSync(python, ["-c", `
import sys
from pypdf import PdfReader, PdfWriter
r = PdfReader(sys.argv[1]); w = PdfWriter()
for i in range(min(2, len(r.pages))): w.add_page(r.pages[i])
with open(sys.argv[2], "wb") as f: w.write(f)
`, sourcePdf, samplePdf], { encoding: "utf-8" });
if (extracted.status !== 0) {
  console.log(`SKIP  抽页失败：${extracted.stderr}`);
  process.exit(0);
}

function startService() {
  const python = process.env.READER_PYTHON
    || path.join(process.cwd(), ".venv", "Scripts", "python.exe");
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
      // HTTP 头只能是 latin-1，中文文件名先 percent-encode（服务端会 unquote）
      "X-File-Name": encodeURIComponent("自由提问样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  if (!upload.ok()) throw new Error(`上传样本失败：${upload.status()} ${await upload.text()}`);

  const seen = [];
  await page.route("**/assistant/ask", async (route) => {
    const request = route.request();
    seen.push(JSON.parse(request.postData() || "{}"));
    // 故意失败：只验证"请求发对了"和"失败时问题不丢"，不消耗真实模型。
    // 用 500 而不是 400：400 会被前端的"技能失效"启发式接管，反而测不到普通失败。
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ code: "PROVIDER_UNAVAILABLE", error: "离线验收：故意失败" }),
    });
  });

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".book-card", { timeout: 30_000 });
  await page.locator(".book-card .book-open").first().click();
  await page.locator(".overview-book-heading .primary-action").click();
  await page.locator("#reader").waitFor({ state: "visible" });
  await page.locator(".page canvas").first().waitFor({ state: "visible", timeout: 30_000 });

  const toggle = page.locator("#assistant-toggle");
  await toggle.waitFor({ state: "visible", timeout: 10_000 });
  check(true, "打开书后「问 AI」入口直接可见（不需要先选文字）");

  await toggle.click();
  const free = page.locator("#assistant-free-turn");
  await free.waitFor({ state: "visible", timeout: 10_000 });
  check(true, "点开面板即出现自由提问输入框");

  const input = page.locator("#assistant-free-question");
  const placeholder = await input.getAttribute("placeholder");
  check((placeholder || "").includes("不必先选中文字"), "输入框说明了可以不选文字", placeholder);

  const focusedId = await page.evaluate(() => document.activeElement?.id || "");
  check(focusedId === "assistant-free-question", "打开即可直接打字（焦点已在输入框）", focusedId);

  const skillVisible = await page.locator("#assistant-free-turn #assistant-skill").isVisible().catch(() => false);
  check(skillVisible, "自由提问也能选技能");

  const question = "这一章最该先记住什么？";
  await input.fill(question);
  await page.locator("#assistant-free-send").click();
  await page.waitForTimeout(1500);

  check(seen.length === 1, "只发出一条请求", `实际 ${seen.length}`);
  const body = seen[0] || {};
  check(body.source_kind === "FREE_CHAT", "请求体 source_kind = FREE_CHAT", String(body.source_kind));
  check(body.question === question, "问题原样发送", String(body.question));
  check(!("start" in body) && !("end" in body), "没有误带选区起止点");
  check(Number.isInteger(body.pdf_page_index), "带上了当前页作为语境定位", String(body.pdf_page_index));
  check(typeof body.reader_session_id === "string" && body.reader_session_id.length > 8, "带上了读者会话 id");

  const stillVisible = await free.isVisible();
  const stillTyped = await input.inputValue();
  check(stillVisible, "失败后输入框回到原位（不会把人卡在错误里）");
  check(stillTyped === question, "失败后问题没被清空", stillTyped);
  const errorShown = await page.locator("#assistant-turns .assistant-error, #assistant-turns .assistant-stream-error").count();
  check(errorShown > 0, "给出了失败提示", `节点数 ${errorShown}`);

  await page.screenshot({ path: "test-results/free-chat.png", fullPage: false });
} finally {
  await browser?.close();
  if (service.child.exitCode === null) {
    service.child.kill();
    await new Promise((resolve) => service.child.once("exit", resolve));
  }
  await rm(acceptanceRoot, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} 项失败` : "\nALL PASS");
process.exit(failures ? 1 : 0);
