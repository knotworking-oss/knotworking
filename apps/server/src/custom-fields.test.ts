import { newId, type TaskFilter, type TaskFilterExpression } from "@knotworking/core";
import { tasks } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

describe("planner custom fields", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let teamId: string;
  let projectId: string;
  let taskId: string;

  const fieldsPath = "/tasks/custom-fields";
  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, cookie, json });
  const read = async (path: string) => (await call(path)).json();
  async function create(path: string, input: unknown) {
    const res = await call(path, "POST", input);
    expect(res.status).toBe(201);
    return res.json();
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await read("/bootstrap");
    teamId = boot.teams[0].id;
    projectId = (await create("/projects", { name: "Workspace rollout", teamIds: [teamId] })).id;
    taskId = (await create("/tasks", { teamId, projectId, title: "Test workflows" })).id;
  }, 60_000);
  afterAll(() => ctx.handle.close());

  it("lets writers edit values and restricts definitions to managers", async () => {
    const input = { name: "Confidence", target: "task", type: "number", teamId };
    expect((await call(fieldsPath, "POST", input, member)).status).toBe(403);
    const field = await create(fieldsPath, input);
    const base = `${fieldsPath}/task/${taskId}/values`;
    expect(await read(base)).toMatchObject({ fields: [{ id: field.id, value: null }] });
    expect((await call(`${base}/${field.id}`, "PUT", { value: "3" }, member)).status).toBe(400);
    expect((await call(`${base}/${field.id}`, "PUT", { value: 3.25 }, member)).status).toBe(200);
    expect(await read(base)).toMatchObject({ fields: [{ id: field.id, value: 3.25 }] });
    const anotherTeam = await create("/teams", { name: "Field test", key: "FIELD" });
    const other = await create("/tasks", { teamId: anotherTeam.id, title: "Other team" });
    expect(await read(`${fieldsPath}/task/${other.id}/values`)).toEqual({ fields: [] });
    expect(
      (await call(`${fieldsPath}/task/${other.id}/values/${field.id}`, "PUT", { value: 3.25 })).status,
    ).toBe(404);
    expect((await call(`${fieldsPath}/${field.id}`, "DELETE")).status).toBe(204);
    expect(await read(base)).toEqual({ fields: [] });
  });

  it("validates project select options and keeps stored values through a rename", async () => {
    const option = { id: newId(), label: "Phase one" };
    const field = await create(fieldsPath, {
      target: "project",
      type: "single_select",
      name: "Phase",
      teamId,
      options: [option],
    });
    const path = `${fieldsPath}/project/${projectId}/values`;
    expect((await call(`${path}/${field.id}`, "PUT", { value: newId() })).status).toBe(400);
    expect((await call(`${path}/${field.id}`, "PUT", { value: option.id })).status).toBe(200);
    expect(
      (await call(`${fieldsPath}/${field.id}`, "PATCH", { options: [{ ...option, label: "First" }] })).status,
    ).toBe(200);
    expect(
      (await call(`${fieldsPath}/${field.id}`, "PATCH", { options: [{ id: newId(), label: "Other" }] }))
        .status,
    ).toBe(400);
    expect(await read(path)).toMatchObject({
      fields: [{ id: field.id, value: option.id, options: [{ label: "First" }] }],
    });
    expect((await call(`${path}/${field.id}`, "PUT", { value: null })).status).toBe(200);
    expect(await read(path)).toMatchObject({ fields: [{ id: field.id, value: null }] });
  });

  it("searches stored task text while the field applies to the task", async () => {
    const field = await create(fieldsPath, { target: "task", type: "text", name: "Lookup", projectId });
    const path = `${fieldsPath}/task/${taskId}/values/${field.id}`;
    expect((await call(path, "PUT", { value: "Quokka reference" })).status).toBe(200);
    expect(await read("/search?q=quokka&scope=tasks")).toMatchObject({
      tasks: [{ id: taskId, snippet: "Quokka reference" }],
    });
    expect((await call(`/tasks/${taskId}`, "PATCH", { projectId: null })).status).toBe(200);
    expect(await read("/search?q=quokka&scope=tasks")).toMatchObject({ tasks: [] });
  });

  it("reopens saved custom-field filters and matches tasks outside the recent window", async () => {
    const boot = await read("/bootstrap");
    const stateId = boot.workflowStates.find(
      (state: { teamId: string; type: string }) => state.teamId === teamId && state.type === "completed",
    ).id;
    const older = await create("/tasks", { teamId, projectId, stateId, title: "Historical request" });
    const recent = await create("/tasks", { teamId, projectId, title: "Recent request" });
    const nearMatch = await create("/tasks", { teamId, projectId, title: "Similar notes" });
    const option = { id: newId(), label: "High" };
    const [impact, checked, notes] = await Promise.all([
      create(fieldsPath, { target: "task", type: "single_select", name: "Impact", options: [option] }),
      create(fieldsPath, { target: "task", type: "checkbox", name: "Reviewed", teamId }),
      create(fieldsPath, { target: "task", type: "text", name: "Notes", projectId }),
    ]);
    const set = async (task: string, fieldId: string, value: unknown) =>
      expect((await call(`${fieldsPath}/task/${task}/values/${fieldId}`, "PUT", { value })).status).toBe(200);
    for (const task of [older, recent]) {
      await set(task.id, impact.id, option.id);
      await set(task.id, checked.id, false);
      await set(task.id, notes.id, "Customer ref: 50%_done");
    }
    await set(nearMatch.id, impact.id, option.id);
    await set(nearMatch.id, notes.id, "Customer ref: 500Xdone");
    await ctx.handle.db
      .update(tasks)
      .set({ updatedAt: new Date("2020-01-01") })
      .where(eq(tasks.id, older.id));
    const snapshot = await read("/bootstrap?taskWindow=recent");
    expect(snapshot.tasks.map((task: { id: string }) => task.id)).not.toContain(older.id);

    const conditions: TaskFilterExpression[] = [
      { field: "customField", fieldId: impact.id, type: "single_select", op: "eq", value: option.id },
      { field: "customField", fieldId: checked.id, type: "checkbox", op: "eq", value: false },
      { field: "customField", fieldId: notes.id, type: "text", op: "contains", value: "50%_done" },
    ];
    const filter: TaskFilter = { version: 1, expression: { and: conditions } };
    const saved = await create("/tasks/views", {
      name: "Customer follow-up",
      scope: "personal",
      spec: { filter, layout: "list", sort: "manual" },
    });
    const restored = await read(`/tasks/views/${saved.id}`);
    expect(restored.spec.filter).toEqual(filter);
    const match = async (filter: TaskFilter, query: Record<string, string> = {}) => {
      const response = await call(
        `/tasks?${new URLSearchParams({ filter: JSON.stringify(filter), ...query })}`,
      );
      expect(response.status).toBe(200);
      return (await response.json()).tasks.map((task: { id: string }) => task.id).sort();
    };
    expect(await match(restored.spec.filter)).toEqual([older.id, recent.id].sort());
    expect(await match(restored.spec.filter, { closedBefore: snapshot.closedWindow.cutoff })).toEqual([
      older.id,
    ]);
    for (const expression of conditions.slice(1)) {
      expect(await match({ version: 1, expression })).toEqual([older.id, recent.id].sort());
    }

    expect(
      (
        await call(`${fieldsPath}/${impact.id}`, "PATCH", {
          name: "Customer impact",
          options: [{ ...option, label: "Severe" }],
        })
      ).status,
    ).toBe(200);
    expect(await match(restored.spec.filter)).toEqual([older.id, recent.id].sort());
    expect((await call(`/tasks/${recent.id}`, "PATCH", { projectId: null })).status).toBe(200);
    expect(await match(restored.spec.filter)).toEqual([older.id]);
    expect((await call(`${fieldsPath}/${notes.id}`, "DELETE")).status).toBe(204);
    expect(await match(restored.spec.filter)).toEqual([]);
    expect((await read(`/tasks/views/${saved.id}`)).spec.filter).toEqual(filter);
  });
});
