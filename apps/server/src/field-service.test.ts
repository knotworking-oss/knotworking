import {
  addDaysToIsoDate,
  DEFAULT_TIME_ZONE,
  defaultServiceDeskTargets,
  moduleIds,
  newId,
  todayInZone,
} from "@knotworking/core";
import { fieldJobs, fieldJobTechnicians, notifications } from "@knotworking/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const base = "/v1/workspaces/acme";
const today = todayInZone(DEFAULT_TIME_ZONE);
/** A 1×1 PNG, as a signature pad would send. */
const SIGNATURE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const at = (hoursFromNow: number) => new Date(Date.now() + hoursFromNow * 3_600_000).toISOString();

describe("Field service", () => {
  let ctx: TestCtx;
  let ada: string;
  let marcus: string;
  let ids: { ada: string; marcus: string; priya: string; teamId: string };
  let customerId: string;
  let siteId: string;
  let typeId: string;

  const body = async (response: Res, status = 200) => {
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const req = (method: string, path: string, json?: unknown, cookie = ada) =>
    ctx.req(`${base}${path}`, { method, cookie, json });
  const newJob = async (fields: Record<string, unknown> = {}, cookie = ada) =>
    body(
      await req(
        "POST",
        "/field-service/jobs",
        { commandId: newId(), customerId, typeId, title: "Boiler service", ...fields },
        cookie,
      ),
      201,
    );
  const schedule = async (
    job: { id: string; revision: number },
    start: number,
    end: number,
    techs: string[],
  ) =>
    body(
      await req("POST", `/field-service/jobs/${job.id}/schedule`, {
        expectedRevision: job.revision,
        scheduledStart: at(start),
        scheduledEnd: at(end),
        technicianIds: techs,
      }),
    );
  const step = async (
    job: { id: string; revision: number },
    action: string,
    json: object = {},
    status = 200,
  ) =>
    body(
      await req("POST", `/field-service/jobs/${job.id}/${action}`, {
        expectedRevision: job.revision,
        ...json,
      }),
      status,
    );

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: [...moduleIds] });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await (await ctx.req(`${base}/bootstrap`, { cookie: ada })).json();
    const user = (email: string) => boot.users.find((u: { email: string }) => u.email === email).id;
    ids = {
      ada: user("ada@knotworking.dev"),
      marcus: user("marcus@knotworking.dev"),
      priya: user("priya@knotworking.dev"),
      teamId: boot.teams[0].id,
    };
    const customer = await body(
      await req("POST", "/customers", {
        code: "FS-CUST",
        name: "Harbour Hotels",
        address: "1 Quay Street, Bristol",
        contactName: "Sam Reed",
        phone: "0117 000 0000",
      }),
      201,
    );
    customerId = customer.id;
    const site = await body(
      await req("POST", `/customers/${customerId}/sites`, {
        code: "WEST",
        name: "West Wing",
        address: "2 Quay Street, Bristol",
        contactName: "Lee Hart",
      }),
      201,
    );
    siteId = site.id;
    const types = await body(
      await req("POST", "/field-service/types", { name: "Boiler service", defaultDurationMinutes: 90 }),
      201,
    );
    typeId = types.types[0].id;
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("is opt-in, and job types need manage", async () => {
    expect((await req("GET", "/field-service/jobs", undefined, marcus)).status).toBe(403);
    // Field service needs Customers (a hard dependency, off by default) as well as its own grant.
    await body(await req("PUT", `/members/${ids.marcus}/module-access/customers`, { level: "read" }));
    await body(await req("PUT", `/members/${ids.marcus}/module-access/field_service`, { level: "write" }));
    await body(await req("GET", "/field-service/jobs", undefined, marcus));
    expect((await req("POST", "/field-service/types", { name: "Repair" }, marcus)).status).toBe(403);
    // Names are unique per workspace, case-insensitively.
    await body(await req("POST", "/field-service/types", { name: "boiler SERVICE" }), 409);
  });

  it("copies the site's address and contact, falling back to the customer's", async () => {
    const own = await newJob();
    expect(own).toMatchObject({
      status: "unscheduled",
      siteName: "Harbour Hotels",
      siteAddress: "1 Quay Street, Bristol",
      contactName: "Sam Reed",
      contactPhone: "0117 000 0000",
      reference: expect.stringMatching(/^FJ-/),
    });
    const atSite = await newJob({ siteId, contactPhone: "07700 900000" });
    expect(atSite).toMatchObject({
      siteId,
      siteName: "West Wing",
      siteAddress: "2 Quay Street, Bristol",
      contactName: "Lee Hart",
      contactPhone: "07700 900000",
    });
    // A site of another customer is refused.
    const other = await body(
      await req("POST", "/customers", { code: "FS-OTHER", name: "Other", address: "Elsewhere" }),
      201,
    );
    await body(
      await req("POST", "/field-service/jobs", {
        commandId: newId(),
        customerId: other.id,
        siteId,
        typeId,
        title: "Wrong site",
      }),
      400,
    );
  });

  it("schedules to technicians who can work jobs, notifies them, and flags double bookings", async () => {
    const job = await newJob({ title: "Annual service" });
    // Priya has no Field service access, so can't be a technician; a window needs a technician.
    await body(
      await req("POST", `/field-service/jobs/${job.id}/schedule`, {
        expectedRevision: job.revision,
        scheduledStart: at(24),
        scheduledEnd: at(26),
        technicianIds: [ids.priya],
      }),
      400,
    );
    await body(
      await req("POST", `/field-service/jobs/${job.id}/schedule`, {
        expectedRevision: job.revision,
        scheduledStart: at(24),
        scheduledEnd: at(26),
        technicianIds: [],
      }),
      400,
    );
    const scheduled = await schedule(job, 24, 26, [ids.marcus]);
    expect(scheduled).toMatchObject({ status: "scheduled", technicianIds: [ids.marcus], doubleBookings: [] });

    const inbox = async () =>
      ctx.handle.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, ids.marcus), eq(notifications.module, "field_service")));
    expect((await inbox()).map((n) => n.type)).toEqual(["field_job_assigned"]);

    const moved = await schedule(scheduled, 25, 27, [ids.marcus]);
    expect((await inbox()).map((n) => n.type).sort()).toEqual([
      "field_job_assigned",
      "field_job_rescheduled",
    ]);

    // An overlapping job for the same technician is allowed but flagged.
    const clash = await schedule(await newJob({ title: "Clash" }), 26, 28, [ids.marcus, ids.ada]);
    expect(clash.doubleBookings).toMatchObject([{ technicianId: ids.marcus, id: moved.id }]);
    const board = await body(await req("GET", `/field-service/dispatch?from=${today}&days=7`));
    expect(board.technicians.map((t: { id: string }) => t.id)).toEqual(
      expect.arrayContaining([ids.ada, ids.marcus]),
    );
    expect(board.doubleBookings).toEqual([{ technicianId: ids.marcus, jobIds: [moved.id, clash.id] }]);
    expect(board.unscheduled.length).toBeGreaterThan(0);

    const mine = await body(await req("GET", "/field-service/my-jobs", undefined, marcus));
    expect(mine.jobs.map((j: { id: string }) => j.id)).toEqual([moved.id, clash.id]);

    // Unscheduling clears the window and tells the technicians they were taken off.
    const back = await body(
      await req("POST", `/field-service/jobs/${clash.id}/schedule`, {
        expectedRevision: clash.revision,
        scheduledStart: null,
        scheduledEnd: null,
      }),
    );
    expect(back).toMatchObject({ status: "unscheduled", scheduledStart: null, technicianIds: [] });
    expect((await inbox()).filter((n) => n.type === "field_job_rescheduled")).toHaveLength(2);
  });

  it("works a job on site, signs it off and then refuses every change", async () => {
    const itemId = (
      await body(
        await req("POST", "/items", { code: "FS-VALVE", name: "Valve", type: "spare_part", unit: "each" }),
        201,
      )
    ).id;
    let job = await schedule(await newJob({ title: "Valve swap" }), -3, -1, [ids.marcus]);
    await step(job, "depart", {}, 409);
    job = await step(job, "en-route");
    expect(job.status).toBe("en_route");
    job = await step(job, "arrive", { at: at(-2) });
    expect(job).toMatchObject({ status: "on_site", arrivedBy: ids.ada });
    await step(job, "sign-off", { signedName: "Sam Reed", signature: SIGNATURE }, 409);
    await step(job, "depart", { at: at(-2.5) }, 400);
    job = await body(
      await req("POST", `/field-service/jobs/${job.id}/parts`, {
        expectedRevision: job.revision,
        itemId,
        quantity: 2,
      }),
      201,
    );
    expect(job.parts).toMatchObject([{ itemId, itemCode: "FS-VALVE", description: "Valve", unit: "each" }]);
    job = await body(
      await req("POST", `/field-service/jobs/${job.id}/parts`, {
        expectedRevision: job.revision,
        description: "Sealant",
        quantity: 1,
        unit: "tube",
      }),
      201,
    );
    const sealant = job.parts[1].id;
    job = await body(await req("DELETE", `/field-service/jobs/${job.id}/parts/${sealant}`));
    expect(job.parts[1].removedAt).not.toBeNull();
    job = await body(
      await req("PATCH", `/field-service/jobs/${job.id}`, {
        expectedRevision: job.revision,
        workNotes: "Replaced both valves.",
      }),
    );
    job = await step(job, "depart");
    job = await step(job, "reopen");
    expect(job).toMatchObject({ status: "on_site", departedAt: null });
    job = await step(job, "depart");
    await step(job, "sign-off", { signedName: "Sam Reed", signature: "data:image/png;base64,AAAA" }, 400);
    job = await step(job, "sign-off", { signedName: "Sam Reed", signature: SIGNATURE });
    expect(job).toMatchObject({ status: "signed_off", signedName: "Sam Reed", signature: SIGNATURE });

    // Immutable: the service refuses, and so does the database.
    for (const [method, path, json] of [
      ["PATCH", "", { workNotes: "Edited" }],
      ["POST", "/parts", { description: "More", quantity: 1 }],
      ["POST", "/reopen", {}],
      ["POST", "/cancel", { reason: "Oops" }],
    ] as const) {
      const error = await body(
        await req(method, `/field-service/jobs/${job.id}${path}`, {
          expectedRevision: job.revision,
          ...json,
        }),
        409,
      );
      expect(error.error.code).toBe("job_signed_off");
    }
    await expect(
      ctx.handle.db.update(fieldJobs).set({ workNotes: "Tampered" }).where(eq(fieldJobs.id, job.id)),
    ).rejects.toThrow();
    await expect(
      ctx.handle.db
        .update(fieldJobTechnicians)
        .set({ assignedAt: new Date() })
        .where(eq(fieldJobTechnicians.jobId, job.id)),
    ).rejects.toThrow();

    const managers = await ctx.handle.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.type, "field_job_signed_off")));
    // Ada signed it off herself; the managers are owners and admins other than her.
    expect(managers.every((n) => n.userId !== ids.ada)).toBe(true);

    // A draft invoice through the invoicing path, once.
    const draft = await body(
      await req("POST", "/invoicing", {
        kind: "field_job",
        commandId: newId(),
        sourceId: job.id,
        date: today,
        dueDate: addDaysToIsoDate(today, 30),
      }),
      201,
    );
    expect(draft).toMatchObject({ source: "field_job", sourceReference: job.reference, status: "draft" });
    expect(draft.lines.map((l: { description: string }) => l.description)).toEqual([
      "Visit: Valve swap",
      "FS-VALVE Valve",
    ]);
    expect((await body(await req("GET", `/field-service/jobs/${job.id}`))).invoice).toMatchObject({
      id: draft.id,
    });
    await body(
      await req("POST", "/invoicing", {
        kind: "field_job",
        commandId: newId(),
        sourceId: job.id,
        date: today,
        dueDate: addDaysToIsoDate(today, 30),
      }),
      409,
    );
  });

  it("refuses an invoice before sign-off and cancels with a reason", async () => {
    const job = await newJob({ title: "Not yet" });
    await body(
      await req("POST", "/invoicing", {
        kind: "field_job",
        commandId: newId(),
        sourceId: job.id,
        date: today,
        dueDate: today,
      }),
      409,
    );
    await step(job, "cancel", {}, 400);
    const cancelled = await step(job, "cancel", { reason: "Customer rebooked" });
    expect(cancelled).toMatchObject({ status: "cancelled", cancelReason: "Customer rebooked" });
  });

  it("records the job type's checklist and technician time", async () => {
    const template = await body(
      await req("POST", "/checklists/templates", {
        name: "Boiler safety",
        items: [{ prompt: "Flue clear" }, { prompt: "Pressure in range" }],
      }),
      201,
    );
    const types = await body(
      await req("POST", "/field-service/types", { name: "Safety check", checklistTemplateId: template.id }),
      201,
    );
    const safety = types.types.find((t: { name: string }) => t.name === "Safety check");
    let job = await schedule(await newJob({ typeId: safety.id, title: "Gas safety" }), -1, 1, [ids.ada]);
    expect(job.checklist).toMatchObject({ checkId: null, items: [{ prompt: "Flue clear" }, {}] });
    await step(
      job,
      "checklist",
      { results: job.checklist.items.map((i: { itemId: string }) => ({ itemId: i.itemId, result: "pass" })) },
      409,
    );
    job = await step(job, "arrive");
    const results = job.checklist.items.map((i: { itemId: string }) => ({
      itemId: i.itemId,
      result: "pass",
    }));
    job = await step(job, "checklist", { results }, 201);
    expect(job.checklist).toMatchObject({
      outcome: "passed",
      items: [{ result: "pass" }, { result: "pass" }],
    });
    await step(job, "checklist", { results }, 409);

    // Time needs a task: the first entry creates one in the chosen team.
    await body(await req("POST", `/field-service/jobs/${job.id}/time`, { minutes: 45 }), 400);
    job = await body(
      await req("POST", `/field-service/jobs/${job.id}/time`, { minutes: 45, teamId: ids.teamId }),
      201,
    );
    job = await body(await req("POST", `/field-service/jobs/${job.id}/time`, { minutes: 30 }), 201);
    expect(job.time).toMatchObject({ totalMinutes: 75, byUser: [{ userId: ids.ada, minutes: 75 }] });
  });

  it("generates recurring jobs once per occurrence and finds jobs in search", async () => {
    const created = await body(
      await req("POST", "/field-service/schedules", {
        commandId: newId(),
        title: "Quarterly filter change",
        customerId,
        siteId,
        typeId,
        every: 1,
        unit: "week",
        startsOn: today,
        leadDays: 14,
      }),
      201,
    );
    const plan = created.schedules.find((s: { title: string }) => s.title === "Quarterly filter change");
    const first = await body(await req("POST", `/field-service/schedules/${plan.id}/generate`), 201);
    expect(first.created.map((j: { dueOn: string }) => j.dueOn)).toEqual([
      today,
      addDaysToIsoDate(today, 7),
      addDaysToIsoDate(today, 14),
    ]);
    expect(first.created[0]).toMatchObject({
      siteName: "West Wing",
      scheduleId: plan.id,
      status: "unscheduled",
    });
    expect(
      (await body(await req("POST", `/field-service/schedules/${plan.id}/generate`), 201)).created,
    ).toEqual([]);
    const listed = await body(await req("GET", `/field-service/jobs?scheduleId=${plan.id}`));
    expect(listed.jobs).toHaveLength(3);

    const found = await body(
      await req("GET", `/search?q=${encodeURIComponent("filter change")}&scope=field_jobs`),
    );
    expect(found.fieldJobs.length).toBeGreaterThan(0);
    // Without Field service access the kind is left out.
    await body(await req("PUT", `/members/${ids.marcus}/module-access/field_service`, { level: null }));
    const hidden = await body(await req("GET", `/search?q=filter`, undefined, marcus));
    expect(hidden.fieldJobs).toBeUndefined();
  });

  it("raises a job from a service desk ticket and lists it on the ticket", async () => {
    await body(
      await req("POST", "/service-desk/queues", {
        name: "Support",
        teamId: ids.teamId,
        enabled: true,
        targets: defaultServiceDeskTargets,
      }),
      201,
    );
    const task = await body(
      await req("POST", "/tasks", { title: "Boiler leaking", teamId: ids.teamId }),
      201,
    );
    await body(
      await req("POST", "/service-desk/tickets", {
        taskId: task.id,
        requesterEmail: "front.desk@example.com",
        requesterName: null,
        customerId,
      }),
      201,
    );
    // Time logged on the ticket before the job existed isn't the job's.
    await body(await req("POST", `/tasks/${task.id}/time-entries`, { minutes: 60 }), 201);
    const job = await newJob({ title: "Leak call-out", ticketTaskId: task.id });
    expect(await body(await req("GET", `/field-service/jobs/${job.id}`))).toMatchObject({
      ticket: { taskId: task.id, title: "Boiler leaking" },
    });
    const timed = await body(await req("POST", `/field-service/jobs/${job.id}/time`, { minutes: 30 }), 201);
    expect(timed.time).toMatchObject({ taskId: task.id, totalMinutes: 30 });
    const onTicket = await body(await req("GET", `/field-service/jobs?status=all&ticketTaskId=${task.id}`));
    expect(onTicket.jobs.map((j: { id: string }) => j.id)).toEqual([job.id]);
    // A task that isn't a ticket can't be linked.
    const plain = await body(await req("POST", "/tasks", { title: "Not a ticket", teamId: ids.teamId }), 201);
    await body(
      await req("POST", "/field-service/jobs", {
        commandId: newId(),
        customerId,
        typeId,
        title: "Nope",
        ticketTaskId: plain.id,
      }),
      400,
    );
  });

  it("stops a contract's recurring jobs at the end of its term", async () => {
    const contract = await body(
      await req("POST", "/contracts", {
        commandId: newId(),
        title: "Boiler maintenance",
        partyName: "Harbour Hotels",
        currency: "GBP",
        startDate: today,
        endDate: addDaysToIsoDate(today, 10),
      }),
      201,
    );
    const created = await body(
      await req("POST", "/field-service/schedules", {
        commandId: newId(),
        title: "Weekly boiler check",
        customerId,
        typeId,
        contractId: contract.id,
        every: 1,
        unit: "week",
        startsOn: today,
        leadDays: 60,
      }),
      201,
    );
    const plan = created.schedules.find((s: { title: string }) => s.title === "Weekly boiler check");
    const generated = await body(await req("POST", `/field-service/schedules/${plan.id}/generate`), 201);
    expect(generated.created.map((j: { dueOn: string }) => j.dueOn)).toEqual([
      today,
      addDaysToIsoDate(today, 7),
    ]);
    expect(generated.created.every((j: { contractId: string }) => j.contractId === contract.id)).toBe(true);
  });
});
