import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/passkeyRpId.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const exports = {};
vm.runInNewContext(compiled, { exports });

test("OrahDEX apex and www hosts share a passkey relying-party ID", () => {
  assert.equal(exports.getPasskeyRpId("orahdex.com"), "orahdex.com");
  assert.equal(exports.getPasskeyRpId("www.orahdex.com"), "orahdex.com");
  assert.equal(exports.getPasskeyRpId("mobile.orahdex.com"), "orahdex.com");
});

test("preview and unrelated custom hosts remain isolated", () => {
  assert.equal(exports.getPasskeyRpId("preview.replit.dev"), "preview.replit.dev");
  assert.equal(exports.getPasskeyRpId("example.net"), "example.net");
});

test("host normalization removes casing and a trailing dot", () => {
  assert.equal(exports.getPasskeyRpId("WWW.ORAHDEX.COM."), "orahdex.com");
});

test("the exact host remains available as a legacy relying-party fallback", () => {
  assert.deepEqual(
    Array.from(exports.getPasskeyRpIdCandidates("www.orahdex.com")),
    ["orahdex.com", "www.orahdex.com"],
  );
  assert.deepEqual(
    Array.from(exports.getPasskeyRpIdCandidates("preview.replit.dev")),
    ["preview.replit.dev"],
  );
});
