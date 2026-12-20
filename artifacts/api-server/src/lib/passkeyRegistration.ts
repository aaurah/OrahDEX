/**
 * N1: non-exclusive, provisional passkey registration/backup policy.
 *
 * Why this exists: only fmt:"none" attestation is accepted, and that is
 * unsigned/self-asserted (see verifyPasskeyAttestation). Anyone who learns
 * a victim's public credentialId can fabricate a registration binding that
 * credentialId to an attacker key. With the old first-write-wins storage
 * that permanently DoSed the victim: their real registration got a 409 and
 * their backup assertion was verified against the attacker's key.
 *
 * There is no cryptographic way, within fmt:"none", to tell the real owner
 * from a squatter at registration time — every presented key is equally
 * self-asserted, and an assertion check against the stored key passes for
 * whoever stored it. So the binding must not be authoritative or exclusive:
 *
 *  - A credentialId may hold several registered keys (one real, plus any
 *    squatters). Registering a different key never 409s the legitimate
 *    owner out; it appends a provisional binding.
 *  - A credentialId may hold several backup entries, one per key. Saving a
 *    backup appends the entry for the key that proved possession by
 *    assertion; it never overwrites another key's entry, and an existing
 *    entry for the same key still cannot be overwritten with new data.
 *  - Restore/transfer return only the entry whose key signed the
 *    assertion, so a squatter can only ever retrieve their own junk entry,
 *    never the victim's PRF-encrypted backup.
 *
 * F-01 capacity: caps bound storage but must never permanently block the
 * owner. At cap the oldest provisional entry is evicted (keys without a
 * backup first, then oldest overall; backup entries oldest-first), so a
 * squatter pre-filling every slot only churns their own junk and the owner
 * can always register/save. Residual: sustained churn could evict the
 * owner's entry, but re-registering/re-saving restores it — no permanent
 * DoS and no entry is ever readable by another key. Fully closing churn
 * needs verified attestation or authenticated-account binding.
 */

export interface RegisteredPasskeyKey {
  publicKeySpki: string;
  algorithm: number;
  registeredAt?: number;
}

export interface PasskeyBackupEntry {
  publicKeySpki: string;
  algorithm: number;
  encryptedKey: string;
  iv: string;
  address: string;
  label?: string;
  savedAt?: number;
}

export const MAX_REGISTERED_KEYS_PER_CREDENTIAL = 32;
export const MAX_BACKUP_ENTRIES_PER_CREDENTIAL = 32;
/** Provisional keys with no backup older than this may be evicted at cap. */
export const STALE_PROVISIONAL_KEY_MS = 7 * 24 * 60 * 60_000;

export function passkeyKeyFingerprint(key: { publicKeySpki: string; algorithm: number }): string {
  return `${key.algorithm}:${key.publicKeySpki}`;
}

function isRegisteredKey(value: unknown): value is RegisteredPasskeyKey {
  if (!value || typeof value !== "object") return false;
  const key = value as Record<string, unknown>;
  return (
    typeof key.publicKeySpki === "string" &&
    key.publicKeySpki.length > 0 &&
    key.publicKeySpki.length <= 4096 &&
    typeof key.algorithm === "number" &&
    (key.registeredAt === undefined || typeof key.registeredAt === "number")
  );
}

/**
 * Parse a stored pk_reg value. Accepts the legacy single-key shape
 * ({publicKeySpki, algorithm, registeredAt}) and the N1 multi-key shape
 * ({keys: [...]} with the first key mirrored at top level for rollback
 * compatibility; keys[] is authoritative when present).
 */
export function parsePasskeyRegistration(value: string): RegisteredPasskeyKey[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const record = parsed as Record<string, unknown>;
  const candidates = Array.isArray(record.keys) ? record.keys : [record];
  const keys: RegisteredPasskeyKey[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isRegisteredKey(candidate)) continue;
    const fingerprint = passkeyKeyFingerprint(candidate);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    keys.push({
      publicKeySpki: candidate.publicKeySpki,
      algorithm: candidate.algorithm,
      ...(typeof candidate.registeredAt === "number"
        ? { registeredAt: candidate.registeredAt }
        : {}),
    });
    if (keys.length >= MAX_REGISTERED_KEYS_PER_CREDENTIAL) break;
  }
  return keys;
}

export function serializePasskeyRegistration(
  credentialId: string,
  keys: RegisteredPasskeyKey[],
): string {
  const first = keys[0];
  return JSON.stringify({
    credentialId,
    // Mirrored for pre-N1 readers/rollback; keys[] is authoritative.
    ...(first
      ? {
          publicKeySpki: first.publicKeySpki,
          algorithm: first.algorithm,
          registeredAt: first.registeredAt,
        }
      : {}),
    keys,
  });
}

export class PasskeyCapacityError extends Error {}
/** Same-key backup overwrite attempt; also surfaced as HTTP 409. */
export class PasskeyBackupConflictError extends PasskeyCapacityError {}

