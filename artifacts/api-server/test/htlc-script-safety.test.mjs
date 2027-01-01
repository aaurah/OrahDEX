import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as secp from "@noble/secp256k1";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import express from "express";
import * as htlcRecovery from "../src/lib/htlcRecovery.mjs";

async function loadTypeScriptModule(relativePath) {
  const entryPoint = fileURLToPath(new URL(relativePath, import.meta.url));
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    write: false,
  });
  const source = Buffer.from(result.outputFiles[0].contents).toString("base64");
  return import(`data:text/javascript;base64,${source}`);
}

async function loadRoute(relativePath, dependencies) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    Buffer,
    Date,
    URL,
    process: { env: {} },
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected route dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports.default;
}

function scriptTokens(scriptHex) {
  const script = Buffer.from(scriptHex, "hex");
  const tokens = [];
  for (let offset = 0; offset < script.length;) {
    const opcode = script[offset++];
    if (opcode <= 75) {
      tokens.push({ push: script.subarray(offset, offset + opcode) });
      offset += opcode;
    } else if (opcode === 0x4c) {
      const length = script[offset++];
      tokens.push({ push: script.subarray(offset, offset + length) });
      offset += length;
    } else if (opcode === 0x4d) {
      const length = script.readUInt16LE(offset);
      offset += 2;
      tokens.push({ push: script.subarray(offset, offset + length) });
      offset += length;
    } else {
      tokens.push({ op: opcode });
    }
  }
  return tokens;
}

const validForkIdSignature = `30440220${"11".repeat(32)}0220${"22".repeat(32)}41`;

test("BSV HTLC script requires recipient/sender signatures and the CLTV refund deadline", async () => {
  const htlc = await loadTypeScriptModule("../src/lib/htlc.ts");
  const recipientPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(1), true)).toString("hex");
  const senderPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(2), true)).toString("hex");
  const currentBlockHeight = 950_000;
  const locktimeBlocks = currentBlockHeight + 144;
  const result = htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks,
    recipientPubKey,
    senderPubKey,
  });
  const tokens = scriptTokens(result.redeemScript);
  const opcodes = tokens.filter((token) => token.op != null).map((token) => token.op);

  assert.equal(htlc.verifySecret(result.secret, result.secretHash), true);
  assert.equal(htlc.verifySecret(`${result.secret}00`, result.secretHash), false);
  assert.equal(opcodes.filter((opcode) => opcode === 0xac).length, 2, "both branches must require CHECKSIG");
  assert.ok(opcodes.includes(0x88), "claim branch must fail on a wrong preimage");
  assert.ok(opcodes.includes(0xb1), "refund branch must enforce CLTV");
  assert.ok(opcodes.includes(0x75), "refund branch must drop the CLTV operand before signature check");
  assert.equal(Buffer.concat(tokens[4].push ? [tokens[4].push] : []).toString("hex"), recipientPubKey);
  assert.equal(Buffer.concat(tokens[10].push ? [tokens[10].push] : []).toString("hex"), senderPubKey);

  const claim = scriptTokens(htlc.buildClaimScriptSig(validForkIdSignature, result.secret, result.redeemScript));
  assert.equal(claim.length, 4);
  assert.equal(claim[0].push.toString("hex"), validForkIdSignature);
  assert.equal(claim[1].push.toString("hex"), result.secret);
  assert.deepEqual(claim[2], { op: 0x51 });

  const refund = scriptTokens(htlc.buildRefundScriptSig(validForkIdSignature, result.redeemScript));
  assert.equal(refund.length, 3, "refund must not include a bearer dummy stack item");
  assert.equal(refund[0].push.toString("hex"), validForkIdSignature);
  assert.equal(refund[1].push.length, 0, "OP_0 selects the sender refund branch");

  assert.throws(() => htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks,
    recipientPubKey,
  }), /public key/);
  assert.throws(() => htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks: currentBlockHeight + 1,
    recipientPubKey,
    senderPubKey,
  }), /144 blocks/);
  assert.throws(() => htlc.buildHtlc({
    currentBlockHeight,
    locktimeBlocks,
    recipientPubKey: `02${"ff".repeat(32)}`,
    senderPubKey,
  }), /valid secp256k1 point/);
});

