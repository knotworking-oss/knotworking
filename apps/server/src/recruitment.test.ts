import type { NotificationType } from "@knotworking/core";
import {
  attachments,
  notifications,
  recruitmentApplicationEvents,
  recruitmentApplications,
  recruitmentCandidates,
  recruitmentInterviewFeedback,
  recruitmentInterviews,
  recruitmentOffers,
  recruitmentOpenings,
  recruitmentOpeningStages,
  recruitmentSettings,
  staff,
} from "@knotworking/db";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sweepDueNotifications } from "./services/notification-sweep";
import { runPrivacyMaintenance } from "./services/privacy-maintenance";
import { monthsBefore } from "./services/retention-dates";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const modules = ["tasks", "calendar", "people", "recruitment"] as const;
const HOUR = 3_600_000;

describe("recruitment", () => {
  let ctx: TestCtx;
  /** Ada: owner (manage everywhere). Marcus and Priya: recruitment write. Tomas: read. */
  let ada: string;
  let marcus: string;
  let priya: string;
  let tomas: string;
  let workspaceId: string;
  const ids: Record<string, string> = {};
  let token: string;
  const call = (path: string, method = "GET", json?: unknown, cookie = ada) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });
  const viaToken = (path: string, method = "GET", json?: unknown) =>
    ctx.req(`/v1/workspaces/acme${path}`, {
      method,
      json,
      headers: { authorization: `Bearer ${token}`, origin: "" },
    });
  const ok = async (res: Awaited<ReturnType<typeof call>>, status = 200) => {
    expect(res.status, await res.clone().text()).toBe(status);
    return res.json();
  };
  const code = async (res: Awaited<ReturnType<typeof call>>) => (await res.json()).error?.code;
  const grant = (userId: string, moduleId: string, level: string | null) =>
    call(`/members/${userId}/module-access/${moduleId}`, "PUT", { level });
  const notificationsOf = (userId: string, type: NotificationType) =>
    ctx.handle.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.type, type)));
  const upload = async (cookie: string, candidateId: string, name = "cv.pdf") => {
    const form = new FormData();
    form.append("entityType", "recruitment_candidate");
    form.append("entityId", candidateId);
    form.append(
      "file",
      new File([new Uint8Array(Buffer.from("%PDF-1.4\n%%EOF\n"))], name, { type: "application/pdf" }),
    );
    return ctx.app.request(`/v1/workspaces/acme/attachments`, {
      method: "POST",
      body: form,
      headers: { cookie, origin: "http://localhost:3000" },
    }) as unknown as Promise<Response>;
  };

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: [...modules] });
    // The tests build their own pipeline: drop the demo recruitment data the seed adds.
    for (const table of [
      recruitmentInterviewFeedback,
      recruitmentInterviews,
      recruitmentOffers,
      recruitmentApplicationEvents,
      recruitmentApplications,
      recruitmentOpeningStages,
      recruitmentOpenings,
      recruitmentCandidates,
      recruitmentSettings,
    ])
      await ctx.handle.db.delete(table);
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    priya = (await signIn(ctx, "priya@knotworking.dev")).cookie;
    tomas = (await signIn(ctx, "tomas@knotworking.dev")).cookie;
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);
    const boot = await (await call("/bootstrap")).json();
    workspaceId = boot.workspace.id;
    const user = (email: string) => boot.users.find((u: { email: string }) => u.email === email).id as string;
    ids.ada = user("ada@knotworking.dev");
    ids.marcus = user("marcus@knotworking.dev");
    ids.priya = user("priya@knotworking.dev");
    ids.tomas = user("tomas@knotworking.dev");
    for (const id of [ids.marcus, ids.priya, ids.tomas])
      expect((await grant(id!, "people", "read")).status).toBe(200);
    expect((await grant(ids.marcus!, "recruitment", "write")).status).toBe(200);
    expect((await grant(ids.priya!, "recruitment", "write")).status).toBe(200);
    expect((await grant(ids.tomas!, "recruitment", "read")).status).toBe(200);
    token = (
      await ok(
        await ctx.req("/v1/me/api-tokens", {
          method: "POST",
          cookie: ada,
          json: { name: "agent", scope: "write" },
        }),
        201,
      )
    ).token;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("keeps a default stage template that only a signed-in manager changes", async () => {
    const settings = await ok(await call("/recruitment/settings", "GET", undefined, tomas));
    expect(settings.stageTemplate.map((s: { name: string }) => s.name)).toEqual([
      "Applied",
      "Screening",
      "Interview",
      "Offer",
      "Hired",
    ]);
    expect(settings.rejectedRetentionMonths).toBeNull();
    const template = [
      { name: "Applied", kind: "active" },
      { name: "Phone screen", kind: "active" },
      { name: "Interview", kind: "active" },
      { name: "Offer", kind: "active" },
      { name: "Hired", kind: "hired" },
    ];
    expect((await call("/recruitment/settings", "PUT", { stageTemplate: template }, marcus)).status).toBe(
      403,
    );
    expect(await code(await viaToken("/recruitment/settings", "PUT", { stageTemplate: template }))).toBe(
      "token_not_allowed",
    );
    const bad = await call("/recruitment/settings", "PUT", { stageTemplate: template.slice(0, 4) });
    expect(bad.status).toBe(400);
    const saved = await ok(
      await call("/recruitment/settings", "PUT", { stageTemplate: template, expectedRevision: 0 }),
    );
    expect(saved.revision).toBe(1);
    expect(saved.stageTemplate[1].name).toBe("Phone screen");
  });

  it("lets managers open roles that copy the template; readers see openings but no candidates", async () => {
    const input = {
      title: "Line supervisor",
      department: "Production",
      location: "Leeds",
      employmentType: "full_time",
      hiringManagerId: ids.marcus,
      headcount: 1,
      status: "open",
      description: "Lead the night shift",
    };
    expect((await call("/recruitment/openings", "POST", input, marcus)).status).toBe(403);
    // A token needs the toggleable action.
    expect(await code(await viaToken("/recruitment/openings", "POST", input))).toBe("token_not_allowed");
    const opening = await ok(await call("/recruitment/openings", "POST", input), 201);
    ids.opening = opening.id;
    expect(opening.stages.map((s: { name: string }) => s.name)).toContain("Phone screen");
    expect(opening.hiringTeam).toEqual([{ id: ids.marcus, name: "Marcus Chen" }]);
    expect(opening.canSeeCandidates).toBe(true);

    // A later template change doesn't rewrite the opening's pipeline.
    await ok(
      await call("/recruitment/settings", "PUT", {
        stageTemplate: [
          { name: "New", kind: "active" },
          { name: "Hired", kind: "hired" },
        ],
      }),
    );
    const again = await ok(await call(`/recruitment/openings/${ids.opening}`, "GET", undefined, tomas));
    expect(again.stages).toHaveLength(5);
    expect(again.canSeeCandidates).toBe(false);
    expect(again.description).toBe("Lead the night shift");
    // Reading isn't enough for the board, and nor is write access off the hiring team.
    expect(
      await code(await call(`/recruitment/openings/${ids.opening}/board`, "GET", undefined, tomas)),
    ).toBe("recruitment_restricted");
    expect(
      await code(await call(`/recruitment/openings/${ids.opening}/board`, "GET", undefined, priya)),
    ).toBe("recruitment_restricted");
    expect((await call(`/recruitment/openings/${ids.opening}/board`, "GET", undefined, marcus)).status).toBe(
      200,
    );
  });

  it("restricts candidates to managers and the opening's hiring team with write", async () => {
    const created = await ok(
      await call(
        "/recruitment/applications",
        "POST",
        {
          openingId: ids.opening,
          candidate: {
            firstName: "Jane",
            lastName: "Applicant",
            email: "Jane@example.com",
            phone: "07700 900123",
            source: "Referral",
          },
        },
        marcus,
      ),
      201,
    );
    ids.application = created.id;
    ids.candidate = created.candidateId;
    expect(created.candidate).toMatchObject({ name: "Jane Applicant", email: "jane@example.com" });
    expect(created.stage.name).toBe("Applied");
    expect(created.events.map((e: { kind: string }) => e.kind)).toEqual(["created"]);

    // Priya (write, not on the team) and Tomas (read) see nothing about the candidate.
    for (const path of [
      `/recruitment/candidates/${ids.candidate}`,
      `/recruitment/applications/${ids.application}`,
    ])
      expect((await call(path, "GET", undefined, priya)).status).toBe(404);
    expect((await ok(await call("/recruitment/candidates", "GET", undefined, priya))).candidates).toEqual([]);
    expect(await code(await call("/recruitment/candidates", "GET", undefined, tomas))).toBe(
      "recruitment_restricted",
    );
    expect((await call(`/recruitment/candidates/${ids.candidate}`, "GET", undefined, tomas)).status).toBe(
      404,
    );
    // Nor can Priya add applications to an opening she isn't hiring for.
    expect(
      await code(
        await call(
          "/recruitment/applications",
          "POST",
          { openingId: ids.opening, candidate: { firstName: "X", lastName: "Y" } },
          priya,
        ),
      ),
    ).toBe("recruitment_restricted");
    // The same email again is a duplicate for those who can see the first.
    const dupe = await call("/recruitment/candidates", "POST", {
      firstName: "Jane",
      lastName: "Again",
      email: "jane@example.com",
    });
    expect(dupe.status).toBe(409);
    expect((await dupe.json()).error.details.candidateId).toBe(ids.candidate);
    // Files follow the candidate.
    const cv = await upload(marcus, ids.candidate!);
    expect(cv.status).toBe(201);
    ids.cv = ((await cv.json()) as { id: string }).id;
    expect((await upload(priya, ids.candidate!)).status).toBe(404);
    expect(
      (
        await call(
          `/attachments?entityType=recruitment_candidate&entityId=${ids.candidate}`,
          "GET",
          undefined,
          priya,
        )
      ).status,
    ).toBe(404);
    expect((await call(`/attachments/${ids.cv}/content`, "GET", undefined, priya)).status).toBe(404);

    expect(await code(await call(`/recruitment/candidates/${ids.candidate}/anonymise`, "POST"))).toBe(
      "application_in_progress",
    );
    expect((await call(`/attachments/${ids.cv}/content`)).status).toBe(200);

    // Adding Priya to the hiring team opens it to her, and she hears about the next application.
    const opening = await ok(await call(`/recruitment/openings/${ids.opening}`));
    await ok(
      await call(`/recruitment/openings/${ids.opening}`, "PATCH", {
        hiringTeamIds: [ids.priya],
        expectedRevision: opening.revision,
      }),
    );
    expect((await call(`/recruitment/candidates/${ids.candidate}`, "GET", undefined, priya)).status).toBe(
      200,
    );
    const second = await ok(
      await call(
        "/recruitment/applications",
        "POST",
        {
          openingId: ids.opening,
          candidate: { firstName: "Sam", lastName: "Second", email: "sam@example.com" },
        },
        marcus,
      ),
      201,
    );
    ids.second = second.id;
    ids.secondCandidate = second.candidateId;
    const told = await notificationsOf(ids.priya!, "recruitment_application_received");
    expect(told).toHaveLength(1);
    // Notifications name the opening, never the candidate.
    expect(JSON.stringify(told[0]!.data)).not.toContain("Sam");
    expect(told[0]!.data).toMatchObject({ title: "Line supervisor", subjectId: ids.second });
  });

  it("moves cards through the pipeline with a history, rejects with a reason and reopens", async () => {
    const app = await ok(
      await call(`/recruitment/applications/${ids.application}`, "GET", undefined, marcus),
    );
    const stage = (name: string) => app.stages.find((s: { name: string }) => s.name === name).id;
    const stale = await call(
      `/recruitment/applications/${ids.application}/move`,
      "POST",
      { stageId: stage("Interview"), expectedRevision: app.revision + 5 },
      marcus,
    );
    expect(await code(stale)).toBe("recruitment_changed");
    const moved = await ok(
      await call(
        `/recruitment/applications/${ids.application}/move`,
        "POST",
        { stageId: stage("Interview"), expectedRevision: app.revision, note: "Strong CV" },
        marcus,
      ),
    );
    expect(moved.stage.name).toBe("Interview");
    expect(moved.events.at(-1)).toMatchObject({
      kind: "moved",
      fromStageName: "Applied",
      toStageName: "Interview",
    });
    expect(
      await code(
        await call(
          `/recruitment/applications/${ids.application}/move`,
          "POST",
          { stageId: stage("Hired"), expectedRevision: moved.revision },
          marcus,
        ),
      ),
    ).toBe("use_hire");

    const rejected = await ok(
      await call(
        `/recruitment/applications/${ids.second}/reject`,
        "POST",
        { reason: "experience", note: "Needs more line experience", expectedRevision: 1 },
        priya,
      ),
    );
    expect(rejected).toMatchObject({ status: "rejected", rejectionReason: "experience" });
    expect(rejected.stage.name).toBe("Applied");
    const reopened = await ok(
      await call(
        `/recruitment/applications/${ids.second}/reopen`,
        "POST",
        { expectedRevision: rejected.revision },
        marcus,
      ),
    );
    expect(reopened.status).toBe("active");
    await ok(
      await call(
        `/recruitment/applications/${ids.second}/reject`,
        "POST",
        { reason: "better_candidate", expectedRevision: reopened.revision },
        marcus,
      ),
    );
    const board = await ok(await call(`/recruitment/openings/${ids.opening}/board`, "GET", undefined, priya));
    expect(
      board.applications.map((a: { candidateName: string; status: string }) => [a.candidateName, a.status]),
    ).toEqual([
      ["Jane Applicant", "active"],
      ["Sam Second", "rejected"],
    ]);
  });

  it("keeps interview feedback blind until each interviewer has submitted", async () => {
    // Tomas can read recruitment but isn't on the team with write: he can't interview.
    const start = new Date(Date.now() - 3 * HOUR).toISOString();
    const end = new Date(Date.now() - 2 * HOUR).toISOString();
    const refused = await call(
      `/recruitment/applications/${ids.application}/interviews`,
      "POST",
      { startsAt: start, endsAt: end, interviewerIds: [ids.marcus, ids.tomas] },
      marcus,
    );
    expect(await code(refused)).toBe("not_on_hiring_team");
    const scheduled = await ok(
      await call(
        `/recruitment/applications/${ids.application}/interviews`,
        "POST",
        { startsAt: start, endsAt: end, interviewerIds: [ids.marcus, ids.priya], location: "Room 2" },
        marcus,
      ),
      201,
    );
    const interview = scheduled.interviews[0];
    ids.interview = interview.id;
    expect(interview.title).toBe("Interview");
    expect(await notificationsOf(ids.priya!, "recruitment_interview_assigned")).toHaveLength(1);
    expect(await notificationsOf(ids.marcus!, "recruitment_interview_assigned")).toHaveLength(0);

    // The sweep reminds both interviewers that feedback is due, once.
    const sweep = () => sweepDueNotifications(ctx.handle.db, { activeModules: [...modules], workspaceId });
    await sweep();
    await sweep();
    expect(await notificationsOf(ids.priya!, "recruitment_feedback_due")).toHaveLength(1);
    expect(await notificationsOf(ids.marcus!, "recruitment_feedback_due")).toHaveLength(1);

    const feedback = { rating: 4, recommendation: "yes", notes: "Calm under pressure" };
    expect(
      await code(await viaToken(`/recruitment/interviews/${ids.interview}/feedback`, "POST", feedback)),
    ).toBe("token_not_allowed");
    expect(
      await code(await call(`/recruitment/interviews/${ids.interview}/feedback`, "POST", feedback, ada)),
    ).toBe("not_an_interviewer");
    await ok(await call(`/recruitment/interviews/${ids.interview}/feedback`, "POST", feedback, marcus));
    expect(
      await code(await call(`/recruitment/interviews/${ids.interview}/feedback`, "POST", feedback, marcus)),
    ).toBe("feedback_submitted");

    const asPriya = await ok(
      await call(`/recruitment/applications/${ids.application}`, "GET", undefined, priya),
    );
    const seen = asPriya.interviews[0];
    expect(seen.feedbackVisible).toBe(false);
    const marcusRow = seen.interviewers.find((i: { userId: string }) => i.userId === ids.marcus);
    expect(marcusRow).toMatchObject({ submitted: true, rating: null, recommendation: null, notes: null });
    // A manager who isn't interviewing sees submitted feedback.
    const asAda = await ok(await call(`/recruitment/applications/${ids.application}`));
    expect(
      asAda.interviews[0].interviewers.find((i: { userId: string }) => i.userId === ids.marcus),
    ).toMatchObject({
      rating: 4,
      notes: "Calm under pressure",
    });
    await ok(
      await call(
        `/recruitment/interviews/${ids.interview}/feedback`,
        "POST",
        { rating: 3, recommendation: "strong_yes" },
        priya,
      ),
    );
    const after = await ok(
      await call(`/recruitment/applications/${ids.application}`, "GET", undefined, priya),
    );
    expect(after.interviews[0].feedbackVisible).toBe(true);
    expect(
      after.interviews[0].interviewers.find((i: { userId: string }) => i.userId === ids.marcus).rating,
    ).toBe(4);
    const mine = await ok(await call("/recruitment/interviews?feedbackDue=true", "GET", undefined, priya));
    expect(mine.interviews).toEqual([]);

    // Feedback she still owes on another interview of the application hides the ratings again.
    const second = await ok(
      await call(
        `/recruitment/applications/${ids.application}/interviews`,
        "POST",
        {
          startsAt: new Date(Date.now() + 2 * HOUR).toISOString(),
          endsAt: new Date(Date.now() + 3 * HOUR).toISOString(),
          interviewerIds: [ids.priya],
        },
        marcus,
      ),
      201,
    );
    const secondId = second.interviews.find((i: { id: string }) => i.id !== ids.interview).id;
    const firstOf = (app: {
      interviews: {
        id: string;
        feedbackVisible: boolean;
        interviewers: { userId: string; rating: number | null }[];
      }[];
    }) => app.interviews.find((i) => i.id === ids.interview)!;
    const blind = firstOf(
      await ok(await call(`/recruitment/applications/${ids.application}`, "GET", undefined, priya)),
    );
    expect(blind.feedbackVisible).toBe(false);
    expect(blind.interviewers.find((i) => i.userId === ids.marcus)!.rating).toBeNull();
    // Cancelling the second interview lifts it.
    await ok(await call(`/recruitment/interviews/${secondId}`, "PATCH", { status: "cancelled" }, marcus));
    const open = firstOf(
      await ok(await call(`/recruitment/applications/${ids.application}`, "GET", undefined, priya)),
    );
    expect(open.feedbackVisible).toBe(true);
  });

  it("refuses a meeting link while Calendar is off", async () => {
    expect(
      (await call("/module-settings", "PATCH", { modules: modules.filter((m) => m !== "calendar") })).status,
    ).toBe(200);
    const res = await call(
      `/recruitment/interviews/${ids.interview}`,
      "PATCH",
      { meetingId: "0190f5c8-0000-7000-8000-000000000000" },
      marcus,
    );
    expect(await code(res)).toBe("module_inactive");
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);
  });

  it("makes offers and hires into People with minimal personal data, filling the opening", async () => {
    expect(
      (
        await call(
          `/recruitment/applications/${ids.application}/offers`,
          "POST",
          { salary: "32000", startDate: "2027-02-01", status: "made" },
          marcus,
        )
      ).status,
    ).toBe(403);
    const offered = await ok(
      await call(`/recruitment/applications/${ids.application}/offers`, "POST", {
        salary: "32000.50",
        salaryPeriod: "year",
        startDate: "2027-02-01",
        status: "made",
      }),
      201,
    );
    const offer = offered.offers[0];
    expect(offer).toMatchObject({ salary: "32000.50", status: "made" });
    expect(
      await code(
        await call(`/recruitment/applications/${ids.application}/hire`, "POST", {
          expectedRevision: offered.revision,
        }),
      ),
    ).toBe("offer_not_accepted");
    const accepted = await ok(
      await call(`/recruitment/offers/${offer.id}`, "PATCH", {
        status: "accepted",
        expectedRevision: offer.revision,
      }),
    );
    // Hiring is a token action, off by default.
    expect(
      await code(
        await viaToken(`/recruitment/applications/${ids.application}/hire`, "POST", {
          expectedRevision: accepted.revision,
        }),
      ),
    ).toBe("token_not_allowed");
    const hired = await ok(
      await call(`/recruitment/applications/${ids.application}/hire`, "POST", {
        expectedRevision: accepted.revision,
      }),
    );
    expect(hired).toMatchObject({ status: "hired" });
    expect(hired.stage.name).toBe("Hired");
    expect(hired.staffId).toBeTruthy();
    const [person] = await ctx.handle.db.select().from(staff).where(eq(staff.id, hired.staffId));
    expect(person).toMatchObject({
      firstName: "Jane",
      lastName: "Applicant",
      jobTitle: "Line supervisor",
      department: "Production",
      startDate: "2027-02-01",
      userId: null,
      payrollReference: null,
    });
    const opening = await ok(await call(`/recruitment/openings/${ids.opening}`));
    expect(opening.status).toBe("filled");
    expect(opening.counts).toMatchObject({ hired: 1, rejected: 1 });
    expect(
      await code(
        await call("/recruitment/applications", "POST", {
          openingId: ids.opening,
          candidate: { firstName: "Late", lastName: "Comer" },
        }),
      ),
    ).toBe("opening_not_open");
  });

  it("keeps candidate data out of the sync log and search for those outside the hiring team", async () => {
    const before = (await (await call("/bootstrap")).json()).cursor;
    const outsider = await ok(
      await call("/recruitment/openings", "POST", {
        title: "Night baker",
        employmentType: "part_time",
        hiringManagerId: ids.ada,
        status: "open",
      }),
      201,
    );
    await ok(
      await call("/recruitment/applications", "POST", {
        openingId: outsider.id,
        candidate: { firstName: "Olive", lastName: "Outsider", email: "olive@example.com" },
      }),
      201,
    );
    const sync = async (cookie: string) =>
      (await (await call(`/sync?after=${before}`, "GET", undefined, cookie)).json()).changes as {
        entity: string;
        data?: Record<string, unknown>;
      }[];
    const entities = (changes: { entity: string }[]) => new Set(changes.map((c) => c.entity));
    expect(entities(await sync(ada))).toEqual(
      new Set(["recruitment_opening", "recruitment_application", "recruitment_candidate"]),
    );
    // Marcus is on the first opening's team but not this one: he gets the opening only.
    expect(entities(await sync(marcus))).toEqual(new Set(["recruitment_opening"]));
    expect(entities(await sync(tomas))).toEqual(new Set(["recruitment_opening"]));
    const app = (await sync(ada)).find((c) => c.entity === "recruitment_application")!;
    expect(app.data).not.toHaveProperty("team");
    expect(JSON.stringify(await sync(ada))).not.toContain("Olive");

    const search = async (cookie: string, q: string) =>
      (await (await call(`/search?q=${q}&scope=recruitment`, "GET", undefined, cookie)).json()) as {
        recruitmentOpenings?: { title: string }[];
        recruitmentCandidates?: { title: string }[];
      };
    expect((await search(ada, "Olive")).recruitmentCandidates?.map((h) => h.title)).toEqual([
      "Olive Outsider",
    ]);
    expect((await search(marcus, "Olive")).recruitmentCandidates).toBeUndefined();
    expect((await search(marcus, "Jane")).recruitmentCandidates?.map((h) => h.title)).toEqual([
      "Jane Applicant",
    ]);
    expect((await search(tomas, "baker")).recruitmentOpenings?.map((h) => h.title)).toEqual(["Night baker"]);
    expect((await search(tomas, "Jane")).recruitmentCandidates).toBeUndefined();
  });

  it("anonymises rejected candidates after the retention period, from privacy maintenance", async () => {
    const cvKey = (await ctx.handle.db.select().from(attachments).where(eq(attachments.id, ids.cv!)))[0]!
      .storageKey;
    const secondCv = await upload(ada, ids.secondCandidate!, "sam-cv.pdf");
    expect(secondCv.status).toBe(201);
    const secondFile = ((await secondCv.json()) as { id: string }).id;
    await ok(await call("/recruitment/settings", "PUT", { rejectedRetentionMonths: 6 }));
    // Sam's rejection was seven months ago; Jane was hired, so she stays.
    await ctx.handle.db
      .update(recruitmentApplications)
      .set({ closedAt: monthsBefore(new Date(), 7) })
      .where(eq(recruitmentApplications.id, ids.second!));
    const [original] = await ctx.handle.db.select().from(attachments).where(eq(attachments.id, secondFile));
    const removed = vi.spyOn(ctx.storage, "delete");
    // The notification sweep no longer erases anyone.
    await sweepDueNotifications(ctx.handle.db, { activeModules: [...modules], workspaceId });
    expect((await ok(await call(`/recruitment/candidates/${ids.secondCandidate}`))).anonymisedAt).toBeNull();
    await runPrivacyMaintenance(ctx.handle.db, { workspaceId, storage: ctx.storage });
    const sam = await ok(await call(`/recruitment/candidates/${ids.secondCandidate}`));
    expect(sam).toMatchObject({
      firstName: "Anonymised",
      lastName: "candidate",
      email: null,
      phone: null,
      source: null,
    });
    expect(sam.anonymisedAt).toBeTruthy();
    const files = await ok(
      await call(`/attachments?entityType=recruitment_candidate&entityId=${ids.secondCandidate}`),
    );
    expect(files.attachments).toEqual([]);
    expect(removed).toHaveBeenCalledExactlyOnceWith(original!.storageKey);
    removed.mockRestore();
    expect(await ctx.storage.get(original!.storageKey)).toBeNull();
    expect(await ctx.storage.get(cvKey)).not.toBeNull();
    const [scrubbed] = await ctx.handle.db.select().from(attachments).where(eq(attachments.id, secondFile));
    expect(scrubbed).toMatchObject({ filename: "", entityId: null, storageKey: "" });
    expect((await call(`/attachments/${secondFile}`)).status).toBe(404);
    // The rejection reason and stage stay for statistics; the free-text note is gone.
    const app = await ok(await call(`/recruitment/applications/${ids.second}`));
    expect(app.rejectionReason).toBe("better_candidate");
    expect(app.events.every((e: { note: string | null }) => e.note === null)).toBe(true);
    const jane = await ok(await call(`/recruitment/candidates/${ids.candidate}`));
    expect(jane.anonymisedAt).toBeNull();
    // Anonymised candidates can't be reopened or edited.
    expect(
      await code(
        await call(`/recruitment/applications/${ids.second}/reopen`, "POST", {
          expectedRevision: app.revision,
        }),
      ),
    ).toBe("candidate_anonymised");
  });

  it("scrubs files during an outage and retries a manager’s erasure without changing the revision", async () => {
    const created = await ok(
      await call("/recruitment/candidates", "POST", {
        firstName: "Erin",
        lastName: "Erase",
        email: "erin@example.com",
      }),
      201,
    );
    expect(
      (await call(`/recruitment/candidates/${created.id}/anonymise`, "POST", undefined, marcus)).status,
    ).toBe(403);
    const cv = (await (await upload(ada, created.id, "Erin-Erase.pdf")).json()) as { id: string };
    const readFile = async () =>
      (await ctx.handle.db.select().from(attachments).where(eq(attachments.id, cv.id)))[0]!;
    const { storageKey } = await readFile();
    const path = `/recruitment/candidates/${created.id}/anonymise`;
    const failed = vi.spyOn(ctx.storage, "delete").mockRejectedValueOnce(new Error("offline"));
    const done = await ok(await call(path, "POST"));
    failed.mockRestore();
    expect(done).toMatchObject({ firstName: "Anonymised", email: null, fileCleanup: "pending" });
    const summary = await ok(await call("/attachments/cleanup"));
    expect(summary).toEqual({ pending: 1, failed: 1, oldestQueuedAt: expect.any(String) });
    expect((await call(`/attachments/${cv.id}/content`)).status).toBe(404);
    expect(await ctx.storage.get(storageKey)).not.toBeNull();
    expect(await readFile()).toMatchObject({
      filename: "",
      uploaderId: null,
      size: 0,
      storageKey: "",
      entityId: null,
    });
    expect(await ok(await call(path, "POST"))).toMatchObject({
      revision: done.revision,
      fileCleanup: "complete",
    });
    expect(await ok(await call("/attachments/cleanup"))).toEqual({
      pending: 0,
      failed: 0,
      oldestQueuedAt: null,
    });
    expect(await ctx.storage.get(storageKey)).toBeNull();
    expect((await upload(ada, created.id)).status).toBe(409);
  });

  it("cleans replaced, previously deleted and legacy candidate files, even if a key is missing", async () => {
    const candidate = await ok(
      await call("/recruitment/candidates", "POST", { firstName: "Ari", lastName: "Example" }),
      201,
    );
    const original = (await (await upload(ada, candidate.id, "Ari-Example-old.pdf")).json()) as {
      id: string;
    };
    const legacy = (await (await upload(ada, candidate.id, "Ari-Example-legacy.pdf")).json()) as {
      id: string;
    };
    const removed = (await (await upload(ada, candidate.id, "Ari-Example-deleted.pdf")).json()) as {
      id: string;
    };
    const db = ctx.handle.db;
    const files = (ids: string[]) => db.select().from(attachments).where(inArray(attachments.id, ids));
    const previous = await files([original.id, legacy.id, removed.id]);
    // Simulate an old soft deletion, before storage jobs existed.
    await db.update(attachments).set({ deletedAt: new Date() }).where(eq(attachments.id, legacy.id));
    await ctx.storage.delete(previous.find((f) => f.id === legacy.id)!.storageKey);
    const outage = vi.spyOn(ctx.storage, "delete").mockRejectedValue(new Error("offline"));
    const form = new FormData();
    form.append("file", new File(["new"], "Ari-Example-new.pdf", { type: "application/pdf" }));
    const response = await ctx.app.request(`/v1/workspaces/acme/attachments/${original.id}/replace`, {
      method: "POST",
      body: form,
      headers: { cookie: ada, origin: "http://localhost:3000" },
    });
    expect(response.status).toBe(201);
    const replacement = (await response.json()) as { attachment: { id: string } };
    expect((await call(`/attachments/${removed.id}`, "DELETE")).status).toBe(204);
    outage.mockRestore();
    expect(await ok(await call("/attachments/cleanup"))).toMatchObject({ pending: 2, failed: 2 });
    const [current] = await files([replacement.attachment.id]);
    expect(current!.replacesId).toBe(original.id);
    expect(await ctx.storage.get(current!.storageKey)).not.toBeNull();
    const path = `/recruitment/candidates/${candidate.id}/anonymise`;
    expect(await ok(await call(path, "POST"))).toMatchObject({ fileCleanup: "complete" });
    const all = [...previous, current!];
    for (const row of await files(all.map((f) => f.id))) {
      expect(row).toMatchObject({
        filename: "",
        contentType: "",
        size: 0,
        uploaderId: null,
        entityType: null,
        entityId: null,
        kind: null,
        replacesId: null,
        storageKey: "",
        deletedAt: expect.any(Date),
      });
    }
    for (const row of all) expect(await ctx.storage.get(row.storageKey)).toBeNull();
    expect(await ok(await call("/attachments/cleanup"))).toMatchObject({ pending: 0, failed: 0 });
  });

  it("clears interview titles and locations that could name an anonymised candidate", async () => {
    const opening = await ok(
      await call("/recruitment/openings", "POST", {
        title: "Packer",
        employmentType: "part_time",
        hiringManagerId: ids.marcus,
        headcount: 1,
        status: "open",
      }),
      201,
    );
    const app = await ok(
      await call(
        "/recruitment/applications",
        "POST",
        { openingId: opening.id, candidate: { firstName: "Fay", lastName: "Forget" } },
        marcus,
      ),
      201,
    );
    const scheduled = await ok(
      await call(
        `/recruitment/applications/${app.id}/interviews`,
        "POST",
        {
          title: "Fay Forget: first interview",
          location: "Fay's home address",
          startsAt: new Date(Date.now() + HOUR).toISOString(),
          endsAt: new Date(Date.now() + 2 * HOUR).toISOString(),
          interviewerIds: [ids.marcus],
        },
        marcus,
      ),
      201,
    );
    await ok(
      await call(`/recruitment/applications/${app.id}/reject`, "POST", {
        reason: "not_qualified",
        expectedRevision: scheduled.revision,
      }),
    );
    await ok(await call(`/recruitment/candidates/${app.candidateId}/anonymise`, "POST"));
    const after = await ok(await call(`/recruitment/applications/${app.id}`));
    expect(after.interviews[0]).toMatchObject({ title: "Interview", location: null });
  });
});
