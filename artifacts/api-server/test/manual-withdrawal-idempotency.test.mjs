import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);

async function loadTypeScript(relativePath, dependencies) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    BigInt,
    Buffer,
    console: { log() {}, warn() {}, error() {} },
    process: { argv: [], env: {} },
    require(name) {
      return name in dependencies ? dependencies[name] : nodeRequire(name);
    },
  });
  return exports;
}

// Wallet rotation (2026-12-20): the one-off manual restoration targeted
// the compromised former treasury, so the script is hard-disabled. No
// confirmation, injected dependency, or retry may debit or broadcast.
test("manual restoration is hard-disabled even when confirmed with injected dependencies", async () => {
  const script = await loadTypeScript("../scripts/manual-withdrawal.ts", {});
  let connected = false;
  let broadcasts = 0;

  for (const confirmed of [true, false, undefined]) {
    await assert.rejects(
      script.runManualRestoration({
        database: {
          async connect() {
            connected = true;
            throw new Error("database must not be opened");
          },
        },
        withdrawalProcessor: async () => {
          broadcasts++;
          return { status: "completed", txid: "must-not-happen" };
        },
        parseAmount: () => 0n,
        confirmed,
      }),
      /DISABLED: manual-withdrawal\.ts is hard-disabled/,
    );
  }

  assert.equal(connected, false);
  assert.equal(broadcasts, 0);
});

test("manual restoration stub carries no database, processor, or wallet wiring", async () => {
  const source = await readFile(
    new URL("../scripts/manual-withdrawal.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /from "@workspace\/db"|withdrawalProcessor\.js|processWithdrawal\(/);
  assert.doesNotMatch(source, /user_balances|withdrawal_requests|DATABASE_URL/);
  assert.doesNotMatch(source, /0x[0-9a-fA-F]{40}/);
  assert.match(source, /hard-disabled after the treasury/);
});
