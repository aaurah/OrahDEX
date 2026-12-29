export function createPgRateLimitStore(
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>,
  prefix?: string,
): {
  localKeys: boolean;
  init(options: never): void;
  increment(key: string): Promise<{ totalHits: number; resetTime: Date }>;
  decrement(key: string): Promise<void>;
  resetKey(key: string): Promise<void>;
};
