import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

const modules = ["customers", "field_service"] as const;
const customerId = "0196f3a0-0000-7000-8000-000000000001";

describe("Field service tools", () => {
  it("reads jobs through the catalogue, with writes hidden until allowed", async () => {
    const { call, client, close } = await connect({ modules, listMode: "catalogue" });
    try {
      expect((await call("list_field_jobs", { workspace: "acme" })).data.jobs).toEqual([]);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("save_field_job");
    } finally {
      await close();
    }
    const hidden = await connect({ modules });
    try {
      const names = (await hidden.client.listTools()).tools.map((t) => t.name);
      for (const name of [
        "list_field_jobs",
        "get_field_job",
        "list_my_field_jobs",
        "get_field_dispatch_board",
        "list_field_job_types",
        "list_field_job_schedules",
        "list_field_service_record_attachments",
      ])
        expect(names).toContain(name);
      for (const name of [
        "save_field_job",
        "schedule_field_job",
        "mark_field_job_en_route",
        "cancel_field_job",
        "add_field_job_part",
        "save_field_job_schedule",
      ])
        expect(names).not.toContain(name);
    } finally {
      await hidden.close();
    }
  });

  it("raises, schedules, dispatches and cancels a job when the API access switches are on", async () => {
    const { call, fake, close } = await connect({
      modules,
      enable: ["field_service.jobs", "field_service.manage"],
    });
    try {
      const typeId = fake.fieldService.typeId;
      const invalid = await call("save_field_job", {
        workspace: "acme",
        job: { customerId, title: "No type" },
      });
      expect(invalid.isError).toBe(true);

      const created = await call("save_field_job", {
        workspace: "acme",
        job: { customerId, typeId, title: "Boiler service", priority: "high" },
      });
      expect(created.isError).toBe(false);
      expect(created.data).toMatchObject({
        status: "unscheduled",
        priority: "high",
        signatureCaptured: false,
      });
      expect(created.data).not.toHaveProperty("signature");
      const id = created.data.id;

      const noRevision = await call("save_field_job", { workspace: "acme", job_id: id, job: { title: "X" } });
      expect(noRevision.isError).toBe(true);

      const unassigned = await call("schedule_field_job", {
        workspace: "acme",
        job_id: id,
        expected_revision: 1,
        scheduled_start: "2026-12-08T09:00:00Z",
        scheduled_end: "2026-12-08T10:00:00Z",
      });
      expect(unassigned.isError).toBe(true);
      expect(JSON.stringify(unassigned)).toContain("Assign at least one technician");

      const me = fake.ids.me;
      const scheduled = await call("schedule_field_job", {
        workspace: "acme",
        job_id: id,
        expected_revision: 1,
        scheduled_start: "2026-12-08T09:00:00Z",
        scheduled_end: "2026-12-08T10:00:00Z",
        technician_ids: [me],
      });
      expect(scheduled.data).toMatchObject({ status: "scheduled", technicianIds: [me], revision: 2 });

      const mine = await call("list_my_field_jobs", { workspace: "acme" });
      expect(mine.data.jobs.map((j: { id: string }) => j.id)).toEqual([id]);
      const board = await call("get_field_dispatch_board", {
        workspace: "acme",
        from: "2026-12-08",
        days: 1,
      });
      expect(board.data.jobs).toHaveLength(1);

      const enRoute = await call("mark_field_job_en_route", {
        workspace: "acme",
        job_id: id,
        expected_revision: 2,
      });
      expect(enRoute.data.status).toBe("en_route");

      const part = await call("add_field_job_part", {
        workspace: "acme",
        job_id: id,
        expected_revision: 3,
        description: "Pressure valve",
        quantity: 1,
      });
      expect(part.data.parts).toHaveLength(1);

      const stale = await call("cancel_field_job", {
        workspace: "acme",
        job_id: id,
        expected_revision: 1,
        reason: "Customer called off",
      });
      expect(stale.isError).toBe(true);
      const cancelled = await call("cancel_field_job", {
        workspace: "acme",
        job_id: id,
        expected_revision: 4,
        reason: "Customer called off",
      });
      expect(cancelled.data.status).toBe("cancelled");

      const recurring = await call("save_field_job_schedule", {
        workspace: "acme",
        schedule: {
          title: "Annual service",
          customerId,
          typeId,
          every: 1,
          unit: "month",
          startsOn: "2027-01-01",
        },
      });
      expect(recurring.isError).toBe(false);
      const listed = await call("list_field_job_schedules", { workspace: "acme" });
      expect(listed.data.schedules).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("refuses writes the workspace has not allowed", async () => {
    const { call, fake, close } = await connect({ modules, enable: ["field_service.jobs"] });
    try {
      fake.tokenActions.delete("field_service.jobs");
      const refused = await call("save_field_job", {
        workspace: "acme",
        job: { customerId, typeId: fake.fieldService.typeId, title: "X" },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain("token_not_allowed");
    } finally {
      await close();
    }
  });
});
