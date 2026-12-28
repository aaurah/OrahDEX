/**
 * Acquire a session advisory lock. Returns an idempotent async release
 * function, or null when another holder owns the lock (fail closed —
 * the caller must refuse, never silently admit). If unlocking fails the
 * pool client is destroyed so its session (and the lock) cannot leak
 * back into the pool still held.
 */
export async function acquireAdvisoryLock({ connect, namespace, lockId }) {
  const client = await connect();
  try {
    const { rows } = await client.query(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [namespace, lockId],
    );
    if (rows[0]?.locked !== true) {
      client.release();
      return null;
    }
  } catch (error) {
    client.release(error);
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [namespace, lockId]);
      client.release();
    } catch (error) {
      // Destroy the session: a pooled client that still holds the lock
      // would wedge every later admission with 503s.
      client.release(error);
    }
  };
}

export function createAdvisoryLockMiddleware(options) {
  return async (_req, res, next) => {
    let release;
    try {
      release = await acquireAdvisoryLock(options);
    } catch (error) {
      next(error);
      return;
    }
    if (!release) {
      res.status(503).json({
        code: "ORDERBOOK_MATCHING_BUSY",
        error: "Another order is checking and matching capped exposure. Retry after it finishes.",
      });
      return;
    }
    // Release on BOTH finish and close: a client disconnect mid-request
    // emits "close" without "finish", and previously leaked the lock and
    // its pool client, 503-ing all later admissions (R26-2).
    const done = () => { void release(); };
    res.once("finish", done);
    res.once("close", done);
    next();
  };
}
