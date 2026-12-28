import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { rpcProxyDecision, MAX_RPC_BATCH } from "../src/lib/rpcProxyPolicy.mjs";
import {
  encryptPlatformSecretValue,
  sweepPlatformSecrets,
} from "../scripts/reencrypt-platform-secrets.mjs";

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(apiRoot, relativePath), "utf8");

// ── R17-1: dead wallet-settle credit handler is deleted ─────────────────────
test("R17-1 trade.ts has no wallet-settle credit handler, only explicit 503", () => {
  const source = readSource("src/routes/trade.ts");
  assert.ok(!source.includes('router.post("/trade/wallet/settle"'), "settle POST handler must be deleted");
  assert.ok(!source.includes("creditBalanceCanonical"), "trade.ts must not credit balances");
  assert.ok(!source.includes("ddf252ad"), "no Transfer-log credit parsing in trade.ts");
  assert.ok(!source.includes("TOKEN_REGISTRY"), "no registry-skip credit path remains");
  assert.match(source, /router\.use\("\/trade\/wallet\/settle"/);
  assert.match(source, /WALLET_SETTLE_DISABLED/);
});

// ── R17-3: calldata siblings gated / withheld ───────────────────────────────
test("R17-3 QuickNode firm-quote route is hard-disabled, no upstream quote fetch", () => {
  const source = readSource("src/routes/quicknode.ts");
  assert.ok(!source.includes("addon/614/swap/v1/quote"), "firm-quote upstream must not be called");
  assert.match(source, /QUICKNODE_SWAP_QUOTE_DISABLED/);
  assert.match(source, /rpcProxyDecision\(chain, req\.body\)/);
});

test("R17-3 RPC proxy allows reads, refuses relay/signing/debug/batch abuse", () => {
  // RPC-07: reads are allowed with method-specific valid params.
  const addr = "0x0000000000000000000000000000000000000001";
  const hash = `0x${"ab".repeat(32)}`;
  for (const [method, params] of [
    ["eth_getBalance", [addr, "latest"]],
    ["eth_call", [{ to: addr, data: "0x" }, "latest"]],
    ["eth_blockNumber", []],
    ["eth_getTransactionReceipt", [hash]],
    ["eth_chainId", []],
  ]) {
    assert.equal(rpcProxyDecision("1", { jsonrpc: "2.0", id: 1, method, params }).allowed, true, method);
  }
  for (const method of [
    "eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "eth_signTransaction",
    "personal_sign", "debug_traceTransaction", "trace_call", "admin_peers",
    "eth_accounts", "wallet_switchEthereumChain", "miner_start",
  ]) {
    const decision = rpcProxyDecision("1", { jsonrpc: "2.0", id: 1, method, params: [] });
    assert.equal(decision.allowed, false, method);
    assert.equal(decision.method, method);
  }
  // One bad method poisons the batch; oversized/malformed bodies fail closed.
  assert.equal(rpcProxyDecision("8453", [
    { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }, { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: [] },
  ]).allowed, false);
  assert.equal(rpcProxyDecision("1", Array.from({ length: MAX_RPC_BATCH + 1 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "eth_blockNumber", params: [] }))).allowed, false);
  assert.equal(rpcProxyDecision("1", []).allowed, false);
  assert.equal(rpcProxyDecision("1", { params: [] }).allowed, false);
  assert.equal(rpcProxyDecision("1", null).allowed, false);
  // Solana: reads/simulate allowed, send/airdrop refused.
  assert.equal(rpcProxyDecision("solana", { jsonrpc: "2.0", id: 1, method: "getBalance", params: ["11111111111111111111111111111111"] }).allowed, true);
  assert.equal(rpcProxyDecision("solana", { jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: ["aGVsbG8="] }).allowed, true);
  assert.equal(rpcProxyDecision("solana", { jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] }).allowed, false);
  assert.equal(rpcProxyDecision("solana", { jsonrpc: "2.0", id: 1, method: "requestAirdrop", params: [] }).allowed, false);
  assert.equal(rpcProxyDecision("solana", { jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [] }).allowed, false);
});

test("R17-3 LiFi quote withholds opaque calldata and approval target", () => {
  const source = readSource("src/lib/lifi.ts");
  assert.ok(!source.includes("raw.transactionRequest"), "provider calldata must not be read through");
  assert.ok(!source.includes("est.approvalAddress"), "approval target must not be read through");
  assert.match(source, /approvalAddress: "",/);
});

// ── R17-5: platform-secrets sweep all-or-nothing ────────────────────────────
const CURRENT = "current-secret-material-at-least-32-bytes";
const NEXT = "staged-secret-material-at-least-32-bytes!";
const IDENTITY = {
  databaseName: "neondb",
  schemaName: "public",
  serverAddress: "169.254.254.254/32",
  serverPort: 5432,
  databaseUser: "neondb_owner",
};

