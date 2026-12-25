export function createAdvisoryLockMiddleware({ connect, namespace, lockId }) {
  return async (_req, res, next) => {
    let client;
    try {
      client = await connect();
      const { rows } = await client.query(
        "SELECT pg_try_advisory_lock($1, $2) AS locked",
        [namespace, lockId],
      );
      if (rows[0]?.locked !== true) {
        client.release();
        client = undefined;
        res.status(503).json({
          code: "ORDERBOOK_MATCHING_BUSY",
          error: "Another order is checking and matching capped exposure. Retry after it finishes.",
        });
        return;
      }

      const lockClient = client;
      let released = false;
      res.once("finish", () => {
        if (released) return;
        released = true;
        void lockClient.query(
          "SELECT pg_advisory_unlock($1, $2)",
          [namespace, lockId],
        ).catch(() => {}).finally(() => lockClient.release());
      });
      next();
    } catch (error) {
      client?.release();
      next(error);
    }
  };
}
