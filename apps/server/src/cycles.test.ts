import {
  addDaysToIsoDate,
  filterTaskRows,
  newId,
  startOfDayInZone,
  todayInZone,
  type TaskFilter,
  type WorkflowStateType,
} from "@knotworking/core";
import { cycles, cycleTaskEvents, tasks } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepCycles } from "./services/cycles";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const active = ["tasks", "time", "cycles"] as const;
describe("team cycles", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let teamId: string;
  let otherTeamId: string;
  let zone: string;
  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, cookie, json });
  async function data(path: string, method = "GET", json?: unknown, cookie = owner) {
    const response = await call(path, method, json, cookie);
    const body = await response.json();
    expect(response.ok, JSON.stringify(body)).toBe(true);
    return body;
  }
  const reports = () => `/cycles/${teamId}/reports`;
  const config = (id = teamId) => `/cycles/${id}/settings`;
  const membership = (id: string) => `/cycles/${teamId}/tasks/${id}`;
  const settings = { cadenceDays: 14, estimateScale: "fibonacci" };
  const create = (title: string, id = teamId) =>
    data("/tasks", "POST", { title, teamId: id, estimateMinutes: 90 });

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: active });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const login = await signIn(ctx, "marcus@knotworking.dev");
    member = login.cookie;
    memberId = login.body.user.id;
    teamId = (await data("/teams", "POST", { key: "CYC", name: "Cycle team" })).id;
    await data(`/teams/${teamId}`, "PATCH", { features: ["cycles", "estimates"] });
    otherTeamId = (await data("/teams", "POST", { key: "OTHER", name: "Other team" })).id;
    zone = (await data("/bootstrap")).workspace.timeZone;
  }, 90_000);
  afterAll(() => ctx?.handle.close());

  it("creates one current and one future cycle and gates configuration by team and role", async () => {
    expect((await call(config(otherTeamId), "PUT", settings)).status).toBe(404);
    expect((await call(config(), "PUT", settings, member)).status).toBe(403);
    await data(config(), "PUT", settings);
    await data(config(), "PUT", settings);
    const today = todayInZone(zone);
    const overview = await data(reports());
    expect(overview.reports).toMatchObject([
      { number: 2, state: "upcoming", startsOn: addDaysToIsoDate(today, 14) },
      { number: 1, state: "active", startsOn: today, estimateScale: "fibonacci" },
    ]);
    expect(overview.velocity).toEqual({});
    expect(await data(`${reports()}?limit=1`)).toMatchObject({ nextCursor: 2 });
    expect((await data(`${reports()}?before=2&limit=1`)).reports).toMatchObject([{ number: 1 }]);
    await data(config(), "PUT", { cadenceDays: 7, estimateScale: "fibonacci" });
    expect((await data(reports())).reports).toMatchObject(
      overview.reports.map(({ id, startsOn, endsOn }: { id: string; startsOn: string; endsOn: string }) => ({
        id,
        startsOn,
        endsOn,
      })),
    );
  });

  it("commits, filters, rejects stale moves and keeps minutes separate", async () => {
    const [next, current] = (await data(reports())).reports;
    const task = await create("Commit me");
    const foreign = await create("Other team's task", otherTeamId);
    const patch = { cycleId: current.id, expectedCycleId: null, estimatePoints: 5 };
    expect((await call(membership(foreign.id), "PATCH", patch)).status).toBe(404);
    expect((await call(membership(task.id), "PATCH", { ...patch, cycleId: newId() })).status).toBe(404);
    expect((await call(membership(task.id), "PATCH", { ...patch, estimatePoints: 4 })).status).toBe(400);
    await data(membership(task.id), "PATCH", patch, member);
    await data(membership(task.id), "PATCH", patch, member);
    expect(
      (await call(membership(task.id), "PATCH", { cycleId: next.id, expectedCycleId: null })).status,
    ).toBe(409);
    expect(await data(`/tasks/${task.id}`)).toMatchObject({
      cycleId: current.id,
      estimateMinutes: 90,
      estimatePoints: 5,
    });
    const boot = await data("/bootstrap");
    const filter: TaskFilter = { version: 1, expression: { field: "cycleId", op: "eq", value: current.id } };
    const types = new Map<string, WorkflowStateType>(
      boot.workflowStates.map((state: { id: string; type: WorkflowStateType }) => [state.id, state.type]),
    );
    const local = filterTaskRows(boot.tasks, filter, (id) => types.get(id) ?? null, boot.taskRelations);
    const remote = await data(`/tasks?filter=${encodeURIComponent(JSON.stringify(filter))}`);
    expect(local.map((row) => row.id)).toEqual([task.id]);
    expect(remote.tasks).toMatchObject([{ id: task.id, cycleId: current.id }]);
    expect((await data(reports())).reports[1]).toMatchObject({ planned: 5, completed: 0 });
    expect(
      (await data(`/tasks/${task.id}/activity`)).events.filter(
        (event: { details: { kind: string } }) => event.details.kind === "cycle_changed",
      ),
    ).toHaveLength(1);

    await data(`/tasks/${task.id}`, "PATCH", { teamId: otherTeamId });
    expect(await data(`/tasks/${task.id}`)).toMatchObject({
      cycleId: null,
      estimatePoints: null,
      estimateMinutes: 90,
    });
  });

  it("isolates module reads and sync, including saved task filters", async () => {
    const current = (await data(reports())).reports[1];
    const task = await create("Scoped");
    const cursor = (await data("/bootstrap")).cursor;
    await data(membership(task.id), "PATCH", {
      cycleId: current.id,
      expectedCycleId: null,
      estimatePoints: 3,
    });
    const filter = { version: 1, expression: { field: "cycleId", op: "eq", value: current.id } };
    const view = await data("/tasks/views", "POST", {
      name: "Cycle work",
      scope: "workspace",
      spec: { filter, layout: "list", sort: "manual" },
    });
    await data(`/members/${memberId}/module-access/cycles`, "PUT", { level: "none" });
    expect((await call(reports(), "GET", undefined, member)).status).toBe(403);
    expect(
      (await call(`/tasks?filter=${encodeURIComponent(JSON.stringify(filter))}`, "GET", undefined, member))
        .status,
    ).toBe(403);
    expect((await call(`/tasks/views/${view.id}`, "GET", undefined, member)).status).toBe(404);
    const boot = await data("/bootstrap", "GET", undefined, member);
    expect(boot.cycles).toEqual([]);
    expect(boot.cycleSettings).toEqual([]);
    expect(boot.tasks.find((row: { id: string }) => row.id === task.id)).toMatchObject({
      cycleId: null,
      estimatePoints: null,
    });
    const sync = await data(`/sync?after=${cursor}`, "GET", undefined, member);
    expect(sync.changes.find((row: { entityId: string }) => row.entityId === task.id)?.data).toMatchObject({
      cycleId: null,
      estimatePoints: null,
    });
    expect((await data(`/tasks/${task.id}/activity`, "GET", undefined, member)).events).toMatchObject([
      { details: { kind: "created" } },
    ]);
  });

  it("rolls over open work once and reconstructs the closed cycle at its local cutoff", async () => {
    const [next, current] = (await data(reports())).reports;
    const [open, complete, cancel] = await Promise.all(
      ["Open", "Completed", "Canceled"].map((title) => create(title)),
    );
    const boot = await data("/bootstrap");
    const state = (type: string) =>
      boot.workflowStates.find(
        (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === type,
      );
    for (const [task, estimatePoints] of [
      [open, 8],
      [complete, 5],
      [cancel, 3],
    ] as const)
      await data(membership(task.id), "PATCH", {
        cycleId: current.id,
        expectedCycleId: null,
        estimatePoints,
      });
    await data(`/tasks/${complete.id}`, "PATCH", { stateId: state("completed").id });
    await data(`/tasks/${cancel.id}`, "PATCH", { stateId: state("canceled").id });

    const today = todayInZone(zone);
    const start = addDaysToIsoDate(today, -14);
    const yesterday = startOfDayInZone(addDaysToIsoDate(today, -1), zone);
    // Move the fixture's activity to the previous working day to exercise a real end boundary.
    await ctx.handle.db
      .update(cycles)
      .set({ startsOn: start, endsOn: today })
      .where(eq(cycles.id, current.id));
    await ctx.handle.db
      .update(cycles)
      .set({ startsOn: today, endsOn: addDaysToIsoDate(today, 14) })
      .where(eq(cycles.id, next.id));
    await ctx.handle.db
      .update(cycleTaskEvents)
      .set({ happenedAt: yesterday })
      .where(eq(cycleTaskEvents.cycleId, current.id));
    await ctx.handle.db
      .update(cycleTaskEvents)
      .set({ completedAt: yesterday })
      .where(eq(cycleTaskEvents.taskId, complete.id));
    await sweepCycles(ctx.handle.db, active);
    await sweepCycles(ctx.handle.db, active);

    expect(await data(`/tasks/${open.id}`)).toMatchObject({ cycleId: next.id });
    expect(await data(`/tasks/${complete.id}`)).toMatchObject({ cycleId: current.id });
    expect(await data(`/tasks/${cancel.id}`)).toMatchObject({ cycleId: current.id });
    const log = await data(`/tasks/${open.id}/activity`);
    expect(
      log.events.filter((event: { details: { rollover?: boolean } }) => event.details.rollover),
    ).toMatchObject([{ actorId: null, details: { from: current.id, to: next.id } }]);
    const result = await data(reports());
    const closed = result.reports.find((row: { id: string }) => row.id === current.id);
    expect(closed).toMatchObject({
      state: "closed",
      planned: 19,
      completed: 5,
      plannedCount: 4,
      completedCount: 1,
    });
    expect(closed.burndown.at(-1)).toMatchObject({ remaining: 11 });
    expect(result.velocity["fibonacci:14"]).toEqual({ average: 5, sample: 1 });

    await data(`/tasks/${complete.id}`, "PATCH", { stateId: state("unstarted").id });
    await sweepCycles(ctx.handle.db, active);
    const [row] = await ctx.handle.db.select().from(tasks).where(eq(tasks.id, complete.id));
    expect(row?.cycleId).toBe(next.id);
    expect((await data(reports())).velocity["fibonacci:14"]).toEqual({ average: 5, sample: 1 });
  });
});
