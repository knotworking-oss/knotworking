import { describe, expect, it } from "vitest";
import {
  ALL_FACILITIES,
  apiTokenFacilitiesSchema,
  defaultFacility,
  facilityAccessFromSnapshot,
  facilityNounLabel,
  filterByFacilitySelection,
  findFacilityRef,
  formatFacilityParam,
  matchesFacilitySelection,
  normalizeFacilitySelection,
  parseFacilityParam,
  canSeeFacility,
  effectiveFacilityLevel,
  facilityCap,
  facilityCreateSchema,
  facilityScopeManifestProblems,
  facilityScopeOf,
  facilityScopedEntities,
  facilityStampProblem,
  facilityTimeZone,
  facilityUpdateSchema,
  memberFacilityAccessUpdateSchema,
  mustNotStampFacility,
  mustStampFacility,
  resolveFacilityAccess,
  rootFacilityScopeClass,
  visibleFacilityIds,
  type FacilityCap,
  type FacilityScope,
  type FacilityScopeClass,
} from "./facilities";
import { moduleAccessLevels, moduleList, type ModuleAccessLevel } from "./modules";
import { syncEntityTypes, type SyncEntityType } from "./sync";
import { startOfDayInZone, todayInZone } from "./time-zone";
import { workspaceRoles, type WorkspaceRole } from "./enums";

const A = "0190f000-0000-7000-8000-00000000000a";
const B = "0190f000-0000-7000-8000-00000000000b";

describe("resolveFacilityAccess", () => {
  it("gives owners and admins every facility whatever is stored", () => {
    for (const role of ["owner", "admin"] as const) {
      expect(resolveFacilityAccess({ role, scope: "selected", grants: [] })).toEqual(ALL_FACILITIES);
      expect(resolveFacilityAccess({ role, scope: "all", grants: [] })).toEqual(ALL_FACILITIES);
    }
  });

  it("gives members and guests with `all` every facility, and with `selected` only theirs", () => {
    for (const role of ["member", "guest"] as const) {
      expect(resolveFacilityAccess({ role, scope: "all", grants: [{ facilityId: A, cap: "read" }] })).toEqual(
        ALL_FACILITIES,
      );
      const selected = resolveFacilityAccess({
        role,
        scope: "selected",
        grants: [{ facilityId: A, cap: "read" }],
      });
      expect(selected.all).toBe(false);
      expect(canSeeFacility(selected, A)).toBe(true);
      expect(canSeeFacility(selected, B)).toBe(false);
      expect(facilityCap(selected, A)).toBe("read");
      expect(facilityCap(selected, B)).toBeNull();
      const none = resolveFacilityAccess({ role, scope: "selected", grants: [] });
      expect(canSeeFacility(none, A)).toBe(false);
      // Group and unscoped records stay visible to everyone.
      expect(canSeeFacility(none, null)).toBe(true);
    }
  });

  it("narrows by a token's allowlist and never widens", () => {
    const owner = resolveFacilityAccess({ role: "owner", scope: "all", grants: [], allow: [A] });
    expect(owner.all).toBe(false);
    expect(facilityCap(owner, A)).toBe("full");
    expect(canSeeFacility(owner, B)).toBe(false);
    const member = resolveFacilityAccess({
      role: "member",
      scope: "selected",
      grants: [{ facilityId: A, cap: "read" }],
      allow: [A, B],
    });
    expect(visibleFacilityIds(member, [A, B])).toEqual([A]);
    expect(facilityCap(member, A)).toBe("read");
    expect(
      visibleFacilityIds(resolveFacilityAccess({ role: "member", scope: "all", grants: [], allow: [] }), [A]),
    ).toEqual([]);
    expect(resolveFacilityAccess({ role: "member", scope: "all", grants: [], allow: null })).toEqual(
      ALL_FACILITIES,
    );
  });
});

