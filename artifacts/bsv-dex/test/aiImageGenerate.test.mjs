/**
 * Behavioural tests for Create Post AI request shaping.
 * Run: node --test artifacts/bsv-dex/test/aiImageGenerate.test.mjs
 * (Node >= 22 strips types from the imported .ts module.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aspectToSize, effectiveSize, isEvmAddress, normalizeAiPrompt,
  validateAiPrompt, buildAiGenerateContext, buildAiGenerateBody,
  pickDefaultProvider, readAiProviderAvailability, buildAiPollHeaders,
  aiPhaseLabel, aiWaitHint,
} from "../src/lib/aiImageGenerate.ts";

const ADDR = "0xAbC0000000000000000000000000000000000001";

test("aspect maps to server sizes", () => {
  assert.equal(aspectToSize("square"), "1024x1024");
  assert.equal(aspectToSize("portrait"), "1024x1536");
  assert.equal(aspectToSize("landscape"), "1536x1024");
});

test("termux is pinned to square, cloud honours aspect", () => {
  assert.equal(effectiveSize("termux", "portrait"), "1024x1024");
  assert.equal(effectiveSize("termux", "landscape"), "1024x1024");
  assert.equal(effectiveSize("flux", "portrait"), "1024x1536");
  assert.equal(effectiveSize("openai", "landscape"), "1536x1024");
});

test("prompt normalization and validation match server limits", () => {
  assert.equal(normalizeAiPrompt("  crypto   dragon \n"), "crypto dragon");
  assert.match(validateAiPrompt("ab"), /at least 3/);
  assert.match(validateAiPrompt("x".repeat(501)), /500/);
  assert.equal(validateAiPrompt("crypto dragon"), null);
});

test("challenge context mirrors generate body field-for-field", () => {
  const params = { address: ADDR, prompt: "  crypto   dragon ", provider: "flux", aspect: "portrait" };
  const context = buildAiGenerateContext(params);
  const body = buildAiGenerateBody(params, "nonce-1", "0xsig");
  assert.deepEqual(context, {
    address: ADDR.toLowerCase(),
    prompt: "crypto dragon",
    style: "digital-art",
    provider: "flux",
    quality: "high",
    size: "1024x1536",
  });
  for (const key of ["prompt", "style", "provider", "quality", "size"]) {
    assert.equal(body[key], context[key], key);
  }
  assert.equal(body.address, ADDR);
  assert.equal(body.nonce, "nonce-1");
  assert.equal(body.signature, "0xsig");
});

test("termux request signs square size even if portrait selected", () => {
  const params = { address: ADDR, prompt: "crypto dragon", provider: "termux", aspect: "portrait" };
  assert.equal(buildAiGenerateContext(params).size, "1024x1024");
  assert.equal(buildAiGenerateBody(params, "n", "s").size, "1024x1024");
});

test("default provider prefers configured server default, else first configured", () => {
  const providers = { termux: true, flux: true, openai: false, ideogram: false };
  assert.equal(pickDefaultProvider(providers, "flux"), "flux");
  assert.equal(pickDefaultProvider(providers, "openai"), "termux");
  assert.equal(pickDefaultProvider({ termux: false, flux: true }, "termux"), "flux");
  assert.equal(pickDefaultProvider(null, null), "termux");
  assert.equal(pickDefaultProvider({}, "bogus"), "termux");
  assert.equal(pickDefaultProvider(null, "flux"), "flux");
});

test("provider availability is consumed only when the server supplies known providers", () => {
  assert.equal(readAiProviderAvailability({ available: true }), null);
  assert.equal(readAiProviderAvailability({ providers: [] }), null);
  assert.deepEqual(
    readAiProviderAvailability({ providers: { termux: false, flux: true, unknown: true } }),
    { termux: false, flux: true },
  );
});

test("poll authorization uses the required header and rejects a missing token", () => {
  assert.deepEqual(buildAiPollHeaders("test-poll-token"), {
    "x-nft-ai-poll-token": "test-poll-token",
  });
  assert.throws(() => buildAiPollHeaders("  "), /poll token is required/i);
});

test("EVM address gate", () => {
  assert.equal(isEvmAddress(ADDR), true);
  assert.equal(isEvmAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"), false);
  assert.equal(isEvmAddress(null), false);
  assert.equal(isEvmAddress(undefined), false);
});

test("honest phase and wait copy", () => {
  assert.equal(aiPhaseLabel("queued", 2), "Queued (#2)…");
  assert.equal(aiPhaseLabel("signing"), "Sign in your wallet…");
  assert.match(aiWaitHint("termux", 1), /few minutes \(1 ahead of you\)/);
  assert.match(aiWaitHint("flux"), /seconds/);
});
