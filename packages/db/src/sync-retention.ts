import { and, asc, eq, gt, gte, lt, lte, max, sql } from "drizzle-orm";
import type { Executor } from "./client";
import { syncChanges, syncFloors, workspaces } from "./schema";
import { getSyncFloor, lockWorkspaceLog } from "./sync";

/**
 * Sync history retention (docs/plans/sync-retention.md, H2c).
 *
 * `SYNC_RETENTION_DAYS` (unset or `0`: off, the default) lets the API prune sync-log rows older
 * than that many days. Each workspace keeps a floor, the greatest cursor discarded; `/sync` refuses
 * older cursors with 410 `sync_cursor_expired` and the client bootstraps again. Choose the period
 * from the longest time a client may stay offline and still catch up without a fresh snapshot.
 */
export const SYNC_RETENTION_DAYS_ENV = "SYNC_RETENTION_DAYS";
/** A hundred years: keeps the cutoff a valid date and catches typos like an extra few zeros. */
export const MAX_SYNC_RETENTION_DAYS = 36_500;

/**
 * Reads `SYNC_RETENTION_DAYS`: a whole number of days, `0` or unset for off. Anything else (`5d`,
 * `-1`, `1.5`, `1e3`, a number above `MAX_SYNC_RETENTION_DAYS`) throws rather than silently pruning
 * a different amount of history.
 */
export function syncRetentionDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env[SYNC_RETENTION_DAYS_ENV]?.trim();
  if (!raw) return 0;
  const days = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(days) || days > MAX_SYNC_RETENTION_DAYS)
    throw new Error(
      `${SYNC_RETENTION_DAYS_ENV} must be a whole number of days from 0 (off) to ${MAX_SYNC_RETENTION_DAYS}; got "${raw}"`,
    );
  return days;
}

/** The moment before which changes may be pruned, for a retention of `days` (> 0). */
export function syncRetentionCutoff(days: number, now: Date = new Date()): Date {
  if (!Number.isSafeInteger(days) || days < 1)
    throw new Error("Retention must be a positive whole number of days");
  return new Date(now.getTime() - days * 86_400_000);
}

export interface SyncPruneOptions {
  /** Changes created before this moment are eligible. */
  olderThan: Date;
  /** Delete rows and advance floors. Default false: a dry run that only counts. */
  apply?: boolean;
  /** Rows examined (and deleted) per batch and transaction. Default 1000. */
  batchSize?: number;
  /** Stop after this many batches and report where to resume. Default: run to the end. */
  maxBatches?: number;
  /** Only this workspace. Default: every workspace, in id order. */
  workspaceId?: string;
  /** Continue a previous run from its `next` workspace. */
  resume?: string | null;
}

export interface SyncPruneReport {
  apply: boolean;
  olderThan: string;
  /** Rows deleted (in a dry run: rows that would be). */
  pruned: number;
  /** Workspaces whose floor moved (would move), with the new floor. */
  floors: Record<string, string>;
  /** Null when every selected workspace was finished; otherwise the workspace to resume from. */
  next: string | null;
}

/**
 * Prunes each workspace's sync log up to `olderThan` and advances its floor.
 *
 * Per batch, in one transaction holding the workspace's sync-log lock (the one every writer takes
 * before appending, so all of the workspace's rows are committed and none can appear below the
 * ones read): it reads the rows above the floor in cursor order and takes the contiguous prefix
 * created before `olderThan`, stopping at the first newer row, so a row that committed late with
 * an older timestamp never leaves a gap. The workspace's newest row is never deleted, so the
 * high-water mark (`getLatestCursor`) never goes backwards. The delete and the floor move commit
 * together; readers in a repeatable-read snapshot see both or neither.
 *
 * Bounded (`batchSize` × `maxBatches`), resumable (`next`; the floor itself is the per-workspace
 * position) and idempotent: a second pass over the same cutoff finds nothing. Dry run by default.
 */
export async function pruneSyncHistory(db: Executor, options: SyncPruneOptions): Promise<SyncPruneReport> {
  const apply = options.apply ?? false;
  const olderThan = options.olderThan;
  if (!(olderThan instanceof Date) || Number.isNaN(olderThan.getTime()))
    throw new Error("olderThan must be a valid date");
  const batchSize = options.batchSize ?? 1000;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100_000)
    throw new Error("batchSize must be an integer from 1 to 100000");
  const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;
  if (maxBatches !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(maxBatches) || maxBatches < 1))
    throw new Error("maxBatches must be a positive integer");
  if (options.workspaceId === "") throw new Error("workspaceId must not be empty");
  const report: SyncPruneReport = {
    apply,
    olderThan: olderThan.toISOString(),
    pruned: 0,
    floors: {},
    next: null,
  };

  const ids = options.workspaceId
    ? [options.workspaceId]
    : (
        await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(options.resume ? gte(workspaces.id, options.resume) : undefined)
          .orderBy(asc(workspaces.id))
      ).map((w) => w.id);

  let batches = 0;
  for (const workspaceId of ids) {
    // A dry run deletes nothing, so it tracks its own position past the floor.
    let after = 0n;
    for (;;) {
      if (batches >= maxBatches) {
        report.next = workspaceId;
        return report;
      }
      batches++;
      const batch = await db.transaction(async (tx) => {
        if (apply) await lockWorkspaceLog(tx, workspaceId);
        const floor = await getSyncFloor(tx, workspaceId);
        const start = after > floor ? after : floor;
        const [newest] = await tx
          .select({ id: max(syncChanges.id) })
          .from(syncChanges)
          .where(eq(syncChanges.workspaceId, workspaceId));
        const newestId = BigInt(newest?.id ?? 0);
        const rows = await tx
          .select({ id: syncChanges.id, createdAt: syncChanges.createdAt })
          .from(syncChanges)
          .where(
            and(
              eq(syncChanges.workspaceId, workspaceId),
              gt(syncChanges.id, start),
              lt(syncChanges.id, newestId),
            ),
          )
          .orderBy(asc(syncChanges.id))
          .limit(batchSize);
        let last: bigint | null = null;
        let eligible = 0;
        for (const row of rows) {
          if (row.createdAt >= olderThan) break;
          last = row.id;
          eligible++;
        }
        let pruned = eligible;
        if (apply && last !== null) {
          const deleted = await tx
            .delete(syncChanges)
            .where(and(eq(syncChanges.workspaceId, workspaceId), lte(syncChanges.id, last)))
            .returning({ id: syncChanges.id });
          pruned = deleted.length;
          await tx
            .insert(syncFloors)
            .values({ workspaceId, floor: last })
            .onConflictDoUpdate({
              target: syncFloors.workspaceId,
              set: { floor: sql`greatest(${syncFloors.floor}, excluded.floor)`, updatedAt: new Date() },
            });
        }
        return { last, pruned, done: eligible < batchSize };
      });
      report.pruned += batch.pruned;
      if (batch.last !== null) {
        after = batch.last;
        report.floors[workspaceId] = batch.last.toString();
      }
      if (batch.done) break;
    }
  }
  return report;
}
