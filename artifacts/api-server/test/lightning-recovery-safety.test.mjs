import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { claimLightningInvoice } from "../src/lib/lightningClaim.ts";
import { spotGateDecision, classifySpotRoute } from "../src/lib/spotTradingFlags.mjs";
import { depositEnvelopeDecision } from "../src/lib/dwPolicy.mjs";
const wallet = "0x" + "a".repeat(40);
const rHash = "b".repeat(64);
const input = { wallet, rHash, amountSat: 12345 };
function harness({ env = { DEPOSIT_CREDITING_ENABLED: "true", TRADING_KILL_SWITCH: "false", DEPOSIT_CREDIT_MAX_PER_EVENT: "1", DEPOSIT_WALLET_ALLOWLIST: wallet }, status = "pending", failCredit = false, failMark = false, killAfterCredit = false } = {}) {
  let committed = { status, credits: 0 }, draft, queue = Promise.resolve(), count = 0;
  return {
    state: () => committed, connections: () => count,
    deps: {
      gate: () => spotGateDecision("depositCrediting", env),
      envelope: (walletAddress, amount) => depositEnvelopeDecision({ walletAddress, amount }, env),
      async connect() {
        count++;
        let release;
        const prior = queue;
        queue = new Promise(resolve => { release = resolve; });
        await prior;
        return {
          async query(sql) {
            if (sql === "BEGIN") draft = { ...committed };
            else if (sql === "COMMIT") committed = { ...draft };
            else if (sql === "ROLLBACK") draft = undefined;
            else if (sql.includes("FOR UPDATE")) return { rows: [{ wallet_address: wallet, amount_sat: 12345, status: draft.status }] };
            else if (sql.startsWith("UPDATE lightning_invoices")) {
              if (failMark) throw new Error("mark failed");
              draft.status = "credited"; return { rows: [{ r_hash: rHash }] };
            } else throw new Error("unexpected query");
            return { rows: [] };
          },
          release,
        };
      },
      async credit(_client, address, amount) {
        assert.equal(address, wallet); assert.equal(amount, "0.00012345");
        draft.credits++;
        if (failCredit) throw new Error("credit failed");
        if (killAfterCredit) env.TRADING_KILL_SWITCH = "true";
      },
    },
  };
}
test("GET invoice status is read-only and claims are gated on both mount spellings", async () => {
  const source = await readFile(new URL("../src/routes/lightning.ts", import.meta.url), "utf8");
  const get = source.slice(source.indexOf('router.get("/lightning/invoice/:rHash"'), source.indexOf('router.post("/lightning/invoice/:rHash/claim"'));
  assert.doesNotMatch(get, /UPDATE|INSERT|DELETE|creditAvailable\(|claimLightningInvoice\(/);
  const post = source.slice(source.indexOf('router.post("/lightning/invoice/:rHash/claim"'), source.indexOf('router.post("/lightning/withdraw"'));
  assert.ok(post.indexOf('spotGateDecision("depositCrediting"') < post.indexOf("requireFinancialActionProof"));
  assert.match(post, /evidence\.amountSat !== invoice\.amount_sat/);
  for (const prefix of ["/lightning/invoice/", "/lightning/lightning/invoice/"]) {
    assert.equal(classifySpotRoute("GET", prefix + rHash), null);
    assert.equal(classifySpotRoute("POST", prefix + rHash + "/claim"), "depositCrediting");
  }
});
test("claim is rejected before connection with absent flag or kill switch", async () => {
  for (const env of [{}, { DEPOSIT_CREDITING_ENABLED: "true", TRADING_KILL_SWITCH: "false", TRADING_KILL_SWITCH: "true" }]) {
    const h = harness({ env });
    const result = await claimLightningInvoice(h.deps, input);
    assert.equal(result.status, 503); assert.equal(h.connections(), 0); assert.equal(h.state().credits, 0);
  }
});
test("concurrent claims commit exactly one credit", async () => {
  const h = harness();
  const results = await Promise.all([claimLightningInvoice(h.deps, input), claimLightningInvoice(h.deps, input)]);
  assert.equal(results.filter(x => x.ok && !x.alreadyCredited).length, 1);
  assert.equal(results.filter(x => x.ok && x.alreadyCredited).length, 1);
  assert.deepEqual(h.state(), { status: "credited", credits: 1 });
});
test("credit or marking failure rolls back both claim and balance", async () => {
  for (const failure of [{ failCredit: true }, { failMark: true }]) {
    const h = harness(failure);
    await assert.rejects(claimLightningInvoice(h.deps, input));
    assert.deepEqual(h.state(), { status: "pending", credits: 0 });
  }
});
test("legacy settled, mismatched amount, and mismatched owner never credit", async () => {
  for (const [options, patch] of [[{ status: "settled" }, {}], [{}, { amountSat: 12346 }], [{}, { wallet: "0x" + "c".repeat(40) }]]) {
    const h = harness(options);
    const result = await claimLightningInvoice(h.deps, { ...input, ...patch });
    assert.equal(result.ok, false); assert.equal(h.state().credits, 0);
  }
});
test("kill switch activated during transaction rolls everything back", async () => {
  const h = harness({ killAfterCredit: true });
  const result = await claimLightningInvoice(h.deps, input);
  assert.equal(result.status, 503);
  assert.deepEqual(h.state(), { status: "pending", credits: 0 });
});
test("recovery discovery and explicit activation are both trading-gated", () => {
  assert.equal(classifySpotRoute("POST", "/orders/recover-evm", {}), "trading");
  assert.equal(classifySpotRoute("POST", "/orders/recover-evm", { activateOrderKey: rHash }), "trading");
});
