import type { RequestHandler } from "express";

type AdvisoryLockClient = {
  query(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<{ locked?: boolean }> }>;
  release(): void;
};

export function createAdvisoryLockMiddleware(options: {
  connect: () => Promise<AdvisoryLockClient>;
  namespace: number;
  lockId: number;
}): RequestHandler;