test("BSV intent HTLC source refuses unsigned claim/refund paths", async () => {
  const intentModule = await loadTypeScriptModule("../src/lib/bsvIntentSettlement.ts");
  const claimPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(3), true)).toString("hex");
  const refundPubKey = Buffer.from(secp.getPublicKey(new Uint8Array(32).fill(4), true)).toString("hex");
  const currentBlockHeight = 1_000_000;
  const deadlineBlocks = currentBlockHeight + 144;
  const intent = {
    intentId: "intent-test",
    nonce: "nonce-test",
    userAddress: "user",
    solverAddress: "solver",
    tokenIn: "BSV",
    tokenOut: "USDT",
    amountInSat: 100_000,
    minAmountOut: "1",
    destinationChain: "1",
    destinationAddress: "0x0000000000000000000000000000000000000001",
    deadlineTs: 2_000_000_000,
    deadlineBlocks,
  };
  const settlement = intentModule.buildIntentSettlement({
    intent,
    currentBlockHeight,
    deadlineBlocks,
    claimPubKey,
    refundPubKey,
  });
  const tokens = scriptTokens(settlement.redeemScript);
  const opcodes = tokens.filter((token) => token.op != null).map((token) => token.op);
  assert.equal(opcodes.filter((opcode) => opcode === 0xac).length, 2);
  assert.ok(opcodes.includes(0xb1));
  assert.throws(() => intentModule.buildIntentSettlement({ intent, deadlineBlocks }), /verified BSV tip/);
  assert.throws(
    () => intentModule.buildIntentClaimScriptSig(settlement.intentPayload, settlement.secret, settlement.redeemScript),
    /requires a DER/,
  );
  assert.throws(
    () => intentModule.buildIntentRefundScriptSig(settlement.redeemScript),
    /requires a DER/,
  );
});

