export type CorsEnvironment = {
  ALLOWED_ORIGINS?: string;
  NODE_ENV?: string;
  REPLIT_DEV_DOMAIN?: string;
};

export function getAllowedOrigins(env: CorsEnvironment = process.env): (string | RegExp)[] {
  if (env.ALLOWED_ORIGINS) {
    return env.ALLOWED_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean);
  }

  const origins: (string | RegExp)[] = [
    "https://orahdex.com",
    "https://www.orahdex.com",
  ];

  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
    if (env.REPLIT_DEV_DOMAIN) origins.push(`https://${env.REPLIT_DEV_DOMAIN}`);
    origins.push(/^https?:\/\/localhost(:\d+)?$/);
    origins.push(/^https?:\/\/127\.0\.0\.1(:\d+)?$/);
  }

  return origins;
}
