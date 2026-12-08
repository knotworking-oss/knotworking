import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

const modules = ["people", "recruitment"] as const;

describe("Recruitment tools", () => {
  it("reads openings, the board, candidates and applications", async () => {
    const { call, fake, close } = await connect({ modules });
    try {
      const { opening, candidate, application } = fake.recruitmentModule;
      const openings = await call("list_recruitment_openings", { workspace: "acme" });
      expect(openings.data.openings.map((o: { id: string }) => o.id)).toEqual([opening.id]);
      expect(openings.data.hasMore).toBe(false);
      const board = await call("get_recruitment_board", { workspace: "acme", opening_id: opening.id });
      expect(board.data.applications.map((a: { id: string }) => a.id)).toEqual([application.id]);
      const found = await call("list_recruitment_candidates", { workspace: "acme", q: "jane" });
      expect(found.data.candidates.map((c: { id: string }) => c.id)).toEqual([candidate.id]);
      const app = await call("get_recruitment_application", {
        workspace: "acme",
        application_id: application.id,
      });
      expect(app.data.stage.name).toBe("Applied");
    } finally {
      await close();
    }
  });

  it("adds applications, moves them with the revision read, rejects with a reason and reopens", async () => {
    const { call, fake, close } = await connect({ modules });
    try {
      const { opening, application } = fake.recruitmentModule;
      const missing = await call("add_recruitment_application", {
        workspace: "acme",
        opening_id: opening.id,
      });
      expect(missing.isError).toBe(true);
      const added = await call("add_recruitment_application", {
        workspace: "acme",
        opening_id: opening.id,
        first_name: "Sam",
        last_name: "Second",
        email: "sam@example.com",
        source: "Job board",
      });
      expect(added.data).toMatchObject({ status: "active", candidate: { name: "Sam Second" } });
      expect(fake.recruitmentModule.sent.at(-1)!.body).toMatchObject({
        openingId: opening.id,
        candidate: { firstName: "Sam", lastName: "Second", email: "sam@example.com", source: "Job board" },
      });

      const interview = opening.stages.find((s) => s.name === "Interview")!;
      const stale = await call("move_recruitment_application", {
        workspace: "acme",
        application_id: application.id,
        stage_id: interview.id,
        expected_revision: 9,
      });
      expect(JSON.stringify(stale)).toContain("recruitment_changed");
      const moved = await call("move_recruitment_application", {
        workspace: "acme",
        application_id: application.id,
        stage_id: interview.id,
        expected_revision: 1,
      });
      expect(moved.data.stage.name).toBe("Interview");

      const noReason = await call("set_recruitment_application_status", {
        workspace: "acme",
        application_id: application.id,
        status: "rejected",
        expected_revision: 2,
      });
      expect(noReason.isError).toBe(true);
      const rejected = await call("set_recruitment_application_status", {
        workspace: "acme",
        application_id: application.id,
        status: "rejected",
        reason: "experience",
        expected_revision: 2,
      });
      expect(rejected.data).toMatchObject({ status: "rejected", rejectionReason: "experience" });
      const reopened = await call("set_recruitment_application_status", {
        workspace: "acme",
        application_id: application.id,
        status: "active",
        expected_revision: 3,
      });
      expect(reopened.data.status).toBe("active");
    } finally {
      await close();
    }
  });

  it("schedules interviews and keeps offers", async () => {
    const { call, fake, close } = await connect({ modules });
    try {
      const { application } = fake.recruitmentModule;
      const incomplete = await call("save_recruitment_interview", {
        workspace: "acme",
        application_id: application.id,
        starts_at: "2026-12-10T09:00:00Z",
      });
      expect(incomplete.isError).toBe(true);
      const scheduled = await call("save_recruitment_interview", {
        workspace: "acme",
        application_id: application.id,
        starts_at: "2026-12-10T09:00:00Z",
        ends_at: "2026-12-10T10:00:00Z",
        interviewer_ids: ["0190f5c8-0000-7000-8000-000000000001"],
      });
      expect(scheduled.data.interviews).toHaveLength(1);
      const offered = await call("save_recruitment_offer", {
        workspace: "acme",
        application_id: application.id,
        salary: "32000",
        status: "made",
      });
      expect(offered.data.offers[0]).toMatchObject({ salary: "32000", status: "made" });
      const accepted = await call("save_recruitment_offer", {
        workspace: "acme",
        offer_id: offered.data.offers[0].id,
        status: "accepted",
        expected_revision: 1,
      });
      expect(accepted.data.offers[0].status).toBe("accepted");
    } finally {
      await close();
    }
  });

  it("lists managing openings and hiring only with their API access switches", async () => {
    const hidden = await connect({ modules });
    try {
      const names = (await hidden.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("add_recruitment_application");
      expect(names).not.toContain("save_recruitment_opening");
      expect(names).not.toContain("hire_recruitment_candidate");
      // Feedback is a person's own judgement: there is no tool for it.
      expect(names.some((n) => n.includes("feedback"))).toBe(false);
    } finally {
      await hidden.close();
    }
    const { call, fake, close } = await connect({
      modules,
      enable: ["recruitment.manage_openings", "recruitment.hire"],
    });
    try {
      const invalid = await call("save_recruitment_opening", {
        workspace: "acme",
        opening: { headcount: 2 },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid)).toContain("title");
      const added = await call("save_recruitment_opening", {
        workspace: "acme",
        opening: { title: "Night baker", employmentType: "part_time", status: "open" },
      });
      expect(added.data).toMatchObject({ created: true, title: "Night baker", status: "open" });
      const hired = await call("hire_recruitment_candidate", {
        workspace: "acme",
        application_id: fake.recruitmentModule.application.id,
        expected_revision: 1,
      });
      expect(hired.data).toMatchObject({ status: "hired" });
      expect(hired.data.staffId).toBeTruthy();
    } finally {
      await close();
    }
  });
});
