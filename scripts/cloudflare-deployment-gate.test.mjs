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


test("CI workflows use the pinned pnpm version and frozen lockfile", async () => {
  for (const path of [
    "../.github/workflows/cloudflare-pages.yml",
    "../.github/workflows/orahdex-staging-validate.yml",
    "../.github/workflows/orahdex-cloud-api.yml",
  ]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(source, /version: 10\\.26\\.1/);
    assert.match(source, /pnpm install --frozen-lockfile/);
    assert.doesNotMatch(source, /pnpm install --no-frozen-lockfile|npm install/);
  }
});

test("staging frontend typecheck is a blocking validation step", async () => {
  const source = await readFile(new URL("../.github/workflows/orahdex-staging-validate.yml", import.meta.url), "utf8");
  const section = source.split("      - name: Audit frontend TypeScript\\n")[1]?.split("\\n      - name:")[0];
  assert.ok(section);
  assert.doesNotMatch(section, /continue-on-error:\\s*true/);
  assert.match(section, /pnpm --filter @workspace\\/bsv-dex typecheck/);
});

test("Cloud API deployment is staging-only and requires explicit manual confirmation", async () => {
  const source = await readFile(new URL("../.github/workflows/orahdex-cloud-api.yml", import.meta.url), "utf8");
  const section = source.split("      - name: Deploy staging Worker\\n")[1];
  assert.ok(section);
  const condition = section.match(/^        if: \\$\\{\\{ (.+) \\}\\}$/m)?.[1];
  assert.ok(condition);
  assert.match(condition, /workflow_dispatch/);
  assert.match(condition, /refs\\/heads\\/Main/);
  assert.match(condition, /confirm_staging_deploy == true/);
  assert.match(source, /default: false/);
});
