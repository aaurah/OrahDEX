import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("KYC endpoints are hard-disabled for every method and sub-path, no DB or env re-enable", async () => {
  const kyc = await read("../src/routes/kyc.ts");
  assert.match(kyc, /router\.all\(\["\/kyc", "\/kyc\/\*splat"\]/);
  assert.match(kyc, /res\.status\(410\)/);
  assert.match(kyc, /code: "KYC_DISABLED"/);
  assert.match(kyc, /Cache-Control", "no-store, no-cache"/);
  assert.doesNotMatch(kyc, /pool|kyc_verifications|process\.env|first_name|id_number|date_of_birth/);
  const index = await read("../src/routes/index.ts");
  assert.match(index, /router\.use\(kycRouter\)/);
});

test("cache middleware never public-caches KYC or admin case variants", async () => {
  const app = await read("../src/app.ts");
  assert.match(app, /const url = req\.path\.toLowerCase\(\)/);
  assert.match(app, /url\.startsWith\("\/admin"\) \|\| url === "\/kyc" \|\| url\.startsWith\("\/kyc\/"\)/);
  assert.doesNotMatch(app, /kycLimiter|\/api\/kyc\/submit/);
});

test("admin Stripe orders no longer join or expose KYC PII", async () => {
  const [stripe, adminUi] = await Promise.all([
    read("../src/routes/stripeCheckout.ts"),
    read("../../bsv-dex/src/pages/admin/StripeOrders.tsx"),
  ]);
  assert.doesNotMatch(stripe, /kyc_verifications|kyc_first_name|id_number|date_of_birth/);
  assert.doesNotMatch(adminUi, /kyc/i);
});

test("KYC collection UI and admin KYC gates are removed", async () => {
  await assert.rejects(access(new URL("../../bsv-dex/src/components/KycModal.tsx", import.meta.url)));
  const [flags, security, support] = await Promise.all([
    read("../../bsv-dex/src/pages/admin/FeatureFlags.tsx"),
    read("../../bsv-dex/src/pages/admin/SecuritySettings.tsx"),
    read("../../bsv-dex/src/pages/Support.tsx"),
  ]);
  assert.doesNotMatch(flags, /kyc_/i);
  assert.doesNotMatch(security, /kyc_gates|KYC Level|KYC Gates/);
  assert.match(support, /does not collect identity documents or personal details/);
});
