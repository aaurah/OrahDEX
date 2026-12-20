import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);
const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

async function loadModule(relPath, stubs = {}, globals = {}) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    Buffer,
    URL,
    console,
    process: { env: {} },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    AbortSignal,
    require(name) {
      if (name in stubs) return stubs[name];
      if (name.startsWith("node:")) return nodeRequire(name);
      throw new Error(`unexpected require ${name}`);
    },
    ...globals,
  });
  return exports;
}

const lib = await loadModule("../src/lib/nftAiGenerator.ts");

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("fake-png-payload"),
]);

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    ollamaUrl: "http://127.0.0.1:11434",
    ollamaModel: "llama3.1:8b",
    ollamaTimeoutMs: 1000,
    imageCmd: "/fake/generate.sh",
    imageTimeoutMs: 5000,
    jobTtlMs: 60_000,
    maxQueue: 8,
    rateLimitWindowMs: 600_000,
    rateLimitPerAddress: 3,
    rateLimitPerIp: 6,
    ...overrides,
  };
}

function makeGenerator({ config = {}, deps = {} } = {}) {
  const calls = { exec: [], fetch: [] };
  const gen = lib.createNftAiGenerator(baseConfig(config), {
    accessFn: () => true,
    fetchFn: async (url, init) => {
      calls.fetch.push({ url, init });
      throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
    },
    execFileFn: async (file, args, options) => {
      calls.exec.push({ file, args, options });
    },
    readFileFn: () => PNG,
    unlinkFn: () => {},
    tmpDir: "/tmp",
    randomSeed: () => 4242,
    ...deps,
  });
  return { gen, calls };
}

const ADDR = "0x1111111111111111111111111111111111111111";
const ADDR2 = "0x2222222222222222222222222222222222222222";

