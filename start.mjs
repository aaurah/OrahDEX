import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { superviseApi } from "./scripts/api-supervisor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_HEAP_MB = Number(process.env.API_MAX_OLD_SPACE_MB ?? "1024");
if (!Number.isSafeInteger(API_HEAP_MB) || API_HEAP_MB < 512 || API_HEAP_MB > 16_384) {
  throw new Error("API_MAX_OLD_SPACE_MB must be an integer between 512 and 16384.");
}

function start(label, cmd, args, cwd, env = {}, ipc = false) {
  const proc = spawn(cmd, args, {
    cwd,
    stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
    env: { ...process.env, ...env },
  });
  proc.on("error", (err) => {
    console.error(`[${label}] failed to start:`, err.message);
    shutdown(1);
  });
  proc.on("exit", (code, signal) => {
    if (code !== 0 && code !== null) {
      console.error(`[${label}] exited with code ${code}`);
      shutdown(code);
    }
    if (signal) {
      console.error(`[${label}] killed by signal ${signal}`);
      shutdown(1);
    }
    if (code === 0) shutdown(1);
  });
  return proc;
}

// API runs on an internal port; the frontend binds the external-facing port
// (8080 by default, or whatever PORT Replit assigns) so the deployment probe
// always gets an instant response even before the API has finished booting.
const API_PORT      = process.env.API_PORT      || "8081";
const FRONTEND_PORT = process.env.FRONTEND_PORT || process.env.PORT || "8080";

console.log(`Starting OrahDEX — API :${API_PORT}  Frontend :${FRONTEND_PORT}`);

let apiReady = false;
let stopping = false;
const frontend = start(
  "frontend",
  "node",
  ["serve-static.mjs"],
  path.join(__dirname, "artifacts/bsv-dex"),
  { PORT: FRONTEND_PORT, API_PORT }, true
);
const api = superviseApi({
  command: "node",
  args: ["--enable-source-maps", `--max-old-space-size=${API_HEAP_MB}`, "--expose-gc", "dist/index.mjs"],
  cwd: path.join(__dirname, "artifacts/api-server"),
  env: { ...process.env, PORT: API_PORT, NODE_ENV: "production" },
  port: Number(API_PORT),
  onReady(ready) {
    apiReady = ready;
    if (frontend.connected) frontend.send({ type: "api-readiness", ready }, () => {});
  },
});
frontend.on("spawn", () => {
  if (frontend.connected) frontend.send({ type: "api-readiness", ready: apiReady }, () => {});
});
frontend.on("exit", () => api.stop());
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  api.stop();
  frontend.kill("SIGTERM");
  setTimeout(() => process.exit(code), 6_000);
}
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => shutdown(0));
