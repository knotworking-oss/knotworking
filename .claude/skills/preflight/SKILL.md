---
name: preflight
description: Run Knotworking's local CI checks (lockfile, Prettier, migrations, typecheck, tests, dependency audit, secret scan) before opening or updating a pull request. Use before every `gh pr create` / PR push in this repo, or when asked to "run CI", "run checks" or "preflight". The project has no hosted CI, so this is the gate.
---

# Preflight

Knotworking has no GitHub Actions. These checks are the CI, and they run on the developer's machine
before a pull request is opened. Never open or update a PR without a passing run, and never add
`.github/workflows` as a substitute.

## Run it

1. Commit the work first. The secret scan reads the branch's commits, and a dirty tree is reported.
2. Use Node 22.12 or later (`.nvmrc`). If `node -v` is older, stop and say so. Don't work around
   the version check.
3. From the repository root, fetch the base and run the script:

   ```bash
   git fetch origin main
   pnpm preflight            # packages affected since origin/main (turbo --affected)
   ```

   Use `pnpm preflight --full` for changes to shared config, the root `package.json`,
   `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json` or `packages/core`
   (every package depends on core), and before merging a release or integration branch. Set
   `PREFLIGHT_BASE=<ref>` when the PR targets something other than `main`.

   A full run checks every package. Prettier checks changed files and expands to the whole
   repository when Prettier configuration, ignore files, a package manifest or the pnpm lockfile
   changes, or when the base is unavailable. Pass `--format-all` to check formatting across the
   repository on demand.

   Set `KNOTWORKING_TURBO_CACHE_DIR` to the same absolute directory in each worktree to reuse
   Turbo results. Cold runs can still take several minutes. The server tests reuse a migrated
   PGlite snapshot, while migration tests replay the migrations they exercise.

4. `--skip=<id,...>` is only for re-running after a fix when the skipped steps already passed on the
   same commit. Step ids: `node`, `lockfile`, `format`, `migrations`, `typecheck`, `test`, `audit`,
   `secrets`. Unknown ids are rejected, and a run that skips every step fails.
5. The script exits non-zero when a step fails **or could not run** (no usable gitleaks or docker).
   Pass `--allow-unavailable` only when the person accepts that, and say so in the PR.

## Reading failures

- **format**: run `pnpm exec prettier --write <files>` on the listed files only, then commit.
- **migrations**: a schema file under `packages/db/src/schema` changed without a generated migration.
  Run `pnpm db:generate` (stop `pnpm dev` first; PGlite allows one process) and commit the SQL and
  the `meta/` files. Migration tests must insert legacy rows with raw SQL, not through the current
  Drizzle schema, because the schema has columns that later migrations add.
- **typecheck / test**: fix the cause. Don't raise timeouts or skip tests to get a pass unless the
  failure is a timeout on a migration replay suite, and then say so in the PR.
  Type checks run TypeScript 7's native `tsc` with one checker (`--checkers 1` in each
  `typecheck` script, and `apps/web/tsconfig.build.json` for `next build`). Don't raise it: each checker re-infers the Hono route types and the
  server, api-client and mcp checks run out of memory.
- **audit**: bump or override the vulnerable package (`pnpm-workspace.yaml` overrides), and keep
  `scripts/dependency-security.test.mjs` covering any patched transitive dependency.
- **secrets**: remove the value from the branch history, not just the latest commit. Fake fixtures
  belong in `.gitleaks.toml` allowlists.
- **secrets unavailable**: there's no gitleaks 8.25 or later and no docker. Older gitleaks ignores
  `.gitleaks.toml`'s allowlists, so the script won't use it. The docker fallback mounts the checkout
  read-only and can't scan a linked `git worktree` (its `.git` points outside the mount), so run
  preflight from the main checkout or install gitleaks.

## Reporting

Paste the final summary block the script prints into the PR's **Verification** section, including
any step that was skipped or unavailable and why. If any step failed, don't open the PR. Report
the failure with its output instead.