test("public legacy BSV HTLC status routes omit spend material and retain safe status", async () => {
  const bsvIntentSessionsTable = {
    id: "intent.id",
    userAddress: "intent.userAddress",
    status: "intent.status",
    createdAt: "intent.createdAt",
  };
  const htlcLocksTable = { id: "lock.id" };
  const evmToBsvSwapsTable = { id: "evmSwap.id" };
  const script = "76a914legacy-spend-script";
  const secret = "a".repeat(64);
  const secretHash = "b".repeat(64);
  const intentRow = {
    id: "intent-1",
    intentHash: "intent-hash",
    nonce: "public-nonce",
    userAddress: "user-bsv-address",
    solverAddress: null,
    tokenIn: "BSV",
    tokenOut: "USDT",
    amountInSat: 50_000,
    minAmountOut: "1",
    destinationChain: "1",
    destinationAddress: "0x0000000000000000000000000000000000000001",
    deadlineTs: 2_000_000_000,
    deadlineBlocks: 1_000_144,
    secret,
    secretHash,
    redeemScript: script,
    htlcAddress: "1IntentAddress",
    fundingTxid: "funding-txid",
    fundingVout: 0,
    fundingConfirmed: false,
    confirmations: 0,
    solverPaymentTxid: null,
    fillNote: null,
    claimTxid: null,
    refundTxid: null,
    auditTxid: null,
    status: "FUNDED",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    expiresAt: new Date("2026-01-02T00:00:00Z"),
  };
  const lockRow = {
    id: "lock-1",
    secret,
    secretHash,
    redeemScript: script,
    htlcAddress: "1LockAddress",
    amountBsv: "0.0005",
    locktimeBlocks: 1_000_144,
    senderBsvAddress: "1SenderAddress",
    recipientEvmAddress: "0x0000000000000000000000000000000000000001",
    evmChainId: 1,
    status: "funded",
    fundingTxid: "legacy-funding-txid",
    mintTxHash: null,
    createdAtBlock: 1_000_000,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
  const logs = [];
  const logger = {
    info(...args) { logs.push(args); },
    warn(...args) { logs.push(args); },
    error(...args) { logs.push(args); },
  };
  const rowsForTable = table => table === htlcLocksTable ? [lockRow] : [intentRow];
  const db = {
    select() {
      return {
        from(table) {
          return {
            where() {
              const rows = rowsForTable(table);
              const query = Promise.resolve(rows);
              query.orderBy = () => ({ limit: async () => rows });
              return query;
            },
          };
        },
      };
    },
  };
  const tables = { bsvIntentSessionsTable, evmToBsvSwapsTable, htlcLocksTable };
  const common = {
    express,
    "@workspace/db": { db },
    "@workspace/db/schema": tables,
    "drizzle-orm": {
      eq: (...values) => values,
      and: (...values) => values,
      desc: value => value,
    },
    "./logger.js": { logger },
    "../lib/logger.js": { logger },
    "node:crypto": {
      randomUUID: () => "unused-route-test-id",
      randomBytes: () => Buffer.alloc(32, 1),
    },
    "./bsvIntentSettlement.js": {
      buildIntentSettlement() { throw new Error("unexpected creation in status test"); },
      buildIntentOpReturn() { throw new Error("unexpected creation in status test"); },
      computeIntentHash() { throw new Error("unexpected creation in status test"); },
      INTENT_MIN_SAT: 10_000,
      INTENT_DEFAULT_LOCKTIME_BLOCKS: 144,
    },
    "../lib/bsvIntentSettlement.js": {
      buildIntentSettlement() { throw new Error("unexpected creation in status test"); },
      buildIntentOpReturn() { throw new Error("unexpected creation in status test"); },
      computeIntentHash() { throw new Error("unexpected creation in status test"); },
      INTENT_MIN_SAT: 10_000,
      INTENT_DEFAULT_LOCKTIME_BLOCKS: 144,
    },
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
    "./bsvChainMonitor.js": { getBsvChainStatus: async () => ({ blockHeight: 1_000_000 }) },
    "../lib/bsvChainMonitor.js": { getBsvChainStatus: async () => ({ blockHeight: 1_000_000 }) },
    "../lib/bsvNetworkConfig.js": {
      BSV_NET: { isTestnet: false, explorer: "https://example.invalid/tx/" },
    },
    viem: {
      createPublicClient() { throw new Error("unexpected chain read in BSV status test"); },
      http() { throw new Error("unexpected chain read in BSV status test"); },
      parseAbi() { return []; },
      formatEther() { return "0"; },
    },
    "../lib/htlcRecovery.mjs": htlcRecovery,
  };

  const bsvIntentRouter = await loadRoute("../src/routes/bsvIntent.ts", common);
  const swapsRouter = await loadRoute("../src/routes/swaps.ts", common);
  const bridgeRouter = await loadRoute("../src/routes/bridge.ts", common);
  const app = express();
  app.use(express.json());
  app.use("/api", bsvIntentRouter);
  app.use("/api", swapsRouter);
  app.use("/api/bridge", bridgeRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));

  const read = async path => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    return { status: response.status, body: await response.json() };
  };
  const post = async path => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const responses = [
      await read("/api/bsv-intent?userAddress=user-bsv-address"),
      await read("/api/bsv-intent/intent-1?userAddress=user-bsv-address"),
      await read("/api/swaps/intent-1?userAddress=user-bsv-address"),
      await read("/api/bridge/htlc/lock-1"),
    ];
    for (const response of responses) assert.equal(response.status, 200);
    const payloads = [
      responses[0].body[0],
      responses[1].body,
      responses[2].body,
      responses[3].body,
    ];
    for (const payload of payloads) {
      assert.equal(payload.secret, undefined);
      assert.equal(payload.secretHash, undefined);
      assert.equal(payload.redeemScript, undefined);
    }
    assert.equal(payloads[0].status, "FUNDED");
    assert.equal(payloads[1].htlcAddress, "1IntentAddress");
    assert.equal(payloads[2].fundingTxid, "funding-txid");
    assert.equal(payloads[3].status, "funded");
    assert.equal(payloads[3].fundingTxid, "legacy-funding-txid");
    assert.equal(payloads[3].settlementPaused, true);
    assert.doesNotMatch(JSON.stringify(responses), new RegExp(`${secret}|${secretHash}|${script}`));
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(`${secret}|${secretHash}|${script}`));

    const pausedWrites = await Promise.all([
      post("/api/bsv-intent"),
      post("/api/bsv-intent/intent-1/fill"),
      post("/api/bsv-intent/intent-1/refund"),
      post("/api/swaps/bsv-evm"),
      post("/api/bridge/htlc/create"),
    ]);
    for (const response of pausedWrites) {
      assert.equal(response.status, 503);
      assert.equal(response.body.secretHash, undefined);
      assert.equal(response.body.redeemScript, undefined);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("admin BSV intent review keeps spend fields private in both API and UI", async () => {
  const adminSource = await readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8");
  const routeStart = adminSource.indexOf('router.get("/bsv-intents"');
  const routeEnd = adminSource.indexOf('router.post("/bsv-intents/:id/force-expire"', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const adminListRoute = adminSource.slice(routeStart, routeEnd);
  assert.match(adminListRoute, /requireAdminToken/);
  assert.doesNotMatch(adminListRoute, /secretHash\s*:|redeemScript\s*:/);

  const adminPage = await readFile(
    new URL("../../bsv-dex/src/pages/admin/BsvIntents.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(adminPage, /intent\.secretHash|intent\.redeemScript|BSV Locking Script/);

  const bridgePage = await readFile(
    new URL("../../bsv-dex/src/pages/Bridge.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(bridgePage, /lock\.secretHash|lock\.redeemScript|Send \{lock\.amountBsv\} BSV/);
  assert.match(bridgePage, /Do not send funds to this legacy address/);
});
