export const SLOW_POST_MS: number;
export function serverTimingValue(name: string, durationMs: number): string;
export function mergeServerTiming(existing: string | undefined, name: string, durationMs: number): string;
export function isSlowPost(method: string, durationMs: number, thresholdMs?: number): boolean;
export function slowPostLogFields(input: { method: string; path: string; statusCode: number; durationMs: number }): { method: string; path: string; statusCode: number; durationMs: number };
