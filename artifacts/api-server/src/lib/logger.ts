import pino from "pino";

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "req.headers['x-orahdex-webhook-secret']",
    "req.headers['x-nft-ai-poll-token']",
    "req.headers['grpc-metadata-macaroon']",
    "res.headers['set-cookie']",
    "*.password", "*.secret", "*.token", "*.apiKey", "*.api_key",
    "*.macaroon", "*.signature", "*.privateKey", "*.seedPhrase",
    "password", "secret", "token", "apiKey", "macaroon", "signature",
  ],
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
