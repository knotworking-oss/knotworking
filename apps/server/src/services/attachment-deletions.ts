import { attachmentDeletions as jobs, attachments, type Database, type Transaction } from "@knotworking/db";
import { and, asc, count, eq, inArray, isNotNull, min, or, sql } from "drizzle-orm";
import type { Storage } from "../storage";

// Keep the id reserved: clients can supply ids and an old signed link must never
// resolve to a new upload. Do not keep a candidate link or original upload time.
const candidateTombstone = (now: Date) => ({
  filename: "",
  contentType: "",
  size: 0,
  uploaderId: null,
  kind: null,
  replacesId: null,
  entityType: null,
  entityId: null,
  storageKey: "",
  createdAt: now,
  deletedAt: now,
});

export async function queueAttachmentDeletion(tx: Transaction, row: typeof attachments.$inferSelect) {
  const candidate = row.entityType === "recruitment_candidate";
  const now = new Date();
  await tx
    .insert(jobs)
    .values({
      workspaceId: row.workspaceId,
      storageKey: row.storageKey,
      candidateId: candidate ? row.entityId : null,
    })
    .onConflictDoNothing();
  await tx
    .update(attachments)
    .set(candidate ? candidateTombstone(now) : { deletedAt: row.deletedAt ?? now, storageKey: "" })
    .where(eq(attachments.id, row.id));
}

/** Include earlier versions and legacy soft deletes, even on a repeat erasure. */
export async function eraseCandidateFiles(tx: Transaction, workspaceId: string, candidateId: string) {
  const files = and(
    eq(attachments.workspaceId, workspaceId),
    eq(attachments.entityType, "recruitment_candidate"),
    eq(attachments.entityId, candidateId),
  );
  await tx.execute(sql`
    insert into ${jobs} (storage_key, workspace_id, candidate_id)
    select storage_key, workspace_id, entity_id from ${attachments} where ${files}
    on conflict do nothing
  `);
  await tx.update(attachments).set(candidateTombstone(new Date())).where(files);
}

type Target = { workspaceId: string } & ({ storageKey: string } | { candidateIds: string[] });

/**
 * Lease a bounded batch, commit before storage I/O. A crash on either side
 * of DELETE is recoverable because keys are fresh and DELETE accepts absence.
 * Explicit erasure requests may retry a failed deletion without waiting.
 */
export async function drainAttachmentDeletions(
  db: Database,
  storage: Pick<Storage, "delete">,
  target?: Target,
) {
  const due = sql`${jobs.nextAttemptAt} <= now()`;
  const batch = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ key: jobs.storageKey, workspaceId: jobs.workspaceId })
      .from(jobs)
      .where(
        target
          ? and(
              or(due, isNotNull(jobs.failedAt)),
              eq(jobs.workspaceId, target.workspaceId),
              "storageKey" in target
                ? eq(jobs.storageKey, target.storageKey)
                : inArray(jobs.candidateId, target.candidateIds),
            )
          : due,
      )
      .orderBy(asc(jobs.nextAttemptAt), asc(jobs.storageKey))
      .limit(target ? 10 : 50)
      .for("update", { skipLocked: true });
    if (rows.length)
      await tx
        .update(jobs)
        .set({ failedAt: null, nextAttemptAt: sql`now() + interval '5 minutes'` })
        .where(
          inArray(
            jobs.storageKey,
            rows.map((r) => r.key),
          ),
        );
    return rows;
  });
  const remove = async ({ key, workspaceId }: (typeof batch)[number]) => {
    try {
      if (!key.startsWith(workspaceId + "/")) throw new Error("Wrong workspace");
      await storage.delete(key);
    } catch {
      // Do not persist or log provider error bodies or object keys.
      await db
        .update(jobs)
        .set({ failedAt: sql`now()`, nextAttemptAt: sql`now() + interval '1 minute'` })
        .where(eq(jobs.storageKey, key));
      return;
    }
    await db.delete(jobs).where(eq(jobs.storageKey, key));
  };
  // Limit simultaneous storage requests even when a large backlog is due.
  for (let i = 0; i < batch.length; i += 5) await Promise.all(batch.slice(i, i + 5).map(remove));
}

// A failed post-commit attempt must never trigger the rollback cleanup of a replacement upload.
export async function tryAttachmentDeletions(
  db: Database,
  storage: Pick<Storage, "delete">,
  target?: Target,
) {
  await drainAttachmentDeletions(db, storage, target).catch(() => {
    console.error("Attachment cleanup unavailable. Outstanding deletes will be retried.");
  });
}

export async function attachmentDeletionStatus(db: Database, workspaceId: string, candidateId?: string) {
  const [status] = await db
    .select({
      pending: count(),
      failed: count(jobs.failedAt),
      oldestQueuedAt: min(jobs.queuedAt),
    })
    .from(jobs)
    .where(
      and(eq(jobs.workspaceId, workspaceId), candidateId ? eq(jobs.candidateId, candidateId) : undefined),
    );
  return status!;
}

export function startAttachmentDeletionWorker(db: Database, storage: Storage) {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= tryAttachmentDeletions(db, storage).finally(() => {
      running = undefined;
    });
  };
  const timer = setInterval(tick, 60_000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
