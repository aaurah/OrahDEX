/**
 * creatorProfileContext.mjs — re-audit 15 B4: bind every creator-profile
 * update field into the signed challenge, field-for-field.
 *
 * Previously the challenge bound only wallet + action, so a signature
 * obtained for one profile update could be replayed (within its TTL, by
 * anyone who saw it) with completely different username/bio/avatar/etc.
 * The canonical context distinguishes the three states the update handler
 * treats differently — absent (leave alone), null/"" (explicit clear),
 * and a value — and binds each value by SHA-256 + length so large avatar
 * data-URLs never bloat the message the wallet signs. The frontend mirror
 * is buildCreatorProfileContext() in artifacts/bsv-dex/src/lib/signedChallenge.ts;
 * both must produce identical objects for identical field sets.
 */
import crypto from "node:crypto";

export const CREATOR_PROFILE_FIELDS = [
  "username", "bio", "avatar_url", "cover_url", "website", "twitter", "instagram",
];

/**
 * Validate a raw fields object from a challenge/update request.
 * Returns an error string, or null when every present known field is a
 * string or null. Unknown keys are ignored by the update handler, so
 * they are ignored here too (they cannot affect stored state).
 */
export function creatorProfileFieldsError(fields) {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    return "fields object required";
  }
  for (const key of CREATOR_PROFILE_FIELDS) {
    const v = fields[key];
    if (v !== undefined && v !== null && typeof v !== "string") {
      return `${key} must be a string or null`;
    }
    if (typeof v === "string" && v.length > 12 * 1024 * 1024) {
      return `${key} is too large`;
    }
  }
  return null;
}

/**
 * Canonical signed context for a profile update. `fields` is the raw
 * request field set; normalization mirrors the update handler exactly
 * (undefined = absent, null/"" = clear, otherwise the exact string).
 */
export function creatorProfileUpdateContext(fields) {
  const context = {};
  for (const key of CREATOR_PROFILE_FIELDS) {
    const v = fields?.[key];
    if (v === undefined) {
      context[key] = "absent";
    } else if (v === null || v === "") {
      context[key] = null;
    } else {
      context[key] = {
        sha256: crypto.createHash("sha256").update(String(v)).digest("hex"),
        length: String(v).length,
      };
    }
  }
  return context;
}

/** Canonical signed context for a profile delete. */
export function creatorProfileDeleteContext(confirm) {
  return { confirm: typeof confirm === "string" ? confirm : null };
}
