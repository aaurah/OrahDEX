import { createRequire } from "node:module";

// pg is owned by the shared database package, not this API package. Resolve it
// from that package so standalone maintenance scripts do not rely on hoisting.
const dbPackageRequire = createRequire(new URL("../../../lib/db/package.json", import.meta.url));
const { Pool } = dbPackageRequire("pg");

export function createOperatorPgPool(connectionString) {
  if (typeof connectionString !== "string" || connectionString.trim() === "") {
    throw new Error("DATABASE_URL is required.");
  }
  return new Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 30_000,
  });
}
