import { addDaysToIsoDate, defaultRiskMatrix, newId, todayInZone } from "@knotworking/core";
import { governanceObjectives, hseRecords, tasks } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepDueNotifications } from "./services/notification-sweep";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const activeModules = ["risk", "tasks", "governance", "people", "training", "hse"] as const;
const root = "/v1/workspaces/acme";
const risks = "/risk/risks";
type Risk = { id: string; revision: string; nextReviewOn: string };

async function body(res: Res, status = 200) {
  expect(res.status, await res.clone().text()).toBe(status);
  return res.json();
}

describe("the enterprise risk register", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let ownerId: string;
  let memberId: string;
  let unreadableOwnerId: string;
  let workspaceId: string;
  let teamId: string;
  let timeZone: string;
  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(root + path, { method, json, cookie });
  const input = () => ({
    title: "Network continuity",
    category: "Operational",
    ownerId,
    description: "Supplier downtime interrupts the support desk.",
    cause: "Single upstream provider",
    consequence: "Loss of access to case records",
    inherent: { likelihood: 4, impact: 5 },
    residual: { likelihood: 2, impact: 4 },
    reviewEveryDays: 30,
    status: "treating",
  });
  const create = async (
    patch: Partial<ReturnType<typeof input>> & { nextReviewOn?: string } = {},
  ): Promise<Risk> => body(await call(risks, "POST", { ...input(), ...patch }), 201);
  const grant = async (module: string, level: string) =>
    body(await call(`/members/${memberId}/module-access/${module}`, "PUT", { level }));

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: [...activeModules] });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await body(await call("/bootstrap"));
    workspaceId = boot.workspace.id;
    timeZone = boot.workspace.timeZone;
    ownerId = boot.users.find((u: { email: string }) => u.email === "ada@knotworking.dev").id;
    memberId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    unreadableOwnerId = boot.users.find((u: { email: string }) => u.email === "priya@knotworking.dev").id;
    teamId = boot.teams[0].id;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("works alone and protects lists, search, attachments and sync by module access", async () => {
    await body(await call("/module-settings", "PATCH", { modules: ["risk"] }));
    const risk = await create();
    expect((await call(risks, "GET", undefined, member)).status).toBe(403);
    expect((await body(await call("/search?q=upstream", "GET", undefined, member))).risks).toBeUndefined();
    expect(
      (await call(`/attachments?entityType=risk_register_risk&entityId=${risk.id}`, "GET", undefined, member))
        .status,
    ).toBe(403);
    const text = await body(await call("/search?q=upstream&scope=risks"));
    expect(text.risks).toMatchObject([{ id: risk.id, title: "Network continuity" }]);
    expect(
      (await body(await call("/sync?after=0&limit=1000", "GET", undefined, member))).changes,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ entity: "risk_register_risk" })]));
    const sync = await body(await call("/sync?after=0&limit=1000"));
    expect(sync.changes).toContainEqual(
      expect.objectContaining({ entity: "risk_register_risk", entityId: risk.id, data: null }),
    );
    const control = await body(
      await call(`${risks}/${risk.id}/controls`, "POST", {
        description: "Maintain a second provider",
        ownerId,
        type: "preventive",
        effectiveness: "effective",
      }),
      201,
    );
    const action = await body(
      await call(`${risks}/${risk.id}/actions`, "POST", {
        description: "Run cutover test",
        completed: false,
      }),
      201,
    );
    const detail = await body(await call(`${risks}/${risk.id}`));
    expect(detail.controls).toMatchObject([{ id: control.id }]);
    expect(detail.actions).toMatchObject([{ id: action.id, task: null }]);
    expect(
      (await call(`${risks}/${risk.id}/actions/${action.id}/task`, "POST", { teamId, title: "Cutover test" }))
        .status,
    ).toBe(404);
    expect(
      (await call(`${risks}/${risk.id}/references`, "POST", { kind: "objective", targetId: newId() })).status,
    ).toBe(404);
    expect((await call(risks, "POST", { ...input(), ownerId: newId() })).status).toBe(400);
    await body(await call("/module-settings", "PATCH", { modules: [...activeModules] }));
  });

  it("consistently scores the register and heat map while retaining review snapshots", async () => {
    const risk = await create({ title: "Review scoring fixture", status: "accepted" });
    const path = `${risks}/${risk.id}`;
    const date = todayInZone(timeZone);
    expect(risk.nextReviewOn).toBe(addDaysToIsoDate(date, 30));
    const json = {
      revision: risk.revision,
      matrixRevision: null,
      notes: "Validated the control",
      inherent: input().inherent,
      residual: { likelihood: 3, impact: 3 },
    };
    const review = await body(await call(`${path}/reviews`, "POST", json), 201);
    expect(review).toMatchObject({
      reviewedOn: date,
      scores: { inherent: { score: 20 }, residual: { score: 9, band: { label: "Moderate" } } },
    });
    expect((await call(`${path}/reviews`, "POST", json)).status).toBe(409);
    expect((await call(`${path}/reviews/${review.id}`, "PATCH", { notes: "overwrite" })).status).toBe(404);
    await grant("risk", "write");
    expect(
      (await call("/risk/matrix", "PUT", { revision: null, matrix: defaultRiskMatrix }, member)).status,
    ).toBe(403);
    const matrix = { ...defaultRiskMatrix, bands: [{ label: "New band", maxScore: 25, colour: "#123456" }] };
    await body(await call("/risk/matrix", "PUT", { revision: null, matrix }));
    expect((await call("/risk/matrix", "PUT", { revision: null, matrix })).status).toBe(409);
    const list = await body(
      await call(`${risks}?q=Review&status=accepted&category=Operational&ownerId=${ownerId}`),
    );
    expect(list.rows).toMatchObject([{ id: risk.id, scores: { residual: { band: { label: "New band" } } } }]);
    const map = await body(await call("/risk/heat-map"));
    expect(map.cells).toHaveLength(25);
    expect(
      map.cells.find(
        (cell: { likelihood: number; impact: number }) => cell.likelihood === 3 && cell.impact === 3,
      ),
    ).toMatchObject({ count: 1, score: 9 });
    const history = await body(await call(`${path}/reviews`));
    expect(history.rows).toEqual([review]);
    const activity = await body(await call(`${path}/activity?limit=1`));
    expect(activity).toMatchObject({
      rows: [{ kind: "review_recorded", actorId: ownerId, source: "session" }],
      nextOffset: 1,
    });
    const current = await body(await call(path));
    const unchanged = await body(
      await call(path, "PATCH", {
        revision: current.risk.revision,
        inherent: json.inherent,
        residual: json.residual,
      }),
    );
    expect(unchanged.revision).toBe(current.risk.revision);
    expect((await call(`${path}/reviews`, "POST", { ...json, revision: current.risk.revision })).status).toBe(
      409,
    );
    await body(await call(path, "PATCH", { revision: current.risk.revision, status: "closed" }));
    expect((await body(await call(`${risks}?likelihood=3&impact=3`))).rows).toEqual([]);
  });

  it("creates a treatment task once and scopes soft links to the linked module", async () => {
    const risk = await create({ title: "Linked risk" });
    const path = `${risks}/${risk.id}`;
    const db = ctx.handle.db;
    const [objective] = await db
      .insert(governanceObjectives)
      .values({ workspaceId, title: "Increase uptime", category: "quality" })
      .returning();
    const [hse] = await db
      .insert(hseRecords)
      .values({ workspaceId, title: "Power isolation", kind: "risk_assessment" })
      .returning();
    await body(await call(`${path}/references`, "POST", { kind: "objective", targetId: objective!.id }), 201);
    await body(await call(`${path}/references`, "POST", { kind: "hse_record", targetId: hse!.id }), 201);
    expect(
      (await call(`${path}/references`, "POST", { kind: "objective", targetId: objective!.id })).status,
    ).toBe(409);
    expect((await call(`${path}/references`, "POST", { kind: "hse_record", targetId: newId() })).status).toBe(
      404,
    );
    const action = await body(
      await call(`${path}/actions`, "POST", { description: "Exercise failover", completed: false }),
      201,
    );
    const taskPath = `${path}/actions/${action.id}/task`;
    expect((await call(taskPath, "POST", { teamId: newId(), title: "Exercise failover" })).status).toBe(400);
    const task = await body(await call(taskPath, "POST", { teamId, title: "Exercise failover" }), 201);
    expect((await call(taskPath, "POST", { teamId, title: "Exercise failover" })).status).toBe(409);
    expect(await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.title, "Exercise failover"))).toEqual(
      [{ id: task.taskId }],
    );
    await grant("tasks", "none");
    expect(
      (
        await call(
          `${path}/actions/${action.id}`,
          "PUT",
          { description: "Edited", completed: true, taskId: null },
          member,
        )
      ).status,
    ).toBe(403);
    const memberDetail = await body(await call(path, "GET", undefined, member));
    expect(memberDetail.actions).toMatchObject([{ taskId: task.taskId, task: null }]);
    expect(memberDetail.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ objectiveId: objective!.id, objective: null }),
        expect.objectContaining({ hseRecordId: hse!.id, hseRecord: null }),
      ]),
    );
    const ownerDetail = await body(await call(path));
    expect(ownerDetail.actions).toMatchObject([{ task: { title: "Exercise failover" } }]);
    expect(ownerDetail.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ objective: { id: objective!.id, title: "Increase uptime" } }),
        expect.objectContaining({ hseRecord: { id: hse!.id, title: "Power isolation" } }),
      ]),
    );
  });

  it("sweeps due and overdue reviews once, with recipient access and closed risks filtered", async () => {
    const now = new Date("2026-12-08T12:00:00Z");
    const today = todayInZone(timeZone, now);
    const due = await create({ title: "Review due fixture", nextReviewOn: today, ownerId: memberId });
    const overdue = await create({
      title: "Review overdue fixture",
      nextReviewOn: addDaysToIsoDate(today, -1),
    });
    const closed = await create({ title: "Closed fixture", nextReviewOn: today, status: "closed" });
    const hiddenOwner = await create({
      title: "Fallback fixture",
      nextReviewOn: today,
      ownerId: unreadableOwnerId,
    });
    await grant("risk", "read");
    const run = () => sweepDueNotifications(ctx.handle.db, { activeModules, now, workspaceId });
    const result = await run();
    expect(result.created.filter((notice) => notice.type === "risk_review_due")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: memberId,
          data: expect.objectContaining({ subjectId: due.id, dueState: "due" }),
        }),
        expect.objectContaining({
          userId: ownerId,
          data: expect.objectContaining({ subjectId: overdue.id, dueState: "overdue" }),
        }),
        expect.objectContaining({
          userId: ownerId,
          data: expect.objectContaining({ subjectId: hiddenOwner.id }),
        }),
      ]),
    );
    expect(
      result.created.some(
        (notice) => notice.data.subjectId === closed.id || notice.userId === unreadableOwnerId,
      ),
    ).toBe(false);
    expect((await run()).created.filter((notice) => notice.type === "risk_review_due")).toEqual([]);
  });
});
