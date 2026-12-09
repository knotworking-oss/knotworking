#!/usr/bin/env node
// Local pre-PR checks. Knotworking has no hosted CI: run this before opening a pull request
// and paste the summary into the PR's Verification section.
//
//   pnpm preflight            changed packages only (turbo --affected), changed files for Prettier
//   pnpm preflight --full     every package, changed files for Prettier
// In --full mode Prettier checks the whole repo if its config, ignore files, a package manifest
// or the pnpm lockfile changed, or if no merge base is available.
//   pnpm preflight --format-all         check formatting across the whole repo
//   pnpm preflight --skip=test,audit
//   pnpm preflight --allow-unavailable   pass even when a tool (gitleaks or docker) is missing
//
// Steps: node, lockfile, format, migrations, typecheck, test, audit, secrets.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const stepIds = ["node", "lockfile", "format", "migrations", "typecheck", "test", "audit", "secrets"];
const flags = new Set(["--full", "--format-all", "--allow-unavailable"]);
const unknown = args.filter((a) => !flags.has(a) && !a.startsWith("--skip="));
const full = args.includes("--full");
const allowUnavailable = args.includes("--allow-unavailable");
const skip = new Set(
  args
    .filter((a) => a.startsWith("--skip="))
    .flatMap((a) => a.slice("--skip=".length).split(","))
    .filter(Boolean),
);
const badSkips = [...skip].filter((id) => !stepIds.includes(id));
if (unknown.length > 0 || badSkips.length > 0) {
  console.error(
    `preflight: unknown ${unknown.length > 0 ? `argument(s) ${unknown.join(" ")}` : `step id(s) ${badSkips.join(",")}`}.` +
      ` Use --full, --format-all, --allow-unavailable and --skip=<${stepIds.join("|")}>[,...].`,
  );
  process.exit(2);
}
const base = process.env.PREFLIGHT_BASE ?? "origin/main";
const isWindows = process.platform === "win32";
// gitleaks before 8.25 ignores the top-level [[allowlists]] tables in .gitleaks.toml.
const gitleaksImage = "ghcr.io/gitleaks/gitleaks:v8.30.1";
const gitleaksMinimum = [8, 25];

