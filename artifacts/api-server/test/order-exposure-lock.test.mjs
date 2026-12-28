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

function lockHarness({ unlockFails = false } = {}) {
  let locked = false;
  const releases = [];
  const connect = async () => ({
    async query(sql) {
      if (sql.includes("pg_try_advisory_lock")) {
        if (locked) return { rows: [{ locked: false }] };
        locked = true;
        return { rows: [{ locked: true }] };
      }
      if (unlockFails) throw new Error("unlock failed");
      locked = false;
      return { rows: [{ pg_advisory_unlock: true }] };
    },
    release(error) { releases.push(error ?? null); if (error) locked = false; },
  });
  return { connect, releases, isLocked: () => locked };
}

test("R26-2 client disconnect (close without finish) releases lock, next order admitted", async () => {
  const h = lockHarness();
  const middleware = createAdvisoryLockMiddleware({ namespace: 74123, lockId: 1, connect: h.connect });
  const first = response();
  let next1 = false;
  await middleware({}, first, () => { next1 = true; });
  assert.equal(next1, true);
  assert.equal(h.isLocked(), true);
  // Disconnect mid-request: only "close" fires.
  first.emit("close");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.isLocked(), false);
  const second = response();
  let next2 = false;
  await middleware({}, second, () => { next2 = true; });
  assert.equal(next2, true);
  second.emit("finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.isLocked(), false);
});

test("R26-2 finish then close releases exactly once", async () => {
  const h = lockHarness();
  const middleware = createAdvisoryLockMiddleware({ namespace: 74123, lockId: 1, connect: h.connect });
  const res = response();
  await middleware({}, res, () => {});
  res.emit("finish");
  res.emit("close");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.releases.length, 1);
  assert.equal(h.isLocked(), false);
});

test("R26-2 unlock failure destroys the pool client instead of pooling a held lock", async () => {
  const h = lockHarness({ unlockFails: true });
  const middleware = createAdvisoryLockMiddleware({ namespace: 74123, lockId: 1, connect: h.connect });
  const res = response();
  await middleware({}, res, () => {});
  res.emit("close");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.releases.length, 1);
  assert.ok(h.releases[0] instanceof Error);
});
