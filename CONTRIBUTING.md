# Contributing to Knotworking

Follow the [quick start](README.md#quick-start) with a local demo database.
Describe the change and how you verified it in your pull request. Include
screenshots for visible UI changes and migrations for schema changes.

There is no hosted CI. Commit your work, then run `pnpm preflight` before opening a
pull request. It checks the lockfile, formatting of changed files, schema migrations,
typecheck, tests (for packages your branch affects), the dependency audit and a gitleaks
secret scan (via a local `gitleaks` or Docker). Use `pnpm preflight --full` when you
change shared config, `packages/core` or dependencies. Paste its summary into the pull
request's verification notes.

Report security issues through the private channel in [SECURITY.md](SECURITY.md).
Use synthetic records and redact credentials when sharing diagnostic output.
