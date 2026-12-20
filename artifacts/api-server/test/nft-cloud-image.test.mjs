import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
const nodeRequire = createRequire(import.meta.url);
async function loadModule(relPath) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
    exports, Buffer, URL, console, process: { env: {} }, setTimeout, clearTimeout, AbortSignal,
    require(name) { if (name.startsWith("node:")) return nodeRequire(name); throw new Error(`unexpected require ${name}`); },
  });
  return exports;
}
const lib = await loadModule("../src/lib/nftAiGenerator.ts");
const PNG = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("cloud-png")]);
const ADDR = "0x1111111111111111111111111111111111111111";
function cfg(over={}) { return { enabled:true, ollamaUrl:"http://127.0.0.1:11434", ollamaModel:"x", ollamaTimeoutMs:100, imageCmd:"/fake/generate.sh", imageTimeoutMs:1000, jobTtlMs:60000, maxQueue:8, rateLimitWindowMs:600000, rateLimitPerAddress:99, rateLimitPerIp:99, cloudDailyCapPerAddress:5, cloudRateLimitPerAddress:99, cloudGlobalDailyCapUsd:5, ...over }; }
// In-memory stand-in for the DB-persisted global cap: shared across
// generator instances in a test = survives restart / other instances.
function fakeSpendStore(capUsd) {
  let spent = 0; const calls = [];
  return { calls, get spent(){ return spent; },
    async reserve({day, costUsd, capUsd: cap}) {
      calls.push({day, costUsd, capUsd: cap});
      if (spent + costUsd > (capUsd ?? cap)) return false;
      spent += costUsd; return true;
    } };
}
function gen(config, fetchFn, deps={}) { return lib.createNftAiGenerator(cfg(config), { accessFn:()=>true, fetchFn, execFileFn:async()=>{}, readFileFn:()=>PNG, unlinkFn:()=>{}, tmpDir:"/tmp", randomSeed:()=>7, cloudSpendStore: fakeSpendStore(), ...deps }); }
async function waitJob(g,id){ for(let i=0;i<200;i++){ const j=g.getJob(id,ADDR); if(j.status==="done"||j.status==="error") return j; await new Promise(r=>setTimeout(r,5)); } throw new Error("stuck"); }

test("provider/quality/size validation + cost estimates", () => {
  assert.equal(lib.validateNftImageProvider("flux"), "flux");
  assert.throws(() => lib.validateNftImageProvider("midjourney"), /provider must be/);
  assert.throws(() => lib.validateNftImageQuality("ultra"), /quality must be/);
  assert.throws(() => lib.validateNftImageSize("9999x9999"), /size must be/);
  assert.equal(lib.estimateNftImageCostUsd("termux","high","1024x1024"), 0);
  assert.equal(lib.estimateNftImageCostUsd("flux","high","1024x1024"), 0.05);
  assert.equal(lib.estimateNftImageCostUsd("ideogram","high","1024x1024"), 0.1);
  assert.ok(lib.estimateNftImageCostUsd("openai","high","1024x1024") > 0.2);
});

test("unconfigured cloud fails closed 503, termux unaffected, status booleans only", async () => {
  const g = gen({}, async () => { throw new Error("no fetch"); });
  const st = g.availability();
  assert.equal(st.available, true); assert.equal(st.providers.termux, true); assert.equal(st.providers.flux, false);
  await assert.rejects(() => g.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"flux"}),
    (e)=>e.status===503 && e.code==="CLOUD_PROVIDER_UNCONFIGURED");
  const job = await waitJob(g, g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime"}).jobId);
  assert.equal(job.status, "done"); assert.equal(job.provider, "termux");
});

