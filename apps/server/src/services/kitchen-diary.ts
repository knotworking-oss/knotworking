import { createHash } from "node:crypto";
import {
  ALL_FACILITIES,
  todayInZone,
  type FacilityAccess,
  type kitchenChecksSchema,
  type kitchenProbeSchema,
  type kitchenReviewSchema,
} from "@knotworking/core";
import {
  kitchenDays,
  kitchenProbes,
  kitchenReviews,
  lockWorkspaceLog,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, desc, eq } from "drizzle-orm";
import type { z } from "zod";
import { ApiError, badRequest } from "../errors";
import { assertFacilityAccess } from "../middleware/facilities";
import { getChecklistCheck } from "./checklists";
import { facilityZone, readFacility } from "./facility-time";
import { chooseNewFacility } from "./production-facilities";

/**
 * The kitchen diary: one per outlet (facility) per day (docs/plans/multi-site.md, phase 3). The
 * day is the calendar day in the facility's time zone; the linked opening and closing checks and
 * the probe readings must be at the same facility.
 */

type Actor = { id: string; name: string };
/** The caller's facility scope and the facility asked for (if any). */
export type KitchenScope = { access?: FacilityAccess; facilityId?: string | null | undefined };

/** The facility a read is for: the one named (if visible) or the caller's. */
export const kitchenReadFacility = (db: Executor, ws: string, actorId: string, scope: KitchenScope) =>
  readFacility(db, ws, actorId, scope.access ?? ALL_FACILITIES, scope.facilityId);

/** The facility a write is for: named (writable, active) or the caller's only writable one. */
const kitchenWriteFacility = (tx: Executor, ws: string, actorId: string, scope: KitchenScope) =>
  chooseNewFacility(tx, ws, actorId, scope.access ?? ALL_FACILITIES, scope.facilityId, "kitchen diary");
type Check = Awaited<ReturnType<typeof getChecklistCheck>>;

async function evidenceFor(db: Executor, ws: string, facilityId: string, day: string) {
  const [record] = await db
    .select()
    .from(kitchenDays)
    .where(
      and(eq(kitchenDays.workspaceId, ws), eq(kitchenDays.facilityId, facilityId), eq(kitchenDays.day, day)),
    );
  const check = (id: string | null | undefined) => (id ? getChecklistCheck(db, ws, id, "general") : null);
  const [opening, closing, probes] = await Promise.all([
    check(record?.openingId),
    check(record?.closingId),
    db
      .select()
      .from(kitchenProbes)
      .where(
        and(
          eq(kitchenProbes.workspaceId, ws),
          eq(kitchenProbes.facilityId, facilityId),
          eq(kitchenProbes.day, day),
        ),
      )
      .orderBy(asc(kitchenProbes.measuredAt), asc(kitchenProbes.id)),
  ]);
  const snapshotCheck = (entry: Check | null) =>
    entry && {
      id: entry.id,
      templateName: entry.templateName,
      performedAt: entry.performedAt.toISOString(),
      performedByName: entry.performedByName,
      outcome: entry.outcome,
      note: entry.note,
      correctedByCheckId: entry.correctedByCheckId,
      results: entry.results.map(({ prompt, result, note }) => ({ prompt, result, note })),
    };
  const readings = probes.map(({ id, subject, celsius, measuredAt, recordedAt, recordedByName, note }) => ({
    id,
    subject,
    celsius,
    measuredAt: measuredAt.toISOString(),
    recordedAt: recordedAt.toISOString(),
    recordedByName,
    note,
  }));
  const snapshot = { opening: snapshotCheck(opening), closing: snapshotCheck(closing), probes: readings };
  const checkKey = (entry: Check | null) => entry && [entry.id, entry.correctedByCheckId];
  const evidence = createHash("sha256")
    .update(JSON.stringify([checkKey(opening), checkKey(closing), readings.map(({ id }) => id)]))
    .digest("hex");
  const ready =
    !!opening &&
    !!closing &&
    opening.id !== closing.id &&
    !opening.correctedByCheckId &&
    !closing.correctedByCheckId;
  return { snapshot, evidence, ready };
}

