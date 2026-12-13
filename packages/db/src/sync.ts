import {
  facilityStampProblem,
  summarizeSyncData,
  type SyncAction,
  type SyncChange,
  type SyncEntityType,
} from "@knotworking/core";
import { and, asc, eq, gt, max, sql } from "drizzle-orm";
import type { Executor, Transaction } from "./client";
import { syncChanges, syncFloors } from "./schema";
import { syncSummaryCutover } from "./sync-summary-backfill";

export interface ChangeInput {
  entity: SyncEntityType;
  entityId: string;
  action: SyncAction;
  data?: Record<string, unknown> | null;
  /**
   * The facility the change belongs to (docs/plans/multi-site.md, section 5): the record's own, or
   * for a derived entity its anchor's. Null or absent: unscoped. `/sync` hides stamped changes from
   * members who can't see that facility. Outside production a stamp that doesn't fit the entity's
   * class throws: Required and Derived entities need one, Never entities must have none.
   */
  facilityId?: string | null;
}

/** A sync change as read back from the log, with its facility stamp (server-side only). */
export type StampedSyncChange = SyncChange & { facilityId: string | null };

/** Whether `recordChanges` checks each stamp against its entity's facility scope class. */
const checkStamps = process.env.NODE_ENV !== "production";

/** Throws when a change's facility stamp doesn't fit its entity's class (a missed stamp is a leak). */
export function assertFacilityStamps(changes: readonly ChangeInput[]) {
  for (const change of changes) {
    const problem = facilityStampProblem(change.entity, change.facilityId);
    if (problem) throw new Error(`recordChanges: ${problem}`);
  }
}

/**
 * Append changes to the workspace's sync log. MUST be called inside the same
 * transaction as the write it describes.
 *
 * The transaction-scoped advisory lock serialises writers per workspace, so
 * identity values are allocated and committed in the same order. Without it a
 * client could read cursor 11 before a slower transaction commits cursor 10,
 * and miss that change forever.
 */
export async function recordChanges(
  tx: Transaction,
  workspaceId: string,
  actorId: string | null,
  changes: ChangeInput[],
): Promise<bigint> {
  if (changes.length === 0) return 0n;
  if (checkStamps) assertFacilityStamps(changes);
  // After the cutover (docs/plans/sync-retention.md) the log stores summary rows only: no
  // document, task, comment or attachment bodies. Before it, legacy clients still read them here.
  const summaries = syncSummaryCutover();
  await lockWorkspaceLog(tx, workspaceId);
  const rows = await tx
    .insert(syncChanges)
    .values(
      changes.map((c) => ({
        workspaceId,
        actorId,
        entity: c.entity,
        entityId: c.entityId,
        action: c.action,
        data: c.action === "delete" ? null : storedData(c.entity, toJson(c.data) ?? null, summaries),
        facilityId: c.facilityId ?? null,
      })),
    )
    .returning({ id: syncChanges.id });
  return rows.reduce((m, r) => (r.id > m ? r.id : m), 0n);
}

/**
 * Takes the workspace's sync-log lock (the one `recordChanges` takes) for the rest of the
 * transaction. Writers that check-then-write a per-workspace invariant can take it first, so
 * concurrent writers queue instead of racing; `recordChanges` re-entering it is harmless.
 */
type WorkspaceLockHook = (tx: Transaction, workspaceId: string) => Promise<void>;
let workspaceLockHook: WorkspaceLockHook | null = null;

/**
 * Runs after every `lockWorkspaceLog` (so also in `recordChanges`), inside the write's transaction
 * and holding the lock. The server re-checks a request's facility access here: a record checked
 * before the transaction may have moved to another facility before the lock was taken.
 */
export function setWorkspaceLockHook(hook: WorkspaceLockHook | null) {
  workspaceLockHook = hook;
}

export async function lockWorkspaceLog(tx: Transaction, workspaceId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId}, 0))`);
  if (workspaceLockHook) await workspaceLockHook(tx, workspaceId);
}

/**
 * `after` is older than the workspace's retention floor: changes it would need were discarded
 * (docs/plans/sync-retention.md). `/sync` answers 410 `sync_cursor_expired` with no partial page and
 * the client bootstraps again.
 */
export class SyncCursorExpiredError extends Error {
  constructor(readonly floor: string) {
    super("This sync cursor is older than the retained history; bootstrap again");
    this.name = "SyncCursorExpiredError";
  }
}

/**
 * The greatest cursor pruning discarded from this workspace's log (0 when nothing was, including
 * every installation from before pruning existed). A client at exactly the floor still receives
 * every later change; one before it may have missed discarded ones.
 */
export async function getSyncFloor(db: Executor, workspaceId: string): Promise<bigint> {
  const [row] = await db
    .select({ floor: syncFloors.floor })
    .from(syncFloors)
    .where(eq(syncFloors.workspaceId, workspaceId));
  return row?.floor ?? 0n;
}

/**
 * One page of the log after `after`. Throws `SyncCursorExpiredError` when `after` is below the
 * retention floor. Run it in the same (repeatable-read) transaction as the caller's access checks:
 * pruning moves the floor and deletes rows atomically, so one snapshot sees both or neither.
 */
export async function getChangesAfter(
  db: Executor,
  workspaceId: string,
  after: bigint,
  limit: number,
): Promise<{ changes: StampedSyncChange[]; cursor: string; hasMore: boolean }> {
  const floor = await getSyncFloor(db, workspaceId);
  if (after < floor) throw new SyncCursorExpiredError(floor.toString());
  const rows = await db
    .select()
    .from(syncChanges)
    .where(and(eq(syncChanges.workspaceId, workspaceId), gt(syncChanges.id, after)))
    .orderBy(asc(syncChanges.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    changes: page.map((r) => ({
      id: r.id.toString(),
      entity: r.entity as SyncEntityType,
      entityId: r.entityId,
      action: r.action,
      data: r.data ?? null,
      actorId: r.actorId,
      createdAt: r.createdAt.toISOString(),
      facilityId: r.facilityId,
    })),
    cursor: (page.at(-1)?.id ?? after).toString(),
    hasMore: rows.length > limit,
  };
}

/**
 * The workspace's high-water mark: its newest change, and never below the retention floor.
 * Bootstrap, the event stream and the BI cache read it. Pruning keeps each workspace's newest row
 * and only raises the floor, so this never goes backwards.
 */
export async function getLatestCursor(db: Executor, workspaceId: string): Promise<string> {
  const [row] = await db
    .select({ value: max(syncChanges.id) })
    .from(syncChanges)
    .where(eq(syncChanges.workspaceId, workspaceId));
  const newest = BigInt(row?.value ?? 0);
  const floor = await getSyncFloor(db, workspaceId);
  return (newest > floor ? newest : floor).toString();
}

function storedData(entity: string, data: Record<string, unknown> | null, summaries: boolean) {
  return data && summaries ? summarizeSyncData(entity, data) : data;
}

/** Normalise Dates/bigints so the payload matches what clients receive over JSON. */
function toJson(data: Record<string, unknown> | null | undefined) {
  if (!data) return data;
  return JSON.parse(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) as Record<
    string,
    unknown
  >;
}
