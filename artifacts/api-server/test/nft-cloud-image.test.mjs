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
function cfg(over={}) { return { enabled:true, ollamaUrl:"http://127.0.0.1:11434", ollamaModel:"x", ollamaTimeoutMs:100, imageCmd:"/fake/generate.sh", imageTimeoutMs:1000, jobTtlMs:60000, maxQueue:8, rateLimitWindowMs:600000, rateLimitPerAddress:99, rateLimitPerIp:99, cloudDailyCapPerAddress:5, cloudRateLimitPerAddress:99, ...over }; }
function gen(config, fetchFn) { return lib.createNftAiGenerator(cfg(config), { accessFn:()=>true, fetchFn, execFileFn:async()=>{}, readFileFn:()=>PNG, unlinkFn:()=>{}, tmpDir:"/tmp", randomSeed:()=>7 }); }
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
  assert.throws(() => g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"flux"}),
    (e)=>e.status===503 && e.code==="CLOUD_PROVIDER_UNCONFIGURED");
  const job = await waitJob(g, g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime"}).jobId);
  assert.equal(job.status, "done"); assert.equal(job.provider, "termux");
});

test("FLUX adapter shaping, auth header, NSFW flag", async () => {
  const calls=[];
  const g = gen({falApiKey:"test-key"}, async (url,init)=>{ calls.push({url,init}); return {ok:true,json:async()=>({images:[{url:`data:image/png;base64,${PNG.toString("base64")}`}],has_nsfw_concepts:[false]})}; });
  const sub = g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a panther",style:"cyberpunk",provider:"flux",quality:"high",size:"1024x1536"});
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
  const job = await waitJob(g, g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"openai",quality:"medium",size:"1536x1024"}).jobId);
  assert.equal(job.status,"done");
  assert.equal(calls[0].init.headers.Authorization,"Bearer sk-test");
  const body=JSON.parse(calls[0].init.body);
  assert.equal(body.size,"1536x1024"); assert.equal(body.quality,"medium"); assert.ok(body.model.startsWith("gpt-image"));
  const g2 = gen({openaiApiKey:"sk-test"}, async()=>({ok:false,status:400,json:async()=>({error:{message:"content policy violation"}})}));
  const j2 = await waitJob(g2, g2.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"openai"}).jobId);
  assert.equal(j2.status,"error"); assert.match(j2.error,/content policy/); assert.doesNotMatch(j2.error,/sk-test/);
});

test("Ideogram adapter shaping + URL download guard", async () => {
  const calls=[];
  const g = gen({ideogramApiKey:"ideo-key"}, async (url,init)=>{
    calls.push({url,init});
    if (String(url).includes("api.ideogram.ai")) return {ok:true,json:async()=>({data:[{url:"https://cdn.ideogram.ai/img.png",is_image_safe:true}]})};
    return {ok:true,arrayBuffer:async()=>PNG.buffer.slice(PNG.byteOffset,PNG.byteOffset+PNG.byteLength)};
  });
  const job = await waitJob(g, g.submit({address:ADDR,ip:"1.1.1.1",prompt:"logo fox",style:"digital-art",provider:"ideogram",quality:"high"}).jobId);
  assert.equal(job.status,"done");
  assert.equal(calls[0].init.headers["Api-Key"],"ideo-key");
  assert.match(calls[0].url,/ideogram-4-5$/);
});

test("cloud daily cap + stricter rate limit", async () => {
  const okFetch = async()=>({ok:true,json:async()=>({images:[{url:`data:image/png;base64,${PNG.toString("base64")}`}]})});
  const g = gen({falApiKey:"k",cloudDailyCapPerAddress:1}, okFetch);
  await waitJob(g, g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"flux"}).jobId);
  assert.throws(()=>g.submit({address:ADDR,ip:"1.1.1.1",prompt:"a owl",style:"anime",provider:"flux"}),(e)=>e.code==="CLOUD_DAILY_CAP");
  const g2 = gen({falApiKey:"k",cloudRateLimitPerAddress:1}, okFetch);
  await waitJob(g2, g2.submit({address:ADDR,ip:"1.1.1.1",prompt:"a fox",style:"anime",provider:"flux"}).jobId);
  assert.throws(()=>g2.submit({address:ADDR,ip:"1.1.1.1",prompt:"a owl",style:"anime",provider:"flux"}),(e)=>e.code==="RATE_LIMITED");
});

test("env config: default provider + keys server-side only", () => {
  const c = lib.nftAiConfigFromEnv({NFT_AI_GENERATOR_ENABLED:"true",NFT_IMAGE_PROVIDER:"flux",NFT_CLOUD_API_KEY:"shared",NFT_OPENAI_API_KEY:"oa"});
  // Shared NFT_CLOUD_API_KEY is NOT honoured (cross-provider key leakage).
  assert.equal(c.defaultProvider,"flux"); assert.equal(c.falApiKey,undefined); assert.equal(c.openaiApiKey,"oa"); assert.equal(c.ideogramApiKey,undefined);
  assert.equal(lib.nftAiConfigFromEnv({}).defaultProvider,"termux");
});
