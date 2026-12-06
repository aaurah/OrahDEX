#!/usr/bin/env node
/**
 * purge-dump-history.mjs — remove the exposed database dump from every ref.
 *
 * `backups/orahdex_full_backup_20260701.sql.gz` is out of the tree and dumps are
 * ignored, but a blob that was committed once stays reachable in every earlier
 * commit. This script finds it in the local object store, and — only with
 * `--yes` — rewrites every branch and tag so the blob is gone.
 *
 *   node scripts/purge-dump-history.mjs            report only, changes nothing
 *   node scripts/purge-dump-history.mjs --report   same as above
 *   node scripts/purge-dump-history.mjs --yes      rewrite local history
 *
 * It never pushes and never rotates a credential: the force-push and the
 * rotation are the two manual steps it prints at the end, because they are
 * visible to everyone and cannot be undone from here.
 *
 * A rewrite changes every commit SHA. Open pull requests, forks and clones keep
 * the old objects, so the exposed credentials must be rotated whether or not the
 * rewrite has run — the dump is already public.
 */

import { execFileSync } from "node:child_process";
import process from "node:process";
import { existsSync } from "node:fs";

/** Directories and files that must never be in history. */
const PATHS = ["backups", "backups/orahdex_full_backup_20260701.sql.gz", "secure-recovery"];
/** Globs swept in a second pass (a dump committed anywhere else). */
const GLOBS = ["*.sql.gz", "*.dump", "*.bak"];

const args = process.argv.slice(2);
const rewrite = args.includes("--yes");
const reportOnly = !rewrite;

function git(argv, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", argv, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 512 * 1024 * 1024,
    }).trim();
  } catch (err) {
    if (allowFailure) return null;
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    throw new Error(`git ${argv.join(" ")} failed: ${stderr}`);
  }
}

function fail(message) {
  process.stderr.write(`\n✗ ${message}\n`);
  process.exit(1);
}

function step(message) {
  process.stdout.write(`\n${message}\n`);
}

// ── Preconditions ────────────────────────────────────────────────────────────

if (!existsSync(".git")) fail("run this from the repository root (no .git here)");

const shallow = git(["rev-parse", "--is-shallow-repository"], { allowFailure: true });
if (shallow === "true") {
  fail(
    "this clone is shallow, so its history is not the whole history.\n" +
    "  run: git fetch --unshallow --tags   (then run this script again)",
  );
}

// ── What is in history ──────────────────────────────────────────────────────

step("Scanning every ref for the exposed dump…");

const objects = git(["rev-list", "--objects", "--all"], { allowFailure: true }) ?? "";
const dumpPattern = /(^|\/)(backups|secure-recovery)\/|\.(sql|sql\.gz|dump|bak)$/i;
const found = objects
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => {
    const space = line.indexOf(" ");
    return space === -1
      ? { sha: line, path: "(tree)" }
      : { sha: line.slice(0, space), path: line.slice(space + 1) };
  })
  .filter((entry) => dumpPattern.test(entry.path));

const refs = (git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"], {
  allowFailure: true,
}) ?? "")
  .split("\n")
  .filter(Boolean);

process.stdout.write(`  refs scanned:   ${refs.length}\n`);
process.stdout.write(`  objects:        ${objects.split("\n").filter(Boolean).length}\n`);

if (found.length === 0) {
  process.stdout.write("\n✓ no dump path is reachable from any local ref.\n");
  process.stdout.write(
    "  A pristine remote can still hold it if this clone is not a full copy of\n" +
    "  the remote, so check the remote before closing the finding:\n\n" +
    "    git clone --mirror https://github.com/aaurah/OrahDEX.git /tmp/orahdex.git\n" +
    "    git -C /tmp/orahdex.git rev-list --objects --all | grep -Ei '\\.(sql\\.gz|dump|bak)$'\n",
  );
} else {
  const byPath = new Map();
  for (const entry of found) {
    const sizes = byPath.get(entry.path) ?? [];
    sizes.push(entry.sha);
    byPath.set(entry.path, sizes);
  }
  process.stdout.write(`  dump paths:     ${byPath.size}\n\n`);
  for (const [path, shas] of byPath) {
    const size = git(["cat-file", "-s", shas[0]], { allowFailure: true });
    const mb = size ? `${(Number(size) / 1024 / 1024).toFixed(1)} MB` : "unknown size";
    process.stdout.write(`  ${path}\n`);
    process.stdout.write(`    ${mb}, ${shas.length} blob${shas.length === 1 ? "" : "s"}\n`);
    for (const sha of shas.slice(0, 3)) process.stdout.write(`    ${sha}\n`);
    if (shas.length > 3) process.stdout.write(`    … and ${shas.length - 3} more\n`);
  }
}

