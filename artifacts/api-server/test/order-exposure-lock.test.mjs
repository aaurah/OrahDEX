import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createAdvisoryLockMiddleware } from "../src/lib/advisoryLockMiddleware.mjs";

function response() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.body = null;
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

test("cross-request exposure lock rejects overlap and releases only after response finish", async () => {
  let locked = false;
  const queries = [];
  let releases = 0;
  const middleware = createAdvisoryLockMiddleware({
    namespace: 74123,
    lockId: 1,
    async connect() {
      return {
        async query(sql) {
          queries.push(sql);
          if (sql.includes("pg_try_advisory_lock")) {
            if (locked) return { rows: [{ locked: false }] };
            locked = true;
            return { rows: [{ locked: true }] };
          }
          assert.match(sql, /pg_advisory_unlock/);
          locked = false;
          return { rows: [{ pg_advisory_unlock: true }] };
        },
        release() { releases += 1; },
      };
    },
  });

  const firstResponse = response();
  let firstNext = false;
  await middleware({}, firstResponse, () => { firstNext = true; });
  assert.equal(firstNext, true);
  assert.equal(locked, true);

  const secondResponse = response();
  let secondNext = false;
  await middleware({}, secondResponse, () => { secondNext = true; });
  assert.equal(secondNext, false);
  assert.equal(secondResponse.statusCode, 503);
  assert.equal(secondResponse.body.code, "ORDERBOOK_MATCHING_BUSY");
  assert.equal(releases, 1);
  assert.equal(locked, true);

  firstResponse.emit("finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(locked, false);
  assert.equal(releases, 2);

  const thirdResponse = response();
  let thirdNext = false;
  await middleware({}, thirdResponse, () => { thirdNext = true; });
  assert.equal(thirdNext, true);
  thirdResponse.emit("finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(locked, false);
  assert.equal(queries.filter((sql) => sql.includes("pg_try_advisory_lock")).length, 3);
});
