import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const sitemap = read("../public/sitemap.xml");
const robots = read("../public/robots.txt");
const terms = read("../src/pages/TermsOfService.tsx");
const privacy = read("../src/pages/PrivacyPolicy.tsx");
const support = read("../../api-server/src/routes/support.ts");
const chats = read("../../api-server/src/routes/supportChats.ts");

test("SEO-R01 sitemap lastmod dates are valid and never in the future", () => {
  const dates = [...sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
  assert.ok(dates.length > 0);
  const today = new Date().toISOString().slice(0, 10);
  for (const d of dates) {
    assert.match(d, /^\d{4}-\d{2}-\d{2}$/, d);
    assert.ok(!Number.isNaN(Date.parse(d)), d);
    assert.ok(d <= today, `future lastmod ${d} > ${today}`);
  }
  // Verified 2026-12-29 (AEDT): newest lastmod is that day, not future.
  assert.ok(dates.every((d) => d <= "2026-12-29" || d <= today));
});

test("SEO-R02 sitemap URLs unique https canonical, no private routes", () => {
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.equal(new Set(locs).size, locs.length);
  for (const loc of locs) {
    assert.ok(loc.startsWith("https://orahdex.com/") || loc === "https://orahdex.com/", loc);
    assert.doesNotMatch(loc, /\/(admin|wallet|settings|portfolio|api)(\/|$)/, loc);
    assert.ok(!loc.includes("/support/thread/"), loc);
  }
});

test("SEO-R03 robots specific-bot groups also disallow private areas", () => {
  for (const ua of ["Twitterbot", "facebookexternalhit", "LinkedInBot", "Googlebot", "Bingbot"]) {
    const block = robots.split(`User-agent: ${ua}`)[1]?.split("User-agent:")[0] ?? "";
    for (const dis of ["Disallow: /admin", "Disallow: /wallet", "Disallow: /settings", "Disallow: /portfolio", "Disallow: /api"]) {
      assert.ok(block.includes(dis), `${ua} missing ${dis}`);
    }
  }
  assert.match(robots, /Disallow: \/support\/thread\//);
  assert.match(robots, /Sitemap: https:\/\/orahdex\.com\/sitemap\.xml/);
});

test("LEG-R01 draft revision dates are 29 Dec 2026, not labelled effective", () => {
  assert.match(terms, /REVISION_DATE = "29 December 2026"/);
  assert.match(privacy, /REVISION_DATE = "29 December 2026"/);
  assert.doesNotMatch(terms, /EFFECTIVE_DATE/);
});

test("LEG-R02 custody, HandCash token and support-link disclosures", () => {
  assert.match(terms, /internal-wallet features are service-managed/);
  assert.match(terms, /must not be assumed to be self-custody/);
  assert.match(privacy, /keys for those wallets are generated and held by the service/);
  assert.match(privacy, /HandCash, its auth token/);
  assert.match(privacy, /secret capability token/);
});

test("SUP-R01 contact form rate-limited, bounded, category allowlist", () => {
  assert.match(support, /contactLimiter/);
  assert.match(support, /SUPPORT_CATEGORIES\.has\(category\)/);
  assert.match(support, /boundedText\(body\.message, 5000\)/);
  assert.match(support, /singleLine\(subjectRaw\)/);
  assert.match(support, /inArray\(platformSettingsTable\.key/);
});

test("SUP-R02 admin ticket/FAQ/settings validation and bounded lists", () => {
  assert.match(support, /TICKET_STATUSES\.has\(status\)/);
  assert.match(support, /TICKET_PRIORITIES\.has\(priority\)/);
  assert.match(support, /\.limit\(200\)/);
  assert.match(support, /must be an https URL/);
  assert.match(support, /validTicketId/);
});

test("SUP-R03 support chat no-store, poll limit, message cap", () => {
  assert.match(chats, /pollLimiter/);
  assert.ok((chats.match(/Cache-Control/g) ?? []).length >= 4);
  assert.match(chats, />= 1000/);
});
