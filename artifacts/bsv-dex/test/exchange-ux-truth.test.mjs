import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const panel = () => read("../src/components/LetsExchangePanel.tsx");

test("EX-01/EX-02 quote-only: button never enters execution flow while gated", () => {
  const s = panel();
  assert.ok(s.includes("Review quote (execution unavailable)"));
  assert.ok(s.includes("Quote available for comparison. Provider execution is currently disabled."));
  assert.ok(s.includes("const hasValidQuote ="));
  assert.ok(s.includes("const canCreateExchange = hasValidQuote && executionReady;"));
  assert.ok(s.includes("if (!canCreateExchange) { setQuoteOnlyNotice(true); return; }"));
  // readiness is server-derived and fail-closed by default
  assert.ok(s.includes("const [executionReady, setExecutionReady] = useState(false);"));
  assert.ok(s.includes("checkProviderSwapReadiness"));
  assert.ok(!s.includes('estimateValid       ? "Swap"'));
});

test("EX-03 Reown tokens labelled unverified with contract identity", () => {
  const s = panel();
  assert.ok(s.includes('c.tokenSource === "reown"'));
  assert.ok(s.includes("Wallet token · Provider route not verified"));
  assert.ok(s.includes("c.tokenAddress.slice(0, 6)"));
});

test("EX-04/EX-05 no fixed-rate or best-rate overpromise", () => {
  const s = panel();
  for (const bad of [
    "Fixed rate locked in",
    "lock your route",
    "best rate",
    "Best output",
    "Internal OrahDEX liquidity",
    "Finding best rate",
  ]) assert.ok(!s.includes(bad), bad);
  assert.ok(s.includes("Fixed-rate quote reference available. Final rate and execution remain subject to provider confirmation."));
  assert.ok(s.includes("Select a provider quote for comparison. The highest displayed output is highlighted; execution availability is checked separately."));
  assert.ok(s.includes("Highest quoted output"));
  assert.ok(s.includes("Internal route indicated; execution availability not confirmed"));
});

test("EX-06 wallet connection does not imply execution availability", () => {
  const s = panel();
  assert.ok(s.includes("Wallet connected; execution remains disabled"));
});

test("EX-07 chain-specific messages are network-neutral", () => {
  const s = panel();
  for (const bad of ["Waiting for Base confirmation", "Not confirmed on Base", "adding VVV"])
    assert.ok(!s.includes(bad), bad);
  assert.ok(s.includes("Waiting for confirmation on the selected network"));
  assert.ok(s.includes("Transaction confirmation not verified"));
  assert.ok(s.includes("Refresh token balance before retrying"));
});

test("EX-08 history freshness is explicit, manual sign-to-refresh only", () => {
  const s = panel();
  assert.ok(!s.includes("Start a swap"));
  assert.ok(s.includes("Browse swap quotes"));
  assert.ok(s.includes("Status last refreshed"));
  assert.ok(s.includes("shown status may be stale"));
  assert.ok(s.includes("no live polling"));
});
