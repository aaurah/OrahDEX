# Incident: production database dump published in Git history

Status: **open** — a public archive tag still reaches the dump path; history cleanup is incomplete. The public incident documents say credential rotation is outstanding, but live rotation status has not been independently verified.
Finding: C1 on `/full-audit`.

`backups/orahdex_full_backup_20260701.sql.gz` (~10.5 MB) was committed and pushed. It is out of the
tree and `backups/` plus `*.sql.gz` are ignored since, but a blob that was pushed once stays reachable
in every earlier commit. Assume everyone who read it has:

- the admin rows: the bootstrap admin, its password hash, its TOTP secret and its wallet whitelist
- wallet rows: `wallets`, `internal_bsv_wallets` (encrypted payouts), `withdrawals`, `user_balances`
- order and trade rows, plus settings rows that hold webhook keys and API-key material
- whatever the dump captured of `platform_settings`, including hashed personal API keys

Treat all of it as compromised. This is not a report about a possible leak; the file is public.

## Current metadata-only recheck — 18 December 2026

The public GitHub `Main` path-history query returned no commits for the dump path, but the public tag `archive/pre-main-20261203-025453/local/replit-agent` still reaches commits containing it. GitHub also advertises pull-request refs; not all PR refs, forks, caches, or old clones have been checked. The incident therefore remains open.

This recheck used Git/GitHub ref and commit-path metadata only. No dump contents or secret values were read, extracted, or copied. No credentials were rotated, no funds moved, no history rewritten or pushed, and no users, providers, or support teams were contacted. See `docs/exposure-response-plan.md` for the approval-gated response checklist.

---

## 1. Contain the exposure

Do this first and do not wait for the rewrite — the dump has already been downloaded by anyone who
fetched it, and a rewrite cannot take it back.

Delete every copy that is still reachable:

```bash
git rm --cached backups/orahdex_full_backup_20260701.sql.gz   # only if still tracked
```

and destroy the file on every machine that has a checkout of the old history
(`git log --all --oneline -- backups/` shows how far back it goes).

If the repository was ever **public**, also check GitHub's network: forks and the GitHub cache keep the
blob until the repository is rewritten *and* support purges it. A request to GitHub Support to remove
the cached views is part of containing it.

## 2. Rewrite the history

A rewrite changes every commit SHA, so every branch, tag, pull request and clone is affected. It is a
manual step because it is visible to everyone and cannot be undone from the app.

**From a computer**

```bash
git clone --mirror https://github.com/aaurah/OrahDEX.git /tmp/orahdex.git
cd /tmp/orahdex.git
pip install git-filter-repo
node /path/to/repo/scripts/purge-dump-history.mjs --report   # what is in history
node /path/to/repo/scripts/purge-dump-history.mjs --yes      # rewrite it
git push --force --all origin
git push --force --tags origin
```

**From the phone** — the same thing through Actions, because there is no shell there:

Actions → **Purge exposed database dump** → *Run workflow*, with `PURGE-AND-FORCE-PUSH` typed in the
confirmation box. `.github/workflows/purge-history.yml` does exactly the steps above: it reports what
history holds, rewrites it with `git filter-repo`, force-pushes every branch and tag, scans again, and
fails if a dump path is still reachable.

Before either route:

- branch protection on `Main` must allow a force-push for the few minutes it takes, then be restored
- tell every collaborator to **re-clone**, not pull: a pull on an old clone brings the rewritten
  commits back complete with the dump in its object store
- open pull requests based on old commits become merge conflicts and should be re-opened from the
  rewritten branch

After: `git log --all --oneline -- backups/` is empty and
`git rev-list --objects --all | grep -Ei '\.(sql\.gz|dump|bak)$'` prints nothing.

## 3. Rotate every credential the dump contained

A rewrite stops the exposure; it does not un-publish it. Rotate in this order, from the admin console
or the database, and record each step in `SECURITY_AUDIT_REVIEW.md`.

**Before you start:** create the new secrets somewhere safe, and note that rotating the key that
encrypts `internal_bsv_wallets` means re-encrypting those rows — read them first, or the payouts stop
working when the old key is gone.

1. **Bootstrap admin** — change the password and enrol a **new TOTP secret** (storage: the admin row
   in `platform_settings`, hashed password plus its TOTP secret). Invalidate every admin session:
   `DELETE FROM admin_sessions;` — a stolen session is as good as the password.
2. **`admin_wallet_whitelist`** — review it row by row and re-approve each entry; drop anything you
   cannot explain. Whitelist edits already require password/TOTP re-authentication.
3. **Hot-wallet keys** — rotate `EVM_WALLET_SECRET` (the escrow relayer and settlement wallet), and
   move the remaining balance to a freshly generated wallet before retiring the old key. Regenerate the
   BSV settlement wallet only after its funds have been migrated —
   `POST /api/admin/.../regenerate-bsv` refuses while it holds funds.
4. **`internal_bsv_wallets`** — rotate the encryption key, read every row with the old key, re-encrypt
   and write it back (see `lib/internalBsvWallet.ts`). A dump of the ciphertext plus a leaked key is a
   payout key.
5. **Personal API keys** — `DELETE` every row from `user_api_keys` (or revoke through
   `POST /api/user/api-keys/:id/revoke`), and rotate `API_KEY_HMAC_SECRET`. Rotating the pepper alone
   already invalidates every stored `key_hash`: old keys stop matching and fail closed.
6. **Stripe** — roll the endpoint signing secret `STRIPE_WEBHOOK_SECRET` in the Stripe dashboard and
   redeploy; an unsigned or stale-signed event is refused, but the old secret must not stay valid.
7. **Database** — change the `DATABASE_URL` password, and confirm `pg_stat_activity` shows no session
   you cannot account for.
8. **Everything else the environment held** — `INTERNAL_API_TOKEN`, `ALCHEMY_API_KEY`,
   `OPENAI_API_KEY`, `STRIPE_SECRET_KEY`, `API_KEY_HMAC_SECRET`, any exchange venue key, and the
   API keys stored in the integrations tables.

Existing user balances were in the dump; the ledger itself needs no rebuild, but any balances that
appear in it should be reconciled against the on-chain deposits before trading resumes.

## 4. After the rotation

- Re-run `pnpm --filter @workspace/api-server test` and the Hardhat suite: the rotation touches the
  admin, withdrawal, escrow and API-key paths.
- Check `/api/health` and the admin console after the deploy: a rotated key that was not redeployed shows
  up as a failing service, not as a silent failure.
- Close C1 in `/full-audit` only when the rewrite is pushed **and** every item in step 3 is done. Until
  then, keep it open — the dump was public.

## What is already in place

- `backups/`, `*.sql.gz`, `*.dump` and `*.bak` are ignored (`.gitignore`), so a dump cannot be added
  again by accident.
- `scripts/purge-dump-history.mjs` reports what history holds and rewrites it, refusing a shallow
  clone and a dirty tree, and printing the two manual steps.
- `.github/workflows/purge-history.yml` runs that rewrite from the phone, gated on a typed confirmation.
