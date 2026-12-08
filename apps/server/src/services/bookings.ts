import {
  bookingHoldsSlot,
  bookingRuleProblem,
  freeBookingSlots,
  hasModuleLevel,
  type BookingCancelInput,
  type BookingCreateInput,
  type BookingDecisionInput,
  type BookingFreeSlotsQuery,
  type BookingListQuery,
  type BookingResourceCreateInput,
  type BookingResourceListQuery,
  type BookingResourceStatus,
  type BookingResourceUpdateInput,
  type BookingStatus,
  type BookingTimelineQuery,
  type BookingUpdateInput,
  type ModuleId,
} from "@knotworking/core";
import {
  assets,
  bookingResources,
  bookings,
  lockWorkspaceLog,
  meetings,
  recordChanges,
  users,
  workspaceMembers,
  type ChangeInput,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { findAsset } from "./assets";
import {
  insertNotifications,
  memberAccess,
  type NotificationDraft,
  type NotificationRow,
  type NotifiedCallback,
} from "./notifications";

/**
 * Bookings module (`bookings`): bookable rooms, equipment and vehicles, and their bookings.
 *
 * - No overlap. Every write that places a booking takes the workspace's sync-log lock and then a
 *   per-resource advisory lock, checks the resource's rules and buffer, then writes. The database
 *   enforces the overlap itself (trigger `bookings_no_overlap`, taking the same per-resource
 *   lock), so a write that bypassed this service can't double-book either; its refusal (SQLSTATE
 *   23P01) is answered as 409 `booking_conflict` too.
 * - Approval. On a resource that requires it, a booking by someone without `manage` is `pending`
 *   (holding the slot) until a manager approves or rejects it.
 * - Who may change what. The booker (or whoever made the booking) changes and cancels their own;
 *   `manage` may change, cancel or decide any booking, book for another member, and is exempt from
 *   the duration, window and not-in-the-past rules (never from overlap or the buffer).
 * - Links to other modules are soft: a resource's asset (`assets`) and a booking's meeting
 *   (`calendar`). The routes check the caller can read the module before linking and hide linked
 *   records they can't read (`hideUnreadableLinks`).
 * - The sync log carries resource metadata and booking times, status, booker and revision: never
 *   a booking's notes, title or attendees.
 */

type ResourceRow = typeof bookingResources.$inferSelect;
type BookingRow = typeof bookings.$inferSelect;

/** The caller: who they are and whether they have `manage`. */
export interface BookingViewer {
  id: string;
  canManage: boolean;
}

const resourceChange = (row: ResourceRow): ChangeInput => ({
  entity: "booking_resource",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    name: row.name,
    kind: row.kind,
    assetId: row.assetId,
    capacity: row.capacity,
    location: row.location,
    status: row.status,
    requiresApproval: row.requiresApproval,
    revision: row.revision,
    updatedAt: row.updatedAt,
  },
});

const bookingChange = (row: BookingRow): ChangeInput => ({
  entity: "booking",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    resourceId: row.resourceId,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    status: row.status,
    bookedBy: row.bookedBy,
    revision: row.revision,
    updatedAt: row.updatedAt,
  },
});

