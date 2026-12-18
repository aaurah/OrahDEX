window.__orahdexErrors = [];

function showOrahdexBootError() {
  let element = document.getElementById("orahdex-boot-error");
  if (!element) {
    element = document.createElement("pre");
    element.id = "orahdex-boot-error";
    element.style.cssText = "position:fixed;left:8px;top:8px;right:8px;bottom:8px;z-index:99999;background:#300;color:#fff;padding:12px;overflow:auto;white-space:pre-wrap;font:12px monospace";
    (document.documentElement || document.body).appendChild(element);
  }
  element.textContent = window.__orahdexErrors.join("\n\n");
}

function isAppMounted() {
  return Boolean(document.getElementById("root")?.childElementCount);
}

window.addEventListener("error", (event) => {
  const message = (event.message || "").trim();
  if (isAppMounted() || !message || message === "Script error.") return;
  window.__orahdexErrors.push(`${message} @ ${event.filename || ""}:${event.lineno || ""}`);
  showOrahdexBootError();
});

window.addEventListener("unhandledrejection", (event) => {
  if (isAppMounted()) return;
  const reason = event.reason;
  if (reason?.name === "AbortError") return;
  window.__orahdexErrors.push(`Unhandled promise rejection: ${reason?.stack || reason?.message || String(reason)}`);
  showOrahdexBootError();
});
