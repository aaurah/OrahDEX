import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  decimalToWei, nativeCurrencyForChain, verifyEvmPaymentBinding,
} from "../src/lib/evmPaymentBinding.mjs";
import {
  validateImageUrl, socialPostContext, socialCommentContext,
} from "../src/lib/socialPostValidation.mjs";
import {
  calcSell, assertReserveInvariant, createKeyedMutex,
} from "../src/lib/creatorCoinReserve.mjs";
import { buildOperatorGates } from "../src/lib/operatorGates.mjs";
import { toCompactMarket } from "../src/lib/compactMarket.mjs";
import { selectSimpleSwapPairs, seedSimpleSwapPairs } from "../scripts/seed-simpleswap-pairs.mjs";

const nodeRequire = createRequire(import.meta.url);
const compile = (s) => ts.transpileModule(s, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
async function loadTs(relPath, stubs = {}) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports, Buffer, URL, console, process: { env: {} },
    setInterval, clearInterval, setTimeout, clearTimeout, AbortSignal,
    require(name) {
      if (name in stubs) return stubs[name];
      if (name.startsWith("node:") || name.startsWith("@noble/")) return nodeRequire(name);
      throw new Error(`unexpected require ${name}`);
    },
  });
  return exports;
}
const readSrc = (rel) => readFile(new URL(rel, import.meta.url), "utf8");

const BUYER = "0x1111111111111111111111111111111111111111";
const SELLER = "0x2222222222222222222222222222222222222222";
const STRANGER = "0x3333333333333333333333333333333333333333";

/* ── F-1/F-2 payment binding ─────────────────────────────────────────── */
test("F-1/F-2: payment binding accepts only sender/recipient/value-bound tx", () => {
  const tx = { from: BUYER, to: SELLER, value: "0x" + decimalToWei("0.05").toString(16) };
  const receipt = { status: "0x1", blockNumber: "0x64" };
  const base = { tx, receipt, headBlock: 101, expectedFrom: BUYER, expectedTo: SELLER, minValueWei: decimalToWei("0.05") };
  assert.equal(verifyEvmPaymentBinding(base).ok, true);
  // Stranger's successful tx (the old receipt-only check) must fail.
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, from: STRANGER } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, to: STRANGER } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, to: null } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, value: "0x0" } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, receipt: { status: "0x0", blockNumber: "0x64" } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 99 }).ok, false); // tx not yet in head
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 100 }).ok, true); // NFT06: tx block = 1 confirmation
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: null }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, expectedTo: "1BsvAddress" }).ok, false);
  assert.equal(decimalToWei("1.5"), 1500000000000000000n);
  assert.equal(decimalToWei("-1"), null);
  assert.equal(decimalToWei("0.0000000000000000001"), null); // >18dp
  assert.equal(nativeCurrencyForChain("BASE"), "ETH");
  assert.equal(nativeCurrencyForChain("BSV"), null);
});