const like = (q: string) => `%${q.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
const minutesMs = (n: number) => n * 60_000;

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Whether an error is the overlap trigger's refusal (SQLSTATE 23P01), however the driver wraps it. */
export function isBookingOverlap(err: unknown): boolean {
  for (let e: any = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (e.code === "23P01") return true;
  }
  return false;
}

const conflict = (clash?: { id: string; title: string; startsAt: Date; endsAt: Date }) =>
  new ApiError(
    409,
    "booking_conflict",
    clash
      ? `That time overlaps "${clash.title}" (${clash.startsAt.toISOString()} to ${clash.endsAt.toISOString()}), or the gap kept between bookings`
      : "That time overlaps another booking of this resource",
    clash ? { bookingId: clash.id } : undefined,
  );

/** Runs a booking write, turning the database's overlap refusal into 409 `booking_conflict`. */
async function guardOverlap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isBookingOverlap(err)) throw conflict();
    throw err;
  }
}

// ─── Loading and describing ─────────────────────────────────────────────────

async function findResource(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(bookingResources)
    .where(
      and(
        eq(bookingResources.id, id),
        eq(bookingResources.workspaceId, workspaceId),
        isNull(bookingResources.deletedAt),
      ),
    );
  if (!row) throw notFound("Resource");
  return row;
}

async function findBooking(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.id, id), eq(bookings.workspaceId, workspaceId), isNull(bookings.deletedAt)));
  if (!row) throw notFound("Booking");
  return row;
}

async function userNames(db: Executor, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map<string, string>();
  const rows = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function describeResources(db: Executor, rows: ResourceRow[]) {
  const assetIds = [...new Set(rows.map((r) => r.assetId).filter((v): v is string => !!v))];
  const linked = assetIds.length
    ? await db
        .select({
          id: assets.id,
          kind: assets.kind,
          code: assets.code,
          name: assets.name,
          status: assets.status,
        })
        .from(assets)
        .where(inArray(assets.id, assetIds))
    : [];
  const byId = new Map(linked.map((a) => [a.id, a]));
  return rows.map(({ workspaceId: _ws, deletedAt: _d, ...row }) => ({
    ...row,
    asset: row.assetId ? (byId.get(row.assetId) ?? null) : null,
  }));
}

type BookingWithResource = BookingRow & { resourceName: string; resourceKind: ResourceRow["kind"] };

async function describeBookings(db: Executor, rows: BookingWithResource[]) {
  const names = await userNames(
    db,
    rows.flatMap((r) => [r.bookedBy, r.createdBy, r.decidedBy, r.cancelledBy, ...r.attendeeIds]),
  );
  const meetingIds = [...new Set(rows.map((r) => r.meetingId).filter((v): v is string => !!v))];
  const linked = meetingIds.length
    ? await db
        .select({
          id: meetings.id,
          title: meetings.title,
          startsAt: meetings.startsAt,
          endsAt: meetings.endsAt,
          status: meetings.status,
        })
        .from(meetings)
        .where(and(inArray(meetings.id, meetingIds), isNull(meetings.deletedAt)))
    : [];
  const meetingById = new Map(linked.map((m) => [m.id, m]));
  return rows.map(({ workspaceId: _ws, deletedAt: _d, ...row }) => ({
    ...row,
    bookedByName: row.bookedBy ? (names.get(row.bookedBy) ?? null) : null,
    createdByName: row.createdBy ? (names.get(row.createdBy) ?? null) : null,
    decidedByName: row.decidedBy ? (names.get(row.decidedBy) ?? null) : null,
    cancelledByName: row.cancelledBy ? (names.get(row.cancelledBy) ?? null) : null,
    attendees: row.attendeeIds.map((id) => ({ id, name: names.get(id) ?? null })),
    meeting: row.meetingId ? (meetingById.get(row.meetingId) ?? null) : null,
  }));
}

const bookingWithResource = {
  booking: bookings,
  resourceName: bookingResources.name,
  resourceKind: bookingResources.kind,
};
const flatten = (rows: { booking: BookingRow; resourceName: string; resourceKind: ResourceRow["kind"] }[]) =>
  rows.map((r) => ({ ...r.booking, resourceName: r.resourceName, resourceKind: r.resourceKind }));

async function loadDescribed(db: Executor, workspaceId: string, id: string) {
  const rows = await db
    .select(bookingWithResource)
    .from(bookings)
    .innerJoin(bookingResources, eq(bookingResources.id, bookings.resourceId))
    .where(and(eq(bookings.id, id), eq(bookings.workspaceId, workspaceId), isNull(bookings.deletedAt)));
  if (!rows.length) throw notFound("Booking");
  const [described] = await describeBookings(db, flatten(rows));
  return described!;
}

// ─── Resources ───────────────────────────────────────────────────────────────

export async function listBookingResources(
  db: Database,
  workspaceId: string,
  query: BookingResourceListQuery,
) {
  const where: (SQL | undefined)[] = [
    eq(bookingResources.workspaceId, workspaceId),
    isNull(bookingResources.deletedAt),
  ];
  if (query.kind) where.push(eq(bookingResources.kind, query.kind));
  if (query.status !== "all") where.push(eq(bookingResources.status, query.status));
  if (query.q) {
    const pattern = like(query.q);
    where.push(
      or(
        ...[bookingResources.name, bookingResources.location, bookingResources.description].map(
          (column) => sql`${column} ilike ${pattern} escape '!'`,
        ),
      ),
    );
  }
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(bookingResources)
      .where(and(...where))
      .orderBy(asc(bookingResources.kind), asc(bookingResources.name), asc(bookingResources.id))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(bookingResources)
      .where(and(...where)),
  ]);
  return {
    resources: await describeResources(db, rows),
    total: total?.n ?? 0,
    limit: query.limit,
    offset: query.offset,
  };
}

export async function getBookingResource(db: Executor, workspaceId: string, id: string) {
  const row = await findResource(db, workspaceId, id);
  const [described] = await describeResources(db, [row]);
  return described!;
}

/** The asset must be a live, active asset of the workspace, and not already a resource. */
async function assertAssetFree(db: Executor, workspaceId: string, assetId: string, exceptId?: string) {
  const asset = await findAsset(db, workspaceId, assetId);
  if (asset.status === "archived")
    throw new ApiError(409, "asset_archived", "That asset is archived in the asset register");
  const [taken] = await db
    .select({ id: bookingResources.id, name: bookingResources.name })
    .from(bookingResources)
    .where(
      and(
        eq(bookingResources.workspaceId, workspaceId),
        eq(bookingResources.assetId, assetId),
        isNull(bookingResources.deletedAt),
        exceptId ? ne(bookingResources.id, exceptId) : undefined,
      ),
    );
  if (taken) throw new ApiError(409, "asset_taken", `That asset is already bookable as "${taken.name}"`);
}

export async function createBookingResource(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: BookingResourceCreateInput,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    if (input.assetId) await assertAssetFree(tx, workspaceId, input.assetId);
    const { id, ...fields } = input;
    const [created] = await tx
      .insert(bookingResources)
      .values({ ...(id ? { id } : {}), ...fields, workspaceId, createdBy: actorId })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [resourceChange(created!)]);
    return created!;
  });
  return getBookingResource(db, workspaceId, row.id);
}

export async function updateBookingResource(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: BookingResourceUpdateInput,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const resource = await findResource(tx, workspaceId, id);
    const { expectedRevision, ...patch } = input;
    if (expectedRevision !== undefined && expectedRevision !== resource.revision)
      throw new ApiError(
        409,
        "resource_changed",
        "This resource changed since you opened it; reload and try again",
      );
    const min =
      patch.minDurationMinutes !== undefined ? patch.minDurationMinutes : resource.minDurationMinutes;
    const max =
      patch.maxDurationMinutes !== undefined ? patch.maxDurationMinutes : resource.maxDurationMinutes;
    if (min != null && max != null && min > max)
      throw badRequest("The shortest booking can't be longer than the longest");
    if (patch.assetId && patch.assetId !== resource.assetId)
      await assertAssetFree(tx, workspaceId, patch.assetId, id);
    const [updated] = await tx
      .update(bookingResources)
      .set({ ...patch, revision: resource.revision + 1 })
      .where(eq(bookingResources.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [resourceChange(updated!)]);
  });
  return getBookingResource(db, workspaceId, id);
}

/** Archives or restores a resource. Existing bookings stay; nothing new can be booked while archived. */
export async function setBookingResourceStatus(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  status: BookingResourceStatus,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const resource = await findResource(tx, workspaceId, id);
    if (resource.status === status) return;
    if (status === "active" && resource.assetId) await assertAssetFree(tx, workspaceId, resource.assetId, id);
    const [updated] = await tx
      .update(bookingResources)
      .set({ status, revision: resource.revision + 1 })
      .where(eq(bookingResources.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [resourceChange(updated!)]);
  });
  return getBookingResource(db, workspaceId, id);
}

// ─── Reading bookings ───────────────────────────────────────────────────────

const holding = inArray(bookings.status, ["pending", "confirmed"]);

export async function listBookings(
  db: Database,
  workspaceId: string,
  viewer: BookingViewer,
  query: BookingListQuery,
) {
  if (query.awaitingDecision && !viewer.canManage)
    throw new ApiError(403, "module_forbidden", "Only booking managers approve bookings");
  const where: (SQL | undefined)[] = [eq(bookings.workspaceId, workspaceId), isNull(bookings.deletedAt)];
  if (query.resourceId) where.push(eq(bookings.resourceId, query.resourceId));
  if (query.kind) where.push(eq(bookingResources.kind, query.kind));
  if (query.from) where.push(gt(bookings.endsAt, new Date(query.from)));
  if (query.to) where.push(lt(bookings.startsAt, new Date(query.to)));
  if (query.mine)
    where.push(
      or(
        eq(bookings.bookedBy, viewer.id),
        eq(bookings.createdBy, viewer.id),
        sql`${viewer.id}::uuid = any(${bookings.attendeeIds})`,
      ),
    );
  if (query.awaitingDecision) where.push(eq(bookings.status, "pending"));
  if (query.status === "active") where.push(holding);
  else if (query.status) where.push(eq(bookings.status, query.status));
  if (query.q) {
    const pattern = like(query.q);
    where.push(
      or(
        sql`${bookings.title} ilike ${pattern} escape '!'`,
        sql`${bookings.notes} ilike ${pattern} escape '!'`,
        sql`${bookingResources.name} ilike ${pattern} escape '!'`,
      ),
    );
  }
  const order =
    query.order === "desc"
      ? [desc(bookings.startsAt), desc(bookings.id)]
      : [asc(bookings.startsAt), asc(bookings.id)];
  const [rows, [total]] = await Promise.all([
    db
      .select(bookingWithResource)
      .from(bookings)
      .innerJoin(bookingResources, eq(bookingResources.id, bookings.resourceId))
      .where(and(...where))
      .orderBy(...order)
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(bookings)
      .innerJoin(bookingResources, eq(bookingResources.id, bookings.resourceId))
      .where(and(...where)),
  ]);
  return {
    bookings: await describeBookings(db, flatten(rows)),
    total: total?.n ?? 0,
    limit: query.limit,
    offset: query.offset,
  };
}

export async function getBooking(db: Executor, workspaceId: string, id: string) {
  return loadDescribed(db, workspaceId, id);
}

/** Active resources (of a kind, or one) and their pending and confirmed bookings in a range. */
export async function bookingTimeline(db: Database, workspaceId: string, query: BookingTimelineQuery) {
  const from = new Date(query.from);
  const to = new Date(query.to);
  const resources = await db
    .select()
    .from(bookingResources)
    .where(
      and(
        eq(bookingResources.workspaceId, workspaceId),
        isNull(bookingResources.deletedAt),
        query.resourceId ? eq(bookingResources.id, query.resourceId) : eq(bookingResources.status, "active"),
        query.kind ? eq(bookingResources.kind, query.kind) : undefined,
      ),
    )
    .orderBy(asc(bookingResources.name), asc(bookingResources.id))
    .limit(500);
  if (query.resourceId && !resources.length) throw notFound("Resource");
  const ids = resources.map((r) => r.id);
  const rows = ids.length
    ? await db
        .select({
          id: bookings.id,
          resourceId: bookings.resourceId,
          title: bookings.title,
          startsAt: bookings.startsAt,
          endsAt: bookings.endsAt,
          status: bookings.status,
          bookedBy: bookings.bookedBy,
          createdBy: bookings.createdBy,
          revision: bookings.revision,
        })
        .from(bookings)
        .where(
          and(
            inArray(bookings.resourceId, ids),
            isNull(bookings.deletedAt),
            holding,
            lt(bookings.startsAt, to),
            gt(bookings.endsAt, from),
          ),
        )
        .orderBy(asc(bookings.startsAt))
        .limit(5000)
    : [];
  const names = await userNames(
    db,
    rows.map((r) => r.bookedBy),
  );
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    resources: await describeResources(db, resources),
    bookings: rows.map((r) => ({ ...r, bookedByName: r.bookedBy ? (names.get(r.bookedBy) ?? null) : null })),
  };
}

/**
 * Free time for one resource, or every active resource of a kind (with enough capacity). Starts no
 * earlier than now, and for a resource with a booking window no later than the window allows.
 * Each slot is a whole free stretch at least `durationMinutes` long, with the buffer kept.
 */
export async function findFreeBookingSlots(
  db: Database,
  workspaceId: string,
  query: BookingFreeSlotsQuery,
  now = new Date(),
) {
  const resources = await db
    .select()
    .from(bookingResources)
    .where(
      and(
        eq(bookingResources.workspaceId, workspaceId),
        isNull(bookingResources.deletedAt),
        eq(bookingResources.status, "active"),
        query.resourceId ? eq(bookingResources.id, query.resourceId) : undefined,
        query.kind ? eq(bookingResources.kind, query.kind) : undefined,
        query.minCapacity
          ? sql`coalesce(${bookingResources.capacity}, 0) >= ${query.minCapacity}`
          : undefined,
      ),
    )
    .orderBy(asc(bookingResources.name), asc(bookingResources.id))
    .limit(200);
  if (query.resourceId && !resources.length) throw notFound("Resource");
  const from = new Date(Math.max(Date.parse(query.from), now.getTime()));
  const to = new Date(query.to);
  const maxBuffer = Math.max(0, ...resources.map((r) => r.bufferMinutes));
  const busy = resources.length
    ? await db
        .select({ resourceId: bookings.resourceId, startsAt: bookings.startsAt, endsAt: bookings.endsAt })
        .from(bookings)
        .where(
          and(
            inArray(
              bookings.resourceId,
              resources.map((r) => r.id),
            ),
            isNull(bookings.deletedAt),
            holding,
            lt(bookings.startsAt, new Date(to.getTime() + minutesMs(maxBuffer))),
            gt(bookings.endsAt, new Date(from.getTime() - minutesMs(maxBuffer))),
          ),
        )
    : [];
  const results = [];
  for (const resource of resources) {
    if (resource.maxDurationMinutes != null && query.durationMinutes > resource.maxDurationMinutes) continue;
    const until =
      resource.maxAdvanceDays != null
        ? new Date(Math.min(to.getTime(), now.getTime() + resource.maxAdvanceDays * 86_400_000))
        : to;
    if (until.getTime() <= from.getTime()) continue;
    const slots = freeBookingSlots(
      busy.filter((b) => b.resourceId === resource.id),
      { from, to: until },
      Math.max(query.durationMinutes, resource.minDurationMinutes ?? 0),
      resource.bufferMinutes,
    ).slice(0, query.limit);
    if (!slots.length) continue;
    results.push({
      resource: {
        id: resource.id,
        name: resource.name,
        kind: resource.kind,
        capacity: resource.capacity,
        location: resource.location,
        requiresApproval: resource.requiresApproval,
        bufferMinutes: resource.bufferMinutes,
      },
      slots: slots.map((s) => ({ startsAt: s.startsAt.toISOString(), endsAt: s.endsAt.toISOString() })),
    });
  }
  return { from: from.toISOString(), to: to.toISOString(), durationMinutes: query.durationMinutes, results };
}

// ─── Writing bookings ───────────────────────────────────────────────────────

/** The per-resource lock the overlap trigger also takes. Callers hold the workspace lock first. */
async function lockResources(tx: Transaction, resourceIds: string[]) {
  for (const id of [...new Set(resourceIds)].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`knotworking:bookings:${id}`}, 0))`);
  }
}

