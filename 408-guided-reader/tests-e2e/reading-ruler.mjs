// 阅读尺插件（surface: overlay）验收：
//   ① 进阅读器后浮层出现，且与 #viewer 对齐；
//   ② 浮层 iframe 不吃指针事件（不挡选字、划线、翻页）；
//   ③ 左侧拖动条能把横尺上下拖动；
//   ④ 「···」菜单里的开关能收起/恢复；退回书库时浮层不显示。
//
// 用法：node tests-e2e/reading-ruler.mjs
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
const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), "guided-reader-ruler-"));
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
      // 用仓库里的 plugins/ 当随包插件根：这样测的就是真插件目录，不是仿造的
      env: {
        ...process.env,
        PYTHONPATH: path.join(process.cwd(), "src"),
        GUIDED_READER_PLUGINS_DIR: path.join(process.cwd(), "plugins"),
      },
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  service.child.on("exit", (code, sig) => console.log("SVC EXIT:", code, sig));
  service.child.stderr.on("data", (d) => console.log("SVC STDERR:", d.toString().slice(0, 500)));
  page.on("pageerror", (error) => console.log("PAGEEXCEPTION:", String(error).slice(0, 300)));
  page.on("console", (message) => {
    const text = message.text();
    if (text.includes("[ruler]")) console.log("RULER-LOG:", text.slice(0, 200));
    else if (message.type() === "error") console.log("PAGE-ERR:", text.slice(0, 160));
  });

  const token = new URL(url).searchParams.get("token") || "";
  const upload = await page.request.post(new URL("/api/books", url).href, {
    data: await readFile(samplePdf),
    headers: {
      "X-Reader-Token": token,
      "X-File-Name": encodeURIComponent("阅读尺样本.pdf"),
      "Content-Type": "application/pdf",
    },
    timeout: 120_000,
  });
  check(upload.ok(), "样本 PDF 上传成功", `status=${upload.status()}`);

  // 插件注册表里要有阅读尺，且带 overlay 段
  const plugins = await page.request.get(new URL("/api/plugins", url).href, {
    headers: { "X-Reader-Token": token },
  });
  const ruler = (await plugins.json()).plugins.find((item) => item.id === "reading-ruler");
  check(Boolean(ruler), "注册表里有 reading-ruler");
  check(Boolean(ruler?.overlay_url), "带 overlay 入口", ruler?.overlay_url || "");
  check((ruler?.surfaces || []).includes("overlay"), "surface 含 overlay");
  check(ruler?.overlay?.grab?.width === 56, "拖动条宽度 56", JSON.stringify(ruler?.overlay?.grab));

  await page.goto(url, { waitUntil: "domcontentloaded" });
  try {
    await page.waitForSelector("#book-list .book-grid-title, #book-list .book-card", { timeout: 30_000 });
  } catch {
    // 偶发：首屏 fetch 撞上服务忙（服务进程并未退出），重载一次再等
    console.log("DIAG 首屏书库加载失败，重载重试…");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#book-list .book-grid-title, #book-list .book-card", { timeout: 30_000 });
  }

  // 书库阶段不该出现浮层
  const idleHidden = await page.evaluate(() => document.getElementById("plugin-overlay-host")?.hidden ?? true);
  check(idleHidden, "书库页不显示浮层");

  await page.locator("#book-list .book-grid-title").first().click();
  await page.locator("#book-overview").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByRole("button", { name: /打开 PDF|继续 PDF/ }).click();
  await page.locator("#reader").waitFor({ state: "visible", timeout: 45_000 });
  await page.waitForSelector("#plugin-overlay-host:not([hidden])", { timeout: 30_000 });
  await page.waitForTimeout(1_500);

  const geometry = await page.evaluate(() => {
    const host = document.getElementById("plugin-overlay-host");
    const viewer = document.getElementById("viewer");
    const frame = host.querySelector("iframe.plugin-overlay-frame");
    const grab = host.querySelector(".plugin-overlay-grab");
    const hostRect = host.getBoundingClientRect();
    const viewerRect = viewer.getBoundingClientRect();
    const grabRect = grab.getBoundingClientRect();
    return {
      delta: {
        left: Math.abs(hostRect.left - viewerRect.left),
        top: Math.abs(hostRect.top - viewerRect.top),
        width: Math.abs(hostRect.width - viewerRect.width),
        height: Math.abs(hostRect.height - viewerRect.height),
      },
      pointerEvents: getComputedStyle(frame).pointerEvents,
      grabPointerEvents: getComputedStyle(grab).pointerEvents,
      grabWidth: Math.round(grabRect.width),
      grabCenter: { x: grabRect.left + grabRect.width / 2, y: grabRect.top + 120 },
      frameSrc: frame.getAttribute("src") || "",
      deltaAnchorTop: viewerRect.top,
      hostHeight: viewerRect.height,
    };
  });
  check(geometry.delta.left <= 2 && geometry.delta.top <= 2, "浮层与正文左上角对齐", JSON.stringify(geometry.delta));
  check(geometry.delta.width <= 2 && geometry.delta.height <= 2, "浮层与正文同宽高", JSON.stringify(geometry.delta));
  check(geometry.pointerEvents === "none", "浮层 iframe 不吃指针事件（不挡选字/翻页）", geometry.pointerEvents);
  check(geometry.grabPointerEvents === "auto", "左侧拖动条可接收拖动", geometry.grabPointerEvents);
  check(geometry.grabWidth === 56, "拖动条宽度与 manifest 一致", String(geometry.grabWidth));
  check(geometry.frameSrc.includes("/plugins/reading-ruler/overlay.html"), "iframe 载入插件浮层页", geometry.frameSrc);

  const dbg = await page.evaluate(() => {
    const host = document.getElementById("plugin-overlay-host");
    const item = host.querySelector(".plugin-overlay-item");
    const frame = host.querySelector("iframe");
    return {
      host: host.getBoundingClientRect().toJSON(),
      item: item.getBoundingClientRect().toJSON(),
      frameAttr: { w: frame.width, h: frame.height, style: frame.getAttribute("style") },
      dpr: window.devicePixelRatio,
    };
  });
  console.log("DBG", JSON.stringify(dbg));
  const inner = await page.frames().find(f => f.url().includes("reading-ruler")).evaluate(() => ({
    iw: innerWidth, ih: innerHeight, y: (() => { const b = document.getElementById("band"); return b.getBoundingClientRect().top; })(),
  }));
  console.log("INNER", JSON.stringify(inner));
  const frame = page.frameLocator("iframe.plugin-overlay-frame");
  const bandBefore = await frame.locator("#band").boundingBox();
  check(Boolean(bandBefore), "横尺尺带已渲染");
  check(bandBefore.height >= 40 && bandBefore.height <= 52, "尺带高度约 46px", String(bandBefore?.height));
  // 初始位置应在正文中间偏上（45%），不该贴边
  check(bandBefore.y > geometry.deltaAnchorTop + 60 && bandBefore.y < geometry.deltaAnchorTop + geometry.hostHeight * 0.7,
    "初始位置在正文中部偏上", JSON.stringify({ y: Math.round(bandBefore.y), top: geometry.deltaAnchorTop }));

  // 拖左侧拖动条：拖动语义是"指到哪，尺带跟到哪"
  await page.mouse.move(geometry.grabCenter.x, geometry.grabCenter.y);
  await page.mouse.down();
  await page.mouse.move(geometry.grabCenter.x, geometry.grabCenter.y + 60, { steps: 6 });
  await page.mouse.move(geometry.grabCenter.x, geometry.grabCenter.y + 140, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const bandAfter = await frame.locator("#band").boundingBox();
  const targetY = geometry.grabCenter.y + 140 - bandBefore.height / 2;
  check(Math.abs(bandAfter.y - targetY) <= 8, "拖到哪尺带跟到哪", `期望 ${Math.round(targetY)}，实际 ${Math.round(bandAfter.y)}`);

  // 再拖回上方，验证双向
  await page.mouse.move(geometry.grabCenter.x, geometry.grabCenter.y + 140);
  await page.mouse.down();
  await page.mouse.move(geometry.grabCenter.x, geometry.grabCenter.y - 20, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const bandBack = await frame.locator("#band").boundingBox();
  check(bandBack.y < bandAfter.y - 80, "反向拖动也能上移", `${Math.round(bandAfter.y)} → ${Math.round(bandBack.y)}`);

  // 工具栏/更多菜单里的开关（宽屏下菜单项直接内联在工具栏）
  const toggleLabel = await page.locator("#plugin-overlay-toggle").textContent();
  check(Boolean(toggleLabel), "工具栏里有阅读尺开关", String(toggleLabel).trim());
  await page.locator("#plugin-overlay-toggle").click();
  await page.waitForTimeout(400);
  check(await page.evaluate(() => document.getElementById("plugin-overlay-host").hidden), "开关能收起浮层");
  await page.locator("#plugin-overlay-toggle").click();
  await page.waitForSelector("#plugin-overlay-host:not([hidden])", { timeout: 10_000 });
  check(true, "再点一次恢复浮层");

  // 退回书库：浮层收起来
  await page.locator("#back-to-library").click();
  await page.waitForTimeout(800);
  check(await page.evaluate(() => document.getElementById("plugin-overlay-host").hidden), "退回书库后浮层隐藏");

  assert.equal(failures, 0, "存在失败项");
  console.log("PASS  阅读尺浮层验收全部通过");
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  service.child.kill();
  await rm(acceptanceRoot, { recursive: true, force: true }).catch(() => {});
}