test("FLUX adapter shaping, auth header, NSFW flag", async () => {
  const calls=[];
  const g = gen({falApiKey:"test-key"}, async (url,init)=>{ calls.push({url,init}); return {ok:true,json:async()=>({images:[{url:`data:image/png;base64,${PNG.toString("base64")}`}],has_nsfw_concepts:[false]})}; });
  const sub = await g.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a panther",style:"cyberpunk",provider:"flux",quality:"high",size:"1024x1536"});
  assert.equal(sub.estimatedCostUsd, 0.05);
  const job = await waitJob(g, sub.jobId);
  assert.equal(job.status,"done"); assert.match(job.result.imageDataUri,/^data:image\/png/);
  assert.equal(calls[0].url,"https://fal.run/fal-ai/flux/dev");
  assert.equal(calls[0].init.headers.Authorization,"Key test-key");
  const body=JSON.parse(calls[0].init.body);
  assert.equal(body.image_size,"portrait_4_3"); assert.equal(body.enable_safety_checker,true); assert.equal(body.sync_mode,true);
});

test("OpenAI adapter shaping + content policy surfaced", async () => {
  const calls=[];
  const g = gen({openaiApiKey:"sk-test"}, async (url,init)=>{ calls.push({url,init}); return {ok:true,json:async()=>({data:[{b64_json:PNG.toString("base64")}]})}; });
  const job = await waitJob(g, (await g.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"openai",quality:"medium",size:"1536x1024"})).jobId);
  assert.equal(job.status,"done");
  assert.equal(calls[0].init.headers.Authorization,"Bearer sk-test");
  const body=JSON.parse(calls[0].init.body);
  assert.equal(body.size,"1536x1024"); assert.equal(body.quality,"medium"); assert.ok(body.model.startsWith("gpt-image"));
  const g2 = gen({openaiApiKey:"sk-test"}, async()=>({ok:false,status:400,json:async()=>({error:{message:"content policy violation"}})}));
  const j2 = await waitJob(g2, (await g2.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"openai"})).jobId);
  assert.equal(j2.status,"error"); assert.match(j2.error,/content policy/); assert.doesNotMatch(j2.error,/sk-test/);
});

test("Ideogram adapter shaping + URL download guard", async () => {
  const calls=[];
  const g = gen({ideogramApiKey:"ideo-key"}, async (url,init)=>{
    calls.push({url,init});
    if (String(url).includes("api.ideogram.ai")) return {ok:true,json:async()=>({data:[{url:"https://cdn.ideogram.ai/img.png",is_image_safe:true}]})};
    return {ok:true,arrayBuffer:async()=>PNG.buffer.slice(PNG.byteOffset,PNG.byteOffset+PNG.byteLength)};
  });
  const job = await waitJob(g, (await g.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"logo fox",style:"digital-art",provider:"ideogram",quality:"high"})).jobId);
  assert.equal(job.status,"done");
  assert.equal(calls[0].init.headers["Api-Key"],"ideo-key");
  assert.match(calls[0].url,/ideogram-4-5$/);
});

test("cloud daily cap + stricter rate limit", async () => {
  const okFetch = async()=>({ok:true,json:async()=>({images:[{url:`data:image/png;base64,${PNG.toString("base64")}`}]})});
  const g = gen({falApiKey:"k",cloudDailyCapPerAddress:1}, okFetch);
  await waitJob(g, (await g.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"flux"})).jobId);
  await assert.rejects(()=>g.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a owl",style:"anime",provider:"flux"}),(e)=>e.code==="CLOUD_DAILY_CAP");
  const g2 = gen({falApiKey:"k",cloudRateLimitPerAddress:1}, okFetch);
  await waitJob(g2, (await g2.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"flux"})).jobId);
  await assert.rejects(()=>g2.submitAsync({address:ADDR,ip:"1.1.1.1",prompt:"a owl",style:"anime",provider:"flux"}),(e)=>e.code==="RATE_LIMITED");
});