/** Refuses a time that breaks the resource's rules, or comes within its buffer of another booking. */
async function assertSlot(
  tx: Transaction,
  resource: ResourceRow,
  slot: { startsAt: Date; endsAt: Date },
  exempt: boolean,
  now: Date,
  exceptId?: string,
) {
  if (resource.status !== "active")
    throw new ApiError(409, "resource_archived", "This resource is archived and can't be booked");
  const problem = bookingRuleProblem(resource, slot, now, exempt);
  if (problem) throw new ApiError(409, `booking_${problem.code}`, problem.message);
  const buffer = minutesMs(resource.bufferMinutes);
  const [clash] = await tx
    .select({ id: bookings.id, title: bookings.title, startsAt: bookings.startsAt, endsAt: bookings.endsAt })
    .from(bookings)
    .where(
      and(
        eq(bookings.resourceId, resource.id),
        isNull(bookings.deletedAt),
        holding,
        lt(bookings.startsAt, new Date(slot.endsAt.getTime() + buffer)),
        gt(bookings.endsAt, new Date(slot.startsAt.getTime() - buffer)),
        exceptId ? ne(bookings.id, exceptId) : undefined,
      ),
    )
    .orderBy(asc(bookings.startsAt))
    .limit(1);
  if (clash) throw conflict(clash);
}

