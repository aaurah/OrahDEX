import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
const read = name => readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");

test("non-mutating security checks follow Main rather than a retired development branch", async () => {
  for (const name of ["codeql", "codacy"]) {
    const source = await read(name);
    assert.match(source, /push:\s+branches: \[ "Main" \]/);
    assert.match(source, /pull_request:[\s\S]*?branches: \[ "Main" \]/);
    assert.doesNotMatch(source, /replit-agent/);
  }
});

test("Codacy excludes generated contract artifacts and binary images", async () => {
  const config = await readFile(new URL("../.codacy.yml", import.meta.url), "utf8");
  for (const path of [
    "artifacts/orahdex-contracts/artifacts-hardhat/**",
    "screenshots/**",
    "**/*.png",
    "**/*.jpg",
    "**/*.jpeg",
  ]) {
    assert.ok(config.includes(path), `missing Codacy exclusion: ${path}`);
  }
});

test("Frogbot cannot automatically create repair branches", async () => {
  const source = await read("frogbot-scan-and-fix");
  assert.match(source, /workflow_dispatch:/);
  assert.doesNotMatch(source, /^\s{2}(push|pull_request|schedule):/m);
  assert.match(source, /confirm_fix_branches:[\s\S]*?default: false/);
  assert.match(source, /github\.ref == 'refs\/heads\/Main' && inputs\.confirm_fix_branches == true/);
  assert.match(source, /JF_GIT_BASE_BRANCH: Main/);
  assert.match(source, /JF_URL: \$\{\{ secrets\.JF_URL \|\| vars\.JF_URL \}\}/);
  assert.match(source, /JF_ACCESS_TOKEN: \$\{\{ secrets\.JF_ACCESS_TOKEN \|\| secrets\.JFROG_ACCESS_TOKEN \}\}/);
});

test("optional database previews require both credentials before any creation or deletion", async () => {
  const source = await read("neon-preview-branch");
  const expression = source.match(/NEON_PREVIEW_CONFIGURED: \$\{\{ (.+) \}\}/)?.[1];
  assert.ok(expression);
  for (const key of ["", "MOCK_KEY"]) for (const project of ["", "MOCK_PROJECT"]) {
    const configured = vm.runInNewContext(expression, {
      secrets: { NEON_API_KEY: key }, vars: { NEON_PROJECT_ID: project },
    });
    assert.equal(configured, Boolean(key && project));
  }
  const create = source.split("\n  create_neon_branch:")[1].split("\n  delete_neon_branch:")[0];
  const remove = source.split("\n  delete_neon_branch:")[1];
  assert.match(create, /needs\.setup\.outputs\.neon_configured == 'true'/);
  assert.match(remove, /needs\.setup\.outputs\.neon_configured == 'true'/);
  assert.match(source, /No database preview, migration or cleanup will run/);
});

test("manual preview workflows use Main source but never target the production deployment branch", async () => {
  for (const name of ["orahdex-staging-validate", "orahdex-pages-preview"]) {
    const source = await read(name);
    assert.doesNotMatch(source, /^\s{2}push:/m);
    assert.match(source, /refs\/heads\/Main/);
    assert.doesNotMatch(source, /refs\/heads\/feature\//);
    assert.match(source, /--branch=staging-catalog/);
    assert.doesNotMatch(source, /--branch[= ]Main/);
  }
});
