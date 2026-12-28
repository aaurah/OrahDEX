import type { RequestHandler } from "express";
import { pool } from "@workspace/db";
import {
  acquireAdvisoryLock,
  createAdvisoryLockMiddleware,
} from "./advisoryLockMiddleware.mjs";

const ORDER_MATCHING_LOCK_NAMESPACE = 74123;
const ORDER_MATCHING_LOCK_ID = 1;

const options = {
  connect: () => pool.connect(),
  namespace: ORDER_MATCHING_LOCK_NAMESPACE,
  lockId: ORDER_MATCHING_LOCK_ID,
};

/**
 * Cross-worker serialization for order exposure accounting and settlement
 * recovery. A session advisory lock avoids stale in-process mutexes.
 * Middleware form releases on response finish AND close (disconnect).
 */
export const orderExposureLock: RequestHandler =
  createAdvisoryLockMiddleware(options);

/**
 * Handler form (R26-2): acquire only AFTER authentication/validation, so
 * unauthenticated or invalid requests never take the lock, and the hold
 * does not span auth, nonce checks or funding-receipt verification.
 * Returns null when busy — caller must fail closed with a truthful 503.
 */
export function acquireOrderExposureLock(): Promise<
  (() => Promise<void>) | null
> {
  return acquireAdvisoryLock(options);
}
