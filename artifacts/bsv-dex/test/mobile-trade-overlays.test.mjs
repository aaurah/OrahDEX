import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const mobileTrade = await readFile(
  new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url),
  "utf8",
);
const marketSelector = await readFile(
  new URL("../src/components/mobile/MobileMarketSelector.tsx", import.meta.url),
  "utf8",
);

test("closing the mobile order form also dismisses its order-type sheet", () => {
  assert.match(
    mobileTrade,
    /const closeOrderForm = useCallback\(\(\) => \{\s*if \(isSubmitting\) return;\s*setOrderTypeOpen\(false\);\s*setShowEvmEscrowConsent\(false\);\s*setEvmEscrowConsentChecked\(false\);\s*setShowOrderForm\(false\);/,
  );
  assert.match(mobileTrade, /onClick={closeOrderForm}/);
  assert.match(mobileTrade, /\{showOrderForm && orderTypeOpen && createPortal\(/);
});

test("the order-type sheet renders above the trade sheet and Escape closes the top sheet first", () => {
  assert.match(mobileTrade, /fixed inset-0 z-\[120\].*bg-black\/65/);
  assert.match(mobileTrade, /data-testid="order-type-overlay"[\s\S]*?fixed inset-0 z-\[140\]/);
  assert.match(
    mobileTrade,
    /if \(orderTypeOpen\) \{\s*setOrderTypeOpen\(false\);\s*\} else if \(!isSubmitting\) \{\s*setShowOrderForm\(false\);/,
  );
});

test("mobile trade sheets dim the page without leaving a blur layer behind", () => {
  assert.match(mobileTrade, /fixed inset-0 z-\[120\].*bg-black\/65(?!.*backdrop-blur)/);
  assert.match(mobileTrade, /data-testid="order-type-overlay"[\s\S]*?bg-black\/60(?!.*backdrop-blur)/);
  const backdrop = marketSelector.match(/\/\* Backdrop \*\/([\s\S]*?)\/\* Slide-in drawer \*\//)?.[1] ?? "";
  assert.doesNotMatch(backdrop, /backdrop-blur/);
});

test("wallet-funded mobile orders require consent before any wallet signature", () => {
  const consentGate = mobileTrade.indexOf("if (walletOrderbookAvailable && !escrowConsentAccepted)");
  const signaturePrompt = mobileTrade.indexOf('setSubmissionStage("Waiting for wallet signature…")');
  assert.ok(consentGate >= 0 && consentGate < signaturePrompt, "consent must be collected before the wallet signing request");
  assert.match(mobileTrade, /data-testid="evm-escrow-consent-overlay"/);
  assert.match(mobileTrade, /data-testid="checkbox-evm-escrow-consent"/);
  assert.match(mobileTrade, /disabled={!evmEscrowConsentChecked}/);
  assert.match(mobileTrade, /void handlePlaceOrder\(true\)/);
  assert.match(mobileTrade, /Ethereum network gas is separate and will be shown by your wallet/);
});

test("desktop wallet-funded orders require explicit escrow consent", async () => {
  const desktop = await readFile(
    new URL("../src/components/trading/OrderForm.tsx", import.meta.url),
    "utf8",
  );
  assert.match(desktop, /data-testid="desktop-escrow-consent"/);
  assert.match(desktop, /walletOrderbookAvailable && !escrowConsentChecked/);
  assert.match(desktop, /I approve locking .* in Ethereum escrow until it fills or I cancel/);
});

test("the balance row cannot open the removed funding panel behind the trade popup", () => {
  assert.doesNotMatch(mobileTrade, /fundingSheetOpen|setFundingSheetOpen|FUNDING METHOD SHEET/);
  assert.match(mobileTrade, /data-testid="trade-amount-min"/);
  assert.match(mobileTrade, /data-testid="trade-amount-max"/);
  assert.match(mobileTrade, /href={coinWalletHref}/, "direct wallet navigation remains available outside the removed panel");
});

test("desktop trade errors do not request deposits to an exchange balance", async () => {
  const desktop = await readFile(
    new URL("../src/components/trading/OrderForm.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(desktop, /Deposit funds to your exchange balance/);
  assert.match(desktop, /Exchange deposits are not supported; use a verified wallet-funded route/);
});
