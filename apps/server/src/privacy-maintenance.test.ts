import { newId, OFFLINE_REPLAY_MAX_HOURS } from "@knotworking/core";
import {
  attachmentDeletions,
  attachments,
  attendanceKioskRejections,
  attendanceRollCallEntries,
  attendanceRollCalls,
  attendanceSettings,
  attendanceVisits,
  notifications,
  privacyMaintenanceRuns,
  recruitmentApplications,
  recruitmentCandidates,
  recruitmentOpenings,
  recruitmentOpeningStages,
  recruitmentSettings,
  users,
  workspaces,
} from "@knotworking/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sweepDueNotifications } from "./services/notification-sweep";
import { MANUAL_RUNS_PER_MINUTE } from "./routes/privacy-maintenance";
import {
  failureSummary,
  MANUAL_MAX_BATCHES,
  privacyMaintenanceStatus,
  runPrivacyMaintenance,
} from "./services/privacy-maintenance";
import { monthsBefore } from "./services/retention-dates";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const DAY = 86_400_000;

// Pass-through, so the route's run can be made to meet another process's lock (PGlite has one session).
vi.mock("./services/privacy-maintenance", async (importOriginal) => {
  const original = await importOriginal<typeof import("./services/privacy-maintenance")>();
  return { ...original, runPrivacyMaintenance: vi.fn(original.runPrivacyMaintenance) };
});

describe("failureSummary (what a failed pass logs)", () => {
  it("keeps the class and SQLSTATE, never the message", () => {
    const pg = Object.assign(new Error("duplicate key value (email)=(someone@example.test)"), {
      code: "23505",
    });
    expect(failureSummary(pg)).toBe("Error, SQLSTATE 23505");
    const wrapped = Object.assign(new Error("Failed query: ... params: Synthetic Person"), {
      cause: { code: "40P01" },
    });
    expect(failureSummary(wrapped)).toBe("Error, SQLSTATE 40P01");
    expect(failureSummary(new RangeError("Invalid time value"))).toBe("RangeError");
    expect(failureSummary({ name: "x y <script>", code: "not a state" })).toBe("Error");
    expect(failureSummary(null)).toBe("Error");
  });
});

describe("monthsBefore (retention cutoffs at month ends)", () => {
  const at = (iso: string) => new Date(iso);
  it.each([
    ["2026-03-31T12:00:00.000Z", 1, "2026-02-28T12:00:00.000Z"],
    ["2028-03-31T12:00:00.000Z", 1, "2028-02-29T12:00:00.000Z"],
    ["2028-02-29T09:30:00.000Z", 12, "2027-02-28T09:30:00.000Z"],
    ["2028-02-29T09:30:00.000Z", 24, "2026-02-28T09:30:00.000Z"],
    ["2026-01-31T00:00:00.000Z", 1, "2025-12-31T00:00:00.000Z"],
    ["2027-01-31T23:59:59.999Z", 11, "2026-02-28T23:59:59.999Z"],
    ["2026-05-31T00:00:00.000Z", 3, "2026-02-28T00:00:00.000Z"],
  ])("%s less %i months is %s", (now, months, expected) => {
    expect(monthsBefore(at(now), months).toISOString()).toBe(expected);
  });

  it("never lets an offline replay bring back a visitor entry past the shortest retention", () => {
    // Replays older than the window are refused (`replay_too_old`); the shortest period is a month.
    expect(OFFLINE_REPLAY_MAX_HOURS * 3_600_000).toBeLessThan(28 * DAY);
  });
});

