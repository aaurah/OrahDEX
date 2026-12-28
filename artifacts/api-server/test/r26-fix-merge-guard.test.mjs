import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const scriptPath = new URL("../../../fix-merge.sh", import.meta.url).pathname;

function makeRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orahdex-merge-guard-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  writeFileSync(path.join(dir, "tracked.txt"), "test\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "test"], { cwd: dir });
  return dir;
}

function runGuard(cwd) {
  return spawnSync("bash", [scriptPath], { cwd, encoding: "utf8" });
}

test("fix-merge guard reports status and never performs cleanup", () => {
  const dir = makeRepo();
  try {
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: dir, encoding: "utf8" }).trim();
    const result = runGuard(dir);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /No cleanup was performed/);
    assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: dir, encoding: "utf8" }).trim(), branch);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix-merge guard refuses dirty trees and leaves files untouched", () => {
  const dir = makeRepo();
  const dirtyFile = path.join(dir, "untracked.txt");
  try {
    writeFileSync(dirtyFile, "keep\n");
    const result = runGuard(dir);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /working tree has changes/);
    assert.equal(readFileSync(dirtyFile, "utf8"), "keep\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix-merge guard refuses Git locks without deleting them", () => {
  const dir = makeRepo();
  const lock = path.join(dir, ".git", "index.lock");
  try {
    writeFileSync(lock, "preserve\n");
    const result = runGuard(dir);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /lock file exists/);
    assert.equal(readFileSync(lock, "utf8"), "preserve\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
