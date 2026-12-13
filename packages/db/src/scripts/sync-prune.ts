/**
 * Prunes sync history older than the retention period and advances each workspace's floor
 * (docs/plans/sync-retention.md, H2c). The API does this on its own when `SYNC_RETENTION_DAYS` is
 * set; this runs it by hand, e.g. to see what a period would remove before setting it.
 *
 *   pnpm db:sync-prune --days=90                 # dry run: counts only
 *   SYNC_RETENTION_DAYS=90 pnpm db:sync-prune    # dry run with the configured period
 *   pnpm db:sync-prune --days=90 --apply
 *
 * Options: --days=N (default SYNC_RETENTION_DAYS) --batch-size=1000 --max-batches=N
 * --workspace=<id> --resume=<workspaceId>. Prints a JSON report (row counts and new floors, never
 * content) with `next`, the workspace to pass as --resume when --max-batches stopped the run early.
 * Resume is meant for --apply runs: applied progress is kept in each workspace's floor, so a resumed
 * dry run re-counts the interrupted workspace from its floor.
 */
import { createMigrationDb } from "../migrate";
import {
  MAX_SYNC_RETENTION_DAYS,
  pruneSyncHistory,
  syncRetentionCutoff,
  syncRetentionDays,
  type SyncPruneOptions,
} from "../sync-retention";

function parseArgs(argv: string[]) {
  const options: Omit<SyncPruneOptions, "olderThan"> = {};
  let days = syncRetentionDays();
  const positive = (flag: string, value: string) => {
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error(`${flag} needs a positive integer`);
    return Number(value);
  };
  for (const arg of argv) {
    // Only the bare flag applies: `--apply=false` must not delete anything.
    if (arg === "--apply") {
      options.apply = true;
      continue;
    }
    const [flag, value = ""] = arg.split(/=(.*)/s, 2) as [string, string | undefined];
    if (flag === "--days") {
      days = positive(flag, value);
      if (days > MAX_SYNC_RETENTION_DAYS) throw new Error(`--days can be at most ${MAX_SYNC_RETENTION_DAYS}`);
    } else if (flag === "--batch-size") options.batchSize = positive(flag, value);
    else if (flag === "--max-batches") options.maxBatches = positive(flag, value);
    else if (flag === "--workspace") {
      if (!value) throw new Error("--workspace=<id>");
      options.workspaceId = value;
    } else if (flag === "--resume") {
      if (!value) throw new Error("--resume=<workspaceId>");
      options.resume = value;
    } else throw new Error(`Unknown option ${arg}`);
  }
  if (days < 1) throw new Error("Retention is off: pass --days=N or set SYNC_RETENTION_DAYS");
  return { ...options, olderThan: syncRetentionCutoff(days) };
}

// Validate before connecting, so a bad flag never opens (or creates) a database.
let options: ReturnType<typeof parseArgs>;
try {
  options = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const handle = createMigrationDb();
try {
  console.log(
    `→ sync prune before ${options.olderThan.toISOString()} (${options.apply ? "apply" : "dry run"}, ${handle.driver})…`,
  );
  const report = await pruneSyncHistory(handle.db, options);
  console.log(JSON.stringify(report, null, 2));
  if (report.next) console.log(`… stopped early: rerun with --resume=${report.next}`);
  else console.log(options.apply ? "✓ sync history pruned" : "✓ dry run complete; nothing changed");
} catch (err) {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await handle.close();
}