describe("effectiveFacilityLevel", () => {
  const cases: { role: WorkspaceRole; scope: FacilityScope; cap: FacilityCap }[] = workspaceRoles.flatMap(
    (role) =>
      (["all", "selected"] as const).flatMap((scope) =>
        (["full", "read"] as const).map((cap) => ({ role, scope, cap })),
      ),
  );

  it.each(cases)("follows min(module level, cap) for $role, $scope, $cap", ({ role, scope, cap }) => {
    const access = resolveFacilityAccess({ role, scope, grants: [{ facilityId: A, cap }] });
    const everything = role === "owner" || role === "admin" || scope === "all";
    for (const level of moduleAccessLevels) {
      // Guests never hold more than read (resolveModuleAccess caps it); the facility rule is the same.
      const moduleLevel: ModuleAccessLevel = role === "guest" && level !== "none" ? "read" : level;
      const atA = effectiveFacilityLevel(moduleLevel, access, A);
      const expected = everything || cap === "full" ? moduleLevel : moduleLevel === "none" ? "none" : "read";
      expect(atA, `${role} ${scope} ${cap} ${level} at A`).toBe(expected);
      expect(effectiveFacilityLevel(moduleLevel, access, B), `${role} ${scope} ${level} at B`).toBe(
        everything ? moduleLevel : "none",
      );
      // Group records and Never entities follow the module level alone.
      expect(effectiveFacilityLevel(moduleLevel, access, null)).toBe(moduleLevel);
    }
  });

  it("treats an undefined module level as none", () => {
    expect(effectiveFacilityLevel(undefined, ALL_FACILITIES, A)).toBe("none");
  });
});

