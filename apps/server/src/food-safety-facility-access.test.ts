import { DEFAULT_TIME_ZONE, todayInZone } from "@knotworking/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";
const today = todayInZone(DEFAULT_TIME_ZONE);

/** A daily pass/fail CCP: due once a day at each facility the plan covers. */
const metal = {
  code: "CCP3",
  processStep: "Metal detection",
  hazardType: "physical",
  hazard: "Metal fragments",
  limitType: "pass_fail",
  passCriterion: "Test pieces rejected; no metal detected",
  monitoringMethod: "Pass the test pieces through the detector",
  frequency: { every: 1, unit: "day" },
  responsibleRole: "Line leader",
  correctiveAction: "Hold product since the last good check",
  verification: "Supervisor reviews the log daily",
};

/**
 * Phase 3 of docs/plans/multi-site.md: HACCP, the kitchen diary and checklists per facility. The
 * exit test: two outlets with one shared plan each sign off their own day, and a group technical
 * manager sees both.
 */
describe("food safety records per facility", () => {
  let ctx: TestCtx;
  let ada: string; // owner: the group technical manager, every facility
  let marcus: string; // manages outlet A only
  let marcusId: string;
  let priya: string; // manages outlet B only
  let priyaId: string;
  let outletA: string;
  let outletB: string;
  let plan: string;

  const call = (method: string, path: string, json?: unknown, cookie = ada) =>
    ctx.req(`${WS}${path}`, { method, json, cookie });
  async function ok(res: ReturnType<typeof call>, status = 200) {
    const response = await res;
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body;
  }
  async function fail(res: ReturnType<typeof call>, status: number, code?: string) {
    const response = await res;
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    if (code) expect(body.error?.code).toBe(code);
    return body;
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const m = await signIn(ctx, "marcus@knotworking.dev");
    marcus = m.cookie;
    marcusId = m.body.user.id;
    const p = await signIn(ctx, "priya@knotworking.dev");
    priya = p.cookie;
    priyaId = p.body.user.id;

    outletA = (await ok(call("GET", "/facilities"))).facilities[0].id;
    outletB = (await ok(call("POST", "/facilities", { code: "OUTLET-B", name: "Outlet B" }), 201)).id;

    // One plan shared by both outlets, approved by the group (Ada is the only manager so far).
    const created = await ok(
      call("POST", "/haccp/plans", {
        code: "SHARED-01",
        name: "Shared kitchen plan",
        facilityId: null,
        coveredFacilityIds: [outletA, outletB],
        draft: { scope: { itemIds: [], recipeIds: [] }, ccps: [metal] },
      }),
      201,
    );
    plan = created.id;
    expect(created).toMatchObject({ facilityId: null });
    expect([...created.coveredFacilityIds].sort()).toEqual([outletA, outletB].sort());
    await ok(call("POST", `/haccp/plans/${plan}/draft/approve`, {}));

    for (const [userId, facilityId] of [
      [marcusId, outletA],
      [priyaId, outletB],
    ] as const) {
      for (const mod of ["assets", "haccp", "checklists", "food_diary"]) {
        await ok(call("PUT", `/members/${userId}/module-access/${mod}`, { level: "manage" }));
      }
      await ok(
        call("PUT", `/members/${userId}/facility-access`, {
          scope: "selected",
          facilities: [{ facilityId, cap: "full" }],
        }),
      );
    }
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  describe("a HACCP plan shared by two outlets", () => {
    it("is visible at each covered outlet and due at each, in its own right", async () => {
      for (const [cookie, outlet] of [
        [marcus, outletA],
        [priya, outletB],
      ] as const) {
        const { plans } = await ok(call("GET", "/haccp/plans", undefined, cookie));
        expect(plans.map((x: { id: string }) => x.id)).toContain(plan);
        const due = await ok(call("GET", "/haccp/due?include=all&kind=ccp", undefined, cookie));
        const mine = due.checks.filter((c: { plan: { id: string } }) => c.plan.id === plan);
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatchObject({ facilityId: outlet });
        expect(mine[0].state).toBe("due");
        expect(due.facilities.map((f: { id: string }) => f.id)).toEqual([outlet]);
      }
      // The group technical manager sees the check due at both outlets.
      const due = await ok(call("GET", "/haccp/due?include=all&kind=ccp"));
      const both = due.checks.filter((c: { plan: { id: string } }) => c.plan.id === plan);
      expect(both.map((c: { facilityId: string }) => c.facilityId).sort()).toEqual([outletA, outletB].sort());
      expect(new Set(both.map((c: { key: string }) => c.key)).size).toBe(2);
    });

    it("records each outlet's checks at that outlet, and not at the other", async () => {
      const ccp = (await ok(call("GET", `/haccp/plans/${plan}`))).currentVersion.ccps[0].id;
      const a = await ok(call("POST", "/haccp/logs", { ccpId: ccp, passed: true }, marcus), 201);
      expect(a.facilityId).toBe(outletA);
      const b = await ok(call("POST", "/haccp/logs", { ccpId: ccp, passed: true }, priya), 201);
      expect(b.facilityId).toBe(outletB);
      // Marcus can't record at (or even see) outlet B.
      await fail(call("POST", "/haccp/logs", { ccpId: ccp, passed: true, facilityId: outletB }, marcus), 404);
      await fail(call("GET", `/haccp/logs/${b.id}`, undefined, marcus), 404);
      const { logs } = await ok(call("GET", "/haccp/logs", undefined, marcus));
      expect(logs.every((l: { facilityId: string }) => l.facilityId === outletA)).toBe(true);
      // Each outlet's check is up to date once that outlet records it.
      const due = await ok(call("GET", "/haccp/due?include=all&kind=ccp", undefined, marcus));
      expect(["due", "overdue"]).not.toContain(
        due.checks.find((c: { plan: { id: string } }) => c.plan.id === plan).state,
      );
    });

    it("signs off each outlet's own day, and the group manager sees both", async () => {
      const a = await ok(call("POST", "/haccp/signoffs", { planId: plan, day: today }, marcus), 201);
      expect(a).toMatchObject({ facilityId: outletA, checkCount: 1, deviationCount: 0 });
      const b = await ok(call("POST", "/haccp/signoffs", { planId: plan, day: today }, priya), 201);
      expect(b).toMatchObject({ facilityId: outletB, checkCount: 1 });
      // Once per plan, facility and day.
      await fail(
        call("POST", "/haccp/signoffs", { planId: plan, day: today }, marcus),
        409,
        "already_signed_off",
      );
      // Not at a facility you can't see.
      await fail(
        call("POST", "/haccp/signoffs", { planId: plan, day: today, facilityId: outletB }, marcus),
        404,
      );

      const group = await ok(call("GET", `/haccp/signoffs?planId=${plan}`));
      expect(group.signoffs.map((s: { facilityId: string }) => s.facilityId).sort()).toEqual(
        [outletA, outletB].sort(),
      );
      expect(group.signoffs.every((s: { facility: { id: string } | null }) => s.facility !== null)).toBe(
        true,
      );
      const own = await ok(call("GET", `/haccp/signoffs?planId=${plan}`, undefined, marcus));
      expect(own.signoffs.map((s: { facilityId: string }) => s.facilityId)).toEqual([outletA]);
      // The switcher narrows the group view to one outlet.
      const narrowed = await ok(call("GET", `/haccp/signoffs?planId=${plan}&facilityIds=${outletB}`));
      expect(narrowed.signoffs.map((s: { facilityId: string }) => s.facilityId)).toEqual([outletB]);
    });

    it("validates and verifies per outlet; the shared plan itself is the group's", async () => {
      const signed = await ok(
        call(
          "POST",
          `/haccp/plans/${plan}/facility-signoffs`,
          { facilityId: outletA, kind: "validation" },
          marcus,
        ),
        201,
      );
      const atA = signed.facilities.find((f: { id: string }) => f.id === outletA);
      expect(atA.validation).not.toBeNull();
      // Marcus sees only his outlet's line, and can't sign at B.
      expect(signed.facilities.map((f: { id: string }) => f.id)).toEqual([outletA]);
      await fail(
        call(
          "POST",
          `/haccp/plans/${plan}/facility-signoffs`,
          { facilityId: outletB, kind: "validation" },
          marcus,
        ),
        404,
      );
      const full = await ok(call("GET", `/haccp/plans/${plan}`));
      expect(full.facilities.find((f: { id: string }) => f.id === outletB).validation).toBeNull();
      // Changing a shared plan needs access to every facility.
      await fail(
        call("PATCH", `/haccp/plans/${plan}`, { name: "Renamed by an outlet" }, marcus),
        403,
        "facility_scope_required",
      );
    });

    it("keeps an outlet's own plan from the other outlet", async () => {
      const own = await ok(
        call("POST", "/haccp/plans", { code: "B-ONLY", name: "Outlet B plan" }, priya),
        201,
      );
      expect(own).toMatchObject({ facilityId: outletB, coveredFacilityIds: [outletB] });
      await fail(call("GET", `/haccp/plans/${own.id}`, undefined, marcus), 404);
      const { plans } = await ok(call("GET", "/haccp/plans?status=all", undefined, marcus));
      expect(plans.map((x: { id: string }) => x.id)).not.toContain(own.id);
    });
  });

  describe("the kitchen diary", () => {
    it("keeps one diary per outlet per day", async () => {
      const a = await ok(call("GET", "/food-diary", undefined, marcus));
      expect(a.facilityId).toBe(outletA);
      const b = await ok(call("GET", "/food-diary", undefined, priya));
      expect(b.facilityId).toBe(outletB);
      await ok(
        call(
          "POST",
          `/food-diary/${a.day}/probes`,
          { facilityId: outletA, subject: "Chicken", celsius: 78 },
          marcus,
        ),
        201,
      );
      const afterA = await ok(call("GET", `/food-diary?facilityId=${outletA}`));
      const afterB = await ok(call("GET", `/food-diary?facilityId=${outletB}`));
      expect(afterA.snapshot.probes).toHaveLength(1);
      expect(afterB.snapshot.probes).toHaveLength(0);
      // Another outlet's diary is not there for Marcus.
      await fail(call("GET", `/food-diary?facilityId=${outletB}`, undefined, marcus), 404);
    });
  });

  describe("a group checklist", () => {
    it("is due at each outlet, and a check at one leaves the other due", async () => {
      const template = await ok(
        call("POST", "/checklists/templates", {
          name: "Opening checks",
          facilityId: null,
          frequency: { every: 1, unit: "day" },
          items: [{ prompt: "Fridges below 5 °C" }],
        }),
        201,
      );
      expect(template.facilityId).toBeNull();
      // An outlet manager can't change a group checklist.
      await fail(
        call("PATCH", `/checklists/templates/${template.id}`, { name: "Mine now" }, marcus),
        403,
        "facility_scope_required",
      );
      await ok(
        call(
          "POST",
          "/checklists/checks",
          { templateId: template.id, results: [{ itemId: template.items[0].id, result: "pass" }] },
          marcus,
        ),
        201,
      );
      const { items } = await ok(call("GET", "/checklists/due?include=all"));
      const lines = items.filter((i: { subjectId: string }) => i.subjectId === template.id);
      const stateAt = (facilityId: string) =>
        lines.find((i: { facilityId: string }) => i.facilityId === facilityId)?.state;
      expect(lines).toHaveLength(2);
      expect(["due", "overdue"]).not.toContain(stateAt(outletA));
      expect(stateAt(outletB)).toBe("due");
      // Priya sees only her outlet's line.
      const hers = await ok(call("GET", "/checklists/due?include=all", undefined, priya));
      expect(
        hers.items
          .filter((i: { subjectId: string }) => i.subjectId === template.id)
          .map((i: { facilityId: string }) => i.facilityId),
      ).toEqual([outletB]);
    });
  });
});
