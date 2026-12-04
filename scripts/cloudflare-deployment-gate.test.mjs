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


test("CI workflows pin pnpm and require the committed lockfile", async () => {
  for (const path of [
    "../.github/workflows/cloudflare-pages.yml",
    "../.github/workflows/orahdex-staging-validate.yml",
    "../.github/workflows/orahdex-cloud-api.yml",
  ]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.ok(source.includes("version: 10.26.1"), path + " must pin pnpm");
    assert.ok(source.includes("pnpm install --frozen-lockfile"), path + " must use frozen lockfile");
    assert.ok(!source.includes("--no-frozen-lockfile"), path + " must not bypass lockfile");
    assert.ok(!source.includes("\n        run: npm install"), path + " must not mix package managers");
  }
});

test("staging frontend typecheck is blocking", async () => {
  const source = await readFile(new URL("../.github/workflows/orahdex-staging-validate.yml", import.meta.url), "utf8");
  const begin = source.indexOf("- name: Audit frontend TypeScript");
  const end = source.indexOf("- name: Build read-only staging frontend", begin);
  assert.ok(begin >= 0 && end > begin);
  const section = source.slice(begin, end);
  assert.ok(!section.includes("continue-on-error: true"));
  assert.ok(section.includes("pnpm --filter @workspace/bsv-dex typecheck"));
});

test("Cloud API deployment requires manual Main-branch staging confirmation", async () => {
  const source = await readFile(new URL("../.github/workflows/orahdex-cloud-api.yml", import.meta.url), "utf8");
  const begin = source.indexOf("- name: Deploy staging Worker");
  assert.ok(begin >= 0);
  const section = source.slice(begin);
  assert.ok(section.includes("github.event_name == 'workflow_dispatch'"));
  assert.ok(section.includes("github.ref == 'refs/heads/Main'"));
  assert.ok(section.includes("inputs.confirm_staging_deploy == true"));
  assert.ok(source.includes("default: false"));
});