test("F-1/NFT01: marketplace paid settlement hard-disabled, signed recovery only", async () => {
  const src = await readSrc("../src/routes/nft.ts");
  for (const action of ["nft-cancel-listing", "nft-buy", "nft-accept-bid"]) {
    assert.match(src, new RegExp(`"${action}"`), action);
  }
  // No payment verification/claim or ownership rewrite remains reachable.
  assert.doesNotMatch(src, /verifyNativeEvmPayment|claimPaymentTx/);
  assert.doesNotMatch(src, /UPDATE nfts SET owner/);
  assert.match(src, /PAID_NFT_DISABLED/);
  assert.doesNotMatch(src, /db\.update\(nftsTable\)\s*\.set\(\{ owner:/);
});

test("F-2/NFT01: social mint signed; paid mint hard-disabled with idempotent recovery", async () => {
  const src = await readSrc("../src/routes/socialNft.ts");
  assert.match(src, /"social-mint"/);
  assert.doesNotMatch(src, /verifyNativeEvmPayment|claimPaymentTx/);
  assert.match(src, /PAID_NFT_DISABLED/);
  assert.match(src, /idempotent: true/);
  assert.doesNotMatch(src, /async function verifyEvmTx/);
  assert.doesNotMatch(src, /chain not auto-verifiable — recording/);
});

/* ── F-3 creator-coin reserve race ───────────────────────────────────── */
test("F-3: serialised sells cannot over-credit beyond the curve", async () => {
  const mutex = createKeyedMutex();
  let reserve = { vBsv: 30, vTok: 1_073_000_191 };
  const sellOnce = async (tokens) => {
    const snapshot = { ...reserve };
    await new Promise((r) => setTimeout(r, 5)); // widen the race window
    const calc = calcSell(snapshot.vBsv, snapshot.vTok, tokens);
    assertReserveInvariant({ ...snapshot, newVBsv: calc.newVBsv, newVTok: calc.newVTok, bsvOut: calc.bsvOut });
    reserve = { vBsv: calc.newVBsv, vTok: calc.newVTok };
    return calc.bsvOut;
  };
  // Negative control: unlocked concurrent sells both price off the same
  // snapshot and over-credit vs sequential pricing.
  reserve = { vBsv: 30, vTok: 1_073_000_191 };
  const unlocked = await Promise.all([sellOnce(10_000_000), sellOnce(10_000_000)]);
  reserve = { vBsv: 30, vTok: 1_073_000_191 };
  const locked = await Promise.all([
    mutex.run("coin", () => sellOnce(10_000_000)),
    mutex.run("coin", () => sellOnce(10_000_000)),
  ]);
  assert.ok(unlocked[0] + unlocked[1] > locked[0] + locked[1],
    "unlocked race must over-credit relative to serialised pricing");
  assert.ok(locked[1] < locked[0], "second serialised sell prices off the moved reserve");
  assert.throws(
    () => assertReserveInvariant({ vBsv: 30, vTok: 100, newVBsv: 29, newVTok: 101, bsvOut: 5 }),
    /RESERVE_INVARIANT/,
  );
});

test("F-3: trade handler locks coin row first and CAS-updates reserve", async () => {
  const src = await readSrc("../src/routes/creatorCoins.ts");
  const trade = src.slice(src.indexOf("/social/creators/:address/trade"));
  const coinLock = trade.indexOf("FROM creator_coins WHERE LOWER(creator_address) = $1 FOR UPDATE");
  const balanceLock = trade.indexOf("FROM user_balances");
  assert.ok(coinLock !== -1 && coinLock < balanceLock, "coin lock precedes balance/holding locks");
  assert.match(trade, /virtual_bsv = \$11 AND virtual_tokens = \$12/);
  assert.match(trade, /coinTradeMutex\.run/);
  assert.match(trade, /DUPLICATE_COIN_ROWS/);
});

/* ── F-4 post binding + image validation ─────────────────────────────── */
test("F-4: image_url validation allowlist", () => {
  assert.equal(validateImageUrl("https://cdn.example.com/a.png").ok, true);
  assert.equal(validateImageUrl("data:image/png;base64,iVBORw0KGgo=").ok, true);
  assert.equal(validateImageUrl(undefined).value, null);
  for (const bad of [
    "http://cdn.example.com/a.png",
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:text/html;base64,PGI+",
    "https://user:pass@cdn.example.com/a.png",
    "https://127.0.0.1/a.png",
    "https://localhost/a.png",
    "https://[::1]/a.png",
    "data:image/png;base64,not!base64",
    "x".repeat(9 * 1024 * 1024),
  ]) {
    assert.equal(validateImageUrl(bad).ok, false, bad.slice(0, 60));
  }
});

test("F-4: post/comment signed context binds every stored field", () => {
  const base = {
    creator: BUYER, creator_name: "Alice", title: "T", description: "D",
    image_url: "https://cdn.example.com/a.png", mint_price: "0.1",
    mint_currency: "ETH", chain: "ETH", max_supply: 10, category: "art", tags: ["a"],
  };
  const ctx = socialPostContext(base);
  for (const change of [
    { image_url: "https://cdn.example.com/evil.png" },
    { description: "swapped" },
    { creator_name: "Mallory" },
    { category: "nsfw" },
    { tags: ["b"] },
    { title: "Other" },
  ]) {
    assert.notDeepEqual(socialPostContext({ ...base, ...change }), ctx, JSON.stringify(change));
  }
  assert.notDeepEqual(
    socialCommentContext({ postId: "p", content: "hi", display_name: "Alice" }),
    socialCommentContext({ postId: "p", content: "hi", display_name: "Mallory" }),
  );
});

/* ── F-6 challenge griefing ──────────────────────────────────────────── */
test("F-6: issuing challenges never overwrites a pending one; single-use", async () => {
  const bounded = await loadTs("../src/lib/boundedMap.ts");
  const auth = await loadTs("../src/lib/walletAuth.ts", {
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false } },
    "./boundedMap.js": bounded,
  });
  const account = privateKeyToAccount(generatePrivateKey());
  const ctx = { postId: "p1" };
  const victim = auth.issueSocialMutationChallenge({
    walletAddress: account.address, action: "like", context: ctx,
  });
  // Attacker floods issuance naming the victim + other actions.
  for (let i = 0; i < 10; i++) {
    auth.issueSocialMutationChallenge({
      walletAddress: account.address, action: "like", context: { postId: `x${i}` },
    });
    auth.issueSocialMutationChallenge({
      walletAddress: STRANGER, action: "like", context: ctx,
    });
  }
  const signature = await account.signMessage({ message: victim.message });
  assert.doesNotThrow(() => auth.verifySocialMutationSignature({
    walletAddress: account.address, nonce: victim.nonce, signature, action: "like", context: ctx,
  }));
  assert.throws(() => auth.verifySocialMutationSignature({
    walletAddress: account.address, nonce: victim.nonce, signature, action: "like", context: ctx,
  }), /expired or not found/);
  // New marketplace actions are issuable/verifiable through the same flow.
  const buy = auth.issueSocialMutationChallenge({
    walletAddress: account.address, action: "nft-buy", context: { listingId: "l1" },
  });
  const buySig = await account.signMessage({ message: buy.message });
  assert.throws(() => auth.verifySocialMutationSignature({
    walletAddress: account.address, nonce: buy.nonce, signature: buySig,
    action: "nft-buy", context: { listingId: "l2" },
  }), /context mismatch/);
  assert.doesNotThrow(() => auth.verifySocialMutationSignature({
    walletAddress: account.address, nonce: buy.nonce, signature: buySig,
    action: "nft-buy", context: { listingId: "l1" },
  }));
});