async function assertMembers(db: Executor, workspaceId: string, ids: string[], what: string) {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return;
  const rows = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        inArray(workspaceMembers.userId, wanted),
        isNull(workspaceMembers.deletedAt),
      ),
    );
  if (rows.length !== wanted.length) throw badRequest(`${what} must be members of this workspace`);
}

async function assertMeeting(db: Executor, workspaceId: string, meetingId: string) {
  const [row] = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(
      and(eq(meetings.id, meetingId), eq(meetings.workspaceId, workspaceId), isNull(meetings.deletedAt)),
    );
  if (!row) throw notFound("Meeting");
}

/** Who hears about a booking: members who can still read bookings (and, for decisions, manage). */
async function bookingAudience(tx: Executor, workspaceId: string, active: readonly ModuleId[]) {
  const access = await memberAccess(tx, workspaceId, active);
  return {
    canRead: (id: string) => hasModuleLevel(access.get(id)?.bookings, "read"),
    managers: [...access].filter(([, levels]) => hasModuleLevel(levels.bookings, "manage")).map(([id]) => id),
  };
}

const notificationData = (row: BookingRow, resource: Pick<ResourceRow, "name">) => ({
  subjectId: row.id,
  title: row.title,
  resourceName: resource.name,
  startsAt: row.startsAt.toISOString(),
});

