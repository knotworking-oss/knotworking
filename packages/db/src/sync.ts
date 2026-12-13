import {
  facilityStampProblem,
  summarizeSyncData,
  type SyncAction,
  type SyncChange,
  type SyncEntityType,
} from "@knotworking/core";
import { and, asc, eq, gt, max, sql } from "drizzle-orm";
import type { Executor, Transaction } from "./client";
import { syncChanges } from "./schema";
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

export async function getChangesAfter(
  db: Executor,
  workspaceId: string,
  after: bigint,
  limit: number,
): Promise<{ changes: StampedSyncChange[]; cursor: string; hasMore: boolean }> {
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

export async function getLatestCursor(db: Executor, workspaceId: string): Promise<string> {
  const [row] = await db
    .select({ value: max(syncChanges.id) })
    .from(syncChanges)
    .where(eq(syncChanges.workspaceId, workspaceId));
  return (row?.value ?? 0).toString();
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
