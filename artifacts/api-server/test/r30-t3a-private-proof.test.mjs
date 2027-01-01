import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import express from "express";
import ts from "typescript";
import { privateKeyToAccount } from "viem/accounts";
import { hashMessage, keccak256 } from "viem";
import * as secp from "@noble/secp256k1";

// R30 T3a behavioural mounted-route tests: real Express mounting (incl.
// /api prefix and a nested settlement router), real EVM signatures, and
// the real walletReadAccess guard. Only the signature-recovery primitive
// is re-implemented here (same personal_sign recovery as walletAuth) so
// the transpiled module can run without the full server dependency graph.
const OWNER = privateKeyToAccount(`0x${"11".repeat(32)}`);
const OTHER = privateKeyToAccount(`0x${"22".repeat(32)}`);

function verifyWalletMessageSignature(wallet, message, signature) {
  const sig = signature.startsWith("0x") ? signature.slice(2) : signature;
  if (!/^[0-9a-fA-F]{130}$/.test(sig)) throw new Error("bad signature");
  const v = parseInt(sig.slice(128, 130), 16);
  const recovered = new Uint8Array(65);
  recovered[0] = v >= 27 ? v - 27 : v;
  recovered.set(Buffer.from(sig.slice(0, 64), "hex"), 1);
  recovered.set(Buffer.from(sig.slice(64, 128), "hex"), 33);
  const pub = secp.recoverPublicKey(recovered, Buffer.from(hashMessage(message).slice(2), "hex"), { prehash: false });
  const uncompressed = secp.Point.fromBytes(pub).toBytes(false);
  const address = `0x${keccak256(uncompressed.slice(1)).slice(-40)}`;
  if (address.toLowerCase() !== wallet.toLowerCase()) throw new Error("signer mismatch");
}

async function loadGuard() {
  const src = await readFile(new URL("../src/lib/walletReadAccess.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, {
    exports, Buffer, Date, console,
    require: (name) => {
      if (name === "node:crypto") return crypto;
      if (name === "./walletAuth.js") return { verifyWalletMessageSignature };
      throw new Error(name);
    },
  });
  return exports;
}

const ORDERS = new Map([
  ["own-1", { id: "own-1", walletAddress: OWNER.address }],
  ["foreign-1", { id: "foreign-1", walletAddress: OTHER.address }],
]);
const SESSIONS = new Map([
  ["sess-1", { id: "sess-1", sellerAddress: OWNER.address, buyerAddress: OTHER.address }],
]);