export async function getKitchenDay(
  db: Database,
  ws: string,
  actorId: string,
  scope: KitchenScope,
  day?: string,
) {
  return db.transaction(
    async (tx) => {
      const facilityId = await kitchenReadFacility(tx, ws, actorId, scope);
      day ??= todayInZone(await facilityZone(tx, ws, facilityId));
      const data = await evidenceFor(tx, ws, facilityId, day);
      const reviews = await tx
        .select({
          id: kitchenReviews.id,
          evidence: kitchenReviews.evidence,
          reviewedAt: kitchenReviews.reviewedAt,
          reviewedByName: kitchenReviews.reviewedByName,
          note: kitchenReviews.note,
        })
        .from(kitchenReviews)
        .where(
          and(
            eq(kitchenReviews.workspaceId, ws),
            eq(kitchenReviews.facilityId, facilityId),
            eq(kitchenReviews.day, day),
          ),
        )
        .orderBy(desc(kitchenReviews.reviewedAt), desc(kitchenReviews.id))
        .limit(100);
      return {
        day,
        facilityId,
        ...data,
        reviews,
        reviewed: data.ready && reviews[0]?.evidence === data.evidence,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function getKitchenReview(
  db: Database,
  ws: string,
  day: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [review] = await db
    .select()
    .from(kitchenReviews)
    .where(and(eq(kitchenReviews.workspaceId, ws), eq(kitchenReviews.day, day), eq(kitchenReviews.id, id)));
  if (!review) return undefined;
  assertFacilityAccess(access, review.facilityId, "read", "Kitchen review");
  return review;
}

export async function setKitchenChecks(
  db: Database,
  ws: string,
  actorId: string,
  access: FacilityAccess | undefined,
  day: string,
  input: z.infer<typeof kitchenChecksSchema>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, ws);
    const { evidence, facilityId: requested, ...links } = input;
    const facilityId = await kitchenWriteFacility(tx, ws, actorId, { access, facilityId: requested });
    if ((await evidenceFor(tx, ws, facilityId, day)).evidence !== evidence) {
      throw new ApiError(
        409,
        "evidence_changed",
        "Refresh the kitchen day before changing its linked checks",
      );
    }
    const zone = await facilityZone(tx, ws, facilityId);
    const now = new Date();
    const linked = new Set<string>();
    for (const id of [links.openingId, links.closingId]) {
      if (!id) continue;
      const check = await getChecklistCheck(tx, ws, id, "general");
      if (linked.has(check.id)) throw badRequest("Choose distinct opening and closing checks");
      linked.add(check.id);
      if (check.facilityId !== facilityId) {
        throw badRequest("Choose a checklist result performed at this facility");
      }
      if (
        check.correctedByCheckId ||
        check.performedAt > now ||
        todayInZone(zone, check.performedAt) !== day
      ) {
        throw badRequest("Choose a current checklist result performed on this kitchen day");
      }
    }
    await tx
      .insert(kitchenDays)
      .values({ workspaceId: ws, facilityId, day, ...links })
      .onConflictDoUpdate({
        target: [kitchenDays.workspaceId, kitchenDays.facilityId, kitchenDays.day],
        set: links,
      });
    return { ok: true as const };
  });
}

export async function recordKitchenProbe(
  db: Database,
  ws: string,
  actor: Actor,
  access: FacilityAccess | undefined,
  day: string,
  input: z.infer<typeof kitchenProbeSchema>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, ws);
    const facilityId = await kitchenWriteFacility(tx, ws, actor.id, { access, facilityId: input.facilityId });
    const now = new Date();
    const measuredAt = input.measuredAt ? new Date(input.measuredAt) : now;
    if (measuredAt > now || todayInZone(await facilityZone(tx, ws, facilityId), measuredAt) !== day) {
      throw badRequest("The reading must be measured on this kitchen day and cannot be in the future");
    }
    const [probe] = await tx
      .insert(kitchenProbes)
      .values({
        workspaceId: ws,
        facilityId,
        day,
        subject: input.subject,
        celsius: input.celsius,
        measuredAt,
        recordedBy: actor.id,
        recordedByName: actor.name,
        note: input.note,
      })
      .returning({ id: kitchenProbes.id });
    return probe!;
  });
}

export async function reviewKitchenDay(
  db: Database,
  ws: string,
  actor: Actor,
  access: FacilityAccess | undefined,
  day: string,
  input: z.infer<typeof kitchenReviewSchema>,
) {
  return db.transaction(async (tx) => {
    // Checklist corrections take the same lock, so review sees a stable set of evidence.
    await lockWorkspaceLog(tx, ws);
    const facilityId = await kitchenWriteFacility(tx, ws, actor.id, { access, facilityId: input.facilityId });
    const { ready, evidence, snapshot } = await evidenceFor(tx, ws, facilityId, day);
    if (!ready || evidence !== input.evidence) {
      throw new ApiError(
        409,
        "evidence_changed",
        "Refresh and review the current opening and closing checks and probe readings",
      );
    }
    const [latest] = await tx
      .select({ id: kitchenReviews.id, evidence: kitchenReviews.evidence })
      .from(kitchenReviews)
      .where(
        and(
          eq(kitchenReviews.workspaceId, ws),
          eq(kitchenReviews.facilityId, facilityId),
          eq(kitchenReviews.day, day),
        ),
      )
      .orderBy(desc(kitchenReviews.reviewedAt), desc(kitchenReviews.id))
      .limit(1);
    if (latest?.evidence === evidence)
      throw new ApiError(409, "already_reviewed", "This evidence has already been reviewed");
    const [review] = await tx
      .insert(kitchenReviews)
      .values({
        workspaceId: ws,
        facilityId,
        day,
        evidence,
        snapshot,
        note: input.note,
        reviewedBy: actor.id,
        reviewedByName: actor.name,
      })
      .returning({ id: kitchenReviews.id });
    return review!;
  });
}
