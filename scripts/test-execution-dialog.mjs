/**
 * Offline browser test of the real dialog component with labeled MOCK data.
 * Uses existing esbuild/ws dependencies and the installed Chromium binary.
 * No API, wallet, chain, or production origin is contacted.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "artifacts/api-server/package.json"));
const { build } = require("esbuild");
const { WebSocket } = require("ws");
const profile = await mkdtemp(path.join(tmpdir(), "orahdex-dialog-test-"));
const failures = [];
let chrome;
let server;

function connection(url) {
  const socket = new WebSocket(url);
  let id = 0;
  const pending = new Map();
  socket.on("message", raw => {
    const message = JSON.parse(String(raw));
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  return {
    ready: new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
        pending.set(requestId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

try {
  const output = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { ExecutionTransparencyDialog } from "./components/trading/ExecutionTransparencyDialog";
        const root = createRoot(document.getElementById("root"));
        const hash = "0x" + "12".repeat(32);
        window.actions = [];
        window.scenario = "ready";
        window.draw = (scenario = "ready", open = true) => {
          window.scenario = scenario;
          root.render(<><p id="mock-warning">OFFLINE MOCK FIXTURE — no wallet or transaction</p><button id="background-button">Background</button>
            <ExecutionTransparencyDialog
              open={open} onOpenChange={(value) => {window.actions.push("close:" + value); window.draw(scenario, value);}}
              snapshot={{id:"mock-order",kind:"order",status:"open",symbol:"A8/ETH",side:"sell",orderType:"limit",amountIn:"374.08 A8",amountFilled:"0 A8",escrowAddress:"0x" + "ab".repeat(20)}}
              events={[
                {sequence:1,stage:"escrow_funded",status:"verified",title:"MOCK escrow funding evidence",source:"chain_receipt",txHash:hash,occurredAt:"2026-01-01T00:00:00Z",detail:"Funding is not a completed trade."},
                {sequence:2,stage:"open_awaiting_liquidity",status:"pending",title:"MOCK order awaiting liquidity",source:"backend",occurredAt:"2026-01-01T00:00:01Z"}
              ]}
              loadState={scenario} errorMessage="MOCK unavailable route or connection"
              onDownloadReceipt={() => window.actions.push("download")}
              onRetry={() => window.actions.push("retry")}
            /></>);
        };
        window.draw();
      `,
      resolveDir: path.join(root, "artifacts/bsv-dex/src"),
      loader: "tsx",
    },
    alias: { "@": path.join(root, "artifacts/bsv-dex/src") },
    jsx: "automatic", bundle: true, write: false, format: "iife", platform: "browser",
  });
  const assets = path.join(root, "artifacts/bsv-dex/dist/public/assets");
  // Vite intentionally retains old assets for open clients. Use the current
  // entrypoint's stylesheet, never the first historical filename in assets/.
  const entryHtml = await readFile(path.join(assets, "../index.html"), "utf8");
  const cssName = /href="[^"]*\/assets\/([^"]+\.css)"/.exec(entryHtml)?.[1];
  assert.ok(cssName, "Current build stylesheet must exist");
  const css = await readFile(path.join(assets, cssName), "utf8");
  const html = `<!DOCTYPE html><html class="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body style="background:#000;color:#fff"><div id="root"></div><script>${output.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script></body></html>`;
  server = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(html); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  chrome = spawn(process.env.CHROMIUM_PATH || "chromium", [
    "--headless", "--disable-gpu", "--no-sandbox", "--remote-debugging-port=0",
    "--disable-background-networking", "--disable-component-update", "--no-first-run",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const browserUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error("Chromium did not expose CDP")), 20_000);
    chrome.stderr.on("data", chunk => {
      stderr += String(chunk);
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
    chrome.once("error", reject);
    chrome.once("exit", code => { clearTimeout(timeout); reject(new Error(`Chromium exited ${code}`)); });
  });
  const browser = connection(browserUrl);
  await browser.ready;
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const targets = await (await fetch(browserUrl.replace("ws:", "http:").replace(/\/devtools\/browser\/.*/, "/json/list"))).json();
  const page = connection(targets.find(target => target.id === targetId).webSocketDebuggerUrl);
  await page.ready;
  await page.send("Page.enable");
  async function evaluate(expression) {
    const result = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  }
  async function settle() {
    await evaluate("new Promise(r => setTimeout(r, 180))");
  }
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await page.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: viewport.width < 500 });
    await page.send("Page.navigate", { url: origin });
    for (let i = 0; i < 50; i++) {
      if (await evaluate("!!document.querySelector('[role=dialog]')")) break;
      await settle();
    }
    await settle();
    const result = await evaluate(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const bounds = dialog.getBoundingClientRect();
      return { labeled: !!document.getElementById(dialog.getAttribute("aria-labelledby")),
        described: !!document.getElementById(dialog.getAttribute("aria-describedby")),
        fitsWidth: bounds.left >= -1 && bounds.right <= innerWidth + 1,
        fitsHeight: bounds.top >= -1 && bounds.bottom <= innerHeight + 1,
        hasWarning: dialog.textContent.includes("does not cancel"),
        focusedInside: dialog.contains(document.activeElement),
        footerVisible: dialog.querySelector('[data-testid="button-close-execution-dialog"]').getBoundingClientRect().bottom <= bounds.bottom + 1,
        hasExactAmount: dialog.textContent.includes("374.08 A8") };
    })()`);
    if (!Object.values(result).every(Boolean)) {
      console.error(await evaluate(`(() => { const d=document.querySelector('[role=dialog]'); const r=d.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height,innerHeight,visualHeight:visualViewport.height,computedMaxHeight:getComputedStyle(d).maxHeight,computedTransform:getComputedStyle(d).transform};})()`));
    }
    for (const [name, passed] of Object.entries(result)) assert.equal(passed, true, `${viewport.width}px: ${name}`);
    await evaluate("document.querySelector('[data-testid=button-download-execution-receipt]').click()");
    assert.equal(await evaluate("window.actions.includes('download')"), true);
    for (const scenario of ["loading", "error", "unsupported"]) {
      await evaluate(`window.draw("${scenario}")`); await settle();
      assert.equal(await evaluate(`!!document.querySelector('[data-testid=state-execution-${scenario}]')`), true);
      assert.equal(await evaluate("document.querySelector('[data-testid=button-download-execution-receipt]').disabled"), true);
    }
    await evaluate('window.draw("error")'); await settle();
    await evaluate("document.querySelector('[data-testid=button-retry-execution]').click()");
    assert.equal(await evaluate("window.actions.includes('retry')"), true);
    await evaluate('window.draw("ready")'); await settle();
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    assert.equal(await evaluate("document.querySelector('[role=dialog]').contains(document.activeElement)"), true);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await settle();
    assert.equal(await evaluate("!!document.querySelector('[role=dialog]')"), false);
    assert.equal(await evaluate("window.actions.includes('close:false')"), true);
    console.log(`PASS offline MOCK dialog: ${viewport.width}×${viewport.height}, sizing, exact values, a11y labels/focus, states, receipt callback, retry, Escape and close`);
  }
  page.close(); browser.close();
} catch (error) {
  failures.push(error);
  console.error(error);
} finally {
  if (chrome) { chrome.kill("SIGTERM"); await new Promise(resolve => { chrome.once("exit", resolve); setTimeout(resolve, 2000).unref(); }); }
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
if (failures.length) process.exitCode = 1;
