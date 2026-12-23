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
 * F-01/R17-4 capacity: caps bound storage, but eviction must never destroy
 * a backed-up entry to make room for an unproven one. The old
 * evict-oldest-overall policy let a squatter churn fabricated fmt:"none"
 * register+backup pairs until the owner's encrypted backup — the oldest
 * entry — was evicted server-side, unrecoverable if the device was lost.
 * Entries now sit in tiers and only a strictly weaker (or, for bare
 * registration keys, equal provisional) entry may be evicted:
 *
 *  - owner-bound: server established verified attestation or an
 *    authenticated-account binding (`ownerBound`, set only by server code
 *    via the merge options, never from client data; no current route sets
 *    it because only fmt:"none" is accepted).
 *  - backed-up provisional: a backup entry exists for the key. Every
 *    stored backup entry is in this tier or above, so a provisional
 *    backup save at cap is refused, never evicts.
 *  - provisional: a registered key with no backup. These may evict the
 *    oldest provisional key; losing one is recoverable by re-registering
 *    and never touches a backup entry.
 *
 * When every slot is protected, a new provisional registration/backup is
 * refused with PasskeyCapacityError (HTTP 409) instead of evicting. The
 * legitimate owner already present is unaffected: re-registering the same
 * key and re-saving the identical backup stay idempotent at cap. Residual
 * tradeoff, unavoidable while fmt:"none" makes owner and squatter
 * indistinguishable: a squatter who pre-fills all 32 backup slots before
 * the owner ever saves can block the owner's first save (refused, not
 * silently destructive) until verified attestation or authenticated
 * binding lets the owner displace provisional entries.
 */

export interface RegisteredPasskeyKey {
  publicKeySpki: string;
  algorithm: number;
  registeredAt?: number;
  /**
   * Server-established verified attestation / authenticated binding.
   * Never set from client-supplied data; see merge options.
   */
  ownerBound?: boolean;
}

export interface PasskeyBackupEntry {
  publicKeySpki: string;
  algorithm: number;
  encryptedKey: string;
  iv: string;
  address: string;
  label?: string;
  savedAt?: number;
  /** As RegisteredPasskeyKey.ownerBound. */
  ownerBound?: boolean;
}

export const MAX_REGISTERED_KEYS_PER_CREDENTIAL = 32;
export const MAX_BACKUP_ENTRIES_PER_CREDENTIAL = 32;
/**
 * Retained for compatibility; provisional (no-backup, not owner-bound) keys
 * are evictable at cap regardless of age, protected keys never are.
 */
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
    (key.registeredAt === undefined || typeof key.registeredAt === "number") &&
    (key.ownerBound === undefined || typeof key.ownerBound === "boolean")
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
      ...(candidate.ownerBound === true ? { ownerBound: true } : {}),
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
 * re-registering; an owner-bound re-registration upgrades the stored tier).
 * Never rejects merely because a different key — e.g. a squatter's — is
 * already bound.
 *
 * R17-4 eviction: at cap only a provisional key (no backup entry, not
 * owner-bound) may be evicted, oldest first, so provisional churn only
 * churns provisional keys. A backed-up or owner-bound key is never dropped
 * for an unproven registration; an owner-bound registration may displace
 * the oldest backed-up provisional key (its backup entry itself is stored
 * separately and is not touched). If every slot is protected for this
 * incoming tier, the new registration is refused instead of evicting.
 * Callers must pass keysWithBackup from the stored backup entries, or
 * backed-up keys look provisional.
 */