async function notifyApprovalNeeded(
  tx: Transaction,
  workspaceId: string,
  actorId: string,
  active: readonly ModuleId[],
  row: BookingRow,
  resource: ResourceRow,
) {
  const { managers } = await bookingAudience(tx, workspaceId, active);
  return insertNotifications(
    tx,
    workspaceId,
    actorId,
    managers
      .filter((id) => id !== actorId)
      .map((userId) => ({
        userId,
        type: "booking_approval_requested",
        module: "bookings",
        data: notificationData(row, resource),
        dedupeKey: `booking-approval:${row.id}:${row.revision}`,
      })),
  );
}

export async function createBooking(
  db: Database,
  workspaceId: string,
  viewer: BookingViewer,
  active: readonly ModuleId[],
  input: BookingCreateInput,
  onNotified: NotifiedCallback,
  now = new Date(),
) {
  const bookedBy = input.bookedById ?? viewer.id;
  if (bookedBy !== viewer.id && !viewer.canManage)
    throw new ApiError(403, "module_forbidden", "Only booking managers can book for someone else");
  let notified: NotificationRow[] = [];
  const id = await guardOverlap(() =>
    db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      const resource = await findResource(tx, workspaceId, input.resourceId);
      await lockResources(tx, [resource.id]);
      const slot = { startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt) };
      await assertSlot(tx, resource, slot, viewer.canManage, now);
      await assertMembers(tx, workspaceId, [bookedBy], "The booker");
      await assertMembers(tx, workspaceId, input.attendeeIds, "Attendees");
      if (input.meetingId) await assertMeeting(tx, workspaceId, input.meetingId);
      const status: BookingStatus = resource.requiresApproval && !viewer.canManage ? "pending" : "confirmed";
      const [created] = await tx
        .insert(bookings)
        .values({
          ...(input.id ? { id: input.id } : {}),
          workspaceId,
          resourceId: resource.id,
          title: input.title,
          ...slot,
          bookedBy,
          createdBy: viewer.id,
          attendeeIds: [...new Set(input.attendeeIds)].filter((a) => a !== bookedBy),
          notes: input.notes ?? null,
          meetingId: input.meetingId ?? null,
          status,
        })
        .returning();
      await recordChanges(tx, workspaceId, viewer.id, [bookingChange(created!)]);
      if (status === "pending")
        notified = await notifyApprovalNeeded(tx, workspaceId, viewer.id, active, created!, resource);
      return created!.id;
    }),
  );
  if (notified.length) onNotified(notified);
  return getBooking(db, workspaceId, id);
}

