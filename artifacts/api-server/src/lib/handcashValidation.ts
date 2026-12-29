/**
 * handcashValidation.ts — HC-R04/R05/R06: provider responses are
 * untrusted input. Only allowlisted, type-checked fields may leave the
 * HandCash routes; missing paymail/address values stay null instead of
 * being fabricated from the handle, and avatar URLs must be https so a
 * provider (or MITM-shaped) payload cannot hand the frontend a
 * javascript:/data: image source.
 */

export function isValidHandCashHandle(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

export function normalizeHandCashHandle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/^\$/, "");
  return isValidHandCashHandle(raw) ? raw : null;
}

function httpsUrlOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? value : null;
  } catch {
    return null;
  }
}

function paymailOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 254) return null;
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value) ? value : null;
}

function displayNameOrHandle(value: unknown, handle: string): string {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim().slice(0, 128)
    : handle;
}

export interface SanitizedHandCashProfile {
  handle: string;
  displayName: string;
  avatarUrl: string | null;
  paymail: string | null;
}

export function sanitizeHandCashProfile(pub: unknown): SanitizedHandCashProfile | null {
  if (!pub || typeof pub !== "object" || Array.isArray(pub)) return null;
  const record = pub as Record<string, unknown>;
  const handle = typeof record.handle === "string" ? record.handle.trim() : "";
  if (!isValidHandCashHandle(handle)) return null;
  return {
    handle,
    displayName: displayNameOrHandle(record.displayName, handle),
    avatarUrl: httpsUrlOrNull(record.avatarUrl),
    paymail: paymailOrNull(record.paymail),
  };
}

export interface SanitizedHandCashResolve extends SanitizedHandCashProfile {
  address: string | null;
}

/** BSV P2PKH/P2SH base58check shape (length/charset; checksum is the
 * sender-side wallet's job before broadcast). */
function bsvAddressOrNull(value: unknown): string | null {
  return typeof value === "string" && /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(value)
    ? value
    : null;
}

export function sanitizeHandCashResolve(
  requestedHandle: string,
  pub: unknown,
): SanitizedHandCashResolve | null {
  const profile = sanitizeHandCashProfile(pub);
  if (!profile) return null;
  // The resolved profile must be the handle that was asked for, so a
  // provider mix-up cannot link/send to a different account.
  if (profile.handle.toLowerCase() !== requestedHandle.toLowerCase()) return null;
  const record = pub as Record<string, unknown>;
  return { ...profile, address: bsvAddressOrNull(record.receivingAddress) };
}

export interface SanitizedHandCashBalance {
  bsv: number;
  items: Array<{ currencyCode: string; spendableBalance: number }>;
}

export function sanitizeHandCashBalances(items: unknown): SanitizedHandCashBalance | null {
  if (!Array.isArray(items) || items.length > 32) return null;
  const clean: SanitizedHandCashBalance["items"] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (
      typeof record.currencyCode !== "string" ||
      !/^[A-Z0-9]{2,10}$/.test(record.currencyCode) ||
      typeof record.spendableBalance !== "number" ||
      !Number.isFinite(record.spendableBalance) ||
      record.spendableBalance < 0
    ) {
      return null;
    }
    clean.push({
      currencyCode: record.currencyCode,
      spendableBalance: record.spendableBalance,
    });
  }
  const bsv = clean.find((item) => item.currencyCode === "BSV")?.spendableBalance;
  return bsv === undefined ? null : { bsv, items: clean };
}

/** HC-R06: the OAuth redirect must stay on HandCash https hosts. */
export function isAllowedHandCashAuthUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username && !url.password &&
      (url.hostname === "handcash.io" || url.hostname.endsWith(".handcash.io"))
    );
  } catch {
    return false;
  }
}

export function isValidHandCashAuthToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 512 &&
    !/[\s\u0000-\u001f\u007f]/.test(value);
}
