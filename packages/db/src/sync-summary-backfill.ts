import { summarizedSyncEntities, summarizeSyncData, syncSummaryRemovedFields } from "@knotworking/core";
import { and, asc, eq, gt, gte, inArray } from "drizzle-orm";
import type { Executor } from "./client";
import { syncChanges, workspaces } from "./schema";

/**
 * Summary-only sync storage (docs/plans/sync-retention.md, "Cutover").
 *
 * Until the cutover the sync log keeps full rows, because clients that don't ask for
 * `format=summary` still read document, task, comment and attachment bodies from it. Setting
 * `KNOTWORKING_SYNC_SUMMARY_CUTOVER=1` declares those clients retired: `recordChanges` then stores
 * summary rows, and `backfillSyncSummaries` may rewrite the rows already stored.
 */
export const SYNC_SUMMARY_CUTOVER_ENV = "KNOTWORKING_SYNC_SUMMARY_CUTOVER";

export function syncSummaryCutover(env: Record<string, string | undefined> = process.env): boolean {
  return env[SYNC_SUMMARY_CUTOVER_ENV] === "1";
}

/** Where a bounded run stopped: pass it back as `resume` to continue. */
export interface SyncSummaryBackfillPosition {
  workspaceId: string;
  /** Last sync-log id examined in that workspace (decimal string). */
  after: string;
}

export interface SyncSummaryBackfillOptions {
  /** Rewrite rows. Default false: a dry run that only counts. */
  apply?: boolean;
  /** Rows read (and rewritten) per batch and transaction. Default 500. */
  batchSize?: number;
  /** Stop after this many batches and report where to resume. Default: run to the end. */
  maxBatches?: number;
  /** Only this workspace. Default: every workspace, in id order. */
  workspaceId?: string;
  /** Continue a previous run from its `next` position. */
  resume?: SyncSummaryBackfillPosition | null;
}

export interface SyncSummaryBackfillReport {
  apply: boolean;
  /** Upserts of summarized entities examined. */
  scanned: number;
  /** Of those, rows that still carry fields a summary row leaves out. */
  rows: number;
  /** Rows rewritten (always 0 in a dry run). */
  updated: number;
  /** Per `entity.field`: rows carrying it and its logical JSON bytes. Never the values. */
  fields: Record<string, { rows: number; bytes: number }>;
  /** Null when every selected workspace was finished; otherwise where to resume. */
  next: SyncSummaryBackfillPosition | null;
}

/**
 * Rewrites stored sync rows of documents, tasks, comments and attachments as summary rows, with
 * the same projection `/sync?format=summary` applies on read. Only `data` changes: ids (cursor
 * order), entities, actions, actors, timestamps and facility stamps stay as they were, and so do
 * tombstones and every other entity. Bounded (`batchSize` × `maxBatches`), resumable (`next`) and
 * idempotent: a second pass finds nothing to change.
 *
 * Dry run by default. Applying requires the cutover (`KNOTWORKING_SYNC_SUMMARY_CUTOVER=1`), since
 * legacy-format clients read bodies from these rows; pass `env` to override in tests.
 */
export async function backfillSyncSummaries(
  db: Executor,
  options: SyncSummaryBackfillOptions = {},
  env: Record<string, string | undefined> = process.env,
): Promise<SyncSummaryBackfillReport> {
  const apply = options.apply ?? false;
  if (apply && !syncSummaryCutover(env)) {
    throw new Error(
      `Refusing to rewrite sync bodies before the cutover: set ${SYNC_SUMMARY_CUTOVER_ENV}=1 once no ` +
        "client reads full rows from /sync (docs/plans/sync-retention.md).",
    );
  }
  const batchSize = options.batchSize ?? 500;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100_000)
    throw new Error("batchSize must be an integer from 1 to 100000");
  const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;
  if (maxBatches !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(maxBatches) || maxBatches < 1))
    throw new Error("maxBatches must be a positive integer");
  // An empty id would otherwise fall back to every workspace.
  if (options.workspaceId === "") throw new Error("workspaceId must not be empty");
  const report: SyncSummaryBackfillReport = {
    apply,
    scanned: 0,
    rows: 0,
    updated: 0,
    fields: {},
    next: null,
  };

  const resume = options.resume ?? null;
  const ids = options.workspaceId
    ? [options.workspaceId]
    : (
        await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(resume ? gte(workspaces.id, resume.workspaceId) : undefined)
          .orderBy(asc(workspaces.id))
      ).map((w) => w.id);

  let batches = 0;
  for (const workspaceId of ids) {
    let after = resume && resume.workspaceId === workspaceId ? BigInt(resume.after) : 0n;
    for (;;) {
      if (batches >= maxBatches) {
        report.next = { workspaceId, after: after.toString() };
        return report;
      }
      batches++;
      const rows = await db
        .select({ id: syncChanges.id, entity: syncChanges.entity, data: syncChanges.data })
        .from(syncChanges)
        .where(
          and(
            eq(syncChanges.workspaceId, workspaceId),
            gt(syncChanges.id, after),
            eq(syncChanges.action, "upsert"),
            inArray(syncChanges.entity, [...summarizedSyncEntities]),
          ),
        )
        .orderBy(asc(syncChanges.id))
        .limit(batchSize);
      const updates: { id: bigint; data: Record<string, unknown> }[] = [];
      for (const row of rows) {
        report.scanned++;
        const data = row.data as Record<string, unknown> | null;
        if (!data) continue;
        const removed = syncSummaryRemovedFields(row.entity, data);
        if (removed.length === 0) continue;
        report.rows++;
        for (const field of removed) {
          const key = `${row.entity}.${field}`;
          const count = (report.fields[key] ??= { rows: 0, bytes: 0 });
          count.rows++;
          count.bytes += Buffer.byteLength(JSON.stringify(data[field]) ?? "", "utf8");
        }
        updates.push({ id: row.id, data: summarizeSyncData(row.entity, data) });
      }
      if (apply && updates.length) {
        await db.transaction(async (tx) => {
          for (const update of updates) {
            await tx.update(syncChanges).set({ data: update.data }).where(eq(syncChanges.id, update.id));
          }
        });
        report.updated += updates.length;
      }
      if (rows.length < batchSize) break;
      after = rows.at(-1)!.id;
    }
  }
  return report;
}