const mayChange = (row: BookingRow, viewer: BookingViewer) =>
  viewer.canManage || row.bookedBy === viewer.id || row.createdBy === viewer.id;

export async function updateBooking(
  db: Database,
  workspaceId: string,
  viewer: BookingViewer,
  active: readonly ModuleId[],
  id: string,
  input: BookingUpdateInput,
  onNotified: NotifiedCallback,
  now = new Date(),
) {
  let notified: NotificationRow[] = [];
  await guardOverlap(() =>
    db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      const row = await findBooking(tx, workspaceId, id);
      if (!mayChange(row, viewer))
        throw new ApiError(
          403,
          "module_forbidden",
          "Only the booker or a booking manager can change this booking",
        );
      if (!bookingHoldsSlot(row.status))
        throw new ApiError(409, "booking_closed", "A rejected or cancelled booking can't be changed");
      const { expectedRevision, ...patch } = input;
      if (expectedRevision !== undefined && expectedRevision !== row.revision)
        throw new ApiError(
          409,
          "booking_changed",
          "This booking changed since you opened it; reload and try again",
        );
      const startsAt = patch.startsAt ? new Date(patch.startsAt) : row.startsAt;
      const endsAt = patch.endsAt ? new Date(patch.endsAt) : row.endsAt;
      if (endsAt.getTime() <= startsAt.getTime()) throw badRequest("A booking must end after it starts");
      const resourceId = patch.resourceId ?? row.resourceId;
      const moved =
        resourceId !== row.resourceId ||
        startsAt.getTime() !== row.startsAt.getTime() ||
        endsAt.getTime() !== row.endsAt.getTime();
      const resource = await findResource(tx, workspaceId, resourceId);
      let status = row.status;
      if (moved) {
        await lockResources(tx, [row.resourceId, resourceId]);
        await assertSlot(tx, resource, { startsAt, endsAt }, viewer.canManage, now, row.id);
        // A move by someone who can't approve needs approving again.
        if (resource.requiresApproval && !viewer.canManage) status = "pending";
        else if (!resource.requiresApproval && status === "pending") status = "confirmed";
      }
      if (patch.attendeeIds) await assertMembers(tx, workspaceId, patch.attendeeIds, "Attendees");
      if (patch.meetingId) await assertMeeting(tx, workspaceId, patch.meetingId);
      const [updated] = await tx
        .update(bookings)
        .set({
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
          ...(patch.meetingId !== undefined ? { meetingId: patch.meetingId } : {}),
          ...(patch.attendeeIds
            ? { attendeeIds: [...new Set(patch.attendeeIds)].filter((a) => a !== row.bookedBy) }
            : {}),
          resourceId,
          startsAt,
          endsAt,
          status,
          ...(status !== row.status ? { decidedBy: null, decidedAt: null, decisionNote: null } : {}),
          revision: row.revision + 1,
        })
        .where(eq(bookings.id, id))
        .returning();
      await recordChanges(tx, workspaceId, viewer.id, [bookingChange(updated!)]);
      if (status === "pending" && moved)
        notified = await notifyApprovalNeeded(tx, workspaceId, viewer.id, active, updated!, resource);
    }),
  );
  if (notified.length) onNotified(notified);
  return getBooking(db, workspaceId, id);
}

