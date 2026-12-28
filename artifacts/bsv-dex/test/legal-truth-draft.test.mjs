import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const terms = readFileSync(new URL("../src/pages/TermsOfService.tsx", import.meta.url), "utf8");
const privacy = readFileSync(new URL("../src/pages/PrivacyPolicy.tsx", import.meta.url), "utf8");

test("LEG-02 gated pilot availability is explicit", () => {
  assert.match(terms, /Feature availability and controlled pilot/);
  assert.match(terms, /does not mean that live financial execution is available/);
  assert.match(terms, /Other financial features may be disabled/);
  assert.match(terms, /must not transfer funds or sign transactions solely/);
});

test("LEG-05 updates do not deem continued use acceptance", () => {
  assert.doesNotMatch(terms, /continued use .* constitutes acceptance/i);
  assert.match(terms, /legal effect of continued use following an update depends on applicable law/);
});

test("LEG-06 no universal no-KYC guarantee", () => {
  assert.match(terms, /Connecting a wallet does not establish eligibility/);
  assert.match(terms, /does not guarantee that any financial service is available without KYC, AML\/CTF checks/);
  assert.match(terms, /must determine and satisfy its applicable regulatory obligations/);
});

test("LEG-03 privacy is draft, not effective", () => {
  assert.doesNotMatch(privacy, /Effective:/);
  assert.match(privacy, /Privacy Notice: Draft Under Review/);
  assert.match(privacy, /has not been approved as a final privacy notice/);
  assert.match(privacy, /Draft under review · Revised:/);
});

test("LEG-04 retention and provider disclosures require verification", () => {
  assert.match(privacy, /must verify and document those periods before this notice is finalised/);
  assert.match(privacy, /Deleting information from a browser does not necessarily delete/);
  assert.match(privacy, /active providers, categories of personal information disclosed/);
  assert.match(privacy, /international-transfer arrangements must be verified/);
});

test("operator and jurisdiction are not invented", () => {
  assert.match(terms, /registered legal name and jurisdiction have not yet been supplied/);
  assert.match(privacy, /legal identity, active service-provider inventory/);
});
