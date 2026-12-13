import { pruneSyncHistory, syncRetentionCutoff, type Database } from "@knotworking/db";

/** How often the sweep runs. Each run is bounded; a backlog continues on the next one. */
export const SYNC_RETENTION_INTERVAL_MS = 60 * 60_000;
/** Rows per batch (one short transaction holding one workspace's sync-log lock). */
const BATCH_SIZE = 1000;
/** Batches per run: at most 100,000 rows, then the next run resumes where this one stopped. */
const MAX_BATCHES_PER_RUN = 100;

/**
 * Runs one bounded retention pass and returns the workspace to resume from (null: finished).
 * Logs counts only, never ids or payloads.
 */
export async function runSyncRetention(
  db: Database,
  days: number,
  resume: string | null = null,
  log: Pick<Console, "error" | "log"> = console,
  now: Date = new Date(),
): Promise<string | null> {
  const report = await pruneSyncHistory(db, {
    olderThan: syncRetentionCutoff(days, now),
    apply: true,
    batchSize: BATCH_SIZE,
    maxBatches: MAX_BATCHES_PER_RUN,
    resume,
  });
  const workspaces = Object.keys(report.floors).length;
  if (report.pruned)
    log.log(
      `[sync] retention pruned ${report.pruned} changes older than ${days} days in ${workspaces} workspaces`,
    );
  return report.next;
}

/**
 * Prunes sync history older than `SYNC_RETENTION_DAYS` every hour (docs/plans/sync-retention.md).
 * Only started when retention is configured. Safe on several API instances: each batch holds the
 * workspace's sync-log lock, and a second instance finds the floor already advanced.
 */
export function startSyncRetentionSweep(
  db: Database,
  options: { days: number; intervalMs?: number },
  log: Pick<Console, "error" | "log"> = console,
) {
  let running: Promise<void> | undefined;
  let next: string | null = null;
  const tick = () => {
    running ??= runSyncRetention(db, options.days, next, log)
      .then((resume) => {
        next = resume;
      })
      .catch(() => {
        // Query errors can carry bind values; the next run retries from the persisted floors.
        log.error("[sync] retention sweep failed; it will run again");
      })
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, options.intervalMs ?? SYNC_RETENTION_INTERVAL_MS);
  timer.unref();
  const first = setTimeout(tick, 30_000);
  first.unref();
  return async () => {
    clearInterval(timer);
    clearTimeout(first);
    await running;
  };
}
