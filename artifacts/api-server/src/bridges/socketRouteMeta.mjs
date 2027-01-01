/**
 * socketRouteMeta.mjs — R30-T5 client-visible bridge routeMeta.
 *
 * routeMeta is returned to the browser in quote responses. It must contain
 * display fields only — never the raw provider route (Socket userTxs,
 * steps, or other internal fields), and never anything a client could
 * replay/tamper with to build a transaction. Bridge execution is
 * quote-only/disabled; buildTx fails closed.
 */

const PUBLIC_ROUTE_META_KEYS = ["bridgeName", "gasFeesUsd", "outputUsd"];

/** Build the public routeMeta for a Socket quote (display fields only). */
export function socketPublicRouteMeta({ bridgeName, gasFeesUsd, outputUsd } = {}) {
  return publicRouteMeta({ bridgeName, gasFeesUsd, outputUsd }) ?? {};
}

/**
 * Allowlist-sanitise any provider's routeMeta before it leaves the server.
 * Sibling defence: even if a provider embeds internals, only finite
 * number / string display fields under known keys survive.
 */
export function publicRouteMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const out = {};
  for (const key of PUBLIC_ROUTE_META_KEYS) {
    const value = meta[key];
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      out[key] = value;
    }
  }
  return out;
}
