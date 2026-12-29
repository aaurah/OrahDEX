// transportSecurity.mjs — fail-closed credential/transport policy helpers.
// Pure functions so the policy is unit-testable without a server or network.

export const HSTS_HEADER = "max-age=31536000; includeSubDomains";

export function baselineSecurityHeaders() {
  return {
    "Strict-Transport-Security": HSTS_HEADER,
    "Content-Security-Policy":
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
}

/** Shared headers win, but HSTS/CSP/nosniff can never be dropped by config. */
export function mergeSecurityHeaders(shared) {
  const merged = new Map(Object.entries(baselineSecurityHeaders()));
  if (shared && typeof shared === "object") {
    for (const [name, value] of Object.entries(shared)) {
      if (typeof value === "string" && value.trim()) merged.set(name, value);
    }
  }
  if (!merged.get("Strict-Transport-Security")) merged.set("Strict-Transport-Security", HSTS_HEADER);
  if (!merged.get("Content-Security-Policy")) {
    merged.set("Content-Security-Policy", baselineSecurityHeaders()["Content-Security-Policy"]);
  }
  merged.set("X-Content-Type-Options", "nosniff");
  return Object.fromEntries(merged);
}

function isSafeHost(host) {
  if (typeof host !== "string" || !host || host.length > 253) return false;
  const [name, port, ...rest] = host.split(":");
  if (rest.length > 0 || !name) return false;
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535)) return false;
  return name.split(".").every((label) =>
    label.length > 0 && label.length <= 63
    && [...label].every((ch) => /[A-Za-z0-9-]/.test(ch))
    && !label.startsWith("-") && !label.endsWith("-"));
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const PROBE_PATHS = new Set(["/", "/api/health", "/api/healthz", "/api/ping"]);

/**
 * Production HTTPS enforcement. Forwarded proto is honoured only when the
 * deployment declares trusted proxy hops; otherwise a client could spoof
 * X-Forwarded-Proto: https over a plain-HTTP connection.
 */
export function httpsEnforcementDecision(input = {}) {
  const {
    nodeEnv, protocol, forwardedProto, trustProxyHops = 0,
    method = "GET", host, url = "/", remoteAddress,
  } = input;
  if (nodeEnv !== "production") return { action: "allow" };
  const forwarded = typeof forwardedProto === "string"
    ? forwardedProto.split(",")[0].trim().toLowerCase() : "";
  const effective = trustProxyHops > 0 && forwarded ? forwarded : String(protocol ?? "").toLowerCase();
  if (effective === "https") return { action: "allow" };
  const path = String(url).split("?")[0];
  const verb = String(method).toUpperCase();
  if ((verb === "GET" || verb === "HEAD") && PROBE_PATHS.has(path)
      && LOOPBACK_HOSTS.has(String(remoteAddress ?? ""))) {
    return { action: "allow", probe: true };
  }
  if ((verb === "GET" || verb === "HEAD") && isSafeHost(host)) {
    return { action: "redirect", location: `https://${host}${String(url).startsWith("/") ? url : "/"}` };
  }
  return { action: "reject", status: 426 };
}

/**
 * LND transport policy: the macaroon is a bearer credential, so the REST
 * endpoint must be HTTPS with certificate verification always on. A pinned
 * CA (LND_TLS_CA_CERT, PEM) is the supported way to trust a self-signed LND
 * certificate; disabling verification is refused in every environment.
 */
export function lndTransportDecision(env = {}) {
  if (env.LND_TLS_SKIP_VERIFY === "true") {
    return { ok: false, reason: "tls_skip_verify_forbidden" };
  }
  const raw = typeof env.LND_REST_URL === "string" ? env.LND_REST_URL.trim() : "";
  if (!raw) return { ok: false, reason: "not_configured" };
  let url;
  try { url = new URL(raw); } catch { return { ok: false, reason: "invalid_url" }; }
  if (url.protocol !== "https:") return { ok: false, reason: "https_required" };
  if (url.username || url.password) return { ok: false, reason: "url_credentials_forbidden" };
  if (url.search || url.hash) return { ok: false, reason: "url_query_forbidden" };
  const ca = typeof env.LND_TLS_CA_CERT === "string" ? env.LND_TLS_CA_CERT.trim() : "";
  if (ca && !(ca.includes("-----BEGIN CERTIFICATE-----") && ca.includes("-----END CERTIFICATE-----"))) {
    return { ok: false, reason: "invalid_ca_cert" };
  }
  return {
    ok: true,
    baseUrl: raw.replace(/\/+$/, ""),
    caCert: ca || undefined,
  };
}
