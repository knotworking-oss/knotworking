import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx, type Res } from "./test-utils";

describe("attendance at two outlets", () => {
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
  const local = (method: string, path: string, json?: unknown) =>
    req(method, "/attendance" + path, json, manager);
  const kiosk = async (facilityId: string, cookie: string) => {
    const { device, pairingCode } = await ok(
      req("POST", "/attendance/devices", { facilityId, name: "Entrance" }, cookie),
      201,
    );
    const { token } = await ok(
      ctx.req("/v1/public/kiosk/pair", { method: "POST", json: { code: pairingCode } }),
    );
    return {
      device,
      post: (path: string, json: unknown) =>
        ctx.req("/v1/kiosk" + path, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, origin: "" },
          json,
        }),
    };
  };
  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const m = await signIn(ctx, "marcus@knotworking.dev");
    manager = m.cookie;
    userId = m.body.user.id;
    leeds = (await ok(req("GET", "/facilities"))).facilities[0].id;
    york = (await ok(req("POST", "/facilities", { code: "YORK", name: "York", timeZone: "Asia/Tokyo" }), 201))
      .id;
    for (const mod of ["people", "attendance"])
      await ok(req("PUT", `/members/${userId}/module-access/${mod}`, { level: "manage" }));
    await scope("full");
  }, 60000);
  afterAll(() => ctx?.handle.close());
  it("never pairs events across outlets, including in the workspace payroll preview", async () => {
    const { id } = await ok(
      req("POST", "/people/staff", {
        firstName: "Kim",
        lastName: "Moves",
        staffNumber: "987654",
        payrollReference: "Private",
      }),
      201,
    );
    const event = { staffId: id, kind: "in", at: "2026-02-03T08:00:00Z", reason: "Correction" };
    await ok(local("POST", "/events", { ...event, facilityId: york }), 404);
    const clock = await ok(local("POST", "/events", event), 201);
    expect(clock.facilityId).toBe(leeds);
    await ok(
      req("POST", "/attendance/events", {
        ...event,
        kind: "out",
        facilityId: york,
        at: "2026-02-03T16:00:00Z",
      }),
      201,
    );
    const range = "?from=2026-02-03&to=2026-02-04";
    const localReport = await ok(local("GET", "/shifts" + range));
    expect(localReport.people[0].staff).not.toHaveProperty("payrollReference");
    expect(localReport.people[0].shifts).toMatchObject([{ issue: "missing_out" }]);
    const payroll = await ok(req("GET", "/attendance/payroll" + range));
    expect(payroll.rows).toEqual([]);
    expect(payroll.exceptions).toHaveLength(2);
    await ok(local("POST", `/events/${clock.id}/void`, { reason: "Test finished" }));
  });

  it("includes a worker's own hours at a hidden site without exposing the site ID", async () => {
    const person = await ok(
      req("POST", "/people/staff", { firstName: "Own", lastName: "Hours", userId, homeFacilityId: leeds }),
      201,
    );
    await ok(
      req("POST", "/attendance/events", {
        staffId: person.id,
        facilityId: york,
        kind: "in",
        at: "2026-01-05T08:00:00Z",
        reason: "Correction",
      }),
      201,
    );
    await ok(
      req("POST", "/attendance/events", {
        staffId: person.id,
        facilityId: york,
        kind: "out",
        at: "2026-01-05T12:00:00Z",
        reason: "Correction",
      }),
      201,
    );
    const mine = await ok(local("GET", "/me?from=2026-01-05&to=2026-01-06"));
    expect(mine.shifts).toHaveLength(1);
    expect(JSON.stringify(mine)).not.toContain(york);
  });
  it("freezes independent rolls including kiosk visitors and prevents cross-site changes", async () => {
    const a = await kiosk(leeds, manager),
      b = await kiosk(york, owner);
    expect((await ok(local("GET", "/devices"))).devices.map((d: { id: string }) => d.id)).toEqual([
      a.device.id,
    ]);
    await ok(local("DELETE", `/devices/${b.device.id}`), 404);
    await ok(local("POST", "/devices", { facilityId: york, name: "Other" }), 404);
    const visitor = { firstName: "Chris", lastName: "Guest" };
    const visit = await ok(b.post("/visitors/sign-in", visitor), 201);
    await ok(a.post("/visitors/sign-out", visitor), 404);
    await ok(local("GET", `/visits/${visit.id}`), 404);
    await ok(local("POST", `/visits/${visit.id}/sign-out`), 404);
    const { id } = await ok(
      req("POST", "/people/staff", {
        firstName: "Pat",
        lastName: "Worker",
        staffNumber: "100001",
        homeFacilityId: york,
      }),
      201,
    );
    await ok(req("PUT", `/people/staff/${id}/pin`, { pin: "482915" }));
    const credentials = { staffNumber: "100001", pin: "482915", kind: "in" };
    await ok(a.post("/clock", credentials), 201);
    const first = await ok(req("POST", "/attendance/roll-calls", { kind: "drill", facilityId: leeds }), 201);
    expect(first.entries[0].detail).toBe("100001");
    expect((await ok(local("GET", "/roll-calls/" + first.id))).entries[0].detail).toBeNull();
    await ok(local("POST", "/roll-calls/" + first.id + "/end", {}));
    expect((await ok(req("GET", "/people/staff/" + id, undefined, manager))).visiting).toBe(true);
    const event = await ok(b.post("/clock", credentials), 201);
    expect(event.repeated).toBe(false);
    const day = event.at.slice(0, 10);
    const until = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
    const range = `?from=${day}&to=${until}`;
    const report = await ok(req("GET", `/attendance/shifts${range}&facilityId=${york}`));
    expect(report.people[0].events).toMatchObject([{ facilityId: york }]);
    await ok(local("GET", `/shifts${range}&facilityId=${york}`), 404);
    await ok(local("POST", `/events/${report.people[0].events[0].id}/void`, { reason: "Test" }), 404);
    await ok(local("GET", `/on-site?facilityId=${york}`), 404);
    const here = await ok(local("GET", "/on-site"));
    await ok(req("GET", "/people/staff/" + id, undefined, manager), 404);
    expect(here).toMatchObject({ facilityId: leeds, visitors: [], staff: [] });
    const there = await ok(req("GET", `/attendance/on-site?facilityId=${york}`));
    expect(there).toMatchObject({
      facilityId: york,
      timeZone: "Asia/Tokyo",
      visitors: [{ id: visit.id }],
      staff: [{ id }],
    });
    const start = { kind: "drill" };
    const other = await ok(req("POST", "/attendance/roll-calls", { ...start, facilityId: york }), 201);
    const roll = await ok(local("POST", "/roll-calls", start), 201);
    expect(roll.entries).toHaveLength(0);
    expect(other.entries).toHaveLength(2);
    await ok(local("POST", "/roll-calls", start), 409);
    await ok(local("GET", `/roll-calls/${other.id}`), 404);
    await ok(
      local("POST", `/roll-calls/${other.id}/entries/${other.entries[0].id}`, { status: "safe" }),
      404,
    );
    await ok(local("POST", `/roll-calls/${other.id}/end`, {}), 404);
    expect((await ok(local("GET", "/roll-calls"))).rollCalls).toHaveLength(2);
    await ok(a.post("/clock", { ...credentials, kind: "out" }), 201);
    expect((await ok(req("GET", `/attendance/on-site?facilityId=${york}`))).staff).toHaveLength(1);
    expect((await ok(local("GET", "/on-site"))).staff).toEqual([]);
    expect((await ok(local("GET", `/roll-calls/${roll.id}`))).entries).toHaveLength(0);
    await ok(local("POST", `/roll-calls/${roll.id}/end`, {}));
    expect((await ok(req("GET", `/attendance/roll-calls/${other.id}`))).endedAt).toBeNull();
    await scope("read");
    try {
      await ok(local("POST", "/roll-calls", { ...start, facilityId: leeds }), 403);
      await ok(local("DELETE", `/devices/${a.device.id}`), 403);
    } finally {
      await scope("full");
    }
  }, 30000);
});
