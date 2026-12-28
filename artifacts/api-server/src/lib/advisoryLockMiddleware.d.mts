import type { RequestHandler } from "express";

type AdvisoryLockClient = {
  query(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<{ locked?: boolean }> }>;
  release(error?: unknown): void;
};

type AdvisoryLockOptions = {
  connect: () => Promise<AdvisoryLockClient>;
  namespace: number;
  lockId: number;
};

export function acquireAdvisoryLock(
  options: AdvisoryLockOptions,
): Promise<(() => Promise<void>) | null>;

export function createAdvisoryLockMiddleware(
  options: AdvisoryLockOptions,
): RequestHandler;
