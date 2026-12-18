export type PresentedApiKey =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "key"; value: string };

export interface MinuteWindowDecision {
  allowed: boolean;
  windowStart: number;
  count: number;
  retryAfterSeconds: number;
}

export function readPresentedApiKey(
  apiKeyHeader: string | undefined,
  authorization: string | undefined,
): PresentedApiKey;
export function canStoredApiKeyAccess(type: "public" | "private", method: string): boolean;
export function nextMinuteWindow(
  currentStart: number | undefined,
  currentCount: number | undefined,
  limit: number,
  now: number,
): MinuteWindowDecision;
