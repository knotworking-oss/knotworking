import { describe, expect, it } from "vitest";
import { createApi } from "../api";
import { API_URL, connect } from "../testing/harness";
import { createFakeApi, WRITE_TOKEN } from "../testing/fake-api";
import { resolveFacility } from "./facilities";

/** A workspace with three facilities, the caller restricted to two of them (LEEDS by default). */
function threeSites() {
  const fake = createFakeApi();
  const main = fake.facilities.state.rows[0]!;
  const leeds = fake.facilities.add("LEEDS", "Leeds bakery", { region: "North", timeZone: "Europe/London" });
  const york = fake.facilities.add("YORK", "York depot", { kind: "warehouse", region: "North" });
  return { fake, main, leeds, york };
}

describe("Facility tools", () => {
  it("lists and reads the facilities through the catalogue", async () => {
    const { fake, leeds } = threeSites();
    fake.facilities.setDefault(leeds.id);
    const { call, close } = await connect({ fake, listMode: "catalogue" });
    try {
      const listed = await call("list_facilities", { workspace: "acme" });
      expect(listed.isError).toBe(false);
      expect(listed.data.facilities.map((f: { code: string }) => f.code)).toEqual(["MAIN", "LEEDS", "YORK"]);
      expect(listed.data).toMatchObject({ defaultFacility: "LEEDS", noun: "facility", allFacilities: true });

      const read = await call("get_facility", { workspace: "acme", facility: "leeds" });
      expect(read.data).toMatchObject({ code: "LEEDS", region: "North", timeZone: "Europe/London" });
    } finally {
      await close();
    }
  });

  it("never shows a restricted caller another facility, in the list, a read or the overview", async () => {
    const { fake, main, leeds, york } = threeSites();
    fake.facilities.restrict([leeds.id, york.id]);
    fake.store.teams[0]!.facilityId = leeds.id; // ENG
    fake.store.teams[1]!.facilityId = main.id; // DES: labelled with a facility the caller can't see
    const { call, close } = await connect({ fake });
    try {
      const listed = await call("list_facilities", { workspace: "acme" });
      expect(listed.data.facilities.map((f: { code: string }) => f.code)).toEqual(["LEEDS", "YORK"]);
      expect(listed.data.allFacilities).toBe(false);
      expect(listed.data.facilities[0].cap).toBe("read");

      for (const ref of ["MAIN", main.id]) {
        const hidden = await call("get_facility", { workspace: "acme", facility: ref });
        expect(hidden.isError).toBe(true);
        expect(JSON.stringify(hidden)).not.toContain("Main site");
      }

      const overview = await call("get_workspace_overview", { workspace: "acme" });
      expect(overview.data.facilities.map((f: { code: string }) => f.code)).toEqual(["LEEDS", "YORK"]);
      const teams = Object.fromEntries(
        overview.data.teams.map((t: { key: string; facility?: string }) => [t.key, t.facility]),
      );
      // A label never restricts: both teams are listed, but the invisible facility isn't named.
      expect(teams).toEqual({ ENG: "LEEDS", DES: undefined });
      expect(JSON.stringify(overview.data)).not.toContain("Main site");
      expect(JSON.stringify(overview.data)).not.toContain(main.id);
    } finally {
      await close();
    }
  });

  it("filters archived facilities unless asked", async () => {
    const { fake } = threeSites();
    fake.facilities.add("HULL", "Hull (closed)", { status: "archived" });
    const { call, close } = await connect({ fake });
    try {
      const active = await call("list_facilities", { workspace: "acme" });
      expect(active.data.facilities.map((f: { code: string }) => f.code)).not.toContain("HULL");
      const archived = await call("list_facilities", { workspace: "acme", status: "archived" });
      expect(archived.data.facilities.map((f: { code: string }) => f.code)).toEqual(["HULL"]);
    } finally {
      await close();
    }
  });

  describe("the facility parameter convention", () => {
    const apiFor = (fake: ReturnType<typeof createFakeApi>) =>
      createApi({ baseUrl: API_URL, token: WRITE_TOKEN, fetch: fake.fetch });

    it("defaults a write to the caller's default, or their only facility, and asks when ambiguous", async () => {
      const { fake, leeds, york } = threeSites();
      fake.facilities.restrict([leeds.id, york.id], "full");

      await expect(resolveFacility(apiFor(fake), "acme", undefined, "write")).rejects.toThrow(
        /pass facility as one of LEEDS \(Leeds bakery\), YORK \(York depot\)/,
      );
      // A list without a facility means every facility the caller can see.
      expect(await resolveFacility(apiFor(fake), "acme", undefined, "filter")).toBeNull();

      fake.facilities.setDefault(york.id);
      expect((await resolveFacility(apiFor(fake), "acme", undefined, "write"))?.code).toBe("YORK");

      fake.facilities.setDefault(null);
      fake.facilities.restrict([leeds.id], "full");
      expect((await resolveFacility(apiFor(fake), "acme", undefined, "write"))?.code).toBe("LEEDS");
    });

    it("refuses a facility the caller can't see, and writes to an archived one", async () => {
      const { fake, main, leeds } = threeSites();
      const hull = fake.facilities.add("HULL", "Hull", { status: "archived" });
      fake.facilities.restrict([leeds.id, hull.id], "full");

      await expect(resolveFacility(apiFor(fake), "acme", "MAIN", "write")).rejects.toThrow(
        /No facility "MAIN"/,
      );
      await expect(resolveFacility(apiFor(fake), "acme", main.id, "filter")).rejects.toThrow(
        /that you can see/,
      );
      await expect(resolveFacility(apiFor(fake), "acme", "hull", "write")).rejects.toThrow(/archived/);
      // Reading an archived facility's records is fine.
      expect((await resolveFacility(apiFor(fake), "acme", "hull", "filter"))?.id).toBe(hull.id);
    });
  });
});
