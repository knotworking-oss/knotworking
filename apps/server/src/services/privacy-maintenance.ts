import {
  assistantConversations,
  attendanceKioskRejections,
  attendanceVisits,
  notifications,
  privacyMaintenanceRuns,
  workspaces,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, count, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Storage } from "../storage";
import { assistantChatCutoff } from "./assistant";
import { visitorCutoff, visitorRetentionMonths } from "./attendance";
import { tryAttachmentDeletions } from "./attachment-deletions";
import { anonymiseExpiredCandidates, countExpiredCandidates } from "./recruitment";

/**
 * Privacy maintenance (audit M1, M2): the retention periods that remove personal data, run on a
 * timer of their own, apart from the notification sweep and from anyone using the module.
 *
 * - **Visitors** (`visitorRetentionMonths`, attendance settings): visits, "your visitor has
 *   arrived" notifications and refused visitor kiosk entries older than the period are deleted.
 *   Roll-call entries keep the name they copied (fire-safety evidence; see docs/workforce.md).
 * - **Candidates** (`rejectedRetentionMonths`, recruitment settings): candidates with no active or
 *   hired application, whose last application closed before the period, are anonymised and their
 *   files queued for deletion (`attachment_deletions`).
 *
 * - **Assistant chats** (`assistantRetentionDays`, workspace settings; 30 days unless changed, null
 *   keeps them): every member's chats last used before the period are deleted with their messages.
 *
 * All run for every workspace whatever modules are on, in this installation or the workspace:
 * data kept while a module was on still expires after it is switched off. Visitor and
 * candidate months are calendar months, clamped at short month ends (`monthsBefore`).
 *
 * **Batches.** Each batch is one short transaction of at most `batchSize` rows. A workspace is
 * worked until nothing is due or `maxBatches` per kind is reached; the next pass continues.
 *
 * **Several API processes.** Each batch takes the workspace's maintenance lock
 * (`pg_try_advisory_xact_lock`); a process that finds it held leaves the workspace for this pass.
 * Visits, notifications and chats are claimed `for update skip locked`, and candidate erasure also
 * holds the workspace's sync-log lock, so a row is never processed twice. Every step is
 * idempotent: a rerun finds nothing left.
 *
 * **Status.** Each workspace's last run, last success, last failure and what the last successful
 * pass removed are kept in `privacy_maintenance_runs`; `privacyMaintenanceStatus` adds what is due
 * now. Counts and times only, never names.
 */

/** Default interval (`PRIVACY_MAINTENANCE_INTERVAL_SECONDS`). */
export const PRIVACY_MAINTENANCE_INTERVAL_MS = 3600_000;
/** Rows per visitor batch (one short transaction). */
const VISITOR_BATCH = 500;
/** Candidates per batch: each erasure writes several rows and the sync log. */
const CANDIDATE_BATCH = 100;
/** Chats per batch: each takes its messages with it. */
const CHAT_BATCH = 100;
/** Batches per kind per workspace per pass; the next pass continues. */
const MAX_BATCHES = 50;
/** Batches per kind for an admin's `POST /privacy-maintenance/run`, so the request stays short. */
export const MANUAL_MAX_BATCHES = 5;

export interface PrivacyMaintenanceOptions {
  now?: Date;
  /** Only this workspace (the admin route); default every workspace. */
  workspaceId?: string;
  /** To delete erased candidates' files straight away; the attachment worker retries otherwise. */
  storage?: Pick<Storage, "delete">;
  /** Overrides for tests. */
  visitorBatch?: number;
  candidateBatch?: number;
  chatBatch?: number;
  maxBatches?: number;
}

export interface PrivacyCounts {
  visits: number;
  visitorNotifications: number;
  visitorRejections: number;
  candidates: number;
  assistantChats: number;
}

export interface PrivacyMaintenanceReport extends PrivacyCounts {
  workspaces: number;
  /** Workspaces another process was working on (skipped this pass). */
  busy: number;
  failed: number;
  /** Workspaces stopped at the batch limit, with more due. */
  backlog: number;
}

const zero = (): PrivacyCounts => ({
  visits: 0,
  visitorNotifications: 0,
  visitorRejections: 0,
  candidates: 0,
  assistantChats: 0,
});

/** Rows of a raw `execute`: postgres.js returns an array, PGlite an object with `rows`. */
const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result) ? (result as T[]) : ((result as { rows?: T[] }).rows ?? []);