function fakePool(rows, { tableAbsent = false } = {}) {
  const state = new Map(rows.map((r) => [r.key, r.value]));
  const queries = [];
  let snapshot = null;
  return {
    state,
    queries,
    async connect() {
      return {
        async query(sql, params = []) {
          const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
          queries.push(q);
          if (q === "begin" || q === "begin read only") {
            snapshot = new Map(state);
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
          if (q === "commit") { snapshot = null; return { rows: [], rowCount: 0 }; }
          if (q === "rollback") {
            if (snapshot) {
              state.clear();
              for (const [k, v] of snapshot) state.set(k, v);
              snapshot = null;
            }
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith("select set_config")) return { rows: [{}], rowCount: 1 };
          if (q.includes("current_database()")) {
            return {
              rows: [{
                database_name: IDENTITY.databaseName,
                schema_name: IDENTITY.schemaName,
                server_address: IDENTITY.serverAddress,
                server_port: IDENTITY.serverPort,
                database_user: IDENTITY.databaseUser,
                snapshot_at: "2026-12-24",
              }],
              rowCount: 1,
            };
          }
          if (q.startsWith("select to_regclass")) {
            return { rows: [{ reg: tableAbsent ? null : "platform_settings" }], rowCount: 1 };
          }
          if (q.startsWith("select key, value from platform_settings")) {
            return {
              rows: [...state.entries()].map(([key, value]) => ({ key, value })),
              rowCount: state.size,
            };
          }
          if (q.startsWith("update platform_settings")) {
            const [value, key, old] = params;
            if (state.get(key) !== old) return { rows: [], rowCount: 0 };
            state.set(key, value);
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`unexpected query ${q}`);
        },
        release() {},
      };
    },
  };
}

const seedRows = () => [
  { key: "smtp_pass", value: "plain-password" },
  { key: "transak_api_secret", value: encryptPlatformSecretValue("transak_api_secret", "s3cret", NEXT) },
  { key: "coingecko_api_key", value: encryptPlatformSecretValue("coingecko_api_key", "cg", CURRENT) },
];
const ALLOWLIST = ["smtp_pass", "transak_api_secret", "coingecko_api_key", "absent_key"];

test("R17-5 dry-run is read-only, counts total, writes nothing", async () => {
  const pool = fakePool(seedRows());
  const dry = await sweepPlatformSecrets({
    pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: false,
    expectedIdentity: IDENTITY, allowlist: ALLOWLIST,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.committed, false);
  assert.equal(dry.total, 3);
  assert.equal(dry.wouldMigrate, 2);
  assert.equal(dry.migrated, 0);
  assert.ok(pool.queries.includes("begin read only"));
  assert.equal(pool.state.get("smtp_pass"), "plain-password");
});

test("R17-5 confirmed sweep commits only with identity + exact expected total", async () => {
  const pool = fakePool(seedRows());
  await assert.rejects(
    sweepPlatformSecrets({
      pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: true,
      expectedIdentity: IDENTITY, allowlist: ALLOWLIST,
    }),
    /expected-total/i,
  );
  const report = await sweepPlatformSecrets({
    pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: true,
    expectedTotal: 3, expectedIdentity: IDENTITY, allowlist: ALLOWLIST,
  });
  assert.equal(report.committed, true);
  assert.equal(report.migrated, 2);
  assert.notEqual(pool.state.get("smtp_pass"), "plain-password");
  assert.ok(pool.queries.some((q) => q.includes("for update")));
});

test("R17-5 undecryptable row rolls back the whole sweep (no partial commit)", async () => {
  const rows = [...seedRows(), { key: "cmc_api_key", value: "ora2:0123456789abcdef:AAAA:AAAA:AAAA" }];
  const pool = fakePool(rows);
  const before = new Map(pool.state);
  const report = await sweepPlatformSecrets({
    pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: true,
    expectedTotal: 4, expectedIdentity: IDENTITY,
    allowlist: [...ALLOWLIST, "cmc_api_key"],
  });
  assert.equal(report.committed, false);
  assert.equal(report.migrated, 0);
  assert.equal(report.undecryptable, 1);
  assert.deepEqual(pool.state, before, "no row may change on a blocked sweep");
});

test("R17-5 expected-total mismatch and identity mismatch refuse writes", async () => {
  const pool = fakePool(seedRows());
  const before = new Map(pool.state);
  const report = await sweepPlatformSecrets({
    pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: true,
    expectedTotal: 99, expectedIdentity: IDENTITY, allowlist: ALLOWLIST,
  });
  assert.equal(report.committed, false);
  assert.equal(report.expectedTotalMismatch, 1);
  assert.deepEqual(pool.state, before);

  await assert.rejects(
    sweepPlatformSecrets({
      pool: fakePool(seedRows()), currentSecret: CURRENT, nextSecret: NEXT,
      confirmed: true, expectedTotal: 3,
      expectedIdentity: { ...IDENTITY, databaseName: "otherdb" },
      allowlist: ALLOWLIST,
    }),
    /identity does not match/i,
  );
});

test("R17-5 absent platform_settings table is reported explicitly", async () => {
  const pool = fakePool([], { tableAbsent: true });
  const dry = await sweepPlatformSecrets({
    pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: false,
    allowlist: ALLOWLIST,
  });
  assert.equal(dry.tableAbsent, true);
  assert.equal(dry.total, 0);
  assert.ok(dry.rows.every((row) => row.status === "absent"));
});
