import { newId, textToDoc } from "@knotworking/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx, type Res } from "./test-utils";

describe("staff and shifts at two outlets", () => {
  let ctx: TestCtx, owner: string, manager: string, userId: string, leeds: string, york: string;
  const req = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req("/v1/workspaces/acme" + path, { method, cookie, json });
  const ok = async (input: Promise<Res>, status = 200) => {
    const response = await input;
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const scope = (cap: "read" | "full") =>
    ok(
      req("PUT", `/members/${userId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: leeds, cap }],
      }),
    );
  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const m = await signIn(ctx, "marcus@knotworking.dev");
    manager = m.cookie;
    userId = m.body.user.id;
    leeds = (await ok(req("GET", "/facilities"))).facilities[0].id;
    york = (await ok(req("POST", "/facilities", { code: "YORK", name: "York", timeZone: "Asia/Tokyo" }), 201))
      .id;
    for (const mod of ["people", "attendance", "workforce", "training"])
      await ok(req("PUT", `/members/${userId}/module-access/${mod}`, { level: "manage" }));
    await scope("full");
  }, 60000);
  afterAll(() => ctx?.handle.close());
  it("targets SOPs by home facility and preserves targets for older clients", async () => {
    await ok(req("PUT", `/members/${userId}/module-access/sops`, { level: "manage" }));
    await ok(
      req("POST", "/people/staff", {
        firstName: "Marcus",
        lastName: "Manager",
        userId,
        homeFacilityId: leeds,
      }),
      201,
    );
    const sop = await ok(
      req("POST", "/sops", { code: "SITE", title: "Site rules", content: textToDoc("Rules") }),
      201,
    );
    const path = "/sops/" + sop.id + "/targets";
    const targeted = await ok(req("PUT", path, { facilityIds: [leeds] }));
    expect(targeted.readers).toMatchObject([{ userId }]);
    expect((await ok(req("PUT", path, { userIds: [] }))).facilityIds).toEqual([leeds]);
    await ok(req("PUT", path, { facilityIds: [york] }, manager), 404);
    expect((await ok(req("PUT", path, { facilityIds: [york] }))).readers).toEqual([]);
    expect((await ok(req("GET", path, undefined, manager))).facilityIds).toEqual([]);
    await ok(req("PUT", path, { facilityIds: [] }, manager));
    expect((await ok(req("GET", path))).facilityIds).toEqual([york]);
  });
  it("limits scheduling and shows a visiting worker without private records", async () => {
    const local = (method: string, path: string, json?: unknown) => req(method, path, json, manager);
    const person = await ok(local("POST", "/people/staff", { firstName: "Kim", lastName: "Local" }), 201);
    expect(person.homeFacilityId).toBe(leeds);
    const guest = await ok(
      req("POST", "/people/staff", {
        firstName: "Lee",
        lastName: "Visitor",
        homeFacilityId: york,
        payrollReference: "Confidential",
        staffNumber: "735241",
      }),
      201,
    );
    const path = "/people/staff/" + guest.id;
    await ok(local("GET", path), 404);
    const shift = (facilityId: string) => ({
      commandId: newId(),
      name: "Early",
      startTime: "06:00",
      endTime: "14:00",
      facilityId,
    });
    const original = shift(leeds);
    const early = await ok(local("POST", "/workforce/shifts", original), 201);
    const other = await ok(req("POST", "/workforce/shifts", shift(york)), 201);
    const range = "?from=2027-03-01&to=2027-03-01&facilityIds=" + york;
    expect((await ok(req("GET", "/workforce/rota" + range))).shifts).toMatchObject([{ id: other.id }]);
    expect((await ok(local("GET", "/workforce/rota" + range))).shifts).toEqual([]);

    expect((await ok(local("GET", "/workforce/shifts"))).shifts).toMatchObject([{ id: early.id }]);
    const entry = (staffId: string, shiftId: string) => ({
      staffId,
      shiftId,
      commandId: newId(),
      workDate: "2027-03-01",
      jobRoleId: null,
    });
    const rota = "/workforce/rota/entries";
    await ok(local("POST", rota, entry(person.id, other.id)), 404);
    await ok(local("POST", rota, entry(person.id, early.id)), 201);
    await ok(local("POST", rota, entry(guest.id, early.id)), 404);
    await ok(req("POST", rota, entry(guest.id, early.id)), 201);
    const date = "2027-03-08";
    for (const [staffId, shiftId] of [
      [person.id, early.id],
      [guest.id, other.id],
    ]) {
      await ok(
        req("POST", "/workforce/patterns", {
          commandId: newId(),
          staffId,
          shiftId,
          weekdays: 1,
          jobRoleId: null,
          validFrom: date,
        }),
        201,
      );
    }
    const generation = { from: date, to: date, commandId: newId(), facilityIds: [leeds] };
    expect(await ok(req("POST", "/workforce/rota/generate", generation))).toMatchObject({
      created: 1,
      skippedCount: 0,
    });
    const yorkOnly = await ok(
      req("GET", "/workforce/rota?from=" + date + "&to=" + date + "&facilityIds=" + york),
    );
    expect(yorkOnly.entries).toEqual([]);
    expect((await ok(req("GET", "/workforce/patterns?facilityIds=" + york))).patterns).toMatchObject([
      { shiftId: other.id },
    ]);
    expect(await ok(local("GET", path))).toMatchObject({
      visiting: true,
      staffNumber: "",
      payrollReference: null,
      homeFacilityId: null,
    });
    expect((await ok(local("GET", "/people/staff?q=Confidential"))).staff).toEqual([]);
    await ok(local("PATCH", path, { firstName: "Changed" }), 404);
    await ok(local("PUT", path + "/pin", { pin: "482915" }), 404);
    await ok(local("GET", "/training/staff/" + guest.id), 404);
    await ok(local("POST", "/attendance/badges", { staffId: guest.id }), 404);
    expect(JSON.stringify(await ok(local("GET", "/attendance/badges")))).not.toContain(guest.id);

    await scope("read");
    await ok(local("POST", "/workforce/shifts", original), 403);
    await ok(local("POST", "/workforce/shifts", { ...shift(leeds), name: "Late" }), 403);
  });
});
