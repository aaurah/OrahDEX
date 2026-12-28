import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { isSlowPost, mergeServerTiming, slowPostLogFields } from "../src/lib/requestTiming.mjs";

test("Server-Timing merge and slow-POST classification", () => {
  assert.equal(mergeServerTiming(undefined, "app", 12.4), "app;dur=12");
  assert.equal(mergeServerTiming("app;dur=12", "proxy_ttfb", 3500), "app;dur=12, proxy_ttfb;dur=3500");
  assert.equal(isSlowPost("POST", 3500), true);
  assert.equal(isSlowPost("GET", 9000), false);
  assert.equal(isSlowPost("POST", 100), false);
  assert.deepEqual(
    slowPostLogFields({ method: "POST", path: "/api/rpc/1?key=secret", statusCode: 200, durationMs: 3500.2 }),
    { method: "POST", path: "/api/rpc/1", statusCode: 200, durationMs: 3500 },
  );
});

test("RPC router early-mounted with same guards, not double-mounted", async () => {
  const app = await readFile(new URL("../src/app.ts", import.meta.url), "utf8");
  const index = await readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8");
  assert.match(app, /app\.use\("\/api\/rpc", rejectQueryParamApiKey, apiKeyAuth/);
  assert.match(app, /app\.use\("\/api", quicknodeRouter\)/);
  assert.ok(app.indexOf("app.use(globalLimiter)") < app.indexOf('app.use("/api", quicknodeRouter)'), "global rate limit still applies first");
  assert.doesNotMatch(index, /router\.use\(quicknodeRouter\)/);
});

test("proxy timing and client batching present, Rabby files untouched by design", async () => {
  const proxy = await readFile(new URL("../../bsv-dex/serve-static.mjs", import.meta.url), "utf8");
  const escrow = await readFile(new URL("../../bsv-dex/src/lib/escrow.ts", import.meta.url), "utf8");
  assert.match(proxy, /proxy_ttfb;dur=/);
  assert.match(proxy, /Slow non-GET request \(proxy stage\)/);
  assert.match(escrow, /batch: true/);
  assert.match(escrow, /cacheTime: 30_000/);
});
