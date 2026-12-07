import assert from "node:assert/strict";
import test from "node:test";
import { apiKeyHash } from "../src/lib/apiKeyHash.ts";

test("legacy API-key hashing is asynchronous and pepper-scoped", async () => {
  const original = process.env.API_KEY_HMAC_SECRET;
  process.env.API_KEY_HMAC_SECRET = "unit-test-pepper";
  try {
    const digest = await apiKeyHash("orah_prv_example");
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(await apiKeyHash("orah_prv_example"), digest);
    assert.notEqual(await apiKeyHash("orah_prv_other"), digest);
    process.env.API_KEY_HMAC_SECRET = "other-pepper";
    assert.notEqual(await apiKeyHash("orah_prv_example"), digest);
  } finally {
    if (original === undefined) delete process.env.API_KEY_HMAC_SECRET;
    else process.env.API_KEY_HMAC_SECRET = original;
  }
});

test("a missing pepper refuses to hash", async () => {
  const original = process.env.API_KEY_HMAC_SECRET;
  delete process.env.API_KEY_HMAC_SECRET;
  try {
    await assert.rejects(apiKeyHash("orah_prv_example"), /API_KEY_HMAC_SECRET/);
  } finally {
    if (original !== undefined) process.env.API_KEY_HMAC_SECRET = original;
  }
});
