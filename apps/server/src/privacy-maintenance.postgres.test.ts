import { newId } from "@knotworking/core";
import {
  attendanceVisits,
  createDb,
  migrateDb,
  recruitmentApplications,
  recruitmentCandidates,
  recruitmentOpenings,
  recruitmentOpeningStages,
  recruitmentSettings,
  workspaces,
} from "@knotworking/db";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { runPrivacyMaintenance } from "./services/privacy-maintenance";

const DAY = 86_400_000;

/** Two API processes (two connection pools) on one database. Synthetic rows in a throwaway workspace. */
describe.skipIf(!process.env.TEST_POSTGRES_URL)("privacy maintenance on Postgres", () => {
  it("lets two workers share a backlog without processing anything twice", async () => {
    const first = createDb(process.env.TEST_POSTGRES_URL);
    const second = createDb(process.env.TEST_POSTGRES_URL);
    const workspaceId = newId();
    try {
      await migrateDb(first);
      const db = first.db;
      const [ws] = await db
        .insert(workspaces)
        .values({ id: workspaceId, slug: `privacy-${workspaceId.slice(-12)}`, name: "Privacy test" })
        .returning();
      const old = new Date(Date.now() - 30 * 31 * DAY);
      const visits = Array.from({ length: 1500 }, (_, i) => ({
        workspaceId,
        facilityId: ws!.primaryFacilityId,
        firstName: "Synthetic",
        lastName: `Visitor${i}`,
        signedInAt: new Date(old.getTime() - i),
      }));
      for (let i = 0; i < visits.length; i += 500)
        await db.insert(attendanceVisits).values(visits.slice(i, i + 500));
      await db.insert(recruitmentSettings).values({
        workspaceId,
        stageTemplate: [{ name: "Applied", kind: "active" }],
        rejectedRetentionMonths: 1,
      });
      const [opening] = await db
        .insert(recruitmentOpenings)
        .values({ workspaceId, title: "Synthetic role", employmentType: "full_time" })
        .returning();
      const [stage] = await db
        .insert(recruitmentOpeningStages)
        .values({ workspaceId, openingId: opening!.id, name: "Applied", position: 0 })
        .returning();
      const candidates = Array.from({ length: 120 }, (_, i) => ({
        id: newId(),
        workspaceId,
        firstName: `Synthetic${i}`,
        lastName: "Candidate",
        createdAt: old,
      }));
      await db.insert(recruitmentCandidates).values(candidates);
      await db.insert(recruitmentApplications).values(
        candidates.map((c, i) => ({
          workspaceId,
          openingId: opening!.id,
          stageId: stage!.id,
          candidateId: c.id,
          status: i < 5 ? ("hired" as const) : ("rejected" as const),
          closedAt: old,
        })),
      );

      // While another process holds the workspace, this one skips it and changes nothing.
      await second.db.transaction(async (tx) => {
        const key = `knotworking:privacy-maintenance:${workspaceId}`;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        const skipped = await runPrivacyMaintenance(db, { workspaceId });
        expect(skipped).toMatchObject({ busy: 1, visits: 0, candidates: 0 });
      });

      const options = { workspaceId, visitorBatch: 50, candidateBatch: 5 };
      const reports = await Promise.all([
        runPrivacyMaintenance(first.db, options),
        runPrivacyMaintenance(second.db, options),
      ]);
      // A worker that met the other's lock stops for this pass; a third pass finishes anything left.
      const third = await runPrivacyMaintenance(db, options);
      const total = (k: "visits" | "candidates") => [...reports, third].reduce((n, r) => n + r[k], 0);
      expect(total("visits")).toBe(1500);
      expect(total("candidates")).toBe(115);
      expect(
        await db
          .select({ id: attendanceVisits.id })
          .from(attendanceVisits)
          .where(eq(attendanceVisits.workspaceId, workspaceId)),
      ).toEqual([]);
      const rows = await db
        .select({
          revision: recruitmentCandidates.revision,
          anonymisedAt: recruitmentCandidates.anonymisedAt,
        })
        .from(recruitmentCandidates)
        .where(eq(recruitmentCandidates.workspaceId, workspaceId));
      // Erased exactly once (one revision bump); hired candidates untouched.
      expect(rows.filter((r) => r.anonymisedAt).map((r) => r.revision)).toEqual(Array(115).fill(2));
      expect(rows.filter((r) => !r.anonymisedAt).map((r) => r.revision)).toEqual(Array(5).fill(1));
    } finally {
      try {
        await first.db.execute(sql`delete from recruitment_applications where workspace_id = ${workspaceId}`);
        await first.db.execute(
          sql`delete from recruitment_opening_stages where workspace_id = ${workspaceId}`,
        );
        await first.db.execute(sql`delete from recruitment_openings where workspace_id = ${workspaceId}`);
        await first.db.execute(sql`delete from recruitment_candidates where workspace_id = ${workspaceId}`);
        await first.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      } finally {
        await Promise.all([first.close(), second.close()]);
      }
    }
  }, 120_000);
});
