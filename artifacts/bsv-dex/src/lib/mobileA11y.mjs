// Pure helpers for mobile a11y / perf / truth surfaces. Kept dependency-free
// so node tests can exercise the logic without a DOM or React renderer.

export const BSV_NETWORK_INFO_TITLE = "BSV Network Information";
export const BSV_NETWORK_INFO_BODY =
  "Confirmation time and fees depend on network conditions and the settlement route. A BSV listing is for discovery only and does not mean trading or settlement is available for that pair.";

export const MARKET_DISCOVERY_NOTICE =
  "Markets are listed for discovery. Opening a market does not mean trading or settlement is available; verified readiness is checked on the trade screen before any order can be placed.";

/** Next index inside a focus trap; -1 when there is nothing focusable. */
export function nextTrapIndex(count, current, shiftKey) {
  if (!Number.isInteger(count) || count <= 0) return -1;
  if (current < 0 || current >= count) return shiftKey ? count - 1 : 0;
  if (shiftKey) return current === 0 ? count - 1 : current - 1;
  return current === count - 1 ? 0 : current + 1;
}

/**
 * Non-essential market-data polling pauses while the tab is inactive
 * (keep-alive hidden) or the page is hidden. Settlement/recovery polling
 * must NOT use this helper — it stays timely regardless of visibility.
 */
export function pollingInterval(baseMs, { active = true, visible = true } = {}) {
  if (!active || !visible) return false;
  return baseMs;
}

export const MARKET_PAGE_SIZE = 50;
export const MARKET_MAX_RENDERED = 300;

/** Bounded rendering: capped increments, never an unbounded row count. */
export function nextVisibleCount(current, total) {
  const next = Math.min(current + MARKET_PAGE_SIZE, MARKET_MAX_RENDERED, total);
  return Math.max(current, next);
}

export function initialVisibleCount(total) {
  return Math.min(MARKET_PAGE_SIZE, total);
}

/**
 * An Android download may only be offered with complete signing evidence:
 * published status, an APK URL, the APK hash and the signing-certificate
 * fingerprint. Anything less is "pending" — never claim a signed build
 * (e.g. an unreleased v1.5.1) is available.
 */
function isHexString(value, length) {
  if (typeof value !== "string" || value.length !== length) return false;
  for (const ch of value) {
    const c = ch.charCodeAt(0);
    const digit = c >= 48 && c <= 57;
    const lower = c >= 97 && c <= 102;
    const upper = c >= 65 && c <= 70;
    if (!digit && !lower && !upper) return false;
  }
  return true;
}
function isCertificateFingerprint(value) {
  if (typeof value !== "string") return false;
  const parts = value.split(":");
  return parts.length === 32 && parts.every((part) => isHexString(part, 2));
}
export function isAndroidDownloadAvailable(release) {
  if (!release) return false;
  return (
    release.downloadStatus === "published" &&
    typeof release.apkUrl === "string" && release.apkUrl.startsWith("https://") &&
    isHexString(release.sha256, 64) &&
    isCertificateFingerprint(release.certificateSha256)
  );
}

/**
 * Nested-modal focus stack (A11Y-01): only the topmost open dialog may
 * process Tab navigation. Underlying dialogs stay inert (hook-side) and
 * their key handlers must stand down until they are topmost again.
 * Tokens are opaque identities (one per open dialog instance).
 */
export function pushModal(stack, token) {
  if (!stack.includes(token)) stack.push(token);
  return stack;
}
export function removeModal(stack, token) {
  const i = stack.indexOf(token);
  if (i >= 0) stack.splice(i, 1);
  return stack;
}
export function isTopModal(stack, token) {
  return stack.length > 0 && stack[stack.length - 1] === token;
}
