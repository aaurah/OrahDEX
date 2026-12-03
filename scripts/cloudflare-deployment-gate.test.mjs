import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const workflow = await readFile(
  new URL("../.github/workflows/cloudflare-pages.yml", import.meta.url), "utf8",
);
const deploy = workflow.split("      - name: Deploy Cloudflare Pages\n")[1];
assert.ok(deploy, "Production deployment step must exist");
const expression = deploy.match(/^\s*if: \$\{\{ (.+) \}\}$/m)?.[1];
assert.ok(expression, "Production deployment must have an explicit expression");

// Exercise the actual guard's Boolean/equality subset without calling GitHub,
// Cloudflare, a wallet or a database. actionlint separately validates its syntax.
function allowed(event, ref, confirmation) {
  return vm.runInNewContext(expression, {
    github: { event_name: event, ref },
    inputs: confirmation === undefined ? {} : { confirm_production: confirmation },
  }, { timeout: 100 });
}

test("automatic Main pushes can never execute the production deployment step", () => {
  assert.equal(allowed("push", "refs/heads/Main", true), false);
  assert.equal(allowed("push", "refs/heads/Main"), false);
});

test("pull request events can never execute the production deployment step", () => {
  for (const event of ["pull_request", "pull_request_target"]) {
    for (const ref of ["refs/heads/Main", "refs/pull/44/merge"]) {
      assert.equal(allowed(event, ref, true), false);
    }
  }
});

test("manual runs on feature branches and tags cannot deploy production", () => {
  for (const ref of ["refs/heads/fix/ci-pnpm-single-version", "refs/tags/Main", ""]) {
    assert.equal(allowed("workflow_dispatch", ref, true), false);
  }
});

test("manual Main runs fail closed without explicit Boolean confirmation", () => {
  for (const input of [undefined, false, "false", "true", ""]) {
    assert.equal(allowed("workflow_dispatch", "refs/heads/Main", input), false);
  }
});

test("only an explicitly confirmed manual Main run is allowed", () => {
  assert.equal(allowed("workflow_dispatch", "refs/heads/Main", true), true);
});

test("the production confirmation input defaults to false", () => {
  const dispatch = workflow.split("  workflow_dispatch:\n")[1]?.split("\npermissions:")[0];
  assert.ok(dispatch);
  assert.match(dispatch, /confirm_production:/);
  assert.match(dispatch, /type: boolean/);
  assert.match(dispatch, /required: true/);
  assert.match(dispatch, /default: false/);
});
