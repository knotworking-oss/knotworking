# Contributing to Knotworking

Follow the [quick start](README.md#quick-start) with a local demo database.
Describe the change and how you verified it in your pull request. Include
screenshots for visible UI changes and migrations for schema changes.

There is no hosted CI. Commit your work, then run `pnpm preflight` before opening a
pull request. It checks the lockfile, formatting of changed files, schema migrations,
typecheck, tests (for packages your branch affects), the dependency audit and a gitleaks
secret scan (via a local `gitleaks` or Docker). Use `pnpm preflight --full` when you
change shared config, `packages/core` or dependencies. This runs type checks and tests
for every package. Formatting covers changed files and expands to the whole repository
when Prettier configuration, ignore files, a package manifest or the pnpm lockfile
changes, or when the base is unavailable. Use `--format-all` to explicitly check
formatting across the repository. Paste the summary into the pull request's verification
notes.

Set `KNOTWORKING_TURBO_CACHE_DIR` to an absolute directory outside the checkout to share
Turbo task results between Git worktrees, for example
`export KNOTWORKING_TURBO_CACHE_DIR="$HOME/.cache/knotworking/turbo"`.
Without it, preflight uses Turbo's normal cache location. TypeScript's incremental
state stays in each package's `node_modules/.cache/tsbuildinfo`.

Type checks use TypeScript 7, the native `tsc`, so `NODE_OPTIONS` heap settings don't
apply to them. Each package's `typecheck` script passes `--checkers 1`: TypeScript 7 runs
four checkers by default, and each extra one re-infers the server's Hono route types and
costs about 1.5 GB for little gain. `next build` reads the same setting from
`apps/web/tsconfig.build.json`. It stays out of the `tsconfig.json` files because editors on
an older TypeScript language server reject it. TypeScript 7 doesn't load language service
plugins, so the Next.js editor plugin only works in editors still on TypeScript 6. TypeScript 7 has
no JavaScript compiler API yet; `next build` type-checks through the `tsc` command.

Report security issues through the private channel in [SECURITY.md](SECURITY.md).
Use synthetic records and redact credentials when sharing diagnostic output.
