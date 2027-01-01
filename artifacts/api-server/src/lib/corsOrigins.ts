/**
 * Headers authorized origins may send cross-origin (standard CORS).
 * AI01: x-nft-ai-poll-token is required by the AI job poll endpoint;
 * without it here the browser preflight blocks every cross-origin poll.
 * This list is NOT used by the GitHub Pages preview boundary, which
 * stays read-only with its own minimal allowlist.
 */
export const STANDARD_CORS_ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  "X-API-Key",
  "x-wallet-auth-challenge",
  "x-wallet-auth-signature",
  "x-wallet-read-sig",
  "x-wallet-read-bundle",
  "x-wallet-read-nonce",
  "x-wallet-read-expires",
  "x-orahdex-webhook-secret",
  "x-nft-ai-poll-token",
] as const;

export type CorsEnvironment = {
  ALLOWED_ORIGINS?: string;
  NODE_ENV?: string;
  REPLIT_DEV_DOMAIN?: string;
  REPLIT_DEPLOYMENT?: string;
  ALLOW_DEV_CORS_ORIGINS?: string;
};

function parseOrigin(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`Invalid CORS origin: ${value}`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.origin === "null"
  ) {
    throw new Error(`CORS entries must be bare HTTP(S) origins: ${value}`);
  }
  return url;
}

function isDevelopmentHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" ||
    host.endsWith(".replit.dev") || host.endsWith(".repl.co");
}

function isProductionRuntime(env: CorsEnvironment): boolean {
  return env.NODE_ENV === "production" ||
    env.REPLIT_DEPLOYMENT === "1" ||
    env.REPLIT_DEPLOYMENT === "true";
}

export function getAllowedOrigins(env: CorsEnvironment = process.env): (string | RegExp)[] {
  if (env.ALLOWED_ORIGINS?.trim()) {
    const origins = env.ALLOWED_ORIGINS.split(",").map((value) => parseOrigin(value));
    const includesDevelopmentHost = origins.some((origin) => isDevelopmentHost(origin.hostname));
    if (isProductionRuntime(env) && includesDevelopmentHost) {
      throw new Error("Production CORS allowlists cannot include localhost or development hosts.");
    }
    if (
      includesDevelopmentHost &&
      !((env.NODE_ENV === "development" || env.NODE_ENV === "test") &&
        env.ALLOW_DEV_CORS_ORIGINS === "true")
    ) {
      throw new Error("Development CORS origins require ALLOW_DEV_CORS_ORIGINS=true outside production.");
    }
    return [...new Set(origins.map((origin) => origin.origin))];
  }

  const origins: (string | RegExp)[] = [
    "https://orahdex.com",
    "https://www.orahdex.com",
  ];

  const allowDevelopment =
    (env.NODE_ENV === "development" || env.NODE_ENV === "test") &&
    env.ALLOW_DEV_CORS_ORIGINS === "true" &&
    !isProductionRuntime(env);
  if (allowDevelopment) {
    if (env.REPLIT_DEV_DOMAIN) {
      const domain = parseOrigin(`https://${env.REPLIT_DEV_DOMAIN}`);
      const hostname = domain.hostname.toLowerCase();
      if (!hostname.endsWith(".replit.dev") && !hostname.endsWith(".repl.co")) {
        throw new Error("REPLIT_DEV_DOMAIN must be a Replit workspace preview hostname.");
      }
      origins.push(domain.origin);
    }
    origins.push(/^https?:\/\/localhost(:\d+)?$/);
    origins.push(/^https?:\/\/127\.0\.0\.1(:\d+)?$/);
    origins.push(/^https?:\/\/\[::1\](:\d+)?$/);
  }

  return origins;
}