async function startServer(guard) {
  const app = express();
  const router = express.Router();
  router.get("/account/read-challenge", (req, res) => {
    try {
      res.json(guard.issueWalletReadChallenge(String(req.query.walletAddress), String(req.query.scope)));
    } catch { res.status(503).json({ error: "unavailable" }); }
  });
  router.get("/orders", (req, res) => {
    if (!guard.requireWalletReadProof(req, res, String(req.query.walletAddress ?? ""), "orders")) return;
    res.json({ ok: "orders" });
  });
  router.post("/orders", (req, res) => {
    if (!guard.requireWalletReadProof(req, res, String(req.query.walletAddress ?? ""), "orders")) return;
    res.json({ ok: "orders-post" });
  });
  router.get("/orders/:orderId", (req, res) => {
    const wallet = String(req.query.walletAddress ?? "");
    if (!guard.requireWalletReadProof(req, res, wallet, "orders")) return;
    const order = ORDERS.get(req.params.orderId);
    if (!order || order.walletAddress.toLowerCase() !== wallet.toLowerCase()) {
      res.status(404).json({ error: "Order not found" });
      return;
    }
    res.json(order);
  });
  router.get("/balances", (req, res) => {
    if (!guard.requireWalletReadProof(req, res, String(req.query.walletAddress ?? ""), "portfolio")) return;
    res.json({ ok: "balances" });
  });
  router.get("/deposit/history", (req, res) => {
    if (!guard.requireWalletReadProof(req, res, String(req.query.walletAddress ?? ""), "deposit-history")) return;
    res.json({ ok: "deposit-history" });
  });
  router.get("/stripe/orders", (req, res) => {
    if (!guard.requireWalletReadProof(req, res, String(req.query.walletAddress ?? ""), "stripe-orders")) return;
    res.json({ ok: "stripe-orders" });
  });
  const settlement = express.Router();
  settlement.get("/session/:id", (req, res) => {
    const session = SESSIONS.get(req.params.id);
    if (!session || !guard.hasAnyWalletReadProof(
      req, res, [session.sellerAddress, session.buyerAddress], "portfolio")) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json(session);
  });
  router.use("/settlement/evm", settlement);
  app.use("/api", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}/api` };
}

/** Sign once (explicit action) and return a spender for single-use proofs. */
async function signOnce(base, account, scope) {
  const challenge = await (await fetch(
    `${base}/account/read-challenge?walletAddress=${account.address}&scope=${scope}`)).json();
  assert.match(challenge.message, new RegExp(`scope: ${scope}`));
  assert.match(challenge.message, new RegExp(`wallet: ${account.address.toLowerCase()}`));
  const sig = await account.signMessage({ message: challenge.message });
  const nonces = [...challenge.nonces];
  return {
    challenge, sig,
    headers: () => ({
      "x-wallet-read-sig": sig,
      "x-wallet-read-bundle": challenge.bundleId,
      "x-wallet-read-nonce": nonces.shift(),
      "x-wallet-read-expires": String(challenge.expiresAt),
    }),
  };
}

test("T3a mounted routes: headers-only single-use scoped proof, replay/cross-scope/query rejected", async (t) => {
  const guard = await loadGuard();
  const { server, base } = await startServer(guard);
  t.after(() => server.close());
  const ownerQ = `walletAddress=${OWNER.address}`;

  // No proof at all.
  assert.equal((await fetch(`${base}/orders?${ownerQ}`)).status, 401);

  const orders = await signOnce(base, OWNER, "orders");
  assert.match(orders.challenge.message, /GET \/orders\/:orderId/);
  assert.doesNotMatch(orders.challenge.message, /GET \/balances/);

  // Header proof works once; exact replay of the captured proof fails.
  const first = orders.headers();
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: first })).status, 200);
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: first })).status, 401, "replay rejected");
  // Next single-use nonce from the same sign-once bundle works (polls).
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: orders.headers() })).status, 200);

  // Concurrent replay race: exactly one of five identical proofs wins.
  const raced = orders.headers();
  const statuses = await Promise.all(Array.from({ length: 5 }, async () =>
    (await fetch(`${base}/orders?${ownerQ}`, { headers: raced })).status));
  assert.deepEqual(statuses.sort(), [200, 401, 401, 401, 401]);

  // Query-string bearer is rejected, alone and alongside valid headers,
  // and the rejected attempt does not burn the header nonce.
  const leaked = orders.headers();
  const queryProof = new URLSearchParams({
    walletAddress: OWNER.address,
    sig: leaked["x-wallet-read-sig"], nonce: leaked["x-wallet-read-nonce"],
    bundleId: leaked["x-wallet-read-bundle"], expiresAt: leaked["x-wallet-read-expires"],
  });
  assert.equal((await fetch(`${base}/orders?${queryProof}`)).status, 401, "query proof rejected");
  assert.equal((await fetch(`${base}/orders?${queryProof}`, { headers: leaked })).status, 401,
    "query proof rejected even with valid headers");
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: leaked })).status, 200,
    "nonce not burned by rejected query attempt");

  // Scope is not interchangeable, in either direction, and a cross-scope
  // attempt does not burn the nonce for its real scope.
  const crossScope = orders.headers();
  assert.equal((await fetch(`${base}/balances?${ownerQ}`, { headers: crossScope })).status, 401,
    "orders proof cannot read portfolio");
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: crossScope })).status, 200);
  const portfolio = await signOnce(base, OWNER, "portfolio");
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: portfolio.headers() })).status, 401,
    "portfolio proof cannot read orders");
  assert.equal((await fetch(`${base}/balances?${ownerQ}`, { headers: portfolio.headers() })).status, 200);

  // Method binding: a GET orders proof cannot authorise POST /orders.
  assert.equal((await fetch(`${base}/orders?${ownerQ}`,
    { method: "POST", headers: orders.headers() })).status, 401);

  // Sibling scopes are not interchangeable either.
  const deposit = await signOnce(base, OWNER, "deposit-history");
  assert.equal((await fetch(`${base}/stripe/orders?${ownerQ}`, { headers: deposit.headers() })).status, 401);
  assert.equal((await fetch(`${base}/deposit/history?${ownerQ}`, { headers: deposit.headers() })).status, 200);
  const stripe = await signOnce(base, OWNER, "stripe-orders");
  assert.equal((await fetch(`${base}/deposit/history?${ownerQ}`, { headers: stripe.headers() })).status, 401);
  assert.equal((await fetch(`${base}/stripe/orders?${ownerQ}`, { headers: stripe.headers() })).status, 200);

  // Foreign wallet bundle and wrong-signer signature are denied.
  const foreign = await signOnce(base, OTHER, "orders");
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: foreign.headers() })).status, 401,
    "other wallet's proof cannot read owner's orders");
  const tampered = orders.headers();
  tampered["x-wallet-read-expires"] = String(Number(tampered["x-wallet-read-expires"]) + 60);
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, { headers: tampered })).status, 401,
    "expiry is bound to the signed bundle");

  // Expired bundle is denied (issued in the past via the guard directly).
  const expired = guard.issueWalletReadChallenge(OWNER.address, "orders", Date.now() - 400_000);
  const expiredSig = await OWNER.signMessage({ message: expired.message });
  assert.equal((await fetch(`${base}/orders?${ownerQ}`, {
    headers: {
      "x-wallet-read-sig": expiredSig, "x-wallet-read-bundle": expired.bundleId,
      "x-wallet-read-nonce": expired.nonces[0], "x-wallet-read-expires": String(expired.expiresAt),
    },
  })).status, 401);
});

test("T3a mounted routes: uniform 404 for foreign and nonexistent ids", async (t) => {
  const guard = await loadGuard();
  const { server, base } = await startServer(guard);
  t.after(() => server.close());
  const ownerQ = `walletAddress=${OWNER.address}`;
  const orders = await signOnce(base, OWNER, "orders");

  const own = await fetch(`${base}/orders/own-1?${ownerQ}`, { headers: orders.headers() });
  assert.equal(own.status, 200);
  const foreignRes = await fetch(`${base}/orders/foreign-1?${ownerQ}`, { headers: orders.headers() });
  const missingRes = await fetch(`${base}/orders/nope-1?${ownerQ}`, { headers: orders.headers() });
  assert.equal(foreignRes.status, 404);
  assert.equal(missingRes.status, 404);
  assert.deepEqual(await foreignRes.json(), await missingRes.json(), "identical 404 body");

  // Settlement: either party may read; a third wallet and a nonexistent
  // id are indistinguishable.
  const party = await signOnce(base, OTHER, "portfolio");
  assert.equal((await fetch(`${base}/settlement/evm/session/sess-1`,
    { headers: party.headers() })).status, 200, "buyer party allowed");
  const stranger = await signOnce(base, privateKeyToAccount(`0x${"33".repeat(32)}`), "portfolio");
  const foreignSession = await fetch(`${base}/settlement/evm/session/sess-1`,
    { headers: stranger.headers() });
  const missingSession = await fetch(`${base}/settlement/evm/session/nope`,
    { headers: stranger.headers() });
  assert.equal(foreignSession.status, 404);
  assert.equal(missingSession.status, 404);
  assert.deepEqual(await foreignSession.json(), await missingSession.json());
  // No proof at all: still the same 404, no existence oracle.
  assert.equal((await fetch(`${base}/settlement/evm/session/sess-1`)).status, 404);
});
