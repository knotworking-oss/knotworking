import { newId } from "@knotworking/core";
import { governanceObjectives, staff, workforceAbsences } from "@knotworking/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

describe("Roadmap", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let ownerId: string;
  let memberId: string;
  let boot: any;
  let teamId: string;

  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, cookie, json });
  async function ok(path: string, method = "GET", json?: unknown, status = 200) {
    const res = await call(path, method, json);
    expect(res.status, await res.clone().text()).toBe(status);
    return res.json();
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    ownerId = (await (await ctx.req("/v1/me", { cookie: owner })).json()).user.id;
    memberId = (await (await ctx.req("/v1/me", { cookie: member })).json()).user.id;
    boot = await ok("/bootstrap?taskWindow=recent");
    teamId = boot.teams.find((team: { key: string }) => team.key === "SAL").id;
  }, 60000);
  afterAll(() => ctx?.handle.close());

  it("rolls up live projects once, enforces nesting and syncs initiative changes", async () => {
    const project = await ok("/projects", "POST", { name: "Roadmap launch" }, 201);
    const milestone = await ok(
      `/projects/${project.id}/milestones`,
      "POST",
      { name: "Launch", targetDate: "2026-12-08" },
      201,
    );
    const workflow = (type: string) =>
      boot.workflowStates.find((row: any) => row.teamId === teamId && row.type === type).id;
    for (const type of ["completed", "canceled", "started"]) {
      await ok(
        "/tasks",
        "POST",
        { title: type, teamId, projectId: project.id, stateId: workflow(type) },
        201,
      );
    }
    const parent = await ok(
      "/roadmap/initiatives",
      "POST",
      { name: "Portfolio", projectIds: [project.id] },
      201,
    );
    const child = await ok(
      "/roadmap/initiatives",
      "POST",
      { name: "Initiative", parentId: parent.id, projectIds: [project.id] },
      201,
    );
    expect(
      (await call("/roadmap/initiatives", "POST", { name: "Too deep", parentId: child.id })).status,
    ).toBe(400);
    expect((await call("/roadmap/initiatives", "POST", { name: "Forbidden" }, member)).status).toBe(403);
    const overview = await ok("/roadmap");
    expect(overview.milestones).toContainEqual(expect.objectContaining({ id: milestone.id }));
    expect(overview.initiatives.find((row: any) => row.id === parent.id)).toMatchObject({
      progress: { completed: 1, total: 2 },
      projectStatuses: { planned: 1 },
    });
    expect((await ok("/bootstrap?taskWindow=recent")).initiatives).toContainEqual(
      expect.objectContaining({ id: child.id }),
    );
    expect((await call(`/roadmap/initiatives/${parent.id}`, "DELETE")).status).toBe(204);
    expect(
      (await ok("/roadmap/initiatives")).initiatives.find((row: any) => row.id === child.id).parentId,
    ).toBeNull();
    expect((await call(`/projects/${project.id}`, "DELETE")).status).toBe(204);
    expect(
      (await ok("/roadmap/initiatives")).initiatives.find((row: any) => row.id === child.id).projectIds,
    ).toEqual([]);

    await ok(`/members/${memberId}/module-access/roadmap`, "PUT", { level: "none" });
    expect(await (await call("/bootstrap", "GET", undefined, member)).json()).toMatchObject({
      initiatives: [],
    });
    expect((await call("/roadmap", "GET", undefined, member)).status).toBe(403);
    const changes = await (await call(`/sync?after=${boot.cursor}`, "GET", undefined, member)).json();
    expect(changes.changes.every((row: any) => row.entity !== "initiative")).toBe(true);
    await ok(`/members/${memberId}/module-access/roadmap`, "PUT", { level: null });
  });

  it("keeps linked objectives behind both modules", async () => {
    const initiative = await ok("/roadmap/initiatives", "POST", { name: "Quality initiative" }, 201);
    const [objective] = await ctx.handle.db
      .insert(governanceObjectives)
      .values({ workspaceId: boot.workspace.id, title: "Private objective", category: "quality" })
      .returning();
    const cursor = (await ok("/bootstrap")).cursor;
    await ok(
      `/governance/objectives/${objective!.id}/links`,
      "POST",
      { target: "initiative", targetId: initiative.id },
      201,
    );
    expect((await ok("/roadmap/goals")).links).toContainEqual(
      expect.objectContaining({ objectiveId: objective!.id, targetId: initiative.id }),
    );
    const changes = await ok(`/sync?after=${cursor}`);
    expect(changes.changes.find((row: any) => row.entity === "governance_objective_link")).toMatchObject({
      data: expect.objectContaining({ objectiveId: objective!.id, initiativeId: initiative.id }),
    });
    await ok(`/members/${memberId}/module-access/governance`, "PUT", { level: "none" });
    expect((await call("/roadmap/goals", "GET", undefined, member)).status).toBe(403);
    expect(await (await call("/roadmap", "GET", undefined, member)).json()).toMatchObject({ goals: [] });
  });

  it("clips estimates and capacity to partial weeks and permission-gates Workforce adjustments", async () => {
    await ok(
      "/tasks",
      "POST",
      {
        title: "Workload work",
        teamId,
        assigneeId: memberId,
        startDate: "2091-03-05",
        dueDate: "2091-03-08",
        estimateMinutes: 401,
      },
      201,
    );
    const url = `/roadmap/workload?teamId=${teamId}&from=2091-03-07&to=2091-03-08`;
    const finalDay = await ok(`/roadmap/workload?teamId=${teamId}&from=9999-12-31&to=9999-12-31`);
    expect(finalDay.weeks).toEqual([{ from: "9999-12-31", to: "9999-12-31", monday: "9999-12-27" }]);

    const person = (rows: any[]) => rows.find((row) => row.userId === memberId);
    expect(person((await ok(url)).people).weeks).toEqual([{ assigned: 201, capacity: null, unestimated: 0 }]);
    await ok(`/roadmap/hours/${memberId}`, "PUT", { minutes: [300, 300, 300, 300, 300, 300, 300] });
    const [worker] = await ctx.handle.db
      .insert(staff)
      .values({
        workspaceId: boot.workspace.id,
        staffNumber: newId(),
        firstName: "Roadmap",
        lastName: "Worker",
        userId: memberId,
      })
      .returning();
    await ctx.handle.db.insert(workforceAbsences).values({
      workspaceId: boot.workspace.id,
      staffId: worker!.id,
      kind: "sickness",
      state: "reported",
      startOn: "2091-03-08",
      endOn: null,
      createdBy: ownerId,
      hrNote: "Private HR note",
    });
    const result = await ok(url);
    expect(person(result.people).weeks).toEqual([{ assigned: 201, capacity: 300, unestimated: 0 }]);
    expect(JSON.stringify(result)).not.toMatch(/sickness|Private HR note|staffId/);
    await ok(`/members/${memberId}/module-access/workforce`, "PUT", { level: "none" });
    const limited = await (await call(url, "GET", undefined, member)).json();
    expect(limited.includesWorkforceAvailability).toBe(false);
    expect(person(limited.people).weeks).toEqual([{ assigned: 201, capacity: 600, unestimated: 0 }]);
  });
});
