import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(`../../../${p}`, import.meta.url), "utf8");

// Regression: Wallet tab crashed with "{} is not iterable" (2026-12-31).
// /api/trades/history is a signed private read; without a cached proof it
// returns a 401 { error } object. MobilePortfolio fed that object straight
// into `for (const t of historyData)`, crashing the whole Wallet tab
// (MobilePortfolio is always mounted inside MobileWalletPortfolio).
test("wallet tab: private-read error objects never reach iteration", async () => {
  const src = await read("artifacts/bsv-dex/src/pages/mobile/MobilePortfolio.tsx");

  // Both private reads attach only an already-cached proof (no sign popup
  // on page load) and normalise non-array payloads to [].
  assert.match(src, /cachedWalletReadHeaders\(ledgerAddress \|\| "", "orders"\)/);
  assert.match(src, /cachedWalletReadHeaders\(ledgerAddress \|\| ""\)/);
  assert.doesNotMatch(src, /sig=|nonce=|expiresAt=/, "proof never in URL");
  assert.doesNotMatch(src, /api\/trades\/history[^`]*`\)\.then\(r => r\.json\(\)\)/);
  assert.doesNotMatch(src, /api\/orders\?walletAddress=[^`]*`\)\.then\(r => r\.json\(\)\)/);

  // Belt-and-braces normalisation before the for..of loops.
  assert.match(src, /const historyData: any\[\] = Array\.isArray\(historyPayload\) \? historyPayload : \[\];/);

  // Sibling "{} is not iterable" shapes in the same component:
  // new Set({}) and .filter/.map on a stored object.
  assert.match(src, /new Set\(Array\.isArray\(parsed\) \? parsed : \[\]\)/);
  assert.match(src, /le_swap_history[\s\S]{0,120}Array\.isArray\(parsed\) \? parsed : \[\]/);
  assert.match(src, /orah_swap_history[\s\S]{0,120}Array\.isArray\(parsed\) \? parsed : \[\]/);
});
