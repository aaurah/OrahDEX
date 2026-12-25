import type { RequestHandler } from "express";
import { pool } from "@workspace/db";
import { createAdvisoryLockMiddleware } from "./advisoryLockMiddleware.mjs";

const ORDER_MATCHING_LOCK_NAMESPACE = 74123;
const ORDER_MATCHING_LOCK_ID = 1;

/**
 * Cross-worker serialization for order exposure accounting and settlement
 * recovery. A session advisory lock avoids stale in-process mutexes and
 * remains held until the response has completed.
 */
export const orderExposureLock: RequestHandler = createAdvisoryLockMiddleware({
  connect: () => pool.connect(),
  namespace: ORDER_MATCHING_LOCK_NAMESPACE,
  lockId: ORDER_MATCHING_LOCK_ID,
});
