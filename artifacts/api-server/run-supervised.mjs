import path from "node:path";
import { fileURLToPath } from "node:url";
import { superviseApi } from "../../scripts/api-supervisor.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));

/** Used by the managed API artifact in production, independent of start.mjs. */
export function runSupervisedApi({
  entryFile = path.join(directory, "dist/index.mjs"),
  env = process.env,
  options = {},
} = {}) {
  const heap = Number(env.API_MAX_OLD_SPACE_MB ?? "1024");
  const port = Number(env.PORT ?? "8080");
  if (!Number.isSafeInteger(heap) || heap < 512 || heap > 16_384) {
    throw Error("API_MAX_OLD_SPACE_MB must be an integer between 512 and 16384.");
  }
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw Error("Invalid API port.");
  return superviseApi({
    ...options,
    command: process.execPath,
    args: ["--enable-source-maps", `--max-old-space-size=${heap}`, "--expose-gc", entryFile],
    cwd: directory,
    env: { ...env, PORT: String(port), NODE_ENV: env.NODE_ENV ?? "production" },
    port,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const api = runSupervisedApi();
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    api.stop();
    // The supervisor allows five seconds for graceful shutdown before SIGKILL.
    setTimeout(() => process.exit(0), 6_000);
  });
}
