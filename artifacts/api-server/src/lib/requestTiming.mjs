/** Slow-request timing helpers (RPC POST latency diagnosis).
 * Pure and log-safe: only method, path (no query), status and durations
 * are ever recorded — never bodies, headers, keys or provider URLs. */
export const SLOW_POST_MS = 2000;
export function serverTimingValue(name, durationMs) {
  const dur = Math.max(0, Math.round(durationMs));
  return `${name};dur=${dur}`;
}
export function mergeServerTiming(existing, name, durationMs) {
  const entry = serverTimingValue(name, durationMs);
  return existing ? `${existing}, ${entry}` : entry;
}
export function isSlowPost(method, durationMs, thresholdMs = SLOW_POST_MS) {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && durationMs >= thresholdMs;
}
export function slowPostLogFields({ method, path, statusCode, durationMs }) {
  return { method, path: String(path ?? "").split("?")[0], statusCode, durationMs: Math.round(durationMs) };
}