describe("facilityTimeZone", () => {
  it("falls back to the workspace's zone when a facility has none or an invalid one", () => {
    expect(facilityTimeZone({ timeZone: "America/New_York" }, "Europe/London")).toBe("America/New_York");
    expect(facilityTimeZone({ timeZone: null }, "Europe/London")).toBe("Europe/London");
    expect(facilityTimeZone(null, "Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(facilityTimeZone({ timeZone: "Not/AZone" }, "Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(facilityTimeZone({}, "GMT+5")).toBe("Europe/London");
  });

  it("gives two facilities on either side of midnight different days", () => {
    const leeds = { timeZone: "Europe/London" };
    const newYork = { timeZone: "America/New_York" };
    // 02:30 in London on 10 March 2026 is 22:30 the day before in New York.
    const instant = Date.UTC(2026, 2, 10, 2, 30);
    expect(todayInZone(facilityTimeZone(leeds, "UTC"), instant)).toBe("2026-03-10");
    expect(todayInZone(facilityTimeZone(newYork, "UTC"), instant)).toBe("2026-03-09");
  });

  it("follows each zone's daylight saving change", () => {
    // London springs forward on 29 March 2026 (a 23-hour day); New York did on 8 March.
    const london = facilityTimeZone({ timeZone: "Europe/London" }, "UTC");
    const newYork = facilityTimeZone({ timeZone: "America/New_York" }, "UTC");
    const hours = (zone: string, day: string, next: string) =>
      (startOfDayInZone(next, zone).getTime() - startOfDayInZone(day, zone).getTime()) / 3_600_000;
    expect(hours(london, "2026-03-29", "2026-03-30")).toBe(23);
    expect(hours(london, "2026-03-08", "2026-03-09")).toBe(24);
    expect(hours(newYork, "2026-03-08", "2026-03-09")).toBe(23);
    expect(hours(newYork, "2026-11-01", "2026-11-02")).toBe(25);
    // The same instant just after London's change is still the 28th in New York.
    expect(todayInZone(newYork, Date.UTC(2026, 2, 29, 1, 30))).toBe("2026-03-28");
    expect(todayInZone(london, Date.UTC(2026, 2, 29, 1, 30))).toBe("2026-03-29");
  });
});

describe("facility schemas", () => {
  it("uppercases codes and clears empty optional text", () => {
    expect(
      facilityCreateSchema.parse({ code: " leeds-1 ", name: "Leeds", region: " ", phone: "0113" }),
    ).toEqual({
      code: "LEEDS-1",
      name: "Leeds",
      region: null,
      phone: "0113",
    });
    expect(facilityCreateSchema.safeParse({ code: "-x", name: "X" }).success).toBe(false);
    expect(facilityCreateSchema.safeParse({ code: "X", name: "X", kind: "castle" }).success).toBe(false);
    expect(facilityCreateSchema.safeParse({ code: "X", name: "X", timeZone: "Not/AZone" }).success).toBe(
      false,
    );
    expect(facilityUpdateSchema.parse({ status: "archived" })).toEqual({ status: "archived" });
  });

  it("only takes a facility list with the selected scope, each facility once", () => {
    expect(memberFacilityAccessUpdateSchema.parse({ scope: "all" })).toEqual({
      scope: "all",
      facilities: [],
    });
    expect(
      memberFacilityAccessUpdateSchema.parse({ scope: "selected", facilities: [{ facilityId: A }] }),
    ).toEqual({
      scope: "selected",
      facilities: [{ facilityId: A, cap: "full" }],
    });
    expect(
      memberFacilityAccessUpdateSchema.safeParse({ scope: "all", facilities: [{ facilityId: A }] }).success,
    ).toBe(false);
    expect(
      memberFacilityAccessUpdateSchema.safeParse({
        scope: "selected",
        facilities: [{ facilityId: A }, { facilityId: A, cap: "read" }],
      }).success,
    ).toBe(false);
  });

  it("deduplicates a token's allowlist and accepts null", () => {
    expect(apiTokenFacilitiesSchema.parse([A, A, B])).toEqual([A, B]);
    expect(apiTokenFacilitiesSchema.parse(null)).toBeNull();
    expect(apiTokenFacilitiesSchema.safeParse(["not-a-uuid"]).success).toBe(false);
  });
});

describe("scoping classes", () => {
  it("classifies every sync entity, with facilities scoped by their own stamp", () => {
    for (const entity of syncEntityTypes) expect(facilityScopeOf(entity), entity).toBeDefined();
    expect(facilityScopeOf("facility")).toBe("required");
    expect(facilityScopeOf("task")).toBe("never");
    expect(facilityScopeOf("facility_access")).toBe("never");
  });

  it("asks for a stamp on required and derived entities and refuses one on never entities", () => {
    expect(facilityStampProblem("facility", A)).toBeNull();
    expect(facilityStampProblem("facility", null)).toMatch(/needs a facilityId/);
    expect(facilityStampProblem("task", null)).toBeNull();
    expect(facilityStampProblem("task", A)).toMatch(/must not carry/);
  });

  it("refuses a stamp on label entities, which never restrict access", () => {
    expect(mustNotStampFacility("label")).toBe(true);
    const classOf = (entity: SyncEntityType): FacilityScopeClass => (entity === "team" ? "label" : "never");
    expect(facilityStampProblem("team", A, classOf)).toMatch(/team is label .* must not carry/);
    expect(facilityStampProblem("team", null, classOf)).toBeNull();
  });

  it("asks for a derived stamp only when the anchor chain ends at a required class", () => {
    const classes: Partial<Record<SyncEntityType, FacilityScopeClass>> = {
      stock_location: "required",
      stock_movement: "derived:stock_location",
      stock_lot: "derived:stock_movement",
      // An optional anchor (a group-level one has no facility), and changes derived from it.
      haccp_plan: "optional",
      haccp_ccp: "derived:haccp_plan",
      haccp_ccp_log: "derived:haccp_ccp",
      // A loop (a broken manifest): treated as required, so a missing stamp fails loudly.
      task: "derived:document",
      document: "derived:task",
    };
    const classOf = (entity: SyncEntityType) => classes[entity] ?? "never";
    expect(rootFacilityScopeClass("derived:stock_location", classOf)).toBe("required");
    expect(rootFacilityScopeClass("derived:stock_movement", classOf)).toBe("required");
    expect(rootFacilityScopeClass("derived:haccp_ccp", classOf)).toBe("optional");
    expect(rootFacilityScopeClass("derived:task", classOf)).toBe("required");
    expect(facilityStampProblem("stock_lot", null, classOf)).toMatch(/needs a facilityId/);
    expect(facilityStampProblem("stock_lot", A, classOf)).toBeNull();
    expect(facilityStampProblem("haccp_ccp_log", null, classOf)).toBeNull();
    expect(facilityStampProblem("haccp_ccp_log", A, classOf)).toBeNull();
    expect(mustStampFacility("derived:haccp_plan", classOf)).toBe(false);
    expect(facilityStampProblem("task", null, classOf)).toMatch(/needs a facilityId/);
  });

  it("checks declarations: complete, owned, and derived from a scoped anchor", () => {
    const declared = [
      {
        id: "stockish",
        syncEntities: ["stock_location", "stock_movement", "stock_lot"] as const,
        facilityScope: {
          stock_location: "required",
          stock_movement: "derived:stock_location",
          stock_lot: "never",
        } as const,
      },
    ];
    expect(facilityScopeManifestProblems(declared)).toEqual([]);
    expect(
      facilityScopeManifestProblems([
        {
          id: "broken",
          syncEntities: ["stock_location", "stock_movement"],
          facilityScope: { stock_movement: "derived:stock_lot", task: "never" },
        },
      ]),
    ).toEqual([
      "broken: stock_location has no facility scope class",
      "broken: stock_movement derives its facility from stock_lot, which isn't scoped",
      "broken: classifies task, which it doesn't own",
    ]);
    // Modules that haven't adopted facility scope declare nothing and are never scoped.
    expect(facilityScopeManifestProblems([{ id: "plain", syncEntities: ["task"] }])).toEqual([]);
  });

  it("classifies stock and production anchors and their records in the manifest", () => {
    expect(facilityScopedEntities().map((e) => e.entity)).toEqual(
      expect.arrayContaining(["stock_location", "stock_movement", "production_line", "production_batch"]),
    );
    expect(mustStampFacility(facilityScopeOf("production_packing_check"))).toBe(true);
    expect(mustStampFacility(facilityScopeOf("production_device_reading"))).toBe(false);
    expect(facilityScopeManifestProblems(moduleList)).toEqual([]);
  });
});

describe("the switcher and facility references", () => {
  const C = "0190f000-0000-7000-8000-00000000000c";
  const offered = [
    { id: A, code: "LEEDS", status: "active" as const },
    { id: B, code: "YORK", status: "active" as const },
  ];
  const onlyA = resolveFacilityAccess({
    role: "member",
    scope: "selected",
    grants: [{ facilityId: A, cap: "full" }],
  });

  it("never passes a scoped record at an invisible facility, whatever the selection", () => {
    expect(matchesFacilitySelection(B, "all", onlyA)).toBe(false);
    expect(matchesFacilitySelection(B, [B], onlyA)).toBe(false);
    expect(matchesFacilitySelection(A, "all", onlyA)).toBe(true);
    expect(matchesFacilitySelection(A, [A], onlyA)).toBe(true);
    // Group records and unscoped ones always pass.
    expect(matchesFacilitySelection(null, [A], onlyA)).toBe(true);
    expect(matchesFacilitySelection(undefined, "all", onlyA)).toBe(true);
  });

  it("filters labels by the selection without hiding what the viewer can't see", () => {
    expect(matchesFacilitySelection(B, "all", onlyA, "label")).toBe(true);
    // A label the viewer can't see reads as unlabelled: listed whatever the selection.
    expect(matchesFacilitySelection(B, [A], onlyA, "label")).toBe(true);
    expect(matchesFacilitySelection(B, [A], ALL_FACILITIES, "label")).toBe(false);
    expect(matchesFacilitySelection(A, [A], onlyA, "label")).toBe(true);
  });

  it("filters rows by the selection and keeps their order", () => {
    const rows = [
      { id: 1, facilityId: B },
      { id: 2, facilityId: null },
      { id: 3, facilityId: A },
    ];
    const f = (r: (typeof rows)[number]) => r.facilityId;
    expect(filterByFacilitySelection(rows, f, "all", onlyA).map((r) => r.id)).toEqual([2, 3]);
    expect(filterByFacilitySelection(rows, f, "all", ALL_FACILITIES).map((r) => r.id)).toEqual([1, 2, 3]);
    expect(filterByFacilitySelection(rows, f, [B], ALL_FACILITIES).map((r) => r.id)).toEqual([1, 2]);
  });

  it("keeps a selection to the offered facilities, and reads empty or complete as all", () => {
    expect(normalizeFacilitySelection([A, C], offered)).toEqual([A]);
    expect(normalizeFacilitySelection([C], offered)).toBe("all");
    expect(normalizeFacilitySelection([A, B], offered)).toBe("all");
    expect(normalizeFacilitySelection(null, offered)).toBe("all");
  });

  it("round-trips ?facility= through codes, ignoring case, ids and unknown codes", () => {
    expect(parseFacilityParam("leeds", offered)).toEqual([A]);
    expect(parseFacilityParam(`${A}`, offered)).toEqual([A]);
    expect(parseFacilityParam("LEEDS,nowhere", offered)).toEqual([A]);
    expect(parseFacilityParam("nowhere", offered)).toBeNull();
    expect(parseFacilityParam("", offered)).toBeNull();
    expect(parseFacilityParam("all", offered)).toBe("all");
    expect(formatFacilityParam([A], offered)).toBe("LEEDS");
    expect(formatFacilityParam("all", offered)).toBe("all");
    for (const selection of [[A], [B], "all"] as const)
      expect(parseFacilityParam(formatFacilityParam(selection, offered), offered)).toEqual(selection);
  });

  it("finds a facility by id or code", () => {
    expect(findFacilityRef("york", offered)?.id).toBe(B);
    expect(findFacilityRef(A, offered)?.code).toBe("LEEDS");
    expect(findFacilityRef(C, offered)).toBeUndefined();
    expect(findFacilityRef("  ", offered)).toBeUndefined();
  });

  it("defaults to the member's default, else the only facility, else asks", () => {
    // One visible facility.
    expect(defaultFacility([offered[0]!], null)?.id).toBe(A);
    // A visible default.
    expect(defaultFacility(offered, B)?.id).toBe(B);
    // Ambiguous: two facilities and no (or an invisible) default.
    expect(defaultFacility(offered, null)).toBeNull();
    expect(defaultFacility(offered, C)).toBeNull();
    // An archived default doesn't count; the only active one does.
    expect(defaultFacility([offered[0]!, { ...offered[1]!, status: "archived" }], B)?.id).toBe(A);
  });

  it("works out access from a snapshot", () => {
    expect(facilityAccessFromSnapshot(true, [])).toEqual(ALL_FACILITIES);
    const access = facilityAccessFromSnapshot(false, [{ id: A, cap: "read" }]);
    expect(effectiveFacilityLevel("manage", access, A)).toBe("read");
    expect(effectiveFacilityLevel("manage", access, B)).toBe("none");
  });

  it("labels the facility noun", () => {
    expect(facilityNounLabel(null)).toBe("Facility");
    expect(facilityNounLabel("outlet", { plural: true })).toBe("Outlets");
    expect(facilityNounLabel("factory", { plural: true, lower: true })).toBe("factories");
    expect(facilityNounLabel("branch", { plural: true })).toBe("Branches");
  });

  it("classes a team's and demand line's facility as a label, which never carries a sync stamp", () => {
    expect(facilityScopeOf("team")).toBe("label");
    expect(facilityStampProblem("team", A)).toMatch(/must not carry/);
    expect(facilityStampProblem("team", null)).toBeNull();
    expect(facilityScopeOf("demand_line")).toBe("label");
    expect(facilityScopeOf("demand_import")).toBe("never");
    expect(facilityScopeOf("demand_pack_unit")).toBe("never");
    expect(facilityStampProblem("demand_line", A)).toMatch(/must not carry/);
    expect(facilityStampProblem("demand_line", null)).toBeNull();
  });
});