export function mergePasskeyRegistration(
  existing: RegisteredPasskeyKey[],
  incoming: { publicKeySpki: string; algorithm: number },
  options: {
    now?: number;
    maxKeys?: number;
    /** Fingerprints of keys that already hold a backup entry. */
    keysWithBackup?: ReadonlySet<string>;
    /**
     * Server-established verified attestation / authenticated binding for
     * the incoming key. Must never be derived from client-supplied data.
     */
    incomingOwnerBound?: boolean;
  } = {},
): { keys: RegisteredPasskeyKey[]; added: boolean; evicted?: RegisteredPasskeyKey } {
  const now = options.now ?? Date.now();
  const maxKeys = options.maxKeys ?? MAX_REGISTERED_KEYS_PER_CREDENTIAL;
  const fingerprint = passkeyKeyFingerprint(incoming);
  const already = existing.find((key) => passkeyKeyFingerprint(key) === fingerprint);
  if (already) {
    if (options.incomingOwnerBound && already.ownerBound !== true) {
      return {
        keys: existing.map((key) =>
          key === already ? { ...key, ownerBound: true } : key,
        ),
        added: false,
      };
    }
    return { keys: existing, added: false };
  }
  const entry: RegisteredPasskeyKey = {
    ...incoming,
    registeredAt: now,
    ...(options.incomingOwnerBound ? { ownerBound: true } : {}),
  };
  if (existing.length < maxKeys) {
    return { keys: [...existing, entry], added: true };
  }
  const keysWithBackup = options.keysWithBackup ?? new Set<string>();
  const byAge = [...existing].sort(
    (a, b) => (a.registeredAt ?? 0) - (b.registeredAt ?? 0),
  );
  const isProvisional = (key: RegisteredPasskeyKey) =>
    key.ownerBound !== true && !keysWithBackup.has(passkeyKeyFingerprint(key));
  const evictable =
    byAge.find(isProvisional) ??
    (options.incomingOwnerBound
      ? byAge.find((key) => key.ownerBound !== true)
      : undefined);
  if (!evictable) {
    throw new PasskeyCapacityError(
      "This credential ID already holds the maximum number of protected " +
        "passkey registrations, and a new provisional registration cannot " +
        "evict a backed-up or owner-bound passkey. Existing backups are " +
        "unchanged; use the already-registered passkey or create a new one.",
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
    typeof entry.address === "string" &&
    (entry.ownerBound === undefined || typeof entry.ownerBound === "boolean")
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
    entries.push({
      publicKeySpki: candidate.publicKeySpki,
      algorithm: candidate.algorithm,
      encryptedKey: candidate.encryptedKey,
      iv: candidate.iv,
      address: candidate.address,
      ...(typeof candidate.label === "string" ? { label: candidate.label } : {}),
      ...(typeof candidate.savedAt === "number" ? { savedAt: candidate.savedAt } : {}),
      ...(candidate.ownerBound === true ? { ownerBound: true } : {}),
    });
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
 * data for the same key is idempotent (an owner-bound re-save upgrades the
 * stored tier), different data for the same key is a conflict.
 *
 * R17-4 eviction: every stored entry is a backed-up entry, so a provisional
 * (unproven, fmt:"none") save at cap is refused with PasskeyCapacityError
 * rather than evicting the oldest backup — sustained squatter churn can no
 * longer destroy the owner's encrypted backup. Only a server-established
 * owner-bound save may displace the oldest non-owner-bound entry; a set
 * full of owner-bound entries refuses even that.
 */
export function mergePasskeyBackupEntry(
  existing: PasskeyBackupEntry[],
  incoming: PasskeyBackupEntry,
  options: {
    maxEntries?: number;
    /**
     * Server-established verified attestation / authenticated binding for
     * the incoming key. Must never be derived from client-supplied data;
     * any ownerBound flag on `incoming` itself is ignored.
     */
    incomingOwnerBound?: boolean;
  } = {},
): { entries: PasskeyBackupEntry[]; added: boolean; evicted?: PasskeyBackupEntry } {
  const maxEntries = options.maxEntries ?? MAX_BACKUP_ENTRIES_PER_CREDENTIAL;
  const entry: PasskeyBackupEntry = { ...incoming };
  if (options.incomingOwnerBound) entry.ownerBound = true;
  else delete entry.ownerBound;
  const matched = findPasskeyBackupEntry(existing, entry);
  if (matched) {
    if (
      matched.encryptedKey === entry.encryptedKey &&
      matched.iv === entry.iv &&
      matched.address === entry.address
    ) {
      if (options.incomingOwnerBound && matched.ownerBound !== true) {
        return {
          entries: existing.map((item) =>
            item === matched ? { ...item, ownerBound: true } : item,
          ),
          added: false,
        };
      }
      return { entries: existing, added: false };
    }
    throw new PasskeyBackupConflictError(
      "A passkey backup already exists and cannot be overwritten.",
    );
  }
  if (existing.length >= maxEntries) {
    const evicted = options.incomingOwnerBound
      ? [...existing]
          .sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0))
          .find((item) => item.ownerBound !== true)
      : undefined;
    if (!evicted) {
      throw new PasskeyCapacityError(
        "This credential ID already holds the maximum number of protected " +
          "passkey backups, and a new provisional backup cannot evict a " +
          "backed-up or owner-bound passkey. Existing backups are " +
          "unchanged; use the already-registered passkey or create a new one.",
      );
    }
    return {
      entries: [...existing.filter((item) => item !== evicted), entry],
      added: true,
      evicted,
    };
  }
  return { entries: [...existing, entry], added: true };
}
