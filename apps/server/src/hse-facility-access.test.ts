import { DEFAULT_TIME_ZONE, addDays, hseContentSchema, newId, todayInZone } from "@knotworking/core";
import { attendanceVisits, workspaces } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";
const today = todayInZone(DEFAULT_TIME_ZONE);

describe("HSE and HSE incidents facility access", () => {
  let ctx: TestCtx;
  let owner: string;
  let ownerId: string;
  let marcus: string;
  let marcusId: string;
  let priya: string;
  let priyaId: string;
  let siteA: string;
  let siteB: string;
  let siteArchived: string;
  let providerId: string;
  let assetA: string;
  let assetB: string;
  let groupAsset: string;

  const call = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(`${WS}${path}`, { method, json, cookie });

  async function ok(resPromise: ReturnType<typeof call>, status = 200) {
    const res = await resPromise;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  }

  async function fail(resPromise: ReturnType<typeof call>, status: number, code?: string) {
    const res = await resPromise;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    if (code) expect(body.error?.code).toBe(code);
    return body;
  }

  async function setScope(
    userId: string,
    scope: "all" | "selected",
    facilities: { facilityId: string; cap: "full" | "read" }[] = [],
  ) {
    await ok(call("PUT", `/members/${userId}/facility-access`, { scope, facilities }));
  }

  const content = (extra: object = {}) =>
    hseContentSchema.parse({
      scope: "Operations",
      basis: "Site HSE procedure",
      controls: "Guarding and PPE",
      response: "Stop work and escalate",
      ownerUserId: ownerId,
      reviewDueOn: addDays(today, 60),
      firstCheckDueOn: addDays(today, 7),
      frequencyDays: 30,
      evidenceReference: "Procedure REF-1",
      hazards: [
        {
          hazard: "Moving parts",
          peopleAtRisk: "Operators",
          likelihood: 2,
          severity: 4,
          controls: "Interlock guard",
          residualLikelihood: 1,
          residualSeverity: 3,
          rationale: "Verified guard",
        },
      ],
      ...extra,
    });

  async function createApprovedRegister(
    kind: "risk_assessment" | "contractor",
    facilityId: string | null,
    extra: object = {},
  ) {
    const created = await ok(
      call("POST", "/hse/registers", {
        commandId: newId(),
        title: `${kind}-${facilityId ?? "group"}-${newId().slice(-6)}`,
        kind,
        facilityId,
        content: content(extra),
      }),
      201,
    );
    await ok(
      call("POST", `/hse/registers/${created.id}/approve`, {
        commandId: newId(),
        expectedRevision: created.revision,
        reason: "Approved",
      }),
    );
    return ok(call("GET", `/hse/registers/${created.id}`));
  }

  async function uploadAttachment(entityType: string, entityId: string, cookie = owner) {
    const form = new FormData();
    form.set("entityType", entityType);
    form.set("entityId", entityId);
    form.set("file", new File(["evidence"], "ev.txt", { type: "text/plain" }));
    return ctx.app.request(`${WS}/attachments`, {
      method: "POST",
      body: form,
      headers: { cookie, origin: "http://localhost:3000" },
    });
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    const adaRes = await signIn(ctx, "ada@knotworking.dev");
    owner = adaRes.cookie;
    ownerId = adaRes.body.user.id;
    const marcusRes = await signIn(ctx, "marcus@knotworking.dev");
    marcus = marcusRes.cookie;
    marcusId = marcusRes.body.user.id;
    const priyaRes = await signIn(ctx, "priya@knotworking.dev");
    priya = priyaRes.cookie;
    priyaId = priyaRes.body.user.id;

    for (const userId of [marcusId, priyaId]) {
      for (const mod of ["assets", "items", "people", "training", "hse", "hse_incidents", "risk"]) {
        await ok(call("PUT", `/members/${userId}/module-access/${mod}`, { level: "manage" }));
      }
    }

    const list = await ok(call("GET", "/facilities"));
    siteA = list.facilities[0].id;
    siteB = (await ok(call("POST", "/facilities", { code: "SITE-B", name: "Site B" }), 201)).id;
    siteArchived = (await ok(call("POST", "/facilities", { code: "SITE-ARC", name: "Archived Site" }), 201))
      .id;
    await ok(call("PATCH", `/facilities/${siteArchived}`, { status: "archived" }));

    const sup = await ok(
      call("POST", "/suppliers", {
        name: "Safe Contractors Ltd",
        code: "SAFE-C",
        category: "service",
      }),
      201,
    );
    await ok(
      call("POST", `/suppliers/${sup.id}/approval`, {
        status: "approved",
        note: "Vetted",
        reviewDueOn: addDays(today, 90),
      }),
    );
    providerId = sup.id;

    assetA = (
      await ok(call("POST", "/assets", { kind: "equipment", name: "Press A", facilityId: siteA }), 201)
    ).id;
    assetB = (
      await ok(call("POST", "/assets", { kind: "equipment", name: "Press B", facilityId: siteB }), 201)
    ).id;
    groupAsset = (await ok(call("POST", "/assets", { kind: "vehicle", name: "Group Forklift" }), 201)).id;

    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
    await setScope(priyaId, "selected", [{ facilityId: siteB, cap: "full" }]);
  }, 60_000);

  afterAll(() => ctx?.handle.close());

  it("scopes HSE registers, entries, attachments, sync and risk references while keeping group registers shared", async () => {
    const groupReg = await createApprovedRegister("risk_assessment", null);
    const regA = await createApprovedRegister("risk_assessment", siteA);
    const regB = await createApprovedRegister("risk_assessment", siteB);

    // Archived facility refuses new register.
    await fail(
      call("POST", "/hse/registers", {
        commandId: newId(),
        title: "Archived RA",
        kind: "risk_assessment",
        facilityId: siteArchived,
        content: content(),
      }),
      409,
      "facility_archived",
    );

    // Marcus (Site A) sees Group + Site A, never Site B.
    const marcusRegs = await ok(call("GET", "/hse/registers", undefined, marcus));
    const ids = marcusRegs.records.map((r: { id: string }) => r.id);
    expect(ids).toEqual(expect.arrayContaining([groupReg.id, regA.id]));
    expect(ids).not.toContain(regB.id);

    // Direct access to Site B register/history/entries/review/entry returns 404 to Marcus.
    await fail(call("GET", `/hse/registers/${regB.id}`, undefined, marcus), 404);
    await fail(call("GET", `/hse/registers/${regB.id}/history`, undefined, marcus), 404);
    await fail(call("GET", `/hse/registers/${regB.id}/entries`, undefined, marcus), 404);
    await fail(
      call(
        "POST",
        `/hse/registers/${regB.id}/entries`,
        {
          commandId: newId(),
          expectedRevision: regB.revision,
          performedOn: today,
          outcome: "pass",
          findings: "Checked",
          actions: "",
          evidenceReference: "LOG-1",
        },
        marcus,
      ),
      404,
    );

    // Record entry on Site A and Site B.
    const entryA = await ok(
      call(
        "POST",
        `/hse/registers/${regA.id}/entries`,
        {
          commandId: newId(),
          expectedRevision: regA.revision,
          performedOn: today,
          outcome: "pass",
          findings: "All clear at A",
          actions: "",
          evidenceReference: "LOG-A",
        },
        marcus,
      ),
      201,
    );
    const entryB = await ok(
      call(
        "POST",
        `/hse/registers/${regB.id}/entries`,
        {
          commandId: newId(),
          expectedRevision: regB.revision,
          performedOn: today,
          outcome: "pass",
          findings: "All clear at B",
          actions: "",
          evidenceReference: "LOG-B",
        },
        priya,
      ),
      201,
    );

    // Attachments: group register allows Marcus to attach; Site B register & entry attachments are 404 to Marcus.
    const groupUpload = await uploadAttachment("hse_record", groupReg.id, marcus);
    expect(groupUpload.status).toBe(201);
    const siteBUpload = await uploadAttachment("hse_record", regB.id, priya);
    expect(siteBUpload.status).toBe(201);
    const siteBFileId = ((await siteBUpload.json()) as { id: string }).id;
    const siteBEntryUpload = await uploadAttachment("hse_entry", entryB.id, priya);
    expect(siteBEntryUpload.status).toBe(201);
    const siteBEntryFileId = ((await siteBEntryUpload.json()) as { id: string }).id;

    expect(
      (await call("GET", `/attachments?entityType=hse_record&entityId=${regB.id}`, undefined, marcus)).status,
    ).toBe(404);
    expect((await call("GET", `/attachments/${siteBFileId}/content`, undefined, marcus)).status).toBe(404);
    expect((await call("GET", `/attachments/${siteBEntryFileId}/content`, undefined, marcus)).status).toBe(
      404,
    );
    expect((await uploadAttachment("hse_record", regB.id, marcus)).status).toBe(404);

    // Risk register reference hides Site B HSE register title and refuses linking it from Marcus.
    const risk = await ok(
      call("POST", "/risk/risks", {
        title: "Press safety risk",
        category: "safety",
        ownerId,
        description: "An operator could be injured during a press cycle.",
        cause: "Missing guard",
        consequence: "Operator injury",
        inherent: { likelihood: 3, impact: 4 },
        residual: { likelihood: 2, impact: 3 },
        reviewEveryDays: 30,
        status: "treating",
      }),
      201,
    );
    await ok(
      call("POST", `/risk/risks/${risk.id}/references`, { kind: "hse_record", targetId: regB.id }),
      201,
    );
    await fail(
      call("POST", `/risk/risks/${risk.id}/references`, { kind: "hse_record", targetId: regB.id }, marcus),
      404,
    );
    const marcusRisk = await ok(call("GET", `/risk/risks/${risk.id}`, undefined, marcus));
    expect(marcusRisk.references[0].hseRecord).toBeNull();

    // Sync filtering: Marcus sees Group + Site A, never Site B records or entries.
    const sync = await ok(call("GET", "/sync?after=0&limit=500", undefined, marcus));
    const entityIds = new Set(sync.changes.map((c: { entityId: string }) => c.entityId));
    expect(entityIds.has(groupReg.id)).toBe(true);
    expect(entityIds.has(regA.id)).toBe(true);
    expect(entityIds.has(entryA.id)).toBe(true);
    expect(entityIds.has(regB.id)).toBe(false);
    expect(entityIds.has(entryB.id)).toBe(false);
  });

  it("derives HSE permits from asset facility, enforces register compatibility and guards commandId replays", async () => {
    const groupRisk = await createApprovedRegister("risk_assessment", null);
    const riskA = await createApprovedRegister("risk_assessment", siteA);
    const riskB = await createApprovedRegister("risk_assessment", siteB);
    const groupContractor = await createApprovedRegister("contractor", null, {
      supplierId: providerId,
      competenceExpiresOn: addDays(today, 90),
    });
    const contractorB = await createApprovedRegister("contractor", siteB, {
      supplierId: providerId,
      competenceExpiresOn: addDays(today, 90),
    });

    const permitBody = (assetId: string, contractorRecordId: string, assessmentIds: string[]) => ({
      contractorRecordId,
      assessmentIds,
      assetId,
      staffId: null,
      visitId: null,
      startsOn: today,
      endsOn: addDays(today, 2),
      workScope: "Service press",
      precautions: "Isolate power",
      isolationRequired: true,
      isolationPoints: "Main breaker",
      inductionChecked: true,
      ppeChecked: true,
      emergencyReady: true,
    });

    // Cross-facility mismatch: Site B contractor or Site B assessment cannot be linked to a Site A asset!
    await fail(
      call("POST", "/hse/permits", {
        commandId: newId(),
        title: "Mismatch contractor",
        body: permitBody(assetA, contractorB.id, [riskA.id]),
      }),
      400,
      "facility_mismatch",
    );
    await fail(
      call("POST", "/hse/permits", {
        commandId: newId(),
        title: "Mismatch assessment",
        body: permitBody(assetA, groupContractor.id, [riskB.id]),
      }),
      400,
      "facility_mismatch",
    );

    // Group contractor + Site A risk works for Site A asset; group asset works with group records.
    const cmdA = newId();
    const permitA = await ok(
      call(
        "POST",
        "/hse/permits",
        {
          commandId: cmdA,
          title: "Permit A",
          body: permitBody(assetA, groupContractor.id, [riskA.id]),
        },
        marcus,
      ),
      201,
    );
    expect(permitA.facilityId).toBe(siteA);

    // A contractor visit past visitor retention (not yet deleted) can't be linked: it is treated as gone.
    const [acme] = await ctx.handle.db.select().from(workspaces).where(eq(workspaces.slug, "acme"));
    const [expiredVisit, liveVisit] = await ctx.handle.db
      .insert(attendanceVisits)
      .values(
        [new Date(Date.now() - 25 * 31 * 86_400_000), new Date()].map((signedInAt) => ({
          workspaceId: acme!.id,
          facilityId: siteA,
          firstName: "Synthetic",
          lastName: "Contractor",
          signedInAt,
        })),
      )
      .returning();
    const withVisit = (visitId: string) => ({
      commandId: newId(),
      title: "Permit with visit",
      body: { ...permitBody(assetA, groupContractor.id, [riskA.id]), visitId },
    });
    await fail(call("POST", "/hse/permits", withVisit(expiredVisit!.id)), 404);
    await ok(call("POST", "/hse/permits", withVisit(liveVisit!.id)), 201);

    const permitB = await ok(
      call(
        "POST",
        "/hse/permits",
        {
          commandId: newId(),
          title: "Permit B",
          body: permitBody(assetB, contractorB.id, [riskB.id]),
        },
        priya,
      ),
      201,
    );
    const permitGroup = await ok(
      call(
        "POST",
        "/hse/permits",
        {
          commandId: newId(),
          title: "Permit Group",
          body: permitBody(groupAsset, groupContractor.id, [groupRisk.id]),
        },
        marcus,
      ),
      201,
    );
    expect(permitGroup.facilityId).toBeNull();

    // Marcus sees Permit A + Group, not Permit B.
    const marcusPermits = await ok(call("GET", "/hse/permits", undefined, marcus));
    expect(marcusPermits.permits.map((p: { id: string }) => p.id)).toEqual(
      expect.arrayContaining([permitA.id, permitGroup.id]),
    );
    expect(marcusPermits.permits.map((p: { id: string }) => p.id)).not.toContain(permitB.id);
    await fail(call("GET", `/hse/permits/${permitB.id}`, undefined, marcus), 404);
    await fail(call("GET", `/hse/permits/${permitB.id}/history`, undefined, marcus), 404);

    // Permit attachment on Site B is 404 to Marcus.
    const pBFile = await uploadAttachment("hse_permit", permitB.id, priya);
    expect(pBFile.status).toBe(201);
    const pBFileId = ((await pBFile.json()) as { id: string }).id;
    expect((await call("GET", `/attachments/${pBFileId}/content`, undefined, marcus)).status).toBe(404);

    // CommandId replay protection: revoke Marcus's Site A access and replay cmdA -> must return 404!
    await setScope(marcusId, "selected", []);
    await fail(
      call(
        "POST",
        "/hse/permits",
        {
          commandId: cmdA,
          title: "Permit A",
          body: permitBody(assetA, groupContractor.id, [riskA.id]),
        },
        marcus,
      ),
      404,
    );
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
  });

  it("scopes restricted HSE incidents, near-miss reports, overview, action owners and read-cap restricted redaction", async () => {
    const incidentBody = (ownerUserId: string, extra: object = {}) => ({
      kind: "accident",
      occurredOn: today,
      place: "Packing line",
      summary: "Slip on floor",
      staffIds: [],
      healthDetails: "Sprained ankle",
      immediateActions: "First aid applied",
      ownerUserId,
      investigation: "",
      rootCause: "",
      correctiveActions: "",
      effectiveness: "",
      reportingDecision: "not_assessed",
      reportingBasis: "",
      reportingDueOn: null,
      reportReference: "",
      outcome: "none",
      ...extra,
    });

    const incA = await ok(
      call("POST", "/hse/incidents", {
        commandId: newId(),
        facilityId: siteA,
        body: incidentBody(marcusId, { summary: "Incident at A" }),
      }),
      201,
    );
    const incB = await ok(
      call("POST", "/hse/incidents", {
        commandId: newId(),
        facilityId: siteB,
        body: incidentBody(priyaId, { summary: "Incident at B" }),
      }),
      201,
    );
    const incOffSite = await ok(
      call("POST", "/hse/incidents", {
        commandId: newId(),
        facilityId: null,
        body: incidentBody(ownerId, { summary: "Off-site driving incident" }),
      }),
      201,
    );
    expect(incA.facilityId).toBe(siteA);
    expect(incOffSite.facilityId).toBeNull();

    // Low-barrier report scoped to Site A.
    const reportedA = await ok(
      call(
        "POST",
        "/hse/reports",
        {
          commandId: newId(),
          facilityId: siteA,
          kind: "near_miss",
          occurredOn: today,
          place: "Dock A",
          summary: "Loose pallet at A",
        },
        marcus,
      ),
      201,
    );
    expect(reportedA).toEqual({ id: expect.any(String), reference: expect.stringMatching(/^HSE-/) });

    // Marcus (Site A) sees incA, reportedA, incOffSite — never incB.
    const marcusList = await ok(call("GET", "/hse/incidents", undefined, marcus));
    const listIds = marcusList.incidents.map((i: { id: string }) => i.id);
    expect(listIds).toEqual(expect.arrayContaining([incA.id, reportedA.id, incOffSite.id]));
    expect(listIds).not.toContain(incB.id);

    // Priya (Site B) does NOT see reportedA or incA.
    const priyaList = await ok(call("GET", "/hse/incidents", undefined, priya));
    expect(priyaList.incidents.map((i: { id: string }) => i.id)).not.toContain(reportedA.id);
    expect(priyaList.incidents.map((i: { id: string }) => i.id)).not.toContain(incA.id);
    expect(priyaList.incidents.map((i: { id: string }) => i.id)).toEqual(
      expect.arrayContaining([incB.id, incOffSite.id]),
    );

    // Overview filters by facility scope.
    const marcusOverview = await ok(call("GET", "/hse/incidents/overview", undefined, marcus));
    expect(marcusOverview.decisionsPending.map((d: { id: string }) => d.id)).not.toContain(incB.id);
    expect(marcusOverview.decisionsPending.map((d: { id: string }) => d.id)).toContain(incA.id);

    // Direct GET/PUT/history/actions/injuries/close on incB returns 404 to Marcus.
    await fail(call("GET", `/hse/incidents/${incB.id}`, undefined, marcus), 404);
    await fail(call("GET", `/hse/incidents/${incB.id}/history`, undefined, marcus), 404);
    await fail(
      call(
        "POST",
        `/hse/incidents/${incB.id}/actions`,
        {
          commandId: newId(),
          expectedRevision: incB.revision,
          description: "Fix B",
          ownerUserId: marcusId,
          dueOn: addDays(today, 5),
        },
        marcus,
      ),
      404,
    );

    // Action owner must have write access at the incident's facility (cannot assign Site A action to Priya at Site B).
    await fail(
      call(
        "POST",
        `/hse/incidents/${incA.id}/actions`,
        {
          commandId: newId(),
          expectedRevision: incA.revision,
          description: "Fix A",
          ownerUserId: priyaId,
          dueOn: addDays(today, 5),
        },
        marcus,
      ),
      400,
    );
    // Assigning to Marcus (Site A full) succeeds.
    const withAction = await ok(
      call(
        "POST",
        `/hse/incidents/${incA.id}/actions`,
        {
          commandId: newId(),
          expectedRevision: incA.revision,
          description: "Dry floor at A",
          ownerUserId: marcusId,
          dueOn: addDays(today, 5),
        },
        marcus,
      ),
      201,
    );
    expect(withAction.actions).toHaveLength(1);

    // Read cap at Site A: Marcus has hse_incidents:manage, but cap="read" caps effective level to "read" ->
    // restricted health details are redacted and writes (injuries/close/save) return 403 facility_read_only.
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "read" }]);
    const readOnlyView = await ok(call("GET", `/hse/incidents/${incA.id}`, undefined, marcus));
    expect(readOnlyView.canSeeRestricted).toBe(false);
    expect(readOnlyView.body.healthDetails).not.toContain("Sprained ankle");
    await fail(
      call(
        "POST",
        `/hse/incidents/${incA.id}/close`,
        { commandId: newId(), expectedRevision: withAction.revision, reason: "Close" },
        marcus,
      ),
      403,
      "facility_read_only",
    );
    await setScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);

    // Incidents never enter the workspace sync log.
    const sync = await ok(call("GET", "/sync?after=0&limit=500", undefined, owner));
    expect(sync.changes.some((c: { entity: string }) => c.entity.includes("incident"))).toBe(false);
  });
});
