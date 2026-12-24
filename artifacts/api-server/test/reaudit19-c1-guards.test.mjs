import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("R19-C1 deploy-escrow.ts is dry-run by default with exact chain confirm", () => {
  const src = read("../../orahdex-contracts/scripts/deploy-escrow.ts");
  assert.match(src, /ORAHDEX_CONFIRM_DEPLOY_CHAIN_ID !== String\(chainId\)/);
  assert.ok(src.indexOf("DRY-RUN") < src.indexOf("Escrow.deploy"), "guard before deploy");
});

test("R19-C1 deploy-htlc-standalone dry-run, confirm and expected chain", () => {
  const src = read("../../orahdex-contracts/scripts/deploy-htlc-standalone.mjs");
  assert.match(src, /--confirm-deploy/);
  assert.match(src, /--expected-chain-id/);
  assert.match(src, /no default chain/);
  assert.ok(src.indexOf("DRY-RUN") < src.indexOf("factory.deploy"), "guard before deploy");
  const script = new URL("../../orahdex-contracts/scripts/deploy-htlc-standalone.mjs", import.meta.url).pathname;
  const out = execFileSync("node", [script, "--chain", "sepolia"], { encoding: "utf8" });
  assert.match(out, /DRY-RUN: would deploy OrahDEXHTLC on Sepolia \(11155111\)/);
  assert.match(out, /Nothing deployed/);
  assert.throws(
    () => execFileSync("node", [script, "--chain", "sepolia", "--confirm-deploy", "--expected-chain-id", "1"], { encoding: "utf8", stdio: "pipe" }),
    /Command failed/,
  );
});