// Size Vitest workers and Node heap for the host's RAM so constrained servers stay out of swap.
// TypeScript 7's tsc is a native binary and ignores NODE_OPTIONS; each package's typecheck script
// passes --checkers 1. Keep turbo serial so heavy packages never contend on RAM.
const totalMemMiB = Math.floor(totalmem() / 1024 ** 2);
const totalMemGiB = totalMemMiB / 1024;
const defaultWorkers = Math.max(1, Math.min(4, Math.floor(totalMemGiB / 3), Math.max(1, cpus().length - 1)));
const maxWorkers = Math.max(
  1,
  Number.parseInt(process.env.PREFLIGHT_MAX_WORKERS ?? "", 10) || defaultWorkers,
);
const defaultHeapMiB = Math.min(4096, Math.max(1536, Math.floor(totalMemMiB * 0.3)));
const env = { ...process.env };
if (!/max-old-space-size/.test(env.NODE_OPTIONS ?? "")) {
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --max-old-space-size=${defaultHeapMiB}`.trim();
}
const prettierCacheArgs = ["--cache", "--cache-location", join(root, "node_modules/.cache/prettier")];

// With shell: true (needed to run pnpm.cmd on Windows) Node joins arguments unquoted.
const quote = (arg) => (isWindows && /[\s&|<>^%"()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg);

function run(cmd, cmdArgs, { capture = false } = {}) {
  const result = spawnSync(cmd, isWindows ? cmdArgs.map(quote) : cmdArgs, {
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

// NUL-separated so unusual file names are never C-quoted and dropped.
function gitPaths(...gitArgs) {
  const r = run("git", [...gitArgs, "-z"], { capture: true });
  return r.ok ? r.stdout.split("\0").filter(Boolean) : [];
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
// Turbo's --affected compares against the same merge base as every other step.
if (!full) env.TURBO_SCM_BASE = mergeBase;
const turboCache = env.KNOTWORKING_TURBO_CACHE_DIR;
const turboArgs = [
  "--concurrency=1",
  ...(full ? [] : ["--affected"]),
  ...(turboCache ? ["--cache-dir", resolve(root, turboCache)] : []),
];

const untracked = gitPaths("ls-files", "--others", "--exclude-standard");
// Every path the branch touches, deletions included (for the migration check).
const touched = mergeBase
  ? [...new Set([...gitPaths("diff", "--name-only", "--no-renames", mergeBase), ...untracked])]
  : [];
// Files that still exist, for Prettier.
const changed = touched.filter((f) => existsSync(join(root, f)));
const changesPrettier = touched.some((file) =>
  /(^|\/)(\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+|\.prettierignore|\.gitignore|\.editorconfig|package\.json|pnpm-lock\.yaml)$/.test(
    file,
  ),
);
const formatAll = args.includes("--format-all") || (full && (!mergeBase || changesPrettier));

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
    title: formatAll ? "Prettier (all files)" : `Prettier (${changed.length} changed files)`,
    run() {
      if (formatAll) return run("pnpm", ["exec", "prettier", "--check", ...prettierCacheArgs, "."]).ok;
      if (changed.length === 0) return "skipped";
      return run("pnpm", [
        "exec",
        "prettier",
        "--check",
        ...prettierCacheArgs,
        "--ignore-unknown",
        "--",
        ...changed,
      ]).ok;
    },
  },
  {
    id: "migrations",
    title: "Schema edits come with a migration",
    run() {
      const schema = touched.filter((f) => /^packages\/db\/src\/schema(\/|\.ts$)/.test(f));
      if (schema.length === 0) return "skipped";
      const migrations = changed.filter((f) => /^packages\/db\/migrations\/\d+_.*\.sql$/.test(f));
      const snapshots = changed.filter((f) => /^packages\/db\/migrations\/meta\/\d+_snapshot\.json$/.test(f));
      const journal = changed.includes("packages/db/migrations/meta/_journal.json");
      if (migrations.length > 0 && snapshots.length > 0 && journal) return true;
      console.error(
        `Schema changed (${schema.join(", ")}) without a generated migration, snapshot and journal entry.` +
          " Run `pnpm db:generate`. If the edit cannot change the database (comments, helpers), re-run with --skip=migrations and say so in the PR.",
      );
      return false;
    },
  },
  {
    id: "typecheck",
    title: "Typecheck",
    run: () => run("pnpm", ["turbo", "run", "typecheck", ...turboArgs]).ok,
  },
  {
    id: "test",
    title: "Tests (dependency security + vitest)",
    run() {
      if (!run("node", ["--test", "scripts/dependency-security.test.mjs"]).ok) return false;
      return run("pnpm", ["turbo", "run", "test", ...turboArgs, "--", `--maxWorkers=${maxWorkers}`]).ok;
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
      if (has("gitleaks")) {
        const version = run("gitleaks", ["version"], { capture: true }).stdout.match(/(\d+)\.(\d+)/);
        const [major, minor] = version ? [Number(version[1]), Number(version[2])] : [0, 0];
        const [needMajor, needMinor] = gitleaksMinimum;
        if (major > needMajor || (major === needMajor && minor >= needMinor)) return run("gitleaks", scan).ok;
        console.error(
          `Local gitleaks ${version?.[0] ?? "(unknown version)"} is older than ${gitleaksMinimum.join(".")} and ignores the repo's allowlists.` +
            (has("docker") ? " Using the docker image instead." : " Upgrade it or install docker."),
        );
      }
      if (has("docker")) {
        // A linked git worktree keeps its .git directory outside the mount; scan from the main checkout.
        const mount = ["run", "--rm", "-v", `${root}:/repo:ro`, "-w", "/repo", gitleaksImage];
        return run("docker", [...mount, ...scan]).ok;
      }
      console.error("No usable gitleaks or docker is installed; secret scan not run.");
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
const unavailable = results.some(([, label]) => label.startsWith("unavailable"));
const ranSomething = results.some(([, label]) => /^(pass|FAIL)/.test(label));
if (failed) {
  console.log("\nPreflight FAILED.");
  process.exit(1);
}
if (unavailable && !allowUnavailable) {
  console.log(
    "\nPreflight INCOMPLETE: a step could not run. Install the tool, or pass --allow-unavailable and say so in the PR.",
  );
  process.exit(1);
}
if (!ranSomething) {
  console.log("\nPreflight checked nothing (every step was skipped).");
  process.exit(1);
}
console.log(
  unavailable ? "\nPreflight passed, with unavailable steps (--allow-unavailable)." : "\nPreflight passed.",
);
process.exit(0);
