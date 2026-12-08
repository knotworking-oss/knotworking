import { createHmac } from "node:crypto";
import { docToPlainText, newId, type IntakeFormInput } from "@knotworking/core";
import { automationRuns, intakeSubmissions } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const emailSecret = "relay-test-secret-0123456789abcdef";
describe("intake and triage", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let workspaceId: string;
  let teamId: string;
  let triageStateId: string;
  let acceptStateId: string;
  let canceledId: string;
  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });
  const publicCall = (id: string, method = "GET", json?: unknown) =>
    ctx.req(`/v1/public/intake/acme/${id}`, { method, json });
  const config = (patch: Partial<IntakeFormInput> = {}): IntakeFormInput => ({
    name: "Request form",
    teamId,
    projectId: null,
    triageStateId,
    acceptStateId,
    enabled: true,
    emailEnabled: false,
    visibility: "public",
    fields: [
      { target: "title", label: "Subject", required: true },
      { target: "description", label: "Details", required: false },
    ],
    ...patch,
  });
  async function createForm(patch: Partial<IntakeFormInput> = {}) {
    const res = await call("/intake/forms", "POST", config(patch));
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string; revision: string };
  }
  async function challenge(id: string) {
    const res = await publicCall(id);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["challenge", "fields", "name", "revision"]);
    return body.challenge as string;
  }
  async function submitMember(form: { id: string; revision: string }, title: string) {
    const res = await call(
      `/intake/forms/${form.id}/submit`,
      "POST",
      {
        key: newId(),
        revision: form.revision,
        answers: { title },
      },
      member,
    );
    expect(res.status, await res.clone().text()).toBe(202);
    return (await res.json()).taskId as string;
  }

  beforeAll(async () => {
    ctx = await makeApp({
      seed: true,
      activeModules: ["tasks", "intake", "automation"],
      intakeEmailSecret: emailSecret,
      publicRateLimit: { max: 200, windowMs: 60_000 },
    });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await (await call("/bootstrap")).json();
    workspaceId = boot.workspace.id;
    teamId = boot.teams[0].id;
    acceptStateId = boot.workflowStates.find((s: any) => s.teamId === teamId && s.type === "unstarted").id;
    canceledId =
      boot.workflowStates.find((s: any) => s.teamId === teamId && s.type === "canceled")?.id ??
      (await (await call(`/teams/${teamId}/states`, "POST", { name: "Declined", type: "canceled" })).json())
        .id;
    const state = await call(`/teams/${teamId}/states`, "POST", { name: "Triage", type: "triage" });
    expect(state.status, await state.clone().text()).toBe(201);
    triageStateId = (await state.json()).id;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("keeps member forms private, restricts publishing and revalidates route and revision", async () => {
    expect((await call("/intake/forms", "POST", config(), member)).status).toBe(403);
    expect((await call("/intake/forms", "POST", config({ projectId: newId() }))).status).toBe(400);
    const form = await createForm({ visibility: "members" });
    expect((await publicCall(form.id)).status).toBe(404);
    expect((await call(`/intake/forms/${form.id}`, "GET", undefined, member)).status).toBe(200);
    const response = await call(`/intake/forms/${form.id}`, "PUT", {
      form: config(),
      revision: form.revision,
    });
    expect(response.status).toBe(200);
    const token = await challenge(form.id);
    const stale = { key: newId(), revision: form.revision, answers: { title: "Old form" }, challenge: token };
    expect((await publicCall(form.id, "POST", stale)).status).toBe(409);
    expect((await ctx.req(`/v1/public/intake/missing/${form.id}`)).status).toBe(404);
    expect((await publicCall(form.id, "POST", { ...stale, website: "bot" })).status).toBe(400);
  });

  it("deduplicates overlapping public delivery, sanitizes it and defers automation until acceptance", async () => {
    const fieldRes = await call("/tasks/custom-fields", "POST", {
      target: "task",
      type: "number",
      name: "Effort",
      teamId,
    });
    expect(fieldRes.status, await fieldRes.clone().text()).toBe(201);
    const { id: fieldId } = await fieldRes.json();
    const projectRes = await call("/projects", "POST", { name: "Intake destination", teamIds: [teamId] });
    expect(projectRes.status, await projectRes.clone().text()).toBe(201);
    const { id: projectId } = await projectRes.json();
    const form = await createForm({
      projectId,
      fields: [...config().fields, { target: fieldId, label: "Effort", required: true }],
    });
    const rule = await call("/automation/rules", "POST", {
      name: "Request accepted",
      teamId,
      trigger: "task_created",
      actions: [{ kind: "set_state", stateId: acceptStateId }],
      enabled: true,
      filter: null,
    });
    expect(rule.status, await rule.clone().text()).toBe(201);
    const input = {
      key: newId(),
      revision: form.revision,
      challenge: await challenge(form.id),
      answers: {
        title: "Public\u0000 request",
        description: "<img onerror=alert(1)>\r\nPlain text",
        [fieldId]: 12,
      },
    };
    expect((await publicCall(form.id, "POST", { ...input, challenge: "bad" })).status).toBe(400);
    expect(
      (
        await publicCall(form.id, "POST", {
          ...input,
          answers: { ...input.answers, assigneeId: newId() },
        })
      ).status,
    ).toBe(400);
    const responses = await Promise.all([
      publicCall(form.id, "POST", input),
      publicCall(form.id, "POST", input),
    ]);
    for (const res of responses) {
      expect(res.status, await res.clone().text()).toBe(202);
      expect(await res.json()).toEqual({ received: true });
    }
    expect((await publicCall(form.id, "POST", { ...input, answers: { title: "Different" } })).status).toBe(
      409,
    );
    const receipts = await ctx.handle.db
      .select()
      .from(intakeSubmissions)
      .where(eq(intakeSubmissions.formId, form.id));
    expect(receipts).toHaveLength(1);
    const taskId = receipts[0]!.taskId;
    const task = await (await call(`/tasks/${taskId}`)).json();
    expect(task).toMatchObject({
      stateId: triageStateId,
      creatorId: null,
      projectId,
      source: "form",
      title: "Public request",
      startedAt: null,
      canceledAt: null,
      completedAt: null,
    });
    expect(docToPlainText(task.description)).toContain("<img onerror=alert(1)>");
    expect(task.description.content[0].content[0]).toEqual({ type: "text", text: "<img onerror=alert(1)>" });
    const fields = await (await call(`/tasks/custom-fields/task/${taskId}/values`)).json();
    expect(fields.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: fieldId, value: 12 })]),
    );
    expect((await call(`/tasks/${taskId}`, "PATCH", { stateId: acceptStateId })).status).toBe(409);
    expect(
      await ctx.handle.db.select().from(automationRuns).where(eq(automationRuns.taskId, taskId)),
    ).toHaveLength(0);

    const path = `/intake/triage/${taskId}`;
    const dec = { action: "accept" };
    const accepts = await Promise.all([call(path, "POST", dec), call(path, "POST", dec)]);
    expect(accepts.map((res) => res.status)).toEqual([200, 200]);
    expect(await (await call(`/tasks/${taskId}`)).json()).toMatchObject({
      stateId: acceptStateId,
      creatorId: null,
    });
    expect(
      await ctx.handle.db.select().from(automationRuns).where(eq(automationRuns.taskId, taskId)),
    ).toHaveLength(1);
    // The public submission has no human actor; the triage decision is the member's.
    expect((await (await call(`/tasks/${taskId}/activity`)).json()).events).toMatchObject([
      { source: "session", actorId: expect.any(String), details: { kind: "updated" } },
      { source: "form", actorId: null, details: { kind: "created" } },
    ]);
  });

  it("snoozes, wakes, declines and links duplicates through the task lifecycle", async () => {
    const form = await createForm({ visibility: "members" });
    const taskId = await submitMember(form, "Potential duplicate");
    const other = await submitMember(form, "Original request");
    const path = `/intake/triage/${taskId}`;
    const queue = `/intake/triage?teamId=${teamId}`;
    const until = new Date(Date.now() + 3600_000).toISOString();
    expect((await call(path, "POST", { action: "snooze", until }, member)).status).toBe(200);
    expect((await (await call(queue)).json()).items.map((row: any) => row.id)).not.toContain(taskId);
    expect((await (await call(`${queue}&snoozed=true`)).json()).items.map((row: any) => row.id)).toContain(
      taskId,
    );
    expect((await call(path, "POST", { action: "wake" })).status).toBe(200);
    expect((await call(path, "POST", { action: "duplicate", targetId: newId() })).status).toBe(404);
    expect((await call(path, "POST", { action: "duplicate", targetId: other })).status).toBe(200);
    expect(await (await call(`/tasks/${taskId}`)).json()).toMatchObject({
      stateId: canceledId,
      canceledAt: expect.any(String),
    });
    expect(await (await call(`/tasks/${taskId}/links`)).json()).toMatchObject({
      links: [{ kind: "duplicate_of", task: { id: other } }],
    });
    expect((await (await call(`/tasks/${other}/activity`)).json()).events[0]).toMatchObject({
      source: "session",
      details: { kind: "link_added", link: "duplicate_of", fromTaskId: taskId, toTaskId: other },
    });
    expect((await call(`/intake/triage/${other}`, "POST", { action: "decline" })).status).toBe(200);
    expect((await call(`/intake/triage/${other}`, "POST", { action: "accept" })).status).toBe(409);
  });

  it("authenticates per-form relay delivery, deduplicates messages and enforces durable public quotas", async () => {
    const form = await createForm({ emailEnabled: true });
    const token = createHmac("sha256", emailSecret)
      .update(`knotworking-intake-email/v1:acme:${form.id}`)
      .digest("hex");
    const message = {
      messageId: "<example@relay.test>",
      subject: "Plain subject",
      text: "<strong>Literal</strong>",
    };
    const post = (bearer: string, json = message) =>
      ctx.req(`/v1/public/intake/acme/${form.id}/email`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}` },
        json,
      });
    expect((await post("wrong")).status).toBe(404);
    expect((await post(token)).status).toBe(202);
    expect((await post(token)).status).toBe(202);
    expect((await post(token, { ...message, subject: "Different" })).status).toBe(409);
    const [receipt] = await ctx.handle.db
      .select()
      .from(intakeSubmissions)
      .where(eq(intakeSubmissions.formId, form.id));
    expect(await (await call(`/tasks/${receipt!.taskId}`)).json()).toMatchObject({
      source: "email",
      creatorId: null,
    });
    await ctx.handle.db.insert(intakeSubmissions).values(
      Array.from({ length: 30 }, () => ({
        workspaceId,
        formId: form.id,
        taskId: newId(),
        acceptStateId,
        channel: "public" as const,
        payloadHash: "fixture",
        deliveryKey: newId(),
      })),
    );
    expect(
      (
        await publicCall(form.id, "POST", {
          key: newId(),
          revision: form.revision,
          challenge: await challenge(form.id),
          answers: { title: "Over quota" },
        })
      ).status,
    ).toBe(429);
    expect(
      (
        await call(`/intake/forms/${form.id}`, "PUT", {
          form: config({ enabled: false, emailEnabled: true }),
          revision: form.revision,
        })
      ).status,
    ).toBe(200);
    expect((await post(token)).status).toBe(404);
    expect((await publicCall(form.id)).status).toBe(404);
  });
  it("filters Intake sync records from Tasks-only credentials and closes public routes with the module", async () => {
    const tokenRes = await ctx.req("/v1/me/api-tokens", {
      method: "POST",
      cookie: owner,
      json: { name: "Tasks only", scope: "read", modules: ["tasks"] },
    });
    expect(tokenRes.status).toBe(201);
    const { token } = await tokenRes.json();
    const headers = { authorization: `Bearer ${token}` };
    const { cursor } = await (await call("/bootstrap")).json();
    const form = await createForm();
    const taskId = await submitMember(form, "Visible task");
    const sync = `/sync?after=${cursor}`;
    const ownerSync = await (await call(sync)).json();
    expect(ownerSync.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entity: "intake_form", entityId: form.id }),
        expect.objectContaining({ entity: "intake_submission", entityId: taskId }),
      ]),
    );
    const scopedSync = await (await ctx.req(`/v1/workspaces/acme${sync}`, { headers })).json();
    expect(scopedSync.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ entity: "task", entityId: taskId })]),
    );
    expect(scopedSync.changes.some((change: { entity: string }) => change.entity.startsWith("intake_"))).toBe(
      false,
    );
    expect((await ctx.req("/v1/workspaces/acme/intake/forms", { headers })).status).toBe(403);
    expect((await call("/module-settings", "PATCH", { modules: ["tasks"] })).status).toBe(200);
    expect((await publicCall(form.id)).status).toBe(404);
  });
});