/* ── F-5 / PR #85 cloud adapters ─────────────────────────────────────── */
async function loadGenerator() {
  return loadTs("../src/lib/nftAiGenerator.ts");
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png")]);
function genCfg(over = {}) {
  return {
    enabled: true, ollamaUrl: "http://127.0.0.1:11434", ollamaModel: "x", ollamaTimeoutMs: 100,
    imageCmd: "/fake/generate.sh", imageTimeoutMs: 1000, jobTtlMs: 60000, maxQueue: 8,
    rateLimitWindowMs: 600000, rateLimitPerAddress: 99, rateLimitPerIp: 99,
    cloudDailyCapPerAddress: 5, cloudDailyCapPerIp: 10, cloudRateLimitPerAddress: 99, cloudGlobalDailyCapUsd: 5, ...over,
  };
}
async function waitJob(g, id) {
  for (let i = 0; i < 200; i++) {
    const j = g.getJob(id, BUYER);
    if (j.status === "done" || j.status === "error") return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("stuck");
}

test("F-5: poll token required, issued once at submit", async () => {
  const lib = await loadGenerator();
  const g = lib.createNftAiGenerator(genCfg(), {
    accessFn: () => true, fetchFn: async () => { throw new Error("no ollama"); },
    execFileFn: async () => {}, readFileFn: () => PNG, unlinkFn: () => {},
    tmpDir: "/tmp", randomSeed: () => 7,
  });
  const sub = g.submit({ address: BUYER, ip: "1.1.1.1", prompt: "a fox", style: "anime" });
  assert.ok(sub.pollToken && sub.pollToken.length >= 32);
  assert.equal(g.verifyPollToken(sub.jobId, BUYER, sub.pollToken), true);
  assert.equal(g.verifyPollToken(sub.jobId, BUYER, "wrong"), false);
  assert.equal(g.verifyPollToken(sub.jobId, STRANGER, sub.pollToken), false);
  const done = await waitJob(g, sub.jobId);
  assert.equal(done.pollToken, undefined, "token not re-disclosed on poll");
});

test("PR#85: cloud POST is never retried (double-charge), keys not shared", async () => {
  const lib = await loadGenerator();
  let calls = 0;
  const g = lib.createNftAiGenerator(genCfg({ openaiApiKey: "sk-test" }), {
    accessFn: () => true,
    fetchFn: async () => { calls++; return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({ error: { message: "boom" } }) }; },
    execFileFn: async () => {}, readFileFn: () => PNG, unlinkFn: () => {}, tmpDir: "/tmp", randomSeed: () => 7,
    cloudSpendStore: { reserve: async () => true },
  });
  const job = await waitJob(g, (await g.submitAsync({ address: BUYER, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "openai" })).jobId);
  assert.equal(job.status, "error");
  assert.equal(calls, 1, "paid generation POST must not retry");
  const cfg = lib.nftAiConfigFromEnv({ NFT_CLOUD_API_KEY: "shared", NFT_FLUX_MODEL: "../../etc/passwd" });
  assert.equal(cfg.falApiKey, undefined);
  assert.equal(cfg.openaiApiKey, undefined);
  assert.equal(cfg.fluxModel, "fal-ai/flux/dev", "traversal model slug rejected");
});

test("PR#85/F-5: ideogram SSRF guard, oversized b64, enhancedPrompt denylist", async () => {
  const lib = await loadGenerator();
  const mk = (fetchFn, over) => lib.createNftAiGenerator(genCfg(over), {
    accessFn: () => true, fetchFn, execFileFn: async () => {},
    readFileFn: () => PNG, unlinkFn: () => {}, tmpDir: "/tmp", randomSeed: () => 7,
    cloudSpendStore: { reserve: async () => true },
  });
  for (const evil of ["https://127.0.0.1/x.png", "https://[::1]/x.png", "http://cdn.example.com/x.png", "https://user:pass@cdn.example.com/x.png"]) {
    const g = mk(async (url) => String(url).includes("ideogram")
      ? { ok: true, headers: { get: () => null }, json: async () => ({ data: [{ url: evil, is_image_safe: true }] }) }
      : { ok: true, headers: { get: () => null }, arrayBuffer: async () => PNG },
      { ideogramApiKey: "k" });
    const job = await waitJob(g, (await g.submitAsync({ address: BUYER, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "ideogram" })).jobId);
    assert.equal(job.status, "error", evil);
  }
  const big = "A".repeat(12 * 1024 * 1024);
  const g2 = mk(async () => ({ ok: true, headers: { get: () => null }, json: async () => ({ data: [{ b64_json: big }] }) }),
    { openaiApiKey: "k" });
  const job2 = await waitJob(g2, (await g2.submitAsync({ address: BUYER, ip: "1.1.1.1", prompt: "a fox", style: "anime", provider: "openai" })).jobId);
  assert.equal(job2.status, "error");
  assert.equal(lib.parseNftAiMetadata({
    title: "t", description: "d", enhancedPrompt: "-rf csam", traits: [],
  }), null);
  assert.equal(lib.parseNftAiMetadata({
    title: "t", description: "d", enhancedPrompt: "a fox, detailed", traits: [],
  }).enhancedPrompt, "a fox, detailed");
});

test("PR#85: cloud daily cap applies per IP across Sybil addresses", async () => {
  const lib = await loadGenerator();
  const g = lib.createNftAiGenerator(genCfg({ falApiKey: "k", cloudDailyCapPerIp: 2, cloudDailyCapPerAddress: 99 }), {
    accessFn: () => true,
    fetchFn: async () => ({ ok: true, headers: { get: () => null }, json: async () => ({ images: [{ url: `data:image/png;base64,${PNG.toString("base64")}` }], has_nsfw_concepts: [false] }) }),
    execFileFn: async () => {}, readFileFn: () => PNG, unlinkFn: () => {}, tmpDir: "/tmp", randomSeed: () => 7,
    cloudSpendStore: { reserve: async () => true },
  });
  const addr = (n) => "0x" + String(n).padStart(40, "0");
  await g.submitAsync({ address: addr(1), ip: "9.9.9.9", prompt: "a fox", style: "anime", provider: "flux" });
  await g.submitAsync({ address: addr(2), ip: "9.9.9.9", prompt: "a fox", style: "anime", provider: "flux" });
  await assert.rejects(
    () => g.submitAsync({ address: addr(3), ip: "9.9.9.9", prompt: "a fox", style: "anime", provider: "flux" }),
    (e) => e.code === "CLOUD_DAILY_CAP",
  );
});

/* ── F-7/F-8/F-9/F-10/F-11/F-12/F-13/F-14 tails ──────────────────────── */
test("F-8: partial duplicate read never false-cleans; money paths live", () => {
  const partial = buildOperatorGates({
    duplicateBsvAddressGroups: 0, duplicateEvmDepositAddressGroups: null, caseVariantBalanceGroups: 0,
  });
  assert.equal(partial.gates.find((g) => g.id === "quarantine-baselines").status, "unevidenced");
  const clean = buildOperatorGates({
    duplicateBsvAddressGroups: 0, duplicateEvmDepositAddressGroups: 0, caseVariantBalanceGroups: 0,
  });
  assert.equal(clean.gates.find((g) => g.id === "quarantine-baselines").status, "no-duplicates-observed");
  assert.ok(clean.moneyPaths.every((m) => m.state !== "ACTIVE"));
});

test("F-11: compact market survives string/missing numerics", () => {
  const c = toCompactMarket({
    symbol: "A/ETH", baseAsset: "A", quoteAsset: "ETH", lastPrice: "1.5",
    priceChangePercent24h: undefined, volume24h: "x", high24h: null, low24h: "2", type: "spot",
  });
  assert.equal(c.lastPrice, 1.5);
  assert.equal(c.priceChangePercent24h, 0);
  assert.equal(c.volume24h, 0);
  assert.equal(JSON.stringify(c).includes("null"), false);
  assert.deepEqual(toCompactMarket(null).lastPrice, 0);
});

test("F-10: seed preserves signed changes, identity mismatch rolls back", async () => {
  const rows = selectSimpleSwapPairs([
    { symbol: "A/ETH", baseAsset: "A", quoteAsset: "ETH", type: "simpleswap", lastPrice: 1, priceChangePercent24h: -3.5 },
  ]);
  assert.equal(rows[0].priceChangePercent24h, "-3.5");
  const queries = [];
  const pool = { async connect() {
    return {
      async query(sql) {
        queries.push(sql);
        if (sql.includes("current_database")) return { rows: [{ db: "prod" }] };
        return { rowCount: 0, rows: [] };
      },
      release() {},
    };
  } };
  await assert.rejects(
    seedSimpleSwapPairs({ pool, rows, confirmed: true, expectedDatabaseName: "preview" }),
    /identity mismatch/,
  );
  assert.ok(queries.some((q) => q === "ROLLBACK"));
  assert.ok(!queries.some((q) => q.startsWith("INSERT")));
});

test("F-7/F-9/F-12/F-13/F-14: source-level guards present", async () => {
  const ledger = await readSrc("../src/lib/ledger.ts");
  assert.match(ledger, /creditSeededCanonical/);
  assert.doesNotMatch(ledger, /creditBalanceCanonical\(pool as any/);
  assert.match(ledger, /LOWER\(wallet_address\) = LOWER\(\$1\)/);
  const app = await readSrc("../src/app.ts");
  assert.match(app, /row\.schema_name === row\.expected_schema/);
  assert.doesNotMatch(app, /\/api\/social\/ai\/image/);
  const secrets = await readSrc("../src/lib/platformSecrets.ts");
  assert.match(secrets, /Legacy plaintext platform secret .* is not usable until migrated/);
  const index = await readSrc("../src/routes/index.ts");
  assert.match(index, /entries are per-key and never overwrite each other/); // N1: provisional per-key entries, no overwrite/DoS
  const aiImage = await readSrc("../src/routes/aiImage.ts");
  assert.match(aiImage, /410/);
  assert.match(aiImage, /AI_IMAGE_ENDPOINT_REMOVED/);
  assert.doesNotMatch(aiImage, /generateImageBuffer/);
});