/** Takes the workspace's maintenance lock for this transaction, or says another process holds it. */
async function tryLock(tx: Executor, workspaceId: string) {
  const key = `knotworking:privacy-maintenance:${workspaceId}`;
  const [lock] = rowsOf<{ locked: boolean }>(
    await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as locked`),
  );
  return lock?.locked === true;
}

/** The visitor tables, each with its workspace, time column and extra filter. */
function visitorTargets(workspaceId: string, cutoff: Date) {
  return [
    {
      kind: "visits" as const,
      table: attendanceVisits as PgTable,
      id: attendanceVisits.id as PgColumn,
      where: and(eq(attendanceVisits.workspaceId, workspaceId), lt(attendanceVisits.signedInAt, cutoff))!,
    },
    {
      kind: "visitorNotifications" as const,
      table: notifications as PgTable,
      id: notifications.id as PgColumn,
      where: and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.type, "visitor_arrived"),
        lt(notifications.createdAt, cutoff),
      )!,
    },
    {
      // Refused offline entries name the visitor (`detail`): the same period as the visits.
      kind: "visitorRejections" as const,
      table: attendanceKioskRejections as PgTable,
      id: attendanceKioskRejections.id as PgColumn,
      where: and(
        eq(attendanceKioskRejections.workspaceId, workspaceId),
        inArray(attendanceKioskRejections.type, ["visitor_in", "visitor_out"]),
        lt(attendanceKioskRejections.at, cutoff),
      )!,
    },
  ];
}

/** Chats past the workspace's retention period; null when it keeps them. */
async function chatTarget(db: Executor, workspaceId: string, now: Date) {
  const cutoff = await assistantChatCutoff(db, workspaceId, now);
  if (!cutoff) return null;
  return {
    kind: "assistantChats" as const,
    table: assistantConversations as PgTable,
    id: assistantConversations.id as PgColumn,
    // A chat with a reply running was used when its prompt was sent, so it is never past the cutoff.
    where: and(
      eq(assistantConversations.workspaceId, workspaceId),
      lt(assistantConversations.updatedAt, cutoff),
    )!,
  };
}

/** Whether any row matches `where` (is anything left after the batch limit?). */
async function anyLeft(db: Executor, table: PgTable, id: PgColumn, where: SQL) {
  return (await db.select({ id }).from(table).where(where).limit(1)).length > 0;
}

/**
 * Safe facts about a failure for the log: the error's class and SQLSTATE, never its message, which
 * can carry bind values (names, emails).
 */
export function failureSummary(err: unknown) {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const name = typeof e?.name === "string" && /^\w{1,64}$/.test(e.name) ? e.name : "Error";
  const code = e?.code ?? e?.cause?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `${name}, SQLSTATE ${code}` : name;
}

/** Deletes up to `limit` rows matching `where`, claimed `for update skip locked`. */
async function deleteBatch(tx: Executor, table: PgTable, id: PgColumn, where: SQL, limit: number) {
  const claimed = tx.select({ id }).from(table).where(where).limit(limit).for("update", { skipLocked: true });
  const deleted = await tx.delete(table).where(inArray(id, claimed)).returning({ id });
  return deleted.length;
}

async function maintainWorkspace(
  db: Database,
  workspaceId: string,
  now: Date,
  options: PrivacyMaintenanceOptions,
): Promise<{ counts: PrivacyCounts; drained: boolean; busy: boolean }> {
  const counts = zero();
  const maxBatches = options.maxBatches ?? MAX_BATCHES;
  let drained = true;

  const cutoff = visitorCutoff(now, await visitorRetentionMonths(db, workspaceId));
  const visitorBatch = options.visitorBatch ?? VISITOR_BATCH;
  const chats = await chatTarget(db, workspaceId, now);
  const targets = [
    ...visitorTargets(workspaceId, cutoff).map((t) => ({ ...t, size: visitorBatch })),
    ...(chats ? [{ ...chats, size: options.chatBatch ?? CHAT_BATCH }] : []),
  ];
  for (const target of targets) {
    for (let batch = 0; ; batch++) {
      if (batch === maxBatches) {
        // Stopped at the limit: drained only if the last full batch happened to take the rest.
        if (await anyLeft(db, target.table, target.id, target.where)) drained = false;
        break;
      }
      const n = await db.transaction(async (tx) =>
        (await tryLock(tx, workspaceId))
          ? deleteBatch(tx, target.table, target.id, target.where, target.size)
          : null,
      );
      // Another process is working on this workspace: leave the rest to it.
      if (n === null) return { counts, drained: false, busy: true };
      counts[target.kind] += n;
      if (n < target.size) break;
    }
  }

  const candidateBatch = options.candidateBatch ?? CANDIDATE_BATCH;
  for (let batch = 0; ; batch++) {
    if (batch === maxBatches) {
      if ((await countExpiredCandidates(db, workspaceId, now)) > 0) drained = false;
      break;
    }
    const ids = await db.transaction(async (tx) =>
      (await tryLock(tx, workspaceId))
        ? anonymiseExpiredCandidates(tx, workspaceId, now, candidateBatch)
        : null,
    );
    if (ids === null) return { counts, drained: false, busy: true };
    counts.candidates += ids.length;
    // The erasure queued the files in its transaction; try them now, the attachment worker retries.
    if (options.storage && ids.length)
      await tryAttachmentDeletions(db, options.storage, { workspaceId, candidateIds: ids });
    if (ids.length < candidateBatch) break;
  }
  return { counts, drained, busy: false };
}

/**
 * One privacy maintenance pass over every workspace (or one). Errors in one workspace don't stop
 * the rest; they are recorded as its last failure. Logs counts only.
 */
export async function runPrivacyMaintenance(
  db: Database,
  options: PrivacyMaintenanceOptions = {},
): Promise<PrivacyMaintenanceReport> {
  const now = options.now ?? new Date();
  // Soft-deleted workspaces too: their data still expires until the workspace is removed.
  const rows = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(options.workspaceId ? eq(workspaces.id, options.workspaceId) : undefined)
    .orderBy(asc(workspaces.id));
  const report: PrivacyMaintenanceReport = {
    ...zero(),
    workspaces: rows.length,
    busy: 0,
    failed: 0,
    backlog: 0,
  };
  for (const { id } of rows) {
    try {
      const { counts, drained, busy } = await maintainWorkspace(db, id, now, options);
      for (const key of Object.keys(counts) as (keyof PrivacyCounts)[]) report[key] += counts[key];
      // The process holding the lock records its own run.
      if (busy) {
        report.busy++;
        continue;
      }
      if (!drained) report.backlog++;
      const done = {
        lastRunAt: now,
        lastSuccessAt: now,
        drained,
        visitsDeleted: counts.visits,
        visitorNotificationsDeleted: counts.visitorNotifications,
        visitorRejectionsDeleted: counts.visitorRejections,
        candidatesAnonymised: counts.candidates,
        assistantChatsDeleted: counts.assistantChats,
      };
      await db
        .insert(privacyMaintenanceRuns)
        .values({ workspaceId: id, ...done })
        .onConflictDoUpdate({ target: privacyMaintenanceRuns.workspaceId, set: done });
    } catch (err) {
      report.failed++;
      // Query errors can carry bind values (names): log the workspace only.
      console.error(
        `[privacy] maintenance of workspace ${id} failed (${failureSummary(err)}); it will run again`,
      );
      await db
        .insert(privacyMaintenanceRuns)
        .values({ workspaceId: id, lastRunAt: now, lastFailureAt: now })
        .onConflictDoUpdate({
          target: privacyMaintenanceRuns.workspaceId,
          set: { lastRunAt: now, lastFailureAt: now },
        })
        .catch(() => {});
      if (options.workspaceId) throw err;
    }
  }
  const removed =
    report.visits +
    report.visitorNotifications +
    report.visitorRejections +
    report.candidates +
    report.assistantChats;
  if (removed || report.failed || report.backlog)
    console.log(
      `[privacy] maintenance removed ${report.visits} visits, ${report.visitorNotifications} visitor notifications, ${report.visitorRejections} refused visitor entries, ${report.assistantChats} assistant chats and anonymised ${report.candidates} candidates in ${report.workspaces} workspaces (${report.backlog} with more due, ${report.failed} failed)`,
    );
  return report;
}

/** What is due now in one workspace: the backlog a pass would remove. */
export async function privacyMaintenanceDue(
  db: Executor,
  workspaceId: string,
  now = new Date(),
): Promise<PrivacyCounts> {
  const due = zero();
  const cutoff = visitorCutoff(now, await visitorRetentionMonths(db, workspaceId));
  const chats = await chatTarget(db, workspaceId, now);
  for (const target of [...visitorTargets(workspaceId, cutoff), ...(chats ? [chats] : [])]) {
    const [row] = await db.select({ n: count() }).from(target.table).where(target.where);
    due[target.kind] = Number(row?.n ?? 0);
  }
  due.candidates = await countExpiredCandidates(db, workspaceId, now);
  return due;
}

/** The admin status: the last pass, and what is due now. Times and counts only. */
export async function privacyMaintenanceStatus(db: Database, workspaceId: string, now = new Date()) {
  const [run] = await db
    .select()
    .from(privacyMaintenanceRuns)
    .where(eq(privacyMaintenanceRuns.workspaceId, workspaceId));
  return {
    lastRunAt: run?.lastRunAt ?? null,
    lastSuccessAt: run?.lastSuccessAt ?? null,
    lastFailureAt: run?.lastFailureAt ?? null,
    lastSuccess: run?.lastSuccessAt
      ? {
          drained: run.drained,
          visits: run.visitsDeleted,
          visitorNotifications: run.visitorNotificationsDeleted,
          visitorRejections: run.visitorRejectionsDeleted,
          candidates: run.candidatesAnonymised,
          assistantChats: run.assistantChatsDeleted,
        }
      : null,
    due: await privacyMaintenanceDue(db, workspaceId, now),
  };
}

/**
 * Runs privacy maintenance on a timer in this process: a minute after startup, then every
 * `intervalMs`. Always on (it cannot be switched off): safe on every API instance.
 */
export function startPrivacyMaintenance(
  db: Database,
  options: { intervalMs?: number; storage?: Pick<Storage, "delete"> } = {},
) {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= runPrivacyMaintenance(db, { storage: options.storage })
      .then(() => {})
      .catch((err: unknown) => {
        console.error(`[privacy] maintenance pass failed (${failureSummary(err)}); it will run again`);
      })
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, options.intervalMs ?? PRIVACY_MAINTENANCE_INTERVAL_MS);
  timer.unref();
  const first = setTimeout(tick, 60_000);
  first.unref();
  return async () => {
    clearInterval(timer);
    clearTimeout(first);
    await running;
  };
}
