import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const W = "/v1/workspaces/acme";

/**
 * Task history for changes that don't go through the task form: structural deletes that detach
 * or move tasks, links, deleted counterparts and API tokens. Each change is recorded in the same
 * transaction as its sync change, with the caller's source.
 */
describe("task activity for indirect changes", () => {
  let ctx: TestCtx;
  let ada: string;
  let adaId: string;
  let teamId: string;
  let todoId: string;

  const call = async (method: string, path: string, json?: unknown) =>
    ctx.req(`${W}${path}`, { method, cookie: ada, ...(json === undefined ? {} : { json }) });
  const created = async (path: string, json: unknown) => {
    const res = await call("POST", path, json);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string };
  };
  const newTask = (title: string, extra: object = {}) => created("/tasks", { teamId, title, ...extra });
  const latest = async (taskId: string) =>
    (await (await call("GET", `/tasks/${taskId}/activity`)).json()).events[0];

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const boot = await (await call("GET", "/bootstrap")).json();
    teamId = boot.teams[0].id;
    todoId = boot.workflowStates.find(
      (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === "unstarted",
    ).id;
    adaId = boot.users.find((u: { name: string }) => u.name.startsWith("Ada")).id;
  }, 60_000);
  afterAll(() => ctx.handle.close());

  it("records tasks moved out of a deleted workflow state", async () => {
    const state = await created(`/teams/${teamId}/states`, { name: "Parked", type: "unstarted" });
    const task = await newTask("Parked work", { stateId: state.id });
    expect((await call("DELETE", `/states/${state.id}?moveTasksTo=${todoId}`)).status).toBe(204);
    expect(await latest(task.id)).toMatchObject({
      actorId: adaId,
      source: "session",
      details: { kind: "updated", changes: { stateId: { from: state.id, to: todoId } } },
    });
  });

  it("records a deleted label coming off each task", async () => {
    const keep = await created("/labels", { name: "Keep" });
    const drop = await created("/labels", { name: "Drop" });
    const task = await newTask("Labelled", { labelIds: [keep.id, drop.id] });
    expect((await call("DELETE", `/labels/${drop.id}`)).status).toBe(204);
    expect(await latest(task.id)).toMatchObject({
      details: {
        kind: "updated",
        changes: { labelIds: { from: [keep.id, drop.id].sort(), to: [keep.id] } },
      },
    });
  });

  it("records tasks detached by deleting a milestone, a section and their project", async () => {
    const project = await created("/projects", { name: "Detach", teamIds: [teamId] });
    const milestone = await created(`/projects/${project.id}/milestones`, { name: "Beta" });
    const section = await created(`/projects/${project.id}/sections`, { name: "Build" });
    const a = await newTask("In milestone", { projectId: project.id, milestoneId: milestone.id });
    const b = await newTask("In section", { projectId: project.id, sectionId: section.id });
    const c = await newTask("In both", {
      projectId: project.id,
      milestoneId: milestone.id,
      sectionId: section.id,
    });

    expect((await call("DELETE", `/projects/${project.id}/milestones/${milestone.id}`)).status).toBe(204);
    expect((await latest(a.id)).details).toEqual({
      kind: "updated",
      changes: { milestoneId: { from: milestone.id, to: null } },
    });
    expect((await call("DELETE", `/projects/${project.id}/sections/${section.id}`)).status).toBe(204);
    expect((await latest(b.id)).details).toEqual({
      kind: "updated",
      changes: { sectionId: { from: section.id, to: null } },
    });

    const d = await newTask("Plain project task", { projectId: project.id });
    expect((await call("DELETE", `/projects/${project.id}`)).status).toBe(204);
    for (const id of [a.id, b.id, c.id, d.id]) {
      expect((await latest(id)).details).toEqual({
        kind: "updated",
        changes: { projectId: { from: project.id, to: null } },
      });
    }
  });

  it("records links on both tasks and relations removed with a deleted task", async () => {
    const a = await newTask("Original");
    const b = await newTask("Copy");
    const link = await created(`/tasks/${b.id}/links`, { kind: "duplicate_of", targetId: a.id });
    const added = { kind: "link_added", link: "duplicate_of", fromTaskId: b.id, toTaskId: a.id };
    expect((await latest(a.id)).details).toEqual(added);
    expect((await latest(b.id)).details).toEqual(added);
    expect((await call("DELETE", `/tasks/${a.id}/links/${link.id}`)).status).toBe(204);
    expect((await latest(b.id)).details).toEqual({ ...added, kind: "link_removed" });

    const blocker = await newTask("Blocker");
    expect(
      (await call("POST", "/task-relations", { blockingTaskId: blocker.id, blockedTaskId: b.id })).status,
    ).toBe(201);
    await created(`/tasks/${b.id}/links`, { kind: "related", targetId: a.id });
    expect((await call("DELETE", `/tasks/${b.id}`)).status).toBe(204);
    expect((await latest(blocker.id)).details).toEqual({
      kind: "dependency_removed",
      blockingTaskId: blocker.id,
      blockedTaskId: b.id,
    });
    expect((await latest(a.id)).details).toMatchObject({ kind: "link_removed", link: "related" });
  });

  it("records changes made with an API token as the token's owner", async () => {
    const mint = await ctx.req("/v1/me/api-tokens", {
      method: "POST",
      cookie: ada,
      json: { name: "Activity test", scope: "write" },
    });
    expect(mint.status, await mint.clone().text()).toBe(201);
    const { token } = await mint.json();
    const res = await ctx.req(`${W}/tasks`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, origin: "" },
      json: { teamId, title: "From a script" },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await latest((await res.json()).id)).toMatchObject({
      actorId: adaId,
      source: "token",
      details: { kind: "created" },
    });
  });
});