describe("privacy maintenance", () => {
  let ctx: TestCtx;
  let userId: string;

  /** An idle workspace: no members signed in, no visits listed, no notification sweep. */
  const idleWorkspace = async (name: string) => {
    const [ws] = await ctx.handle.db
      .insert(workspaces)
      .values({ id: newId(), slug: `${name}-${newId().slice(-8)}`, name })
      .returning();
    return { id: ws!.id, facilityId: ws!.primaryFacilityId };
  };
  const visit = (workspaceId: string, facilityId: string, signedInAt: Date, firstName = "Synthetic") => ({
    id: newId(),
    workspaceId,
    facilityId,
    firstName,
    lastName: "Visitor",
    signedInAt,
  });
  const rejection = (
    workspaceId: string,
    facilityId: string,
    type: string,
    at: Date,
    code = "visitor_not_found",
  ) => ({
    workspaceId,
    facilityId,
    clientId: newId(),
    type,
    at,
    code,
    message: code,
    detail: type.startsWith("visitor") ? "Visitor Synthetic Person" : null,
  });
  const visitorArrived = (workspaceId: string, createdAt: Date) => ({
    workspaceId,
    userId,
    type: "visitor_arrived" as const,
    module: "attendance" as const,
    data: { title: "Synthetic Visitor" },
    createdAt,
  });

  /** A recruitment pipeline with one opening, and the workspace's retention set to `months`. */
  const pipeline = async (workspaceId: string, months: number | null) => {
    await ctx.handle.db.insert(recruitmentSettings).values({
      workspaceId,
      stageTemplate: [{ name: "Applied", kind: "active" }],
      rejectedRetentionMonths: months,
    });
    const [opening] = await ctx.handle.db
      .insert(recruitmentOpenings)
      .values({ workspaceId, title: "Synthetic role", employmentType: "full_time" })
      .returning();
    const [stage] = await ctx.handle.db
      .insert(recruitmentOpeningStages)
      .values({ workspaceId, openingId: opening!.id, name: "Applied", position: 0 })
      .returning();
    return { openingId: opening!.id, stageId: stage!.id };
  };
  const candidates = async (
    workspaceId: string,
    where: { openingId: string; stageId: string },
    n: number,
    status: "active" | "hired" | "rejected" | "withdrawn",
    closedAt: Date | null,
    createdAt = new Date(Date.now() - 1000 * DAY),
  ) => {
    const rows = Array.from({ length: n }, (_, i) => ({
      id: newId(),
      workspaceId,
      firstName: `Synthetic${i}`,
      lastName: status,
      email: `synthetic-${i}-${status}@example.test`,
      createdAt,
    }));
    for (let i = 0; i < rows.length; i += 200)
      await ctx.handle.db.insert(recruitmentCandidates).values(rows.slice(i, i + 200));
    const apps = rows.map((c) => ({
      workspaceId,
      openingId: where.openingId,
      stageId: where.stageId,
      candidateId: c.id,
      status,
      closedAt,
      createdAt,
    }));
    for (let i = 0; i < apps.length; i += 200)
      await ctx.handle.db.insert(recruitmentApplications).values(apps.slice(i, i + 200));
    return rows.map((r) => r.id);
  };
  const anonymised = async (ids: string[]) =>
    (
      await ctx.handle.db
        .select({ id: recruitmentCandidates.id, anonymisedAt: recruitmentCandidates.anonymisedAt })
        .from(recruitmentCandidates)
        .where(inArray(recruitmentCandidates.id, ids))
    ).filter((r) => r.anonymisedAt !== null).length;

  beforeAll(async () => {
    // Neither attendance nor recruitment is on in this installation, and no sweep timer runs.
    ctx = await makeApp({ seed: true, activeModules: ["tasks"] });
    const [ada] = await ctx.handle.db.select().from(users).where(eq(users.email, "ada@knotworking.dev"));
    userId = ada!.id;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("expires visitor data in an idle workspace without visits, sign-ins or the notification sweep", async () => {
    const db = ctx.handle.db;
    const { id, facilityId } = await idleWorkspace("idle");
    const old = new Date(Date.now() - 25 * 31 * DAY);
    const recent = new Date(Date.now() - 30 * DAY);
    const [gone, kept] = [visit(id, facilityId, old, "Gone"), visit(id, facilityId, recent, "Kept")];
    await db.insert(attendanceVisits).values([gone, kept]);
    // A roll call that listed the old visitor: the entry keeps the copied name (fire-safety evidence).
    const [call] = await db
      .insert(attendanceRollCalls)
      .values({ workspaceId: id, facilityId, kind: "drill", startedAt: old, endedAt: old })
      .returning();
    await db.insert(attendanceRollCallEntries).values({
      workspaceId: id,
      rollCallId: call!.id,
      visitId: gone.id,
      name: "Gone Visitor",
      detail: "Visitor",
    });
    await db.insert(notifications).values([visitorArrived(id, old), visitorArrived(id, recent)]);
    // Refused offline entries, including one refused as too old for the replay window.
    await db
      .insert(attendanceKioskRejections)
      .values([
        rejection(id, facilityId, "visitor_in", old),
        rejection(id, facilityId, "visitor_out", old),
        rejection(id, facilityId, "visitor_in", old, "replay_too_old"),
        rejection(id, facilityId, "visitor_in", recent),
        rejection(id, facilityId, "clock_in", old, "pin_invalid"),
      ]);

    expect(await privacyMaintenanceStatus(db, id)).toEqual({
      lastRunAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastSuccess: null,
      due: { visits: 1, visitorNotifications: 1, visitorRejections: 3, candidates: 0, assistantChats: 0 },
    });
    const notificationsBefore = await db.select().from(notifications).where(eq(notifications.userId, userId));

    const report = await runPrivacyMaintenance(db, { workspaceId: id });
    expect(report).toMatchObject({ visits: 1, visitorNotifications: 1, visitorRejections: 3, failed: 0 });

    const visits = await db.select().from(attendanceVisits).where(eq(attendanceVisits.workspaceId, id));
    expect(visits.map((v) => v.firstName)).toEqual(["Kept"]);
    const [entry] = await db
      .select()
      .from(attendanceRollCallEntries)
      .where(eq(attendanceRollCallEntries.rollCallId, call!.id));
    expect(entry).toMatchObject({ visitId: null, name: "Gone Visitor" });
    const left = await db
      .select()
      .from(attendanceKioskRejections)
      .where(eq(attendanceKioskRejections.workspaceId, id));
    expect(left.map((r) => r.type).sort()).toEqual(["clock_in", "visitor_in"]);
    // Expiry sends nothing: only the old arrival notification went.
    const notificationsAfter = await db.select().from(notifications).where(eq(notifications.userId, userId));
    expect(notificationsAfter.length).toBe(notificationsBefore.length - 1);
    expect(notificationsAfter.filter((n) => n.workspaceId === id).map((n) => n.createdAt.getTime())).toEqual([
      recent.getTime(),
    ]);

    const status = await privacyMaintenanceStatus(db, id);
    expect(status).toMatchObject({
      lastRunAt: expect.any(Date),
      lastSuccessAt: expect.any(Date),
      lastFailureAt: null,
      lastSuccess: {
        drained: true,
        visits: 1,
        visitorNotifications: 1,
        visitorRejections: 3,
        candidates: 0,
        assistantChats: 0,
      },
      due: { visits: 0, visitorNotifications: 0, visitorRejections: 0, candidates: 0, assistantChats: 0 },
    });
    expect(JSON.stringify(status)).not.toMatch(/Gone|Synthetic/);
    // A second pass finds nothing and records an empty success.
    expect(await runPrivacyMaintenance(db, { workspaceId: id })).toMatchObject({
      visits: 0,
      visitorRejections: 0,
    });
  });

  it("removes a visit only once its full period has passed, at a leap-year month end", async () => {
    const db = ctx.handle.db;
    const { id, facilityId } = await idleWorkspace("leap");
    await db.insert(attendanceSettings).values({
      workspaceId: id,
      roundingMinutes: 0,
      breakMinutes: 0,
      maxShiftHours: 16,
      payrollFormat: "generic_csv",
      visitorRetentionMonths: 1,
    });
    // On 31 March 2028 a one-month period reaches back to 29 February 2028 (not 2 March).
    const now = new Date("2028-03-31T12:00:00.000Z");
    const cutoff = new Date("2028-02-29T12:00:00.000Z");
    const justOld = visit(id, facilityId, new Date(cutoff.getTime() - 1), "JustOld");
    const exact = visit(id, facilityId, cutoff, "Exact");
    const march = visit(id, facilityId, new Date("2028-03-01T00:00:00.000Z"), "March");
    await db.insert(attendanceVisits).values([justOld, exact, march]);
    await runPrivacyMaintenance(db, { workspaceId: id, now });
    const left = await db.select().from(attendanceVisits).where(eq(attendanceVisits.workspaceId, id));
    expect(left.map((v) => v.firstName).sort()).toEqual(["Exact", "March"]);
  });

  it("anonymises candidates with notifications off and recruitment off, keeping active and hired ones", async () => {
    const db = ctx.handle.db;
    const { id } = await idleWorkspace("hiring");
    const where = await pipeline(id, 6);
    const longAgo = new Date(Date.now() - 400 * DAY);
    const rejected = await candidates(id, where, 3, "rejected", longAgo);
    const withdrawn = await candidates(id, where, 1, "withdrawn", longAgo);
    const recentlyRejected = await candidates(id, where, 1, "rejected", new Date(Date.now() - 30 * DAY));
    const active = await candidates(id, where, 2, "active", null);
    const hired = await candidates(id, where, 2, "hired", longAgo);
    // A rejected candidate's CV: erasure queues the object for deletion.
    const storageKey = `${id}/${newId()}`;
    await db.insert(attachments).values({
      workspaceId: id,
      entityType: "recruitment_candidate",
      entityId: rejected[0]!,
      filename: "Synthetic-CV.pdf",
      contentType: "application/pdf",
      size: 10,
      storageKey,
    });

    // The notification sweep (even with recruitment on) does not erase anyone.
    await sweepDueNotifications(db, { activeModules: ["recruitment"], workspaceId: id });
    expect(await anonymised(rejected)).toBe(0);
    expect((await privacyMaintenanceStatus(db, id)).due.candidates).toBe(4);

    // Installation modules are ["tasks"]: recruitment is off, and no notification sweep has run.
    const report = await runPrivacyMaintenance(db, { workspaceId: id });
    expect(report).toMatchObject({ candidates: 4, failed: 0 });
    expect(await anonymised([...rejected, ...withdrawn])).toBe(4);
    expect(await anonymised([...recentlyRejected, ...active, ...hired])).toBe(0);
    const [erased] = await db
      .select()
      .from(recruitmentCandidates)
      .where(eq(recruitmentCandidates.id, rejected[0]!));
    expect(erased).toMatchObject({ firstName: "Anonymised", email: null });
    expect(
      await db.select().from(attachmentDeletions).where(eq(attachmentDeletions.workspaceId, id)),
    ).toEqual([expect.objectContaining({ storageKey, candidateId: rejected[0] })]);
    const [file] = await db.select().from(attachments).where(eq(attachments.workspaceId, id));
    expect(file).toMatchObject({ filename: "", storageKey: "", entityId: null });
    expect((await privacyMaintenanceStatus(db, id)).due.candidates).toBe(0);
  });

  it("keeps candidates when the workspace has no retention period", async () => {
    const db = ctx.handle.db;
    const { id } = await idleWorkspace("keep");
    const where = await pipeline(id, null);
    const rejected = await candidates(id, where, 2, "rejected", new Date(Date.now() - 4000 * DAY));
    await runPrivacyMaintenance(db, { workspaceId: id });
    expect(await anonymised(rejected)).toBe(0);
  });

  it("drains more than 500 due records across batches and passes, reporting the backlog", async () => {
    const db = ctx.handle.db;
    const { id, facilityId } = await idleWorkspace("backlog");
    const old = new Date(Date.now() - 30 * 31 * DAY);
    const rows = Array.from({ length: 1203 }, (_, i) => visit(id, facilityId, new Date(old.getTime() - i)));
    for (let i = 0; i < rows.length; i += 400)
      await db.insert(attendanceVisits).values(rows.slice(i, i + 400));
    const where = await pipeline(id, 1);
    const due = await candidates(id, where, 520, "rejected", old);
    const hired = await candidates(id, where, 3, "hired", old);

    // One batch per kind per pass: the first pass stops with more due.
    const first = await runPrivacyMaintenance(db, { workspaceId: id, maxBatches: 1 });
    expect(first).toMatchObject({ visits: 500, candidates: 100, backlog: 1 });
    expect(await privacyMaintenanceStatus(db, id)).toMatchObject({
      lastSuccess: { drained: false, visits: 500, candidates: 100 },
      due: { visits: 703, candidates: 420 },
    });

    // The default limits drain the rest in one pass, 500 visits and 100 candidates per batch.
    const second = await runPrivacyMaintenance(db, { workspaceId: id });
    expect(second).toMatchObject({ visits: 703, candidates: 420, backlog: 0 });
    expect(await privacyMaintenanceStatus(db, id)).toMatchObject({
      lastSuccess: { drained: true },
      due: { visits: 0, candidates: 0 },
    });
    expect(await anonymised(due)).toBe(520);
    expect(await anonymised(hired)).toBe(0);
  }, 180_000);

  it("reports drained only when nothing is left at the batch limit, including exact multiples", async () => {
    const db = ctx.handle.db;
    for (const [count, drained] of [
      [10, true],
      [11, false],
    ] as const) {
      const { id, facilityId } = await idleWorkspace(`exact-${count}`);
      const old = new Date(Date.now() - 30 * 31 * DAY);
      await db
        .insert(attendanceVisits)
        .values(Array.from({ length: count }, (_, i) => visit(id, facilityId, new Date(old.getTime() - i))));
      const report = await runPrivacyMaintenance(db, { workspaceId: id, visitorBatch: 5, maxBatches: 2 });
      expect(report).toMatchObject({ visits: 10, backlog: drained ? 0 : 1 });
      expect((await privacyMaintenanceStatus(db, id)).lastSuccess?.drained).toBe(drained);
    }
  });

  it("never processes a record twice when two workers run at once", async () => {
    const db = ctx.handle.db;
    const { id, facilityId } = await idleWorkspace("twice");
    const old = new Date(Date.now() - 30 * 31 * DAY);
    await db
      .insert(attendanceVisits)
      .values(Array.from({ length: 120 }, (_, i) => visit(id, facilityId, new Date(old.getTime() - i))));
    const where = await pipeline(id, 1);
    const due = await candidates(id, where, 30, "rejected", old);
    const options = { workspaceId: id, visitorBatch: 25, candidateBatch: 7 };
    const reports = await Promise.all([
      runPrivacyMaintenance(db, options),
      runPrivacyMaintenance(db, options),
    ]);
    const busy = reports.reduce((n, r) => n + r.busy, 0);
    expect(reports.reduce((n, r) => n + r.visits, 0)).toBe(120);
    expect(reports.reduce((n, r) => n + r.candidates, 0)).toBe(30);
    expect(busy).toBeLessThanOrEqual(1);
    expect(await anonymised(due)).toBe(30);
    // Each candidate was erased once: one revision bump each.
    const revisions = await db
      .select({ revision: recruitmentCandidates.revision })
      .from(recruitmentCandidates)
      .where(inArray(recruitmentCandidates.id, due));
    expect(new Set(revisions.map((r) => r.revision))).toEqual(new Set([2]));
  });

  it("records a failure without stopping other workspaces, and never logs names", async () => {
    const db = ctx.handle.db;
    const { id } = await idleWorkspace("failing");
    const { id: other, facilityId } = await idleWorkspace("other");
    await db.insert(attendanceVisits).values(visit(other, facilityId, new Date(Date.now() - 30 * 31 * DAY)));
    // A corrupt setting (bypassing validation) makes the cutoff fail for one workspace only.
    await db.insert(attendanceSettings).values({
      workspaceId: id,
      roundingMinutes: 0,
      breakMinutes: 0,
      maxShiftHours: 16,
      payrollFormat: "generic_csv",
      visitorRetentionMonths: 2_000_000_000,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const report = await runPrivacyMaintenance(db);
      expect(report.failed).toBe(1);
      expect(report.visits).toBeGreaterThanOrEqual(1);
      const printed = [...errors.mock.calls, ...logs.mock.calls].flat().map(String).join("\n");
      expect(printed).not.toMatch(/Synthetic|Visitor Synthetic/);
      expect(printed).toContain(`maintenance of workspace ${id} failed (RangeError)`);
    } finally {
      errors.mockRestore();
      logs.mockRestore();
    }
    const [run] = await db
      .select()
      .from(privacyMaintenanceRuns)
      .where(eq(privacyMaintenanceRuns.workspaceId, id));
    expect(run).toMatchObject({ lastFailureAt: expect.any(Date), lastSuccessAt: null });
    expect(
      await db
        .select()
        .from(attendanceVisits)
        .where(and(eq(attendanceVisits.workspaceId, other), isNull(attendanceVisits.deletedAt))),
    ).toEqual([]);
    await db.delete(attendanceSettings).where(eq(attendanceSettings.workspaceId, id));
  });

  it("shows owners and admins the status, and lets them run it now", async () => {
    const ada = await signIn(ctx, "ada@knotworking.dev");
    const marcus = await signIn(ctx, "marcus@knotworking.dev");
    const path = "/v1/workspaces/acme/privacy-maintenance";
    expect((await ctx.req(path, { cookie: marcus.cookie })).status).toBe(403);
    expect((await ctx.req(`${path}/run`, { method: "POST", cookie: marcus.cookie })).status).toBe(403);
    const ran = await ctx.req(`${path}/run`, { method: "POST", cookie: ada.cookie });
    expect(ran.status).toBe(200);
    const status = await (await ctx.req(path, { cookie: ada.cookie })).json();
    expect(status).toEqual({
      lastRunAt: expect.any(String),
      lastSuccessAt: expect.any(String),
      lastFailureAt: null,
      lastSuccess: {
        drained: true,
        visits: expect.any(Number),
        visitorNotifications: expect.any(Number),
        visitorRejections: expect.any(Number),
        candidates: expect.any(Number),
        assistantChats: expect.any(Number),
      },
      due: { visits: 0, visitorNotifications: 0, visitorRejections: 0, candidates: 0, assistantChats: 0 },
    });
    // A manual run is capped well below the worker's batch limit, so the request stays short.
    expect(vi.mocked(runPrivacyMaintenance)).toHaveBeenLastCalledWith(
      ctx.handle.db,
      expect.objectContaining({ maxBatches: MANUAL_MAX_BATCHES, workspaceId: expect.any(String) }),
    );

    // Another process holds the workspace: 409, not a stale 200.
    vi.mocked(runPrivacyMaintenance).mockResolvedValueOnce({
      workspaces: 1,
      busy: 1,
      failed: 0,
      backlog: 0,
      visits: 0,
      visitorNotifications: 0,
      visitorRejections: 0,
      candidates: 0,
      assistantChats: 0,
    });
    const busy = await ctx.req(`${path}/run`, { method: "POST", cookie: ada.cookie });
    expect(busy.status).toBe(409);
    expect((await busy.json()).error.code).toBe("privacy_maintenance_busy");

    // Rate limited per workspace: two runs used so far this minute.
    for (let i = 2; i < MANUAL_RUNS_PER_MINUTE; i++)
      expect((await ctx.req(`${path}/run`, { method: "POST", cookie: ada.cookie })).status).toBe(200);
    const limited = await ctx.req(`${path}/run`, { method: "POST", cookie: ada.cookie });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    // The status stays readable.
    expect((await ctx.req(path, { cookie: ada.cookie })).status).toBe(200);
  });
});
