import type { SyncChange, SyncEntityType } from "./sync";

/**
 * Sync formats (docs/plans/sync-retention.md)
 * -------------------------------------------
 * `GET …/sync?format=summary` asks for summary rows: the same changes, in the same order, with
 * the same ids, actions and access filtering, but with record bodies left out. Clients read
 * bodies through the authorised detail endpoints (a document, a task, a task's comment thread,
 * an attachment list). Without `format`, or with `format=full`, the API returns the legacy full
 * rows that older clients rely on.
 *
 * Each summary row is a complete replacement for the client's copy of the row, not a patch:
 * applying it drops any body an earlier full row carried, so a client never shows a body with
 * a newer row's metadata, or today's body for an earlier event.
 *
 * - `document`: the full row without `content`.
 * - `task`: the full row without `description`.
 * - `comment`: an invalidation. Identity and routing only (`taskId`, `documentId`, `parentId`),
 *   never `body`. Clients refetch the thread.
 * - `attachment`: an invalidation. Identity and the routing fields module and facility checks
 *   use (`taskId`, `documentId`, `entityType`, `entityId`), never the filename, media type or
 *   size. Clients refetch the record's attachment list.
 *
 * Other entities are already metadata only and pass unchanged. Deletes carry no data.
 */
export const syncFormats = ["full", "summary"] as const;
export type SyncFormat = (typeof syncFormats)[number];

/** Fields a summary row leaves out of an otherwise complete row. */
const omittedFields: Partial<Record<SyncEntityType, readonly string[]>> = {
  document: ["content"],
  task: ["description"],
};

/** Invalidations: the only fields a summary row keeps. */
const keptFields: Partial<Record<SyncEntityType, readonly string[]>> = {
  comment: [
    "id",
    "taskId",
    "documentId",
    "parentId",
    "authorId",
    "editedAt",
    "createdAt",
    "updatedAt",
    "deletedAt",
  ],
  attachment: [
    "id",
    "taskId",
    "documentId",
    "entityType",
    "entityId",
    "kind",
    "replacesId",
    "uploaderId",
    "createdAt",
    "updatedAt",
    "deletedAt",
  ],
};

/** Entities whose summary rows differ from their full rows. */
export const summarizedSyncEntities: readonly SyncEntityType[] = [
  ...(Object.keys(omittedFields) as SyncEntityType[]),
  ...(Object.keys(keptFields) as SyncEntityType[]),
];

/** A comment invalidation: refetch the thread of `taskId` (or `documentId`). */
export interface CommentSyncSummary {
  id: string;
  taskId: string | null;
  documentId?: string | null;
  parentId: string | null;
  authorId: string | null;
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

/** An attachment invalidation: refetch the attachments of its task, document or record. */
export interface AttachmentSyncSummary {
  id: string;
  taskId: string | null;
  documentId: string | null;
  entityType: string | null;
  entityId: string | null;
  kind: string | null;
  replacesId: string | null;
  uploaderId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

/** The fields of `data` that a summary row of `entity` leaves out, in the row's order. */
export function syncSummaryRemovedFields(entity: string, data: Readonly<Record<string, unknown>>): string[] {
  const omit = omittedFields[entity as SyncEntityType];
  if (omit) return Object.keys(data).filter((key) => omit.includes(key));
  const keep = keptFields[entity as SyncEntityType];
  if (keep) return Object.keys(data).filter((key) => !keep.includes(key));
  return [];
}

/**
 * Projects a full row onto its summary row. Returns `data` itself when nothing is left out, so a
 * second projection (or a row already stored as a summary) is a no-op.
 */
export function summarizeSyncData<T extends Readonly<Record<string, unknown>>>(entity: string, data: T): T {
  const removed = syncSummaryRemovedFields(entity, data);
  if (removed.length === 0) return data;
  const copy: Record<string, unknown> = { ...data };
  for (const key of removed) delete copy[key];
  return copy as T;
}

/** A change as summary sync returns it: same id, entity, action and order; summary data. */
export function summarizeSyncChange<C extends SyncChange>(change: C): C {
  if (!change.data) return change;
  const data = summarizeSyncData(change.entity, change.data);
  return data === change.data ? change : { ...change, data };
}
