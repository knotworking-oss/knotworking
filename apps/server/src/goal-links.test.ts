import { textToDoc } from "@knotworking/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

describe("Goal links (governance objectives ↔ projects and initiatives)", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let boot: any;
  let teamId: string;

  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, cookie, json });
  async function ok(path: string, method = "GET", json?: unknown, status = 200, cookie = owner) {
    const res = await call(path, method, json, cookie);
    expect(res.status, await res.clone().text()).toBe(status);
    return res.json();
  }
  const access = (module: string, level: string | null) =>
    ok(`/members/${memberId}/module-access/${module}`, "PUT", { level });

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    memberId = (await (await ctx.req("/v1/me", { cookie: member })).json()).user.id;
    boot = await ok("/bootstrap?taskWindow=recent");
    teamId = boot.teams.find((team: { key: string }) => team.key === "SAL").id;
  }, 60000);
  afterAll(() => ctx?.handle.close());

  it("links many to many, derives progress, shows both sides and feeds the review evidence", async () => {
    const state = (type: string) =>
      boot.workflowStates.find((row: any) => row.teamId === teamId && row.type === type).id;
    const project = await ok("/projects", "POST", { name: "Allergen portal" }, 201);
    const other = await ok("/projects", "POST", { name: "Supplier audits" }, 201);
    for (const type of ["completed", "started", "canceled"])
      await ok("/tasks", "POST", { title: type, teamId, projectId: project.id, stateId: state(type) }, 201);
    await ok(
      `/projects/${project.id}/updates`,
      "POST",
      {
        health: "at_risk",
        body: textToDoc("Waiting on the label supplier."),
      },
      201,
    );
    const initiative = await ok(
      "/roadmap/initiatives",
      "POST",
      { name: "Customer trust", projectIds: [other.id] },
      201,
    );
    const objective = await ok(
      "/governance/objectives",
      "POST",
      { title: "Publish allergen data online", category: "food_safety", progressMode: "linked_projects" },
      201,
    );
    const second = await ok(
      "/governance/objectives",
      "POST",
      { title: "Fewer complaints", category: "quality" },
      201,
    );
    const cursor = (await ok("/bootstrap")).cursor;

    const link = await ok(
      `/governance/objectives/${objective.id}/links`,
      "POST",
      { target: "project", targetId: project.id },
      201,
    );
    await ok(
      `/governance/objectives/${objective.id}/links`,
      "POST",
      { target: "initiative", targetId: initiative.id },
      201,
    );
    await ok(
      `/governance/objectives/${second.id}/links`,
      "POST",
      { target: "project", targetId: project.id },
      201,
    );
    expect(
      (
        await call(`/governance/objectives/${objective.id}/links`, "POST", {
          target: "project",
          targetId: project.id,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/governance/objectives/${objective.id}/links`, "POST", {
          target: "project",
          targetId: objective.id,
        })
      ).status,
    ).toBe(404);

    const detail = await ok(`/governance/objectives/${objective.id}`);
    expect(detail.objective).toMatchObject({
      progressMode: "linked_projects",
      derivedProgress: { projects: 1, completed: 1, total: 2, percent: 50 },
    });
    expect(detail.links).toHaveLength(2);
    expect(detail.links.find((row: any) => row.target === "project")).toMatchObject({
      targetName: "Allergen portal",
      project: {
        progress: { completed: 1, total: 2 },
        latestUpdate: { health: "at_risk", excerpt: "Waiting on the label supplier." },
      },
    });
    expect(detail.links.find((row: any) => row.target === "initiative")).toMatchObject({
      initiative: { projectIds: [other.id], progress: { completed: 0, total: 0 } },
    });
    // A project contributes to several goals.
    const ofProject = await ok(`/governance/objective-links?projectId=${project.id}`);
    expect(ofProject.links.map((row: any) => row.objectiveTitle).sort()).toEqual([
      "Fewer complaints",
      "Publish allergen data online",
    ]);
    // The roadmap lists every goal of a record and can group by goal.
    expect((await ok("/roadmap")).goals.filter((row: any) => row.targetId === project.id)).toHaveLength(2);
    // Manual objectives don't derive progress.
    const listed = await ok("/governance/objectives");
    expect(listed.objectives.find((row: any) => row.id === second.id).derivedProgress).toBeNull();

    // Management review evidence carries the linked projects' status.
    const today = (await ok("/governance/overview")) && new Date().toISOString().slice(0, 10);
    const review = await ok(
      "/governance/reviews",
      "POST",
      { title: "Goals review", periodFrom: "2026-01-01", periodTo: today },
      201,
    );
    const evidence = (await ok(`/governance/reviews/${review.id}`)).evidence;
    expect(evidence.objectives.list.find((row: any) => row.id === objective.id)).toMatchObject({
      derivedProgress: { percent: 50 },
      projects: [
        expect.objectContaining({
          name: "Allergen portal",
          health: "at_risk",
          progress: { completed: 1, total: 2 },
        }),
      ],
    });

    // Search finds objectives for Governance readers.
    const found = await ok(`/search?q=${encodeURIComponent("allergen data")}&scope=objectives`);
    expect(found.objectives).toContainEqual(expect.objectContaining({ id: objective.id }));

    // A Governance reader without Tasks sees neither the project links nor the derived progress.
    await access("governance", "write");
    await access("tasks", "none");
    const limited = await ok(`/governance/objectives/${objective.id}`, "GET", undefined, 200, member);
    expect(limited.links.map((row: any) => row.target)).toEqual([]);
    expect(limited.objective.derivedProgress).toBeNull();
    expect(
      (
        await call(
          `/governance/objectives/${second.id}/links`,
          "POST",
          { target: "project", targetId: other.id },
          member,
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(`/governance/objectives/${objective.id}/links/${link.id}`, "DELETE", undefined, member))
        .status,
    ).toBe(403);
    const sync = await (await call(`/sync?after=${cursor}`, "GET", undefined, member)).json();
    expect(sync.changes.filter((row: any) => row.entity === "governance_objective_link")).toEqual([]);
    expect((await call(`/search?q=allergen&scope=objectives`, "GET", undefined, member)).status).toBe(200);
    // With Tasks back and Roadmap off, the member sees only the project links in sync.
    await access("tasks", null);
    await access("roadmap", "none");
    const tasksOnlySync = await (await call(`/sync?after=${cursor}`, "GET", undefined, member)).json();
    expect(
      tasksOnlySync.changes
        .filter((row: any) => row.entity === "governance_objective_link")
        .map((row: any) => row.data.projectId),
    ).toEqual([project.id, project.id]);
    // With Roadmap back too, the initiative link appears in sync as well.
    await access("roadmap", null);
    const synced = await (await call(`/sync?after=${cursor}`, "GET", undefined, member)).json();
    expect(
      synced.changes
        .filter((row: any) => row.entity === "governance_objective_link")
        .map((row: any) => row.data.projectId ?? row.data.initiativeId),
    ).toEqual([project.id, initiative.id, project.id]);
    // Without Governance, nothing.
    await access("governance", "none");
    expect((await call(`/governance/objective-links`, "GET", undefined, member)).status).toBe(403);
    const none = await (await call(`/sync?after=${cursor}`, "GET", undefined, member)).json();
    expect(none.changes.filter((row: any) => row.entity === "governance_objective_link")).toEqual([]);
    expect((await call("/roadmap/goals", "GET", undefined, member)).status).toBe(403);
    await access("governance", null);

    // Unlinking and deleting an initiative remove links; a deleted project's link is hidden.
    await ok(`/governance/objectives/${objective.id}/links/${link.id}`, "DELETE");
    expect((await call(`/governance/objectives/${objective.id}/links/${link.id}`, "DELETE")).status).toBe(
      404,
    );
    expect((await call(`/roadmap/initiatives/${initiative.id}`, "DELETE")).status).toBe(204);
    expect((await ok(`/governance/objectives/${objective.id}`)).links).toEqual([]);
    expect((await call(`/projects/${project.id}`, "DELETE")).status).toBe(204);
    expect((await ok(`/governance/objective-links?objectiveId=${second.id}`)).links).toEqual([]);
  });
});