export async function cancelBooking(
  db: Database,
  workspaceId: string,
  viewer: BookingViewer,
  active: readonly ModuleId[],
  id: string,
  input: BookingCancelInput,
  onNotified: NotifiedCallback,
) {
  let notified: NotificationRow[] = [];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findBooking(tx, workspaceId, id);
    if (!mayChange(row, viewer))
      throw new ApiError(
        403,
        "module_forbidden",
        "Only the booker or a booking manager can cancel this booking",
      );
    if (!bookingHoldsSlot(row.status))
      throw new ApiError(409, "booking_closed", "This booking is already rejected or cancelled");
    const [updated] = await tx
      .update(bookings)
      .set({
        status: "cancelled",
        cancelledBy: viewer.id,
        cancelledAt: new Date(),
        cancelReason: input.reason ?? null,
        revision: row.revision + 1,
      })
      .where(eq(bookings.id, id))
      .returning();
    await recordChanges(tx, workspaceId, viewer.id, [bookingChange(updated!)]);
    const resource = await findResource(tx, workspaceId, row.resourceId);
    const { canRead } = await bookingAudience(tx, workspaceId, active);
    const recipients = [...new Set([row.bookedBy, row.createdBy, ...row.attendeeIds])].filter(
      (u): u is string => !!u && u !== viewer.id && canRead(u),
    );
    // Nobody else needs telling when people cancel their own booking, except its attendees.
    const drafts: NotificationDraft[] = recipients
      .filter((u) => row.bookedBy !== viewer.id || row.attendeeIds.includes(u))
      .map((userId) => ({
        userId,
        type: "booking_cancelled",
        module: "bookings",
        data: { ...notificationData(updated!, resource), snippet: input.reason ?? undefined },
      }));
    notified = await insertNotifications(tx, workspaceId, viewer.id, drafts);
  });
  if (notified.length) onNotified(notified);
  return getBooking(db, workspaceId, id);
}

