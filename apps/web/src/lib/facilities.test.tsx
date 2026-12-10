/**
 * The switcher's selection and filter. The filter is what keeps a restricted member's UI from
 * showing another facility's records out of the snapshot: a scoped row at a facility they can't
 * see is never kept, even with "All facilities" selected and even if the snapshot somehow held it.
 */
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "@/test/fixtures";
import type { Bootstrap } from "./api";
import {
  facilityColor,
  groupByRegion,
  parseStoredSelection,
  resolveFacilitySelection,
  useFacilityFilter,
  writeStoredSelection,
  type FacilityRow,
} from "./facilities";
import { WorkspaceProvider } from "./workspace-store";

const nav = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("./sync-push", () => ({ connectSyncPush: () => () => {} }));
vi.mock("./auth-client", () => ({
  browserApi: () => ({}),
  unwrap: async (x: unknown) => x,
  errorMessage: String,
}));

const row = (id: string, code: string, extra: Partial<FacilityRow> = {}) =>
  ({ id, code, name: code, region: null, status: "active", cap: "full", ...extra }) as FacilityRow;
const A = row("fa", "LEEDS", { region: "North" });
const B = row("fb", "YORK", { region: "North" });
const C = row("fc", "BRISTOL");

beforeEach(() => {
  window.localStorage.clear();
  nav.search = "";
});

describe("resolveFacilitySelection", () => {
  it("is all while there is no choice to make", () => {
    expect(resolveFacilitySelection({ stored: ["fa"], facilities: [A], defaultFacilityId: "fa" })).toBe(
      "all",
    );
    expect(
      resolveFacilitySelection({
        stored: ["fa"],
        facilities: [A, row("fb", "YORK", { status: "archived" })],
        defaultFacilityId: null,
      }),
    ).toBe("all");
  });

  it("starts from the default facility, then follows what was stored, and the URL wins", () => {
    const facilities = [A, B, C];
    expect(resolveFacilitySelection({ stored: null, facilities, defaultFacilityId: "fb" })).toEqual(["fb"]);
    expect(resolveFacilitySelection({ stored: null, facilities, defaultFacilityId: null })).toBe("all");
    expect(resolveFacilitySelection({ stored: "all", facilities, defaultFacilityId: "fb" })).toBe("all");
    expect(resolveFacilitySelection({ stored: ["fc", "gone"], facilities, defaultFacilityId: null })).toEqual(
      ["fc"],
    );
    expect(
      resolveFacilitySelection({ stored: ["fc"], param: "leeds,york", facilities, defaultFacilityId: null }),
    ).toEqual(["fa", "fb"]);
    // A link naming only facilities this member can't see falls back to their own choice.
    expect(
      resolveFacilitySelection({ stored: ["fc"], param: "NOWHERE", facilities, defaultFacilityId: null }),
    ).toEqual(["fc"]);
  });

  it("reads only what it wrote", () => {
    expect(parseStoredSelection(JSON.stringify(["fa"]))).toEqual(["fa"]);
    expect(parseStoredSelection(JSON.stringify("all"))).toBe("all");
    expect(parseStoredSelection("{nope")).toBeNull();
    expect(parseStoredSelection(JSON.stringify({ a: 1 }))).toBeNull();
  });
});

describe("helpers", () => {
  it("groups by region, ungrouped last", () => {
    expect(groupByRegion([C, A, B]).map((g) => [g.region, g.facilities.map((f) => f.code)])).toEqual([
      ["North", ["LEEDS", "YORK"]],
      [null, ["BRISTOL"]],
    ]);
  });

  it("colours a facility the same way every time", () => {
    expect(facilityColor("fa")).toBe(facilityColor("fa"));
  });
});

describe("useFacilityFilter", () => {
  const records = [
    { id: "r-leeds", facilityId: "fa" },
    { id: "r-york", facilityId: "fb" },
    { id: "r-group", facilityId: null },
  ];
  function filtered(boot: Partial<Bootstrap>, kind: "scoped" | "label" = "scoped") {
    const full = makeBootstrap([], boot);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <WorkspaceProvider boot={full} slug="acme" viewer={{ id: "u1", role: "member" }}>
        {children}
      </WorkspaceProvider>
    );
    const { result } = renderHook(() => useFacilityFilter(), { wrapper });
    return result.current.filter(records, (r) => r.facilityId, kind).map((r) => r.id);
  }

  it("never shows a restricted member a scoped record at another facility, whatever is selected", () => {
    const restricted = {
      facilities: [A],
      viewerFacilities: { all: false, defaultFacilityId: "fa" },
    } as unknown as Partial<Bootstrap>;
    expect(filtered(restricted)).toEqual(["r-leeds", "r-group"]);
    // Even a stored or shared selection naming York can't bring it back.
    writeStoredSelection("u1", "acme", ["fb"]);
    expect(filtered(restricted)).toEqual(["r-leeds", "r-group"]);
    // A label never restricts: a team labelled York is still listed.
    expect(filtered(restricted, "label")).toEqual(["r-leeds", "r-york", "r-group"]);
  });

  it("narrows an all-facilities member's lists to the selection", () => {
    const everyone = {
      facilities: [A, B, C],
      viewerFacilities: { all: true, defaultFacilityId: null },
    } as unknown as Partial<Bootstrap>;
    expect(filtered(everyone)).toEqual(["r-leeds", "r-york", "r-group"]);
    writeStoredSelection("u1", "acme", ["fb"]);
    expect(filtered(everyone)).toEqual(["r-york", "r-group"]);
  });

  it("follows the page's ?facility= over the stored choice, without being passed it", () => {
    const everyone = {
      facilities: [A, B, C],
      viewerFacilities: { all: true, defaultFacilityId: null },
    } as unknown as Partial<Bootstrap>;
    writeStoredSelection("u1", "acme", ["fb"]);
    nav.search = "facility=LEEDS";
    expect(filtered(everyone)).toEqual(["r-leeds", "r-group"]);
    nav.search = "facility=all";
    expect(filtered(everyone)).toEqual(["r-leeds", "r-york", "r-group"]);
  });

  it("ignores a ?facility= naming a facility the member can't see", () => {
    const restricted = {
      facilities: [A, C],
      viewerFacilities: { all: false, defaultFacilityId: null },
    } as unknown as Partial<Bootstrap>;
    writeStoredSelection("u1", "acme", ["fc"]);
    for (const link of ["YORK", "fb", "NOWHERE"]) {
      nav.search = `facility=${link}`;
      // Stays on the stored choice (Bristol): neither Leeds nor York.
      expect(filtered(restricted), link).toEqual(["r-group"]);
    }
  });
});
