import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("support page makes no unsupported availability or SLA claims", () => {
  const s = read("../src/pages/Support.tsx");
  for (const bad of ["trade immediately","All systems operational","24/7","< 2 hours","within 24 hours","under 5 seconds","Telegram Channel",'href: "#"',"automatically mirror elite traders","around the clock"])
    assert.ok(!s.includes(bad), bad);
  assert.ok(s.includes("Connecting a wallet does not enable trading"));
  assert.ok(s.includes("Response times depend on support availability"));
  assert.ok(s.includes("CopyVault automatic copy trading is unavailable"));
  assert.ok(s.includes("does not establish that futures execution is enabled"));
  assert.ok(s.includes('href="/status"'));
  // quick action cards are native buttons (keyboard operable)
  assert.ok(s.includes('<button\n                type="button"'));
});

test("tutorials distinguish disabled/quote-only routes", () => {
  const t = read("../src/pages/Tutorials.tsx");
  assert.ok(t.includes("disabled, quote-only or illustrative"));
  assert.ok(t.includes("Availability warning"));
  assert.ok(t.includes("do not send funds"));
});

test("status health does not imply execution; timestamps labelled", () => {
  const s = read("../src/pages/StatusPage.tsx");
  assert.ok(s.includes("does not mean trading, deposits, withdrawals or provider execution are enabled"));
  assert.ok(s.includes("Configured counts do not establish that order execution is available"));
  assert.ok(s.includes("Server observed:"));
  assert.ok(s.includes("Retrieved by your browser:"));
  assert.ok(s.includes("(stale)"));
});
