import http from "node:http";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { superviseApi } from "../../scripts/api-supervisor.mjs";
import { validatePreviewDatabaseUrl } from "./preview-readonly.mjs";

const API_DIR = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.resolve(API_DIR, "../bsv-dex");

export function probeStatic(port, timeoutMs = 2_000) {
  return new Promise(resolve => {
    let settled = false;
    const finish = ready => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(ready);
    };
    const request = http.get({
      hostname: "127.0.0.1",
      port,
      path: "/healthz",
      agent: false,
    }, response => {
      response.resume();
      finish(response.statusCode === 200);
    });
    const deadline = setTimeout(() => {
      request.destroy();
      finish(false);
    }, timeoutMs);
    request.on("error", () => finish(false));
  });
}

function makeChildEnv(source, entries) {
  return {
    PATH: source.PATH ?? "/usr/bin:/bin",
    HOME: source.HOME ?? "",
    LANG: source.LANG ?? "C.UTF-8",
    ...entries,
  };
}

export function startIndependentPreview({
  env = process.env,
  log = console,
  apiIntervalMs = 5_000,
  apiStartupMs = 30_000,
  staticIntervalMs = 5_000,
  staticFailureLimit = 3,
} = {}) {
  const apiPort = Number(env.PREVIEW_API_PORT ?? "8080");
  const staticPort = Number(env.PREVIEW_WEB_PORT ?? "20180");
  if (![apiPort, staticPort].every(port => Number.isSafeInteger(port) && port >= 1 && port <= 65_535) ||
      apiPort === staticPort) throw new Error("Preview API and web ports must be different valid TCP ports.");
  if (env.STATIC_HOST && env.STATIC_HOST !== "127.0.0.1") {
    throw new Error("Independent Termux preview must bind the static server to 127.0.0.1.");
  }
  validatePreviewDatabaseUrl(env.PREVIEW_DATABASE_URL);

  const apiEnv = makeChildEnv(env, {
    PREVIEW_DATABASE_URL: env.PREVIEW_DATABASE_URL ?? "",
    PREVIEW_API_PORT: String(apiPort),
    PREVIEW_OLLAMA_PROBE: env.PREVIEW_OLLAMA_PROBE ?? "",
    PREVIEW_OLLAMA_URL: env.PREVIEW_OLLAMA_URL ?? "",
    PREVIEW_OLLAMA_MODEL: env.PREVIEW_OLLAMA_MODEL ?? "",
  });
  let staticChild;
  let stopped = false;
  let failures = 0;
  let restarting = false;
  let restartTimer;
  let killTimer;

  const api = superviseApi({
    command: process.execPath,
    args: ["preview-readonly.mjs"],
    cwd: API_DIR,
    env: apiEnv,
    port: apiPort,
    startupMs: apiStartupMs,
    intervalMs: apiIntervalMs,
    onReady: ready => {
      if (staticChild?.connected) staticChild.send({ type: "api-readiness", ready });
    },
    log,
  });

  function launchStatic() {
    if (stopped || staticChild) return;
    const child = fork(path.join(STATIC_DIR, "serve-static.mjs"), [], {
      cwd: STATIC_DIR,
      execArgv: [],
      env: makeChildEnv(env, {
        PORT: String(staticPort),
        API_PORT: String(apiPort),
        STATIC_HOST: "127.0.0.1",
      }),
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    staticChild = child;
    child.once("error", error => log.error("[preview-supervisor] web spawn failed:", error.message));
    child.once("close", (code, signal) => {
      if (staticChild !== child) return;
      staticChild = undefined;
      if (stopped) return;
      log.warn(`[preview-supervisor] web server exited (${code ?? signal})`);
      scheduleStaticRestart();
    });
  }

  function scheduleStaticRestart() {
    if (stopped || restarting) return;
    restarting = true;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(failures++, 5));
    restartTimer = setTimeout(() => {
      restarting = false;
      launchStatic();
    }, delay);
  }

  launchStatic();
  const monitor = setInterval(() => {
    if (stopped || restarting || !staticChild) return;
    void probeStatic(staticPort).then(ready => {
      if (stopped || ready) {
        if (ready) failures = 0;
        return;
      }
      failures++;
      if (failures < staticFailureLimit || restarting || !staticChild) return;
      restarting = true;
      const child = staticChild;
      log.error("[preview-supervisor] web health check failed; restarting the static preview.");
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (staticChild === child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 5_000);
      restartTimer = setTimeout(() => {
        restarting = false;
        if (staticChild === child) staticChild = undefined;
        launchStatic();
      }, 5_100);
    }).catch(error => log.error("[preview-supervisor] web probe failed:", error.message));
  }, staticIntervalMs);

  return {
    api,
    get staticPid() { return staticChild?.pid; },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(monitor);
      clearTimeout(restartTimer);
      clearTimeout(killTimer);
      api.stop();
      if (staticChild) {
        const child = staticChild;
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 5_000).unref();
      }
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let manager;
  try {
    manager = startIndependentPreview();
  } catch (error) {
    console.error(`[preview-supervisor] ${error.message}`);
    process.exitCode = 1;
  }
  if (manager) {
    let stopping = false;
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
      if (stopping) return;
      stopping = true;
      manager.stop();
    });
  }
}