/**
 * Merge a newly attested key into the provisional bindings for a
 * credentialId. Idempotent for an already-registered key (and does not
 * refresh its age, so a squatter cannot keep a stale slot alive by
 * re-registering). Never rejects merely because a different key — e.g. a
 * squatter's — is already bound. At cap, the oldest stale provisional key
 * that has no backup may be evicted; otherwise capacity is reported.
 */
export function mergePasskeyRegistration(
  existing: RegisteredPasskeyKey[],
  incoming: { publicKeySpki: string; algorithm: number },
  options: {
    now?: number;
    maxKeys?: number;
    /** Fingerprints of keys that already hold a backup entry. */
    keysWithBackup?: ReadonlySet<string>;
  } = {},
): { keys: RegisteredPasskeyKey[]; added: boolean; evicted?: RegisteredPasskeyKey } {
  const now = options.now ?? Date.now();
  const maxKeys = options.maxKeys ?? MAX_REGISTERED_KEYS_PER_CREDENTIAL;
  const fingerprint = passkeyKeyFingerprint(incoming);
  if (existing.some((key) => passkeyKeyFingerprint(key) === fingerprint)) {
    return { keys: existing, added: false };
  }
  const entry: RegisteredPasskeyKey = { ...incoming, registeredAt: now };
  if (existing.length < maxKeys) {
    return { keys: [...existing, entry], added: true };
  }
  const keysWithBackup = options.keysWithBackup ?? new Set<string>();
  const byAge = [...existing].sort(
    (a, b) => (a.registeredAt ?? 0) - (b.registeredAt ?? 0),
  );
  // F-01: never capacity-block a new key; evict oldest provisional,
  // preferring keys with no backup entry.
  const evictable =
    byAge.find((key) => !keysWithBackup.has(passkeyKeyFingerprint(key))) ??
    byAge[0];
  if (!evictable) {
    throw new PasskeyCapacityError(
      "Too many passkey registrations for this credential ID. Try again later.",
    );
  }
  return {
    keys: [...existing.filter((key) => key !== evictable), entry],
    added: true,
    evicted: evictable,
  };
}

function isBackupEntry(value: unknown): value is PasskeyBackupEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.publicKeySpki === "string" &&
    entry.publicKeySpki.length > 0 &&
    typeof entry.algorithm === "number" &&
    typeof entry.encryptedKey === "string" &&
    entry.encryptedKey.startsWith("prf2:") &&
    typeof entry.iv === "string" &&
    typeof entry.address === "string"
  );
}

/** Parse a stored pk_bk2 value into its per-key entries (primary + alternates). */
export function parsePasskeyBackupEntries(value: string): PasskeyBackupEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const record = parsed as Record<string, unknown>;
  const candidates = [record, ...(Array.isArray(record.alternates) ? record.alternates : [])];
  const entries: PasskeyBackupEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isBackupEntry(candidate)) continue;
    const fingerprint = passkeyKeyFingerprint(candidate);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    entries.push(candidate);
    if (entries.length >= MAX_BACKUP_ENTRIES_PER_CREDENTIAL) break;
  }
  return entries;
}

export function serializePasskeyBackup(
  credentialId: string,
  entries: PasskeyBackupEntry[],
): string {
  const [primary, ...alternates] = entries;
  return JSON.stringify({
    credentialId,
    ...primary,
    ...(alternates.length > 0 ? { alternates } : {}),
  });
}

export function findPasskeyBackupEntry(
  entries: PasskeyBackupEntry[],
  key: { publicKeySpki: string; algorithm: number },
): PasskeyBackupEntry | undefined {
  const fingerprint = passkeyKeyFingerprint(key);
  return entries.find((entry) => passkeyKeyFingerprint(entry) === fingerprint);
}

/**
 * Merge a backup entry for the key that just proved possession. A squatter's
 * pre-existing entry does not block the legitimate owner's entry (different
 * key, appended), and no entry is ever overwritten: re-saving identical
 * data for the same key is idempotent, different data for the same key is
 * a conflict.
 */
export function mergePasskeyBackupEntry(
  existing: PasskeyBackupEntry[],
  incoming: PasskeyBackupEntry,
  options: { maxEntries?: number } = {},
): { entries: PasskeyBackupEntry[]; added: boolean; evicted?: PasskeyBackupEntry } {
  const maxEntries = options.maxEntries ?? MAX_BACKUP_ENTRIES_PER_CREDENTIAL;
  const matched = findPasskeyBackupEntry(existing, incoming);
  if (matched) {
    if (
      matched.encryptedKey === incoming.encryptedKey &&
      matched.iv === incoming.iv &&
      matched.address === incoming.address
    ) {
      return { entries: existing, added: false };
    }
    throw new PasskeyBackupConflictError(
      "A passkey backup already exists and cannot be overwritten.",
    );
  }
  if (existing.length >= maxEntries) {
    // F-01: evict oldest provisional entry instead of blocking the owner.
    const evicted = [...existing].sort(
      (a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0),
    )[0];
    if (!evicted) {
      throw new PasskeyCapacityError(
        "Too many passkey backups for this credential ID. Try again later.",
      );
    }
    return {
      entries: [...existing.filter((entry) => entry !== evicted), incoming],
      added: true,
      evicted,
    };
  }
  return { entries: [...existing, incoming], added: true };
}
