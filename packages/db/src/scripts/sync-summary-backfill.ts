/**
 * Strips document, task, comment and attachment bodies from rows already in the sync log
 * (docs/plans/sync-retention.md, "Cutover"). Never run automatically.
 *
 *   pnpm --filter @knotworking/db sync:summary-backfill                  # dry run: counts only
 *   KNOTWORKING_SYNC_SUMMARY_CUTOVER=1 pnpm --filter @knotworking/db sync:summary-backfill --apply
 *
 * Options: --batch-size=500 --max-batches=N --workspace=<id> --resume=<workspaceId>:<after>
 * Prints a JSON report (row counts and byte totals per field, never content) with `next`, the
 * position to pass as --resume when --max-batches stopped the run early.
 */
import { createMigrationDb } from "../migrate";
import { backfillSyncSummaries, type SyncSummaryBackfillOptions } from "../sync-summary-backfill";

function parseArgs(argv: string[]): SyncSummaryBackfillOptions {
  const options: SyncSummaryBackfillOptions = {};
  const positive = (flag: string, value: string) => {
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error(`${flag} needs a positive integer`);
    return Number(value);
  };
  for (const arg of argv) {
    // Only the bare flag applies: `--apply=false` must not rewrite anything.
    if (arg === "--apply") {
      options.apply = true;
      continue;
    }
    const [flag, value = ""] = arg.split(/=(.*)/s, 2) as [string, string | undefined];
    if (flag === "--batch-size") options.batchSize = positive(flag, value);
    else if (flag === "--max-batches") options.maxBatches = positive(flag, value);
    else if (flag === "--workspace") {
      if (!value) throw new Error("--workspace=<id>");
      options.workspaceId = value;
    } else if (flag === "--resume") {
      const [workspaceId, after] = value.split(":");
      if (!workspaceId || !after || !/^\d+$/.test(after)) throw new Error("--resume=<workspaceId>:<after>");
      options.resume = { workspaceId, after };
    } else throw new Error(`Unknown option ${arg}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const handle = createMigrationDb();
try {
  console.log(`→ sync summary backfill (${options.apply ? "apply" : "dry run"}, ${handle.driver})…`);
  const report = await backfillSyncSummaries(handle.db, options);
  console.log(JSON.stringify(report, null, 2));
  if (report.next)
    console.log(`… stopped early: rerun with --resume=${report.next.workspaceId}:${report.next.after}`);
  else console.log(options.apply ? "✓ sync bodies stripped" : "✓ dry run complete; nothing changed");
} catch (err) {
  console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await handle.close();
}
