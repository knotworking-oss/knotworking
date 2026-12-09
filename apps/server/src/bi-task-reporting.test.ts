import { biTemplates, moduleIds, newId } from "@knotworking/core";
import {
  cycles,
  customFieldDefinitions,
  customFieldValues,
  initiativeProjects,
  initiatives,
  projectMilestones,
  projects,
  taskEvents,
  tasks,
  teams,
  workflowStates,
} from "@knotworking/db";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBiQuery, type BiWorkspace } from "./services/bi/query";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";

describe("BI task delivery reporting", () => {
  let ctx: TestCtx;
  let cookie: string;
  let personId: string;
  let workspace: BiWorkspace;
  const project = newId();
  const milestone = newId();
  const cycle = newId();
  const initiativeIds = [newId(), newId()];
  const fieldIds = { number: newId(), select: newId(), person: newId(), project: newId() };
  const optionId = newId();
  const field = (kind: keyof typeof fieldIds) => `custom_field_${fieldIds[kind]}`;
  const projectFilter = { dim: "project", op: "eq", value: project };
  const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 2, day, hour));
  const query = (spec: object) =>
    runBiQuery(
      ctx.handle.db,
      workspace,
      { role: "owner", modules: { tasks: "manage", cycles: "manage", roadmap: "manage" } },
      { dataset: "tasks", filters: [projectFilter], ...spec },
    );

  async function api(path: string, options?: Parameters<TestCtx["req"]>[1], status = 200) {
    const response = await ctx.req(`${WS}${path}`, { cookie, ...options });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body;
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: moduleIds });
    const ada = await signIn(ctx, "ada@knotworking.dev");
    cookie = ada.cookie;
    const boot = await api("/bootstrap");
    const { members } = await api("/members");
    personId = members.find((m: { email: string }) => m.email === "ada@knotworking.dev").userId;
    workspace = {
      id: boot.workspace.id,
      today: "2026-03-10",
      timeZone: "America/Los_Angeles",
      financialYearStartMonth: 1,
      currency: "GBP",
    };
    const db = ctx.handle.db;
    const workspaceId = workspace.id;
    const [team] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.workspaceId, workspaceId), isNull(teams.deletedAt)));
    const states = Object.fromEntries(
      (await db.select().from(workflowStates).where(eq(workflowStates.teamId, team!.id))).map((s) => [
        s.type,
        s.id,
      ]),
    );
    await db.insert(projects).values({ id: project, workspaceId, name: "Delivery sample", sortOrder: "a0" });
    await db
      .insert(projectMilestones)
      .values({ id: milestone, workspaceId, projectId: project, name: "Launch", sortOrder: "a0" });
    await db.insert(cycles).values({
      id: cycle,
      workspaceId,
      teamId: team!.id,
      number: 91,
      name: "Cycle 91",
      startsOn: "2026-03-01",
      endsOn: "2026-03-15",
      estimateScale: "minutes",
    });
    await db
      .insert(initiatives)
      .values(initiativeIds.map((id, index) => ({ id, workspaceId, name: `Initiative ${index + 1}` })));
    await db
      .insert(initiativeProjects)
      .values(initiativeIds.map((initiativeId) => ({ workspaceId, initiativeId, projectId: project })));
    const addTask = async (
      title: string,
      type: string,
      timestamps: Partial<typeof tasks.$inferInsert> = {},
    ) => {
      const id = newId();
      await db.insert(tasks).values({
        id,
        workspaceId,
        projectId: project,
        milestoneId: milestone,
        cycleId: cycle,
        teamId: team!.id,
        title,
        sortOrder: "a0",
        stateId: states[type]!,
        createdAt: at(1),
        ...timestamps,
      });
      return id;
    };
    const restarted = await addTask("Reopened and completed", "completed", {
      startedAt: at(6),
      completedAt: at(8),
    });
    const createdStarted = await addTask("Created started, then reopened and completed", "completed", {
      startedAt: at(5),
      completedAt: at(8),
    });
    const legacy = await addTask("Legacy start", "completed", { startedAt: at(5), completedAt: at(8) });
    await addTask("Direct completion", "completed", { startedAt: at(8), completedAt: at(8) });
    await addTask("Older completion", "completed", { startedAt: at(4), completedAt: at(5) });
    await addTask("Deleted completion", "completed", {
      startedAt: at(2),
      completedAt: at(8),
      deletedAt: at(9),
    });
    const late = await addTask("Overdue", "started", { createdAt: at(7, 1), dueDate: "2026-03-09" });
    await addTask("Due today", "unstarted", { createdAt: at(8), dueDate: "2026-03-10" });
    await addTask("Canceled", "canceled", { dueDate: "2026-03-01", canceledAt: at(8) });

    const transitions = (taskId: string, sequence: Array<[number, string, string]>) =>
      sequence.map(([day, from, to]) => ({
        id: newId(),
        workspaceId,
        taskId,
        source: "session" as const,
        createdAt: at(day),
        details: { kind: "updated" as const, changes: { stateId: { from: states[from]!, to: states[to]! } } },
      }));
    await db.insert(taskEvents).values([
      ...transitions(restarted, [
        [2, "unstarted", "started"],
        [3, "started", "completed"],
        [4, "completed", "unstarted"],
        [6, "unstarted", "started"],
      ]),
      {
        id: newId(),
        workspaceId,
        taskId: createdStarted,
        source: "session",
        createdAt: at(1),
        details: { kind: "created" },
      },
      ...transitions(createdStarted, [
        [2, "started", "completed"],
        [3, "completed", "unstarted"],
        [5, "unstarted", "started"],
      ]),
    ]);

    await db.insert(customFieldDefinitions).values([
      {
        id: fieldIds.number,
        workspaceId,
        target: "task",
        type: "number",
        name: "Size",
        projectId: project,
        sortOrder: "a0",
      },
      {
        id: fieldIds.select,
        workspaceId,
        target: "task",
        type: "single_select",
        name: "Stream",
        options: [{ id: optionId, label: "Product" }],
        sortOrder: "a1",
      },
      { id: fieldIds.person, workspaceId, target: "task", type: "person", name: "Reviewer", sortOrder: "a2" },
      {
        id: fieldIds.project,
        workspaceId,
        target: "project",
        type: "number",
        name: "Budget",
        sortOrder: "a3",
      },
    ]);
    await db.insert(customFieldValues).values([
      { workspaceId, taskId: legacy, fieldId: fieldIds.number, numberValue: 3 },
      { workspaceId, taskId: late, fieldId: fieldIds.number, numberValue: 4 },
      { workspaceId, taskId: legacy, fieldId: fieldIds.select, optionIds: [optionId] },
      { workspaceId, taskId: legacy, fieldId: fieldIds.person, personId },
    ]);
  }, 120_000);

  afterAll(() => ctx?.handle.close());

  it("uses the completion period, historical first start and a legacy fallback", async () => {
    const result = await query({
      measures: ["throughput", "cycle_time", "lead_time"],
      period: { from: "2026-03-08", to: "2026-03-09" },
      groupBy: [{ dim: "completed_on", grain: "day" }],
    });
    expect(result.period?.dim).toBe("completed_on");
    expect(result.rows).toEqual([
      expect.objectContaining({ completed_on: "2026-03-08", throughput: 4, lead_time: 7 }),
    ]);
    expect(result.rows[0]!.cycle_time).toBeCloseTo(16 / 3);
  });

  it("uses the workspace date and only open states for current age and overdue", async () => {
    expect((await query({ measures: ["open_age", "overdue_count"] })).rows).toEqual([
      { open_age: 3, overdue_count: 1 },
    ]);
  });

  it("supports milestone, cycle and multi-initiative groups without duplicating filter-only counts", async () => {
    const result = await query({
      measures: ["throughput"],
      groupBy: [{ dim: "cycle" }, { dim: "milestone" }, { dim: "initiative" }],
    });
    expect(result.rows).toEqual(
      initiativeIds.map((id, index) => ({
        cycle: "Cycle 91",
        cycle__id: cycle,
        milestone: "Launch",
        milestone__id: milestone,
        initiative: `Initiative ${index + 1}`,
        initiative__id: id,
        throughput: 5,
      })),
    );
    expect(
      (
        await query({
          measures: ["throughput"],
          filters: [projectFilter, { dim: "initiative", op: "in", value: initiativeIds }],
        })
      ).rows,
    ).toEqual([{ throughput: 5 }]);
  });

  it("publishes custom fields in the catalogue and runs and freezes a dashboard using them", async () => {
    const { datasets } = await api("/bi/datasets");
    const catalogue = datasets.find((d: { id: string }) => d.id === "tasks");
    expect(catalogue.dimensions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: field("select"), type: "reference" }),
        expect.objectContaining({ id: field("person"), type: "reference" }),
      ]),
    );
    expect(catalogue.measures).toContainEqual(
      expect.objectContaining({ id: field("number"), aggregate: "sum" }),
    );
    expect(catalogue.measures).not.toContainEqual(expect.objectContaining({ id: field("project") }));
    const dashboard = await api(
      "/bi/dashboards",
      {
        method: "POST",
        json: {
          title: "Custom-field reporting",
          spec: {
            params: { filters: [{ id: "stream", label: "Stream", dim: field("select") }] },
            sections: [
              {
                id: "delivery",
                title: "Delivery",
                widgets: [
                  {
                    id: "size",
                    type: "table",
                    title: "Size by stream and reviewer",
                    query: {
                      dataset: "tasks",
                      measures: [field("number")],
                      filters: [projectFilter],
                      groupBy: [{ dim: field("select") }, { dim: field("person") }],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      201,
    );
    const snapshot = await api(
      `/bi/dashboards/${dashboard.id}/snapshots`,
      {
        method: "POST",
        json: { params: { filters: { stream: optionId } } },
      },
      201,
    );
    const frozen = await api(`/bi/snapshots/${snapshot.id}`);
    expect(frozen.definitions[`tasks.${field("number")}`]).toMatchObject({ label: "Size", unit: "number" });
    expect(frozen.results.widgets[0].result.rows).toEqual([
      expect.objectContaining({
        [field("number")]: 3,
        [field("select")]: "Product",
        [`${field("select")}__id`]: optionId,
        [`${field("person")}__id`]: personId,
      }),
    ]);
  });

  it("keeps cycle and initiative fields outside a Tasks-only BI token", async () => {
    const response = await ctx.req("/v1/me/api-tokens", {
      method: "POST",
      cookie,
      json: { name: "BI tasks", scope: "read", modules: ["bi", "tasks"] },
    });
    expect(response.status).toBe(201);
    const token = (await response.json()).token;
    const auth = { cookie: undefined, headers: { authorization: `Bearer ${token}`, origin: "" } };
    const { datasets } = await api("/bi/datasets", auth);
    const fields = datasets
      .find((d: { id: string }) => d.id === "tasks")
      .dimensions.map((d: { id: string }) => d.id);
    expect(fields).toContain("milestone");
    expect(fields).toContain(field("select"));
    for (const dim of ["cycle", "initiative"]) {
      expect(fields).not.toContain(dim);
      const spec = { dataset: "tasks", measures: ["task_count"], groupBy: [{ dim }] };
      const denied = await api(`/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`, auth, 403);
      expect(denied.error.code).toBe("bi_field_forbidden");
    }
  });

  it.each(["Delivery health", "Team throughput"])("runs the %s starter", async (title) => {
    const template = biTemplates("GBP").find((t) => t.title === title)!;
    const dashboard = await api(
      "/bi/dashboards",
      {
        method: "POST",
        json: { title, spec: template.spec },
      },
      201,
    );
    const results = await api(`/bi/dashboards/${dashboard.id}/data`);
    expect(results.widgets.length).toBeGreaterThan(0);
    for (const widget of results.widgets) expect(widget.status, JSON.stringify(widget)).toBe("ok");
  });
});