async function waitForJob(gen, jobId, address, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const job = gen.getJob(jobId, address);
    if (!job) throw new Error("job disappeared");
    if (job.status === "done" || job.status === "error") return job;
    if (Date.now() - start > timeoutMs) throw new Error(`job stuck in ${job.status}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/* ── Prompt / style validation ────────────────────────────────────────────── */

test("prompt validation folds whitespace and rejects bad input", () => {
  assert.equal(lib.validateNftAiPrompt("  a   golden  fox "), "a golden fox");
  assert.throws(() => lib.validateNftAiPrompt("ab"), /at least/);
  assert.throws(() => lib.validateNftAiPrompt("x".repeat(501)), /≤ 500/);
  assert.throws(() => lib.validateNftAiPrompt("bad\u0000prompt here"), /invalid characters/);
  assert.throws(() => lib.validateNftAiPrompt(42), /required/);
  assert.throws(() => lib.validateNftAiPrompt("child sexual content"), /disallowed/);
  assert.equal(lib.validateNftAiStyle("anime"), "anime");
  assert.throws(() => lib.validateNftAiStyle("rm -rf"), /style must be one of/);
});

/* ── Metadata schema ──────────────────────────────────────────────────────── */

test("metadata schema validation is strict", () => {
  const valid = {
    title: "Golden Fox",
    description: "A fox of gold",
    enhancedPrompt: "a golden fox, studio light",
    traits: [{ trait_type: "Animal", value: "Fox" }],
  };
  assert.equal(JSON.stringify(lib.parseNftAiMetadata(valid)), JSON.stringify(valid));
  assert.equal(lib.parseNftAiMetadata(null), null);
  assert.equal(lib.parseNftAiMetadata("nope"), null);
  assert.equal(lib.parseNftAiMetadata({ ...valid, title: "x".repeat(81) }), null);
  assert.equal(lib.parseNftAiMetadata({ ...valid, enhancedPrompt: 7 }), null);
  assert.equal(
    lib.parseNftAiMetadata({
      ...valid,
      traits: Array.from({ length: 9 }, (_, i) => ({ trait_type: `T${i}`, value: "v" })),
    }),
    null,
  );
  assert.equal(lib.parseNftAiMetadata({ ...valid, traits: [{ trait_type: "A" }] }), null);
  assert.equal(lib.parseNftAiMetadata({ ...valid, traits: "Fox" }), null);
});

test("fallback metadata is deterministic", () => {
  const a = lib.fallbackNftAiMetadata("a golden fox in snow", "anime");
  const b = lib.fallbackNftAiMetadata("a golden fox in snow", "anime");
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.title, "A Golden Fox In Snow");
  assert.match(a.enhancedPrompt, /anime style/);
  assert.ok(a.traits.some((t) => t.trait_type === "Style" && t.value === "anime"));
});

/* ── Pipeline behaviour ───────────────────────────────────────────────────── */

test("Ollama down: job still completes with fallback metadata", async () => {
  const { gen, calls } = makeGenerator();
  const submitted = gen.submit({ address: ADDR, ip: "1.2.3.4", prompt: "a golden fox", style: "anime" });
  assert.equal(submitted.status, "queued");
  const job = await waitForJob(gen, submitted.jobId, ADDR);
  assert.equal(job.status, "done");
  assert.equal(job.metadataSource, "fallback");
  assert.equal(job.result.metadata.title, "A Golden Fox");
  assert.match(job.result.imageDataUri, /^data:image\/png;base64,/);
  assert.equal(calls.exec.length, 1);
  assert.equal(calls.exec[0].file, "/fake/generate.sh");
  assert.equal(calls.exec[0].args[2], "4242");
  assert.equal(calls.exec[0].options.shell, false);
});

test("Ollama valid JSON: enhanced prompt and metadata are used", async () => {
  const metadata = {
    title: "Neon Keeper",
    description: "A keeper of neon gates",
    enhancedPrompt: "cyberpunk keeper, neon rim light, ultra detailed",
    traits: [{ trait_type: "Mood", value: "Neon" }],
  };
  const { gen, calls } = makeGenerator({
    deps: {
      fetchFn: async (url, init) => {
        calls.fetch.push({ url, init });
        return {
          ok: true,
          json: async () => ({ response: JSON.stringify(metadata) }),
        };
      },
    },
  });
  const submitted = gen.submit({ address: ADDR, ip: "1.2.3.4", prompt: "a keeper", style: "cyberpunk" });
  const job = await waitForJob(gen, submitted.jobId, ADDR);
  assert.equal(job.status, "done");
  assert.equal(job.metadataSource, "ollama");
  assert.equal(JSON.stringify(job.result.metadata), JSON.stringify(metadata));
  assert.equal(calls.exec[0].args[0], metadata.enhancedPrompt);
  const sent = JSON.parse(calls.fetch[0].init.body);
  assert.equal(sent.model, "llama3.1:8b");
  assert.equal(sent.format, "json");
  assert.match(calls.fetch[0].url, /\/api\/generate$/);
});

test("Ollama invalid JSON / schema violation falls back instead of failing", async () => {
  for (const response of ["not json{{{", JSON.stringify({ title: 5 })]) {
    const { gen } = makeGenerator({
      deps: {
        fetchFn: async () => ({ ok: true, json: async () => ({ response }) }),
      },
    });
    const submitted = gen.submit({ address: ADDR, ip: "1.2.3.4", prompt: "a silver owl", style: "fantasy" });
    const job = await waitForJob(gen, submitted.jobId, ADDR);
    assert.equal(job.status, "done");
    assert.equal(job.metadataSource, "fallback");
  }
});

test("shell injection attempt in prompt stays a single execFile argument", async () => {
  const evil = 'fox"; rm -rf /; echo "$(touch /tmp/pwned)';
  const { gen, calls } = makeGenerator();
  const submitted = gen.submit({
    address: ADDR,
    ip: "1.2.3.4",
    prompt: lib.validateNftAiPrompt(evil),
    style: "digital-art",
  });
  const job = await waitForJob(gen, submitted.jobId, ADDR);
  assert.equal(job.status, "done");
  assert.equal(calls.exec.length, 1);
  assert.equal(calls.exec[0].options.shell, false);
  // Exactly [prompt, outputPath, seed] — metacharacters never split args.
  assert.equal(calls.exec[0].args.length, 3);
  assert.ok(calls.exec[0].args[0].includes('rm -rf /'));
  assert.match(calls.exec[0].args[1], /nft-ai-.*\.png$/);
  assert.equal(calls.exec[0].args[2], "4242");
});

test("queue is strictly single-concurrency with visible positions", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let concurrent = 0;
  let maxConcurrent = 0;
  const { gen } = makeGenerator({
    config: { rateLimitPerAddress: 100, rateLimitPerIp: 100 },
    deps: {
      execFileFn: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await gate;
        concurrent -= 1;
      },
    },
  });
  const j1 = gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "first fox", style: "anime" });
  const j2 = gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "second fox", style: "anime" });
  const j3 = gen.submit({ address: ADDR2, ip: "2.2.2.2", prompt: "third fox", style: "anime" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gen.getJob(j2.jobId, ADDR).queuePosition, 1);
  assert.equal(gen.getJob(j3.jobId, ADDR2).queuePosition, 2);
  release();
  await waitForJob(gen, j1.jobId, ADDR);
  await waitForJob(gen, j2.jobId, ADDR);
  await waitForJob(gen, j3.jobId, ADDR2);
  assert.equal(maxConcurrent, 1);
});

test("per-address and per-IP rate limits reject with 429", async () => {
  const { gen } = makeGenerator({ config: { rateLimitPerAddress: 2, rateLimitPerIp: 3 } });
  gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "fox one", style: "anime" });
  gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "fox two", style: "anime" });
  assert.throws(
    () => gen.submit({ address: ADDR, ip: "9.9.9.9", prompt: "fox three", style: "anime" }),
    (err) => err.status === 429 && err.code === "RATE_LIMITED",
  );
  // Different address from a fresh IP is fine; same IP beyond its cap is not.
  gen.submit({ address: ADDR2, ip: "1.1.1.1", prompt: "owl one", style: "anime" });
  assert.throws(
    () =>
      gen.submit({
        address: "0x3333333333333333333333333333333333333333",
        ip: "1.1.1.1",
        prompt: "owl two",
        style: "anime",
      }),
    (err) => err.status === 429,
  );
});

test("disabled flag or missing engine fails closed with 503", () => {
  const off = makeGenerator({ config: { enabled: false } }).gen;
  assert.equal(off.availability().available, false);
  assert.throws(
    () => off.submit({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime" }),
    (err) => err.status === 503 && err.code === "AI_GENERATOR_UNAVAILABLE",
  );

  const noEngine = makeGenerator({ deps: { accessFn: () => false } }).gen;
  assert.equal(noEngine.availability().available, false);
  assert.match(noEngine.availability().reason, /engine is unavailable/);
});

test("full queue rejects with 503 instead of growing unbounded", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { gen } = makeGenerator({
    config: { maxQueue: 1, rateLimitPerAddress: 100, rateLimitPerIp: 100 },
    deps: { execFileFn: async () => gate },
  });
  gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "running fox", style: "anime" });
  gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "queued fox", style: "anime" });
  assert.throws(
    () => gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "overflow fox", style: "anime" }),
    (err) => err.status === 503 && err.code === "AI_QUEUE_FULL",
  );
  release();
});

test("engine failure and non-PNG output produce error jobs, not crashes", async () => {
  const failing = makeGenerator({
    deps: {
      execFileFn: async () => {
        throw new Error("engine exploded");
      },
    },
  }).gen;
  const j1 = failing.submit({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime" });
  const done1 = await waitForJob(failing, j1.jobId, ADDR);
  assert.equal(done1.status, "error");
  assert.equal(done1.result, undefined);
  assert.match(done1.error, /failed/);

  const notPng = makeGenerator({ deps: { readFileFn: () => Buffer.from("<html>nope</html>") } }).gen;
  const j2 = notPng.submit({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime" });
  const done2 = await waitForJob(notPng, j2.jobId, ADDR);
  assert.equal(done2.status, "error");
});

test("jobs are owner-scoped and expire after TTL", async () => {
  let clock = 1_000_000;
  const { gen } = makeGenerator({
    config: { jobTtlMs: 1000 },
    deps: { now: () => clock },
  });
  const submitted = gen.submit({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime" });
  await waitForJob(gen, submitted.jobId, ADDR);
  assert.equal(gen.getJob(submitted.jobId, ADDR2), null);
  clock += 1001;
  assert.equal(gen.getJob(submitted.jobId, ADDR), null);
});

test("env config defaults: disabled, local Ollama, preview engine path", () => {
  const cfg = lib.nftAiConfigFromEnv({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.ollamaUrl, "http://127.0.0.1:11434");
  assert.equal(cfg.ollamaModel, "llama3.1:8b");
  assert.match(cfg.imageCmd, /orahdex-preview\/nft-gen\/generate\.sh$/);
  assert.ok(!cfg.imageCmd.startsWith("~"));
  const on = lib.nftAiConfigFromEnv({ NFT_AI_GENERATOR_ENABLED: "true", NFT_IMAGE_CMD: "/opt/gen.sh" });
  assert.equal(on.enabled, true);
  assert.equal(on.imageCmd, "/opt/gen.sh");
});

/* ── Route wiring + auth negatives ────────────────────────────────────────── */

async function loadRoute({ generator, auth }) {
  const routes = new Map();
  const router = {
    get(path, ...handlers) {
      routes.set(`GET ${path}`, handlers.at(-1));
    },
    post(path, ...handlers) {
      routes.set(`POST ${path}`, handlers.at(-1));
    },
  };
  await loadModule("../src/routes/nftAiGenerate.ts", {
    express: { Router: () => router },
    "express-rate-limit": Object.assign(() => (_req, _res, next) => next?.(), {
      default: () => (_req, _res, next) => next?.(),
    }),
    "../lib/logger.js": { logger: { info() {}, error() {} } },
    "@workspace/db": { pool: { query: async () => ({ rows: [] }) } },
    "../lib/aiCloudSpendCap.js": {
      createDbCloudSpendStore: () => ({ reserve: async () => true }),
    },
    "../lib/aiJobStore.js": {
      createDbAiJobStore: () => ({
        create: async () => {}, update: async () => {}, get: async () => null,
        claim: async () => true, listQueued: async () => [], pruneExpired: async () => 0, failStale: async () => 0,
      }),
    },
    "../lib/socialMutationAuth.js": auth,
    "../lib/nftAiGenerator.js": {
      ...lib,
      createNftAiGenerator: () => generator,
      nftAiConfigFromEnv: () => baseConfig(),
    },
  });
  return routes;
}

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("route: unavailable generator returns 503 before auth", async () => {
  let authCalled = false;
  const routes = await loadRoute({
    generator: {
      availability: () => ({
        available: false,
        reason: "AI generation is not enabled on this server.",
        providers: { termux: false, flux: false, openai: false, ideogram: false },
        defaultProvider: "termux",
      }),
      submitAsync: async () => {
        throw new Error("must not submit");
      },
      getJob: () => null,
    },
    auth: {
      requireSocialMutationAuth: () => {
        authCalled = true;
        return true;
      },
    },
  });
  const res = fakeRes();
  await routes.get("POST /nft/ai/generate")(
    { body: { address: ADDR, prompt: "a fox", style: "anime" }, ip: "1.1.1.1" },
    res,
  );
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "AI_GENERATOR_UNAVAILABLE");
  assert.equal(authCalled, false);

  const statusRes = fakeRes();
  routes.get("GET /nft/ai/status")({}, statusRes);
  assert.equal(statusRes.body.available, false);
  // C1 contract: providers booleans + defaultProvider always present.
  assert.equal(JSON.stringify(statusRes.body.providers), JSON.stringify({ termux: false, flux: false, openai: false, ideogram: false }));
  assert.equal(statusRes.body.defaultProvider, "termux");
  assert.match(statusRes.body.reason, /not enabled/);
});

test("route: auth failure blocks job creation; success binds prompt+style context", async () => {
  const submitted = [];
  let seenContext = null;
  const generator = {
    availability: () => ({
      available: true,
      providers: { termux: true, flux: true, openai: false, ideogram: false },
      defaultProvider: "termux",
    }),
    submitAsync: async (params) => {
      submitted.push(params);
      return { jobId: "job-1", status: "queued", queuePosition: 1, pollToken: "poll-secret" };
    },
    getJob: () => null,
  };

  // Real socialMutationAuth with a walletAuth stub whose verify throws:
  // unsigned / bad-signature requests must 401, non-EVM must 403.
  const socialAuth = await loadModule("../src/lib/socialMutationAuth.ts", {
    "./walletAuth.js": {
      issueSocialMutationChallenge: () => ({ nonce: "n", message: "m" }),
      verifySocialMutationSignature: () => {
        throw new Error("Social nonce mismatch.");
      },
    },
  });
  assert.equal(socialAuth.isSocialMutationAction("nft-ai-generate"), true);

  const routes = await loadRoute({ generator, auth: socialAuth });
  const post = routes.get("POST /nft/ai/generate");

  let res = fakeRes();
  post({ body: { address: ADDR, prompt: "a fox", style: "anime" }, ip: "1.1.1.1" }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(submitted.length, 0);

  res = fakeRes();
  await post(
    { body: { address: ADDR, prompt: "a fox", style: "anime", nonce: "x", signature: "0xbad" }, ip: "1.1.1.1" },
    res,
  );
  assert.equal(res.statusCode, 401);
  assert.equal(submitted.length, 0);

  res = fakeRes();
  await post(
    { body: { address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT", prompt: "a fox", style: "anime", nonce: "x", signature: "y" }, ip: "1.1.1.1" },
    res,
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "UNSUPPORTED_WALLET_FORMAT");
  assert.equal(submitted.length, 0);

  // Happy path: auth stub captures the server-recomputed context.
  const okRoutes = await loadRoute({
    generator,
    auth: {
      requireSocialMutationAuth: (_req, _res, actor, action, context) => {
        seenContext = { actor, action, context };
        return true;
      },
    },
  });
  res = fakeRes();
  await okRoutes.get("POST /nft/ai/generate")(
    { body: { address: ADDR, prompt: "  a   fox ", style: "anime", nonce: "n", signature: "s" }, ip: "1.1.1.1" },
    res,
  );
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.jobId, "job-1");
  assert.equal(res.body.pollToken, "poll-secret");
  assert.equal(seenContext.action, "nft-ai-generate");
  assert.equal(JSON.stringify(seenContext.context), JSON.stringify({ address: ADDR, prompt: "a fox", style: "anime", provider: "termux", quality: "high", size: "1024x1024" }));
  assert.equal(submitted.length, 1);
});

test("route: poll requires owner address and 404s unknown jobs", async () => {
  const routes = await loadRoute({
    generator: {
      availability: () => ({ available: true, providers: { termux: true, flux: false, openai: false, ideogram: false }, defaultProvider: "termux" }),
      submitAsync: async () => ({}),
      getJob: (id, address) =>
        id === "job-1" && address === ADDR ? { jobId: id, status: "done" } : null,
      verifyPollToken: (id, address, token) => id === "job-1" && address === ADDR && token === "poll-secret",
    },
    auth: { requireSocialMutationAuth: () => true },
  });
  const get = routes.get("GET /nft/ai/generate/:jobId");

  let res = fakeRes();
  await get({ params: { jobId: "job-1" }, query: {} }, res);
  assert.equal(res.statusCode, 400);

  res = fakeRes();
  await get({ params: { jobId: "job-1" }, query: { address: ADDR2 }, header: () => "poll-secret" }, res);
  assert.equal(res.statusCode, 404);

  // Owner address alone no longer authorises polling (F-5).
  res = fakeRes();
  await get({ params: { jobId: "job-1" }, query: { address: ADDR }, header: () => undefined }, res);
  assert.equal(res.statusCode, 404);

  res = fakeRes();
  await get({ params: { jobId: "job-1" }, query: { address: ADDR }, header: () => "poll-secret" }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "done");
});

test("route C1 e2e: status providers, submit pollToken, poll header, mocked cloud result", async () => {
  // Real generator + mocked FLUX provider + fake persisted spend store:
  // the exact contract both Create Post and NFT panels drive.
  const gen = lib.createNftAiGenerator(
    baseConfig({
      falApiKey: "test-key",
      defaultProvider: "flux",
      cloudGlobalDailyCapUsd: 5,
      cloudDailyCapPerAddress: 5,
      cloudRateLimitPerAddress: 99,
      rateLimitPerAddress: 99,
      rateLimitPerIp: 99,
    }),
    {
      accessFn: () => false, // no local engine: flux is the only provider
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}` }] }),
      }),
      execFileFn: async () => {},
      readFileFn: () => PNG,
      unlinkFn: () => {},
      tmpDir: "/tmp",
      randomSeed: () => 7,
      cloudSpendStore: { reserve: async () => true },
    },
  );
  const routes = await loadRoute({
    generator: gen,
    auth: { requireSocialMutationAuth: () => true },
  });

  const statusRes = fakeRes();
  routes.get("GET /nft/ai/status")({}, statusRes);
  assert.equal(statusRes.body.available, true);
  assert.equal(JSON.stringify(statusRes.body.providers), JSON.stringify({ termux: false, flux: true, openai: false, ideogram: false }));
  assert.equal(statusRes.body.defaultProvider, "flux");

  const postRes = fakeRes();
  await routes.get("POST /nft/ai/generate")(
    { body: { address: ADDR, prompt: "a fox", style: "anime", provider: "flux", quality: "high", size: "1024x1024", nonce: "n", signature: "s" }, ip: "1.1.1.1" },
    postRes,
  );
  assert.equal(postRes.statusCode, 202);
  assert.ok(postRes.body.jobId);
  assert.ok(typeof postRes.body.pollToken === "string" && postRes.body.pollToken.length >= 32);

  const get = routes.get("GET /nft/ai/generate/:jobId");
  // Without the header the backend must refuse (frontend now sends it).
  let res = fakeRes();
  await get({ params: { jobId: postRes.body.jobId }, query: { address: ADDR }, header: () => undefined }, res);
  assert.equal(res.statusCode, 404);

  for (let i = 0; i < 200; i++) {
    res = fakeRes();
    await get(
      {
        params: { jobId: postRes.body.jobId },
        query: { address: ADDR },
        header: (name) => (name === "x-nft-ai-poll-token" ? postRes.body.pollToken : undefined),
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    if (res.body.status === "done" || res.body.status === "error") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(res.body.status, "done");
  assert.match(res.body.result.imageDataUri, /^data:image\/png;base64,/);
  assert.ok(res.body.result.metadata.title.length > 0);
});