test("env config: default provider + keys server-side only", () => {
  const c = lib.nftAiConfigFromEnv({NFT_AI_GENERATOR_ENABLED:"true",NFT_IMAGE_PROVIDER:"flux",NFT_CLOUD_API_KEY:"shared",NFT_OPENAI_API_KEY:"oa"});
  // Shared NFT_CLOUD_API_KEY is NOT honoured (cross-provider key leakage).
  assert.equal(c.defaultProvider,"flux"); assert.equal(c.falApiKey,undefined); assert.equal(c.openaiApiKey,"oa"); assert.equal(c.ideogramApiKey,undefined);
  assert.equal(lib.nftAiConfigFromEnv({}).defaultProvider,"termux");
});

/* ── Re-audit 15 C1/C2 ─────────────────────────────────────────────────── */

const okFlux = async () => ({ ok: true, json: async () => ({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}` }] }) });
const ADDR2 = "0x2222222222222222222222222222222222222222";

test("C1: cloud submit returns pollToken; poll auth needs it; result end-to-end (mocked provider)", async () => {
  const g = gen({ falApiKey: "k" }, okFlux);
  const sub = await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" });
  assert.ok(typeof sub.pollToken === "string" && sub.pollToken.length >= 32);
  assert.equal(g.verifyPollToken(sub.jobId, ADDR, sub.pollToken), true);
  assert.equal(g.verifyPollToken(sub.jobId, ADDR, ""), false);
  assert.equal(g.verifyPollToken(sub.jobId, ADDR, "wrong-token"), false);
  assert.equal(g.verifyPollToken(sub.jobId, ADDR2, sub.pollToken), false);
  const job = await waitJob(g, sub.jobId);
  assert.equal(job.status, "done");
  assert.match(job.result.imageDataUri, /^data:image\/png;base64,/);
  assert.ok(job.result.metadata.title.length > 0);
  // Poll view never re-discloses the token.
  assert.equal(job.pollToken, undefined);
});

test("C2: global cap is shared across instances/addresses (persisted store), provider not called past cap", async () => {
  let fetches = 0;
  const counting = async () => { fetches++; return okFlux(); };
  const store = fakeSpendStore(); // one DB row, two generator "instances"
  // flux square/high estimates $0.05, conservative reserve $0.10 (AI02);
  // cap $0.10 => exactly one job/day.
  const g1 = gen({ falApiKey: "k", cloudGlobalDailyCapUsd: 0.1 }, counting, { cloudSpendStore: store });
  const g2 = gen({ falApiKey: "k", cloudGlobalDailyCapUsd: 0.1 }, counting, { cloudSpendStore: store });
  await waitJob(g1, (await g1.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" })).jobId);
  // Different address + IP on a fresh instance (restart/Sybil): still capped.
  await assert.rejects(
    () => g2.submitAsync({ address: ADDR2, ip: "9.9.9.9", prompt: "a owl", style: "anime", provider: "flux" }),
    (e) => e.status === 429 && e.code === "CLOUD_GLOBAL_DAILY_CAP",
  );
  assert.equal(fetches, 1);
  assert.equal(store.calls.length, 2);
  assert.ok(store.calls.every((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.day) && c.costUsd === 0.1 && c.capUsd === 0.1));
});

test("C2: cap store unavailable / missing / zero cap all fail closed, per-address not burned", async () => {
  let fetches = 0;
  const counting = async () => { fetches++; return okFlux(); };
  let down = true;
  const flaky = { async reserve() { if (down) throw new Error("db down"); return true; } };
  const g = gen({ falApiKey: "k", cloudDailyCapPerAddress: 1 }, counting, { cloudSpendStore: flaky });
  await assert.rejects(
    () => g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.status === 503 && e.code === "CLOUD_SPEND_CAP_UNAVAILABLE",
  );
  assert.equal(fetches, 0);
  down = false; // DB back: the refused submit must not have burned the 1/day per-address cap
  await waitJob(g, (await g.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" })).jobId);
  assert.equal(fetches, 1);

  const noStore = gen({ falApiKey: "k" }, counting, { cloudSpendStore: undefined });
  await assert.rejects(
    () => noStore.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.status === 503 && e.code === "CLOUD_SPEND_CAP_UNAVAILABLE",
  );
  // Sync submit cannot bypass the persisted cap.
  assert.throws(
    () => noStore.submit({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.code === "CLOUD_SPEND_CAP_UNAVAILABLE",
  );
  const zeroCap = gen({ falApiKey: "k", cloudGlobalDailyCapUsd: 0 }, counting);
  // AI05: budget-disabled is unavailable up front, not a submit surprise.
  assert.equal(zeroCap.availability().providers.flux, false);
  assert.equal(zeroCap.availability().providerReasonCodes.flux, "CLOUD_BUDGET_DISABLED");
  await assert.rejects(
    () => zeroCap.submitAsync({ address: ADDR, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.status === 503 && e.code === "CLOUD_BUDGET_DISABLED",
  );
  assert.equal(fetches, 1);
  // Free local engine is unaffected by the cloud cap.
  const local = await waitJob(noStore, noStore.submit({ address: ADDR, ip: "2.2.2.2", prompt: "a fox", style: "anime" }).jobId);
  assert.equal(local.status, "done");
});

test("C2: env cap parsing defaults $5, explicit 0/invalid fail closed", () => {
  assert.equal(lib.nftAiConfigFromEnv({}).cloudGlobalDailyCapUsd, 5);
  assert.equal(lib.nftAiConfigFromEnv({ NFT_CLOUD_GLOBAL_DAILY_CAP_USD: "2.5" }).cloudGlobalDailyCapUsd, 2.5);
  assert.equal(lib.nftAiConfigFromEnv({ NFT_CLOUD_GLOBAL_DAILY_CAP_USD: "0" }).cloudGlobalDailyCapUsd, 0);
  assert.equal(lib.nftAiConfigFromEnv({ NFT_CLOUD_GLOBAL_DAILY_CAP_USD: "bogus" }).cloudGlobalDailyCapUsd, 0);
  assert.equal(lib.nftAiConfigFromEnv({ NFT_CLOUD_GLOBAL_DAILY_CAP_USD: "-3" }).cloudGlobalDailyCapUsd, 0);
});

test("C2: DB store reserves atomically with counts-only SQL, propagates DB errors", async () => {
  const spend = await loadModule("../src/lib/aiCloudSpendCap.ts");
  const queries = [];
  let reserveRows = [{ day: "2026-12-20" }];
  const client = { async query(text, params) {
    queries.push({ text, params });
    if (/CREATE TABLE/.test(text)) return { rows: [] };
    return { rows: reserveRows };
  } };
  const store = spend.createDbCloudSpendStore(client);
  assert.equal(await store.reserve({ day: "2026-12-20", costUsd: 0.05, capUsd: 5 }), true);
  const insert = queries.find((q) => /INSERT INTO ai_cloud_spend_daily/.test(q.text));
  assert.ok(insert, "reserve must upsert the daily row");
  assert.equal(JSON.stringify(insert.params), JSON.stringify(["2026-12-20", 50000, 5000000]));
  assert.match(insert.text, /ON CONFLICT \(day\) DO UPDATE/);
  assert.match(insert.text, /spent_usd_micros \+ EXCLUDED\.spent_usd_micros <= \$3/);
  assert.doesNotMatch(queries.map((q) => q.text).join("\n"), /address|prompt|api_key|ip_address/i);
  reserveRows = []; // conditional update refused: cap reached
  assert.equal(await store.reserve({ day: "2026-12-20", costUsd: 0.05, capUsd: 5 }), false);
  // Single job over cap: refused without a DB write.
  const before = queries.length;
  assert.equal(await store.reserve({ day: "2026-12-20", costUsd: 6, capUsd: 5 }), false);
  assert.equal(queries.length, before);
  const downStore = spend.createDbCloudSpendStore({ async query() { throw new Error("db down"); } });
  await assert.rejects(() => downStore.reserve({ day: "2026-12-20", costUsd: 0.05, capUsd: 5 }), /db down/);
});
