/**
 * socialPostValidation.mjs — image_url validation + signed-context builder
 * for social posts (re-audit 14 F-4).
 *
 * The post signature previously bound only creator/title/price/chain, so a
 * captured signature could be replayed with a swapped image/description/
 * display name, and image_url accepted any scheme at any size (multi-MB
 * data URIs, javascript:/http: URLs later rendered). The context builder
 * below binds every stored field; the image itself is bound by SHA-256 +
 * length so the challenge message stays small even for data URIs.
 */
import crypto from "node:crypto";

export const MAX_IMAGE_URL_CHARS = 8 * 1024 * 1024; // ~6 MB decoded raster
const MAX_HTTPS_URL_CHARS = 2048;
const RASTER_DATA_URI_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Validate a client-supplied image_url. Returns { ok, value } where value
 * is the string to store (null when absent/empty), or { ok:false, error }.
 * Allowed: https URLs (no credentials, no private/loopback literal hosts —
 * stored URLs are rendered by browsers, never fetched server-side, but we
 * still refuse internal-looking targets) and raster base64 data URIs.
 * SVG data URIs are refused (script-bearing).
 */
export function validateImageUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "image_url must be a string" };
  const value = raw.trim();
  if (!value) return { ok: true, value: null };
  if (value.length > MAX_IMAGE_URL_CHARS) {
    return { ok: false, error: "image_url is too large" };
  }
  if (value.startsWith("data:")) {
    const m = RASTER_DATA_URI_RE.exec(value);
    if (!m) {
      return {
        ok: false,
        error: "image_url data URI must be a base64 png/jpeg/webp/gif image",
      };
    }
    // Reject non-canonical base64 lengths that Buffer would silently accept.
    if (m[2].length % 4 !== 0) return { ok: false, error: "image_url data URI is malformed" };
    return { ok: true, value };
  }
  if (value.length > MAX_HTTPS_URL_CHARS) {
    return { ok: false, error: "image_url is too long" };
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "image_url must be an https URL or raster data URI" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: "image_url must use https" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "image_url must not contain credentials" };
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) {
    return { ok: false, error: "image_url host is not allowed" };
  }
  return { ok: true, value };
}

function sha256Hex(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

/**
 * Canonical signed context for POST /social/posts. Every field that is
 * stored must appear here (image/description by hash + length), so the
 * signature cannot be replayed onto different content. The client must
 * request its challenge with exactly this context shape.
 */
export function socialPostContext(fields) {
  const description = typeof fields.description === "string" ? fields.description : "";
  const imageUrl = typeof fields.image_url === "string" ? fields.image_url : "";
  const tags = Array.isArray(fields.tags) ? fields.tags.map(String) : null;
  return {
    creator: String(fields.creator ?? "").toLowerCase(),
    creator_name: fields.creator_name ?? null,
    title: fields.title ?? null,
    description_sha256: sha256Hex(description),
    description_length: description.length,
    image_url_sha256: imageUrl ? sha256Hex(imageUrl) : null,
    image_url_length: imageUrl.length,
    mint_price: String(fields.mint_price ?? "0"),
    mint_currency: fields.mint_currency ?? null,
    chain: fields.chain ?? null,
    max_supply: fields.max_supply ?? null,
    category: fields.category ?? null,
    tags,
  };
}

/** Signed context for a comment: binds display_name as well as content. */
export function socialCommentContext({ postId, content, display_name }) {
  return {
    postId: postId ?? null,
    content: content ?? null,
    display_name: typeof display_name === "string" ? display_name.trim() : null,
  };
}
