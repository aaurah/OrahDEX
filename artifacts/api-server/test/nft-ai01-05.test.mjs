import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import express from "express";
import cors from "cors";

const nodeRequire = createRequire(import.meta.url);
async function loadModule(relPath) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText,
    {
      exports, Buffer, URL, console, process: { env: {} }, setTimeout, clearTimeout, AbortSignal,
      require(name) {
        if (name.startsWith("node:")) return nodeRequire(name);
        if (name === "cors") return cors;
        if (name === "./aiCloudSpendCap.js") return spendCapLib;
        throw new Error(`unexpected require ${name}`);
      },
    },
  );
  return exports;
}

const spendCapLib = await loadModule("../src/lib/aiCloudSpendCap.ts");
const lib = await loadModule("../src/lib/nftAiGenerator.ts");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("ai01-05")]);
const ADDR = "0x1111111111111111111111111111111111111111";
const ADDR2 = "0x2222222222222222222222222222222222222222";
const okFlux = async () => ({
  ok: true,
  json: async () => ({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}` }] }),
});

function cfg(over = {}) {
  return {
    enabled: true, ollamaUrl: "http://127.0.0.1:11434", ollamaModel: "x", ollamaTimeoutMs: 100,
    imageCmd: "/fake/generate.sh", imageTimeoutMs: 1000, jobTtlMs: 3_600_000, maxQueue: 8,
    rateLimitWindowMs: 600_000, rateLimitPerAddress: 99, rateLimitPerIp: 99,
    cloudDailyCapPerAddress: 99, cloudDailyCapPerIp: 99, cloudRateLimitPerAddress: 99,
    cloudGlobalDailyCapUsd: 5, ...over,
  };
}
function fakeSpendStore() {
  const calls = [];
  const spentByDay = new Map();
  return {
    calls, spentByDay,
    async reserve({ day, costUsd, capUsd }) {
      calls.push({ day, costUsd, capUsd });
      const spent = spentByDay.get(day) ?? 0;
      if (spent + costUsd > capUsd) return false;
      spentByDay.set(day, spent + costUsd);
      return true;
    },
  };
}
function fakeJobStore() {
  const rows = new Map();
  return {
    rows,
    async create(job) {
      if (rows.has(job.id)) return false;
      rows.set(job.id, structuredClone(job));
      return true;
    },
    async update(job, expectedStatuses) {
      const existing = rows.get(job.id);
      if (!existing) return false;
      if (["done", "error"].includes(existing.status) && existing.status !== job.status) return false;
      if (expectedStatuses && !expectedStatuses.includes(existing.status)) return false;
      rows.set(job.id, structuredClone(job));
      return true;
    },
    async get(id) { const j = rows.get(id); return j ? structuredClone(j) : null; },
    async claim(id) {
      const j = rows.get(id);
      if (!j || j.status !== "queued") return false;
      j.status = "generating";
      return true;
    },
    async listQueued(limit) {
      return [...rows.values()].filter((j) => j.status === "queued")
        .sort((a, b) => a.createdAtMs - b.createdAtMs).slice(0, limit)
        .map((j) => structuredClone(j));
    },
    async pruneExpired(nowMs) {
      let n = 0;
      for (const [id, j] of rows) {
        if (j.expiresAtMs <= nowMs && (j.status === "done" || j.status === "error")) {
          rows.delete(id); n++;
        }
      }
      return n;
    },
    async failStale(cutoffMs) {
      let n = 0;
      for (const j of rows.values()) {
        if (j.expiresAtMs <= cutoffMs && ["queued", "enhancing", "generating"].includes(j.status)) {
          j.status = "error"; j.error = "Generation was interrupted. Please try again."; n++;
        }
      }
      return n;
    },
  };
}
function gen(config, fetchFn, deps = {}) {
  return lib.createNftAiGenerator(cfg(config), {
    accessFn: () => true, fetchFn, execFileFn: async () => {}, readFileFn: () => PNG,
    unlinkFn: () => {}, tmpDir: "/tmp", randomSeed: () => 7,
    cloudSpendStore: fakeSpendStore(), ...deps,
  });
}
async function waitJob(g, id, address = ADDR) {
  for (let i = 0; i < 400; i++) {
    const j = await g.getJobAsync(id, address);
    if (j && (j.status === "done" || j.status === "error")) return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("job stuck");
}

/* AI01 — CORS poll header */
test("AI01: authorized-origin preflight allows x-nft-ai-poll-token; preview stays read-only", async () => {
  const { STANDARD_CORS_ALLOWED_HEADERS } = await loadModule("../src/lib/corsOrigins.ts");
  const { githubPreviewAccess, GITHUB_PREVIEW_ORIGIN } = await loadModule("../src/lib/githubPreviewAccess.ts");
  assert.ok(STANDARD_CORS_ALLOWED_HEADERS.includes("x-nft-ai-poll-token"));
  const app = express();
  app.use(githubPreviewAccess);
  const standardCors = cors({
    origin: ["https://orahdex.com"],
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: [...STANDARD_CORS_ALLOWED_HEADERS],
    credentials: true,
  });
  app.use((req, res, next) => (req.headers.origin === GITHUB_PREVIEW_ORIGIN ? next() : standardCors(req, res, next)));
  app.get("/api/nft/ai/generate/:jobId", (req, res) =>
    res.json({ tokenSeen: req.header("x-nft-ai-poll-token") === "tok" }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const preflight = await fetch(`${base}/api/nft/ai/generate/job-1?address=${ADDR}`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://orahdex.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-nft-ai-poll-token",
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-nft-ai-poll-token/i);
    const poll = await fetch(`${base}/api/nft/ai/generate/job-1?address=${ADDR}`, {
      headers: { Origin: "https://orahdex.com", "x-nft-ai-poll-token": "tok" },
    });
    assert.equal(poll.status, 200);
    assert.equal((await poll.json()).tokenSeen, true);
    // GitHub Pages preview boundary is not relaxed by AI01.
    const preview = await fetch(`${base}/api/nft/ai/generate/job-1?address=${ADDR}`, {
      headers: { Origin: GITHUB_PREVIEW_ORIGIN, "x-nft-ai-poll-token": "tok" },
    });
    assert.equal(preview.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* AI02 — priced allowlist + conservative reserve */
test("AI02: unknown-pricing models are rejected before reserve/fetch; priced models reserve conservatively", async () => {
  let fetches = 0;
  const counting = async () => { fetches++; return okFlux(); };
  for (const [provider, over] of [
    ["flux", { falApiKey: "k", fluxModel: "fal-ai/flux-pro/ultra" }],
    ["openai", { openaiApiKey: "k", openaiImageModel: "gpt-image-next" }],
    ["ideogram", { ideogramApiKey: "k", ideogramModel: "ideogram-9" }],
  ]) {
    const store = fakeSpendStore();
    const g = gen(over, counting, { cloudSpendStore: store });
    const avail = g.availability(provider);
    assert.equal(avail.available, false, provider);
    assert.equal(avail.reasonCode, "CLOUD_MODEL_UNPRICED", provider);
    assert.equal(g.availability().providers[provider], false, provider);
    await assert.rejects(
      () => g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider }),
      (e) => e.status === 503 && e.code === "CLOUD_MODEL_UNPRICED",
    );
    assert.equal(store.calls.length, 0, provider);
  }
  assert.equal(fetches, 0);
  // Env-configured unknown model is preserved and rejected, not silently
  // swapped for a priced default.
  const envCfg = lib.nftAiConfigFromEnv({ NFT_FLUX_MODEL: "some/expensive-model" });
  assert.equal(envCfg.fluxModel, "some/expensive-model");
  assert.equal(lib.isPricedCloudModel(envCfg, "flux"), false);
  assert.equal(lib.isPricedCloudModel({}, "flux"), true);

  // Conservative reserve = 2x estimate, rounded up to the cent.
  assert.equal(lib.conservativeReserveUsd("flux", "high", "1024x1024"), 0.1);
  assert.equal(lib.conservativeReserveUsd("ideogram", "high", "1024x1024"), 0.2);
  assert.ok(lib.conservativeReserveUsd("openai", "high", "1536x1024") >
    lib.estimateNftImageCostUsd("openai", "high", "1536x1024"));
  assert.equal(lib.conservativeReserveUsd("termux", "high", "1024x1024"), 0);

  const store = fakeSpendStore();
  const g = gen({ falApiKey: "k" }, counting, { cloudSpendStore: store });
  const sub = await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" });
  assert.equal(sub.estimatedCostUsd, 0.05);
  assert.equal(sub.reservedCostUsd, 0.1);
  assert.equal(store.calls[0].costUsd, 0.1);
  assert.equal((await waitJob(g, sub.jobId)).status, "done");
});

/* AI03 — execution-day budget revalidation */
test("AI03: queued job executing next UTC day reserves execution day; exhausted execution day blocks provider", async () => {
  const day1 = Date.UTC(2026, 11, 20, 23, 59, 0);
  const day2 = Date.UTC(2026, 11, 21, 0, 1, 0);
  let clock = day1;
  let releaseFirst;
  let fetches = 0;
  const blocking = async () => {
    fetches++;
    if (fetches === 1) await new Promise((r) => { releaseFirst = r; });
    return okFlux();
  };
  const store = fakeSpendStore();
  const g = gen({ falApiKey: "k" }, blocking, { cloudSpendStore: store, now: () => clock });
  const first = await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "first fox", style: "anime", provider: "flux" });
  const second = await g.submitAsync({ address: ADDR2, ip: "2.2.2.2", prompt: "second fox", style: "anime", provider: "flux" });
  clock = day2; // second job is still queued behind the first
  releaseFirst();
  assert.equal((await waitJob(g, first.jobId)).status, "done");
  assert.equal((await waitJob(g, second.jobId, ADDR2)).status, "done");
  assert.equal(fetches, 2);
  // Submit-day reservations for both, plus execution-day for the second.
  assert.deepEqual(store.calls.map((c) => c.day), ["2026-12-20", "2026-12-20", "2026-12-21"]);

  // Negative control: execution day already at cap => no provider call.
  clock = day1;
  fetches = 0;
  const capped = fakeSpendStore();
  capped.spentByDay.set("2026-12-21", 5);
  const g2 = gen({ falApiKey: "k" }, blocking, { cloudSpendStore: capped, now: () => clock });
  const a = await g2.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "first fox", style: "anime", provider: "flux" });
  const b = await g2.submitAsync({ address: ADDR2, ip: "2.2.2.2", prompt: "second fox", style: "anime", provider: "flux" });
  clock = day2;
  releaseFirst();
  assert.equal((await waitJob(g2, a.jobId)).status, "done");
  const bJob = await waitJob(g2, b.jobId, ADDR2);
  assert.equal(bJob.status, "error");
  assert.match(bJob.error, /budget reached/i);
  assert.equal(fetches, 1, "provider must not be called past execution-day cap");
});

/* AI04 — persisted jobs / poll-token hashes */
test("AI04: job + hashed poll token persist across instances and restart; raw token never stored", async () => {
  const jobStore = fakeJobStore();
  const spend = fakeSpendStore();
  let release;
  let fetches = 0;
  const blocking = async () => {
    fetches++;
    await new Promise((r) => { release = r; });
    return okFlux();
  };
  const g1 = gen({ falApiKey: "k" }, blocking, { cloudSpendStore: spend, jobStore });
  const sub = await g1.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" });
  const persisted = jobStore.rows.get(sub.jobId);
  assert.ok(persisted, "job persisted at submit");
  assert.equal(persisted.owner, ADDR);
  assert.match(persisted.pollTokenHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(persisted).includes(sub.pollToken), "raw poll token must not be persisted");
  assert.equal(persisted.reservedCostUsd, 0.1);
  assert.ok(persisted.reservedDay);

  // Poll routed to another instance while still running.
  const g2 = gen({ falApiKey: "k" }, okFlux, { cloudSpendStore: spend, jobStore });
  assert.equal(await g2.verifyPollTokenAsync(sub.jobId, ADDR, sub.pollToken), true);
  assert.equal(await g2.verifyPollTokenAsync(sub.jobId, ADDR, "wrong"), false);
  assert.equal(await g2.verifyPollTokenAsync(sub.jobId, ADDR2, sub.pollToken), false);
  const running = await g2.getJobAsync(sub.jobId, ADDR);
  assert.ok(["queued", "generating"].includes(running.status));
  assert.equal(await g2.getJobAsync(sub.jobId, ADDR2), null);

  release();
  assert.equal((await waitJob(g1, sub.jobId)).status, "done");
  // Restart: a fresh instance serves the persisted result.
  const g3 = gen({ falApiKey: "k" }, okFlux, { cloudSpendStore: spend, jobStore });
  const done = await g3.getJobAsync(sub.jobId, ADDR);
  assert.equal(done.status, "done");
  assert.match(done.result.imageDataUri, /^data:image\/png;base64,/);
  assert.equal(done.pollToken, undefined);
  assert.equal(fetches, 1);
});

test("AI04: queued persisted job is recovered once; concurrent recovery cannot double-execute", async () => {
  const jobStore = fakeJobStore();
  const spend = fakeSpendStore();
  const nowMs = Date.now();
  await jobStore.create({
    id: "recovered-1", owner: ADDR, prompt: "a fox", style: "anime", provider: "flux",
    quality: "high", size: "1024x1024", seed: 7, status: "queued",
    pollTokenHash: "a".repeat(64), estimatedCostUsd: 0.05, reservedCostUsd: 0.1,
    reservedDay: new Date(nowMs).toISOString().slice(0, 10),
    createdAtMs: nowMs, expiresAtMs: nowMs + 3_600_000,
  });
  let fetches = 0;
  const counting = async () => { fetches++; return okFlux(); };
  const g1 = gen({ falApiKey: "k" }, counting, { cloudSpendStore: spend, jobStore });
  const g2 = gen({ falApiKey: "k" }, counting, { cloudSpendStore: spend, jobStore });
  await Promise.all([g1.recoverPersistedJobs(), g2.recoverPersistedJobs()]);
  const job = await waitJob(g1, "recovered-1");
  assert.equal(job.status, "done");
  assert.equal(fetches, 1, "claim must prevent double paid execution");
});

test("AI04: persistence failure and sync submit fail closed when job store is wired", async () => {
  let fetches = 0;
  const counting = async () => { fetches++; return okFlux(); };
  const down = {
    create: async () => { throw new Error("db down"); },
    update: async () => {}, get: async () => null, claim: async () => true,
    listQueued: async () => [], pruneExpired: async () => 0, failStale: async () => 0,
  };
  const g = gen({ falApiKey: "k" }, counting, { jobStore: down });
  await assert.rejects(
    () => g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.status === 503 && e.code === "JOB_PERSISTENCE_UNAVAILABLE",
  );
  assert.throws(
    () => g.submit({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime" }),
    (e) => e.code === "JOB_PERSISTENCE_UNAVAILABLE",
  );
  assert.equal(fetches, 0);
});

test("AI04: DB job store SQL — hash-only, atomic claim, queued recovery, prune", async () => {
  const storeLib = await loadModule("../src/lib/aiJobStore.ts");
  const queries = [];
  let rows = [];
  const client = {
    async query(text, params) {
      queries.push({ text, params });
      if (/CREATE TABLE|CREATE INDEX/.test(text)) return { rows: [] };
      if (/RETURNING id/.test(text)) return { rows: [{ id: "job-1" }] };
      if (/DELETE/.test(text)) return { rows: [], rowCount: 3 };
      return { rows };
    },
  };
  const store = storeLib.createDbAiJobStore(client);
  const job = {
    id: "job-1", owner: ADDR, prompt: "a fox", style: "anime", provider: "flux",
    quality: "high", size: "1024x1024", seed: 7, status: "queued",
    pollTokenHash: "b".repeat(64), estimatedCostUsd: 0.05, reservedCostUsd: 0.1,
    reservedDay: "2026-12-20", createdAtMs: Date.UTC(2026, 11, 20), expiresAtMs: Date.UTC(2026, 11, 20, 1),
  };
  await store.create(job);
  const insert = queries.find((q) => /INSERT INTO ai_generation_jobs/.test(q.text));
  assert.match(insert.text, /ON CONFLICT \(id\) DO NOTHING/);
  assert.ok(insert.params.includes("b".repeat(64)));
  assert.ok(insert.params.includes(100000), "reserved micros persisted");
  assert.equal(await store.claim("job-1"), true);
  const claim = queries.find((q) => /UPDATE ai_generation_jobs/.test(q.text));
  assert.match(claim.text, /status = 'generating'/);
  assert.match(claim.text, /WHERE id = \$1 AND status = 'queued'/);
  rows = [{
    id: "job-1", owner: ADDR, prompt: "a fox", style: "anime", provider: "flux",
    quality: "high", size: "1024x1024", seed: 7, status: "done",
    poll_token_hash: "b".repeat(64), estimated_cost_micros: 50000, reserved_cost_micros: 100000,
    reserved_day: "2026-12-20", metadata_source: "fallback",
    result_image_data_uri: "data:image/png;base64,AA==",
    result_metadata: { title: "Fox", description: "d", enhancedPrompt: "p", traits: [] },
    error: null, created_at: "2026-12-20T00:00:00.000Z", expires_at: "2026-12-20T01:00:00.000Z",
  }];
  const loaded = await store.get("job-1");
  assert.equal(loaded.status, "done");
  assert.equal(loaded.reservedCostUsd, 0.1);
  assert.equal(loaded.reservedDay, "2026-12-20");
  assert.equal(loaded.result.metadata.title, "Fox");
  assert.equal(await store.pruneExpired(Date.UTC(2026, 11, 21)), 3);
});

test("AI04: terminal persistence is retried, result retained locally, stale writers cannot overwrite done", async () => {
  const jobStore = fakeJobStore();
  const realUpdate = jobStore.update.bind(jobStore);
  let terminalFailures = 2;
  jobStore.update = async (job, expected) => {
    if (job.status === "done" && terminalFailures > 0) {
      terminalFailures--;
      throw new Error("db down");
    }
    return realUpdate(job, expected);
  };
  const g = gen({ falApiKey: "k" }, okFlux, { jobStore });
  const sub = await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" });
  const done = await waitJob(g, sub.jobId);
  assert.equal(done.status, "done");
  assert.match(done.result.imageDataUri, /^data:image\/png;base64,/);
  // Retries eventually landed the terminal state in shared storage:
  // a fresh instance (restart) serves the paid result.
  for (let i = 0; i < 100 && jobStore.rows.get(sub.jobId)?.status !== "done"; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(jobStore.rows.get(sub.jobId).status, "done");
  const g2 = gen({ falApiKey: "k" }, okFlux, { jobStore });
  assert.equal((await g2.getJobAsync(sub.jobId, ADDR)).status, "done");
  // Stale writer: an old generating/error snapshot cannot clobber done.
  const stale = { ...jobStore.rows.get(sub.jobId), status: "error", error: "stale", result: undefined };
  assert.equal(await jobStore.update(stale, ["queued", "enhancing", "generating", "error"]), false);
  assert.equal(jobStore.rows.get(sub.jobId).status, "done");
  assert.ok(jobStore.rows.get(sub.jobId).result);
});

test("AI04: pre-provider persistence failure aborts before the paid call", async () => {
  const jobStore = fakeJobStore();
  const realUpdate = jobStore.update.bind(jobStore);
  jobStore.update = async (job, expected) => {
    if (job.status === "generating") throw new Error("db down");
    return realUpdate(job, expected);
  };
  let fetches = 0;
  const counting = async () => { fetches++; return okFlux(); };
  const g = gen({ falApiKey: "k" }, counting, { jobStore });
  const sub = await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" });
  const job = await waitJob(g, sub.jobId);
  assert.equal(job.status, "error");
  assert.equal(fetches, 0, "provider must not be paid when durable state cannot be written");
});

test("AI04: reservation + job creation are transactional; cap refusal writes nothing", async () => {
  const jobStore = fakeJobStore();
  const spend = fakeSpendStore();
  let txCalls = 0;
  jobStore.createWithReservation = async (job, reservation) => {
    txCalls++;
    if (reservation.costUsd > reservation.capUsd) return false;
    if (jobStore.rows.has(job.id)) throw new Error("job id already exists");
    jobStore.rows.set(job.id, structuredClone(job));
    return true;
  };
  const g = gen({ falApiKey: "k" }, okFlux, { jobStore, cloudSpendStore: spend });
  const sub = await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" });
  assert.equal(txCalls, 1);
  assert.equal(spend.calls.length, 0, "separate reserve must not run alongside the transaction");
  assert.equal((await waitJob(g, sub.jobId)).status, "done");

  const capped = gen({ falApiKey: "k", cloudGlobalDailyCapUsd: 0.01 }, okFlux, { jobStore, cloudSpendStore: spend });
  await assert.rejects(
    () => capped.submitAsync({ address: ADDR2, ip: "2.2.2.2", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.status === 429 && e.code === "CLOUD_GLOBAL_DAILY_CAP",
  );
  assert.equal(jobStore.rows.size, 1, "cap refusal must not leave an unreserved job row");
});

test("AI04: DB store conditional update + transactional reserve/create SQL", async () => {
  const storeLib = await loadModule("../src/lib/aiJobStore.ts");
  const queries = [];
  let insertRows = [{ id: "job-1" }];
  const txClient = {
    async query(text, params) {
      queries.push({ text, params, tx: true });
      if (/CREATE TABLE|CREATE INDEX/.test(text)) return { rows: [] };
      if (/ai_cloud_spend_daily/.test(text)) return { rows: [{ day: "2026-12-20" }] };
      if (/INSERT INTO ai_generation_jobs/.test(text)) return { rows: insertRows };
      return { rows: [] };
    },
    release() { queries.push({ text: "RELEASE", tx: true }); },
  };
  const client = {
    async query(text, params) {
      queries.push({ text, params });
      if (/CREATE TABLE|CREATE INDEX/.test(text)) return { rows: [] };
      if (/UPDATE ai_generation_jobs/.test(text)) return { rows: [{ id: "job-1" }] };
      return { rows: [] };
    },
    async connect() { return txClient; },
  };
  const store = storeLib.createDbAiJobStore(client);
  const job = {
    id: "job-1", owner: ADDR, prompt: "a fox", style: "anime", provider: "flux",
    quality: "high", size: "1024x1024", seed: 7, status: "done",
    pollTokenHash: "b".repeat(64), estimatedCostUsd: 0.05, reservedCostUsd: 0.1,
    reservedDay: "2026-12-20", createdAtMs: Date.UTC(2026, 11, 20), expiresAtMs: Date.UTC(2026, 11, 20, 1),
    result: { imageDataUri: "data:image/png;base64,AA==", metadata: { title: "Fox" } },
  };
  assert.equal(await store.update(job, ["queued", "enhancing", "generating", "done"]), true);
  const upd = queries.find((q) => /UPDATE ai_generation_jobs SET/.test(q.text));
  assert.match(upd.text, /status NOT IN \('done', 'error'\) OR status = \$9/);
  assert.match(upd.text, /status = ANY\(\$20::text\[\]\)/);
  assert.ok(!/INSERT INTO ai_generation_jobs/.test(upd.text), "update must never upsert");

  queries.length = 0;
  assert.equal(await store.createWithReservation(
    { ...job, status: "queued", result: undefined },
    { day: "2026-12-20", costUsd: 0.1, capUsd: 5 },
  ), true);
  const txTexts = queries.filter((q) => q.tx).map((q) => q.text);
  assert.equal(txTexts[0], "BEGIN");
  assert.ok(txTexts.some((t) => /ai_cloud_spend_daily/.test(t)), "reservation inside transaction");
  assert.ok(txTexts.some((t) => /INSERT INTO ai_generation_jobs/.test(t)), "job insert inside transaction");
  assert.ok(txTexts.includes("COMMIT"));
  assert.equal(txTexts.at(-1), "RELEASE");

  // Insert conflict rolls the reservation back with the job.
  insertRows = [];
  queries.length = 0;
  await assert.rejects(
    () => store.createWithReservation(
      { ...job, status: "queued", result: undefined },
      { day: "2026-12-20", costUsd: 0.1, capUsd: 5 },
    ),
    /already exists/,
  );
  const rollbackTexts = queries.filter((q) => q.tx).map((q) => q.text);
  assert.ok(rollbackTexts.includes("ROLLBACK"));
  assert.ok(!rollbackTexts.includes("COMMIT"));
});

/* AI05 — budget-disabled availability */
test("AI05: zero budget disables cloud availability with reason code; local stays default", async () => {
  const g = gen({ falApiKey: "k", defaultProvider: "flux", cloudGlobalDailyCapUsd: 0 }, okFlux);
  const avail = g.availability();
  assert.equal(avail.available, true, "free local engine still available");
  assert.equal(avail.providers.flux, false);
  assert.equal(avail.providers.termux, true);
  assert.equal(avail.defaultProvider, "termux", "never preselect budget-disabled cloud");
  assert.equal(avail.providerReasonCodes.flux, "CLOUD_BUDGET_DISABLED");
  const fluxAvail = g.availability("flux");
  assert.equal(fluxAvail.available, false);
  assert.equal(fluxAvail.reasonCode, "CLOUD_BUDGET_DISABLED");
  assert.match(fluxAvail.reason, /budget is disabled/i);

  // No local engine + budget disabled => overall unavailable with code.
  const cloudOnly = lib.createNftAiGenerator(
    cfg({ falApiKey: "k", defaultProvider: "flux", cloudGlobalDailyCapUsd: 0 }),
    { accessFn: () => false, fetchFn: okFlux, cloudSpendStore: fakeSpendStore() },
  );
  const off = cloudOnly.availability();
  assert.equal(off.available, false);
  assert.equal(off.reasonCode, "CLOUD_BUDGET_DISABLED");

  // Sibling: missing spend store is also honestly unavailable.
  const noStore = lib.createNftAiGenerator(cfg({ falApiKey: "k" }), {
    accessFn: () => true, fetchFn: okFlux,
  });
  assert.equal(noStore.availability().providers.flux, false);
  assert.equal(noStore.availability().providerReasonCodes.flux, "CLOUD_SPEND_CAP_UNAVAILABLE");
});
