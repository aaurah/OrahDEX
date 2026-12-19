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

const MAX_PROFILE_FIELD_CHARS = 12 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * NFT09: validate a client-supplied profile-update context. The challenge
 * endpoint must receive only hash+length bindings — never the raw field
 * values (avatar/cover data-URLs are multi-MB and must not be uploaded
 * just to obtain a challenge). Shape must be exactly what
 * creatorProfileUpdateContext() produces: every known field present as
 * "absent", null (clear), or { sha256, length }; no unknown keys.
 * Returns an error string, or null when valid.
 */
export function creatorProfileContextError(context) {
  if (context === null || typeof context !== "object" || Array.isArray(context)) {
    return "context object required (hash+length bindings, not raw fields)";
  }
  for (const key of Object.keys(context)) {
    if (!CREATOR_PROFILE_FIELDS.includes(key)) return `unknown context field: ${key}`;
  }
  for (const key of CREATOR_PROFILE_FIELDS) {
    if (!(key in context)) return `context.${key} is required`;
    const v = context[key];
    if (v === "absent" || v === null) continue;
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      return `context.${key} must be "absent", null, or { sha256, length }`;
    }
    const keys = Object.keys(v).sort();
    if (keys.length !== 2 || keys[0] !== "length" || keys[1] !== "sha256") {
      return `context.${key} must contain exactly sha256 and length`;
    }
    if (typeof v.sha256 !== "string" || !SHA256_HEX_RE.test(v.sha256)) {
      return `context.${key}.sha256 must be 64 lowercase hex chars`;
    }
    if (!Number.isInteger(v.length) || v.length < 1 || v.length > MAX_PROFILE_FIELD_CHARS) {
      return `context.${key}.length must be an integer in 1..${MAX_PROFILE_FIELD_CHARS}`;
    }
  }
  return null;
}