// ── Rewrite ────────────────────────────────────────────────────────────────

if (reportOnly) {
  step("Report only — nothing was changed.");
  process.stdout.write(
    "  Re-run with --yes to rewrite the local history, or run the\n" +
    "  «Purge exposed database dump» workflow in Actions (manual, gated).\n" +
    "  Rotate the exposed credentials first: docs/incident-dump-exposure.md.\n",
  );
  process.exit(0);
}

step("Checking the working tree…");
const dirty = git(["status", "--porcelain"], { allowFailure: true }) ?? "";
if (dirty !== "") {
  fail("the working tree has uncommitted changes; commit or stash them before a rewrite");
}

step("Checking git-filter-repo…");
const hasFilterRepo = git(["filter-repo", "--version"], { allowFailure: true }) !== null;
if (!hasFilterRepo) {
  fail(
    "git-filter-repo is not installed.\n" +
    "  pip install git-filter-repo    (or: brew install git-filter-repo)\n" +
    "  then run this script again with --yes",
  );
}

// filter-repo refuses to run twice in the same clone unless forced, and it
// removes the origin remote afterwards to stop an accidental push.
const filterArgs = ["filter-repo", "--force", "--invert-paths"];
for (const path of PATHS) filterArgs.push("--path", path);

step("Rewriting history — removing the dump paths from every ref…");
try {
  process.stdout.write(
    execFileSync("git", filterArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  );
} catch (err) {
  const stderr = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
  fail(`git filter-repo failed: ${stderr}`);
}

step("Second pass — sweeping dump globs anywhere in history…");
for (const glob of GLOBS) {
  try {
    process.stdout.write(
      execFileSync(
        "git",
        ["filter-repo", "--force", "--invert-paths", "--path-glob", glob],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    // A glob that matches nothing is not a failure of the rewrite.
    if (!/no .*match|does not match/i.test(stderr)) {
      process.stderr.write(`  ${glob}: ${stderr}\n`);
    }
  }
}

step("Expiring the old objects locally…");
git(["reflog", "expire", "--expire=now", "--all"], { allowFailure: true });
git(["gc", "--prune=now", "--aggressive"], { allowFailure: true });

step("Verified — re-scanning the rewritten history…");
const after = git(["rev-list", "--objects", "--all"], { allowFailure: true }) ?? "";
const remaining = after
  .split("\n")
  .filter((line) => dumpPattern.test(line))
  .length;
process.stdout.write(
  remaining === 0
    ? "  ✓ no dump path remains in the rewritten history\n"
    : `  ✗ ${remaining} dump path(s) still reachable — do not push, inspect first\n`,
);

// ── What only a human can do next ─────────────────────────────────────────

process.stdout.write(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Two steps are left, and only you can take them.

1. Force-push the rewritten history — it changes every commit SHA, so open pull
   requests, forks and every clone keep the old objects. Make sure branch
   protection on Main allows a force-push for the moment it takes, then:

     git push --force --all origin
     git push --force --tags origin

   Tell every collaborator to re-clone: a pull on an old clone brings the
   rewritten commits back with the dump still in its object store.

2. Rotate every credential the dump contained. This is not optional and does not
   depend on the rewrite — the dump has been public since it was pushed. The
   checklist is in docs/incident-dump-exposure.md:

     - the bootstrap admin password and its TOTP secret, plus every admin session
     - admin_wallet_whitelist
     - the hot-wallet keys (EVM_WALLET_SECRET) and the BSV settlement wallet
     - the key that encrypts internal_bsv_wallets — re-encrypt after rotating it
     - personal API keys and anything stored under API_KEY_HMAC_SECRET
     - the Stripe webhook secret (STRIPE_WEBHOOK_SECRET)
     - the database password in DATABASE_URL

Then close the finding on /full-audit: rewriting history stops the exposure, but
it does not un-publish what has already been downloaded.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`);