/** Approves (`confirmed`) or rejects a pending booking. Managers only; the route makes it a person's act. */
export async function decideBooking(
  db: Database,
  workspaceId: string,
  actorId: string,
  active: readonly ModuleId[],
  id: string,
  decision: "confirmed" | "rejected",
  input: BookingDecisionInput,
  onNotified: NotifiedCallback,
  now = new Date(),
) {
  let notified: NotificationRow[] = [];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findBooking(tx, workspaceId, id);
    if (row.status !== "pending")
      throw new ApiError(409, "already_decided", "This booking isn't waiting for approval");
    if (decision === "confirmed" && row.endsAt.getTime() <= now.getTime())
      throw new ApiError(409, "booking_ended", "This booking has already ended");
    const [updated] = await tx
      .update(bookings)
      .set({
        status: decision,
        decidedBy: actorId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
        revision: row.revision + 1,
      })
      .where(eq(bookings.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [bookingChange(updated!)]);
    const resource = await findResource(tx, workspaceId, row.resourceId);
    const { canRead } = await bookingAudience(tx, workspaceId, active);
    const recipients = [...new Set([row.bookedBy, row.createdBy])].filter(
      (u): u is string => !!u && u !== actorId && canRead(u),
    );
    notified = await insertNotifications(
      tx,
      workspaceId,
      actorId,
      recipients.map((userId) => ({
        userId,
        type: "booking_decided",
        module: "bookings",
        data: {
          ...notificationData(updated!, resource),
          stateName: decision,
          snippet: input.note ?? undefined,
        },
      })),
    );
  });
  if (notified.length) onNotified(notified);
  return getBooking(db, workspaceId, id);
}
