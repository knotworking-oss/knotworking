#!/usr/bin/env node
// Local pre-PR checks. Knotworking has no hosted CI: run this before opening a pull request
// and paste the summary into the PR's Verification section.
//
//   pnpm preflight            changed packages only (turbo --affected), changed files for Prettier
//   pnpm preflight --full     every package and every file
//   pnpm preflight --skip=test,audit
//
// Steps: node, lockfile, format, migrations, typecheck, test, audit, secrets.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const full = args.includes("--full");
const skip = new Set(
  args
    .filter((a) => a.startsWith("--skip="))
    .flatMap((a) => a.slice("--skip=".length).split(","))
    .filter(Boolean),
);
const base = process.env.PREFLIGHT_BASE ?? "origin/main";
const isWindows = process.platform === "win32";

// The server's Hono route types need more than Node's default heap to type-check, and the
// PGlite migration suites are memory hungry. Keep turbo serial and vitest to two workers.
const env = { ...process.env };
if (!/max-old-space-size/.test(env.NODE_OPTIONS ?? "")) {
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --max-old-space-size=6144`.trim();
}
if (!full) env.TURBO_SCM_BASE ??= base;

function run(cmd, cmdArgs, { capture = false } = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: root,
    env,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    shell: isWindows,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function git(...gitArgs) {
  const r = run("git", gitArgs, { capture: true });
  return r.ok ? r.stdout.trim() : "";
}

function has(cmd) {
  return run(isWindows ? "where" : "which", [cmd], { capture: true }).ok;
}

const mergeBase = git("merge-base", base, "HEAD");
if (!mergeBase && !full) {
  console.error(
    `preflight: cannot find a merge base with ${base}. Fetch it, set PREFLIGHT_BASE, or pass --full.`,
  );
  process.exit(2);
}
const changed = mergeBase
  ? [
      ...new Set(
        [
          ...git("diff", "--name-only", "--diff-filter=ACMR", mergeBase).split("\n"),
          ...git("ls-files", "--others", "--exclude-standard").split("\n"),
        ].filter(Boolean),
      ),
    ].filter((f) => existsSync(join(root, f)))
  : [];

const steps = [
  {
    id: "node",
    title: "Node version (.nvmrc / engines >=22.12)",
    run() {
      const [major, minor] = process.versions.node.split(".").map(Number);
      const ok = major > 22 || (major === 22 && minor >= 12);
      if (!ok) console.error(`Node ${process.versions.node} is too old; use Node 22.12 or later.`);
      return ok;
    },
  },
  {
    id: "lockfile",
    title: "Lockfile matches package.json",
    run: () => run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]).ok,
  },
  {
    id: "format",
    title: full ? "Prettier (all files)" : `Prettier (${changed.length} changed files)`,
    run() {
      if (full) return run("pnpm", ["exec", "prettier", "--check", "."]).ok;
      if (changed.length === 0) return "skipped";
      return run("pnpm", ["exec", "prettier", "--check", "--ignore-unknown", ...changed]).ok;
    },
  },
  {
    id: "migrations",
    title: "Schema edits come with a migration",
    run() {
      const schema = changed.filter((f) => /^packages\/db\/src\/schema(\/|\.ts$)/.test(f));
      if (schema.length === 0) return "skipped";
      const migrations = changed.filter((f) => /^packages\/db\/migrations\/\d+_.*\.sql$/.test(f));
      const journal = changed.includes("packages/db/migrations/meta/_journal.json");
      if (migrations.length > 0 && journal) return true;
      console.error(
        `Schema changed (${schema.join(", ")}) but no generated migration and journal entry. Run \`pnpm db:generate\`.`,
      );
      return false;
    },
  },
  {
    id: "typecheck",
    title: "Typecheck",
    run: () =>
      run("pnpm", ["turbo", "run", "typecheck", "--concurrency=1", ...(full ? [] : ["--affected"])]).ok,
  },
  {
    id: "test",
    title: "Tests (dependency security + vitest)",
    run() {
      if (!run("node", ["--test", "scripts/dependency-security.test.mjs"]).ok) return false;
      return run("pnpm", [
        "turbo",
        "run",
        "test",
        "--concurrency=1",
        ...(full ? [] : ["--affected"]),
        "--",
        "--maxWorkers=2",
      ]).ok;
    },
  },
  {
    id: "audit",
    title: "Dependency audit (pnpm audit)",
    run: () => run("pnpm", ["audit"]).ok,
  },
  {
    id: "secrets",
    title: "Secret scan (gitleaks over the branch's commits)",
    run() {
      const range = mergeBase ? `${mergeBase}..HEAD` : "HEAD";
      if (mergeBase && !git("rev-list", range)) return "skipped";
      const scan = ["git", "--no-banner", "--redact", "--config=.gitleaks.toml", `--log-opts=${range}`, "."];
      if (has("gitleaks")) return run("gitleaks", scan).ok;
      if (has("docker")) {
        const image = "ghcr.io/gitleaks/gitleaks:v8.21.2";
        return run("docker", ["run", "--rm", "-v", `${root}:/repo`, "-w", "/repo", image, ...scan]).ok;
      }
      console.error("Neither gitleaks nor docker is installed; secret scan not run.");
      return "unavailable";
    },
  },
];

const results = [];
for (const step of steps) {
  if (skip.has(step.id)) {
    results.push([step, "skipped (--skip)"]);
    continue;
  }
  console.log(`\n▶ ${step.title}`);
  const started = Date.now();
  const outcome = step.run();
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  const label = outcome === true ? "pass" : outcome === false ? "FAIL" : outcome;
  results.push([step, `${label} (${seconds}s)`]);
  if (outcome === false && step.id === "node") break;
}

const dirty = git("status", "--porcelain");
console.log(`\nPreflight against ${full ? "everything" : base} at ${git("rev-parse", "--short", "HEAD")}`);
if (dirty) console.log("Note: the working tree has uncommitted changes; results include them.");
for (const [step, label] of results) console.log(`  ${label.padEnd(22)} ${step.title}`);
const failed = results.some(([, label]) => label.startsWith("FAIL"));
console.log(failed ? "\nPreflight FAILED." : "\nPreflight passed.");
process.exit(failed ? 1 : 0);
