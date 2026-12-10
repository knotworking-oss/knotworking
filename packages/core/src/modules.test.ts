import { describe, expect, it } from "vitest";
import {
  activeWorkspaceModules,
  ModuleConfigError,
  moduleIds,
  modules,
  moduleList,
  moduleOfEntity,
  parseActiveModules,
  resolveModuleAccess,
  summarizeModules,
} from "./modules";
import { syncEntityTypes } from "./sync";
import { facilityScopeManifestProblems, facilityScopeOf } from "./facilities";

describe("module manifest", () => {
  it("only depends on modules declared earlier (so manifest order resolves dependencies)", () => {
    moduleList.forEach((m, index) => {
      for (const dep of m.dependsOn) expect(moduleIds.indexOf(dep), `${m.id} → ${dep}`).toBeLessThan(index);
    });
  });

  it("declares soft dependencies (`enhancedBy`) on known modules, never itself or a hard dependency", () => {
    for (const m of moduleList) {
      expect(Array.isArray(m.enhancedBy), m.id).toBe(true);
      expect(new Set(m.enhancedBy).size, `${m.id} lists a soft dependency twice`).toBe(m.enhancedBy.length);
      for (const id of m.enhancedBy) {
        expect(moduleIds, `${m.id} → ${id}`).toContain(id);
        expect(id, `${m.id} is enhanced by itself`).not.toBe(m.id);
        expect(m.dependsOn, `${m.id} lists ${id} as both hard and soft`).not.toContain(id);
      }
    }
  });

  it("keeps the loosened modules' integrations soft", () => {
    // HACCP needs the asset register (its cleaning and calibration schedule is of assets), nothing else.
    expect(modules.haccp.dependsOn).toEqual(["assets"]);
    expect(modules.haccp.enhancedBy).toEqual(expect.arrayContaining(["items", "production"]));
    // Site and Maintenance each need the asset register.
    expect(modules.site.dependsOn).toEqual(["assets"]);
    expect(modules.site.enhancedBy).toContain("maintenance");
    expect(modules.maintenance.dependsOn).toEqual(["assets"]);
    expect(modules.maintenance.enhancedBy).toContain("haccp");
    expect(modules.hse.enhancedBy).toContain("assets");
    expect(modules.production.dependsOn).toEqual(["recipes", "stock"]);
    expect(modules.production.enhancedBy).toContain("demand");
    expect(modules.quality.dependsOn).toEqual([]);
    expect(modules.quality.enhancedBy).toEqual(expect.arrayContaining(["items", "stock"]));
    expect(modules.purchasing.dependsOn).toEqual(["items"]);
    expect(modules.purchasing.enhancedBy).toEqual(expect.arrayContaining(["stock", "production"]));
    expect(parseActiveModules("items,purchasing")).toEqual(["items", "purchasing"]);
  });

  it("gives every entity a facility scope class, and classifies a module's entities completely", () => {
    expect(facilityScopeManifestProblems(moduleList)).toEqual([]);
    for (const entity of syncEntityTypes)
      expect(facilityScopeOf(entity), entity).toMatch(/^(required|optional|never|label|derived:)/);
  });

  it("gives every sync entity at most one owner, and only known entity types", () => {
    const owned = moduleList.flatMap((m) => m.syncEntities);
    expect(new Set(owned).size).toBe(owned.length);
    for (const entity of owned) expect(syncEntityTypes).toContain(entity);
    expect(moduleOfEntity("task")).toBe("tasks");
    expect(moduleOfEntity("time_entry")).toBe("time");
    expect(moduleOfEntity("user")).toBeNull();
  });
});

describe("parseActiveModules", () => {
  it("defaults to every module that is on by default, and `all` adds the flagged ones", () => {
    const standard = moduleIds.filter(
      (id) =>
        id !== "calendar" &&
        id !== "accounting" &&
        id !== "bi" &&
        id !== "invoicing" &&
        id !== "automation" &&
        id !== "intake" &&
        id !== "risk" &&
        id !== "service_desk" &&
        id !== "expenses" &&
        id !== "field_service" &&
        id !== "roadmap" &&
        id !== "cycles" &&
        id !== "food_diary" &&
        id !== "waste" &&
        id !== "pos_import" &&
        id !== "menus" &&
        id !== "bookings" &&
        id !== "recruitment",
    );
    expect(parseActiveModules(undefined)).toEqual(standard);
    expect(parseActiveModules("  ")).toEqual(standard);
    expect(parseActiveModules("all")).toEqual([...moduleIds]);
  });

  it("requires Tasks for the optional Roadmap module", () => {
    expect(parseActiveModules(undefined)).not.toContain("roadmap");
    expect(parseActiveModules("tasks,roadmap")).toEqual(["tasks", "roadmap"]);
    expect(() => parseActiveModules("roadmap")).toThrow(ModuleConfigError);
  });

  it("keeps calendar behind its flag until it is named", () => {
    expect(parseActiveModules(undefined)).not.toContain("calendar");
    expect(parseActiveModules("tasks,calendar")).toEqual(["tasks", "calendar"]);
  });

  it("accepts a list in any order and case, and `none`", () => {
    expect(parseActiveModules("Docs, tasks")).toEqual(["tasks", "docs"]);
    expect(parseActiveModules("none")).toEqual([]);
  });

  it("never requires a soft dependency", () => {
    expect(parseActiveModules("assets,haccp")).toEqual(["assets", "haccp"]);
    expect(parseActiveModules("assets,site")).toEqual(["assets", "site"]);
    expect(parseActiveModules("quality")).toEqual(["quality"]);
    expect(parseActiveModules("items,recipes,stock,production")).toEqual([
      "items",
      "recipes",
      "stock",
      "production",
    ]);
    expect(activeWorkspaceModules([...moduleIds], ["assets", "haccp", "quality"])).toEqual([
      "assets",
      "haccp",
      "quality",
    ]);
    expect(activeWorkspaceModules([...moduleIds], ["items", "recipes", "stock", "production"])).toContain(
      "production",
    );
  });

  it("refuses unknown modules and missing dependencies", () => {
    expect(() => parseActiveModules("tasks,recipies")).toThrow(ModuleConfigError);
    expect(() => parseActiveModules("time")).toThrow(/needs "tasks"/);
    expect(() => parseActiveModules("stock")).toThrow(/needs "items"/);
    expect(() => parseActiveModules("tasks,demand")).toThrow(/needs "items"/);
  });

  it("adds Food items to a list written before it left Items, with a warning", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(parseActiveModules("items,recipes,labels", warn)).toEqual([
      "items",
      "food_items",
      "recipes",
      "labels",
    ]);
    expect(parseActiveModules("items,specifications", warn)).toContain("food_items");
    expect(parseActiveModules("items,recipes,npd,labels", warn)).toContain("food_items");
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain('"labels" needs "food_items"');
    expect(warnings[2]).toContain('"labels", "npd" need "food_items"');
    // A list that names it, or needs nothing from it, is left alone and silent.
    expect(parseActiveModules("items,food_items,recipes,labels", warn)).toContain("food_items");
    expect(parseActiveModules("items,recipes", warn)).toEqual(["items", "recipes"]);
    expect(warnings).toHaveLength(3);
    // Food items still needs Items: a list without it is refused as before.
    expect(() => parseActiveModules("recipes,labels", warn)).toThrow(/needs "items"/);
  });
});

describe("resolveModuleAccess", () => {
  const active = [...moduleIds];

  it("gives owners and admins manage on every active module, whatever is granted", () => {
    expect(resolveModuleAccess({ role: "admin", active: ["tasks"], grants: { tasks: "none" } })).toEqual({
      tasks: "manage",
    });
  });

  it("falls back to the role default: members write, guests read", () => {
    expect(resolveModuleAccess({ role: "member", active, grants: {} }).tasks).toBe("write");
    expect(resolveModuleAccess({ role: "guest", active, grants: {} }).tasks).toBe("read");
  });

  it("keeps opt-in modules closed until granted", () => {
    expect(resolveModuleAccess({ role: "member", active, grants: {} }).items).toBe("none");
    expect(resolveModuleAccess({ role: "member", active, grants: { items: "write" } }).items).toBe("write");
    expect(resolveModuleAccess({ role: "owner", active, grants: {} }).items).toBe("manage");
  });

  it("closes recipes without items, and opens them only with their own grant", () => {
    expect(resolveModuleAccess({ role: "member", active, grants: { recipes: "write" } }).recipes).toBe(
      "none",
    );
    expect(resolveModuleAccess({ role: "member", active, grants: { items: "read" } }).recipes).toBe("none");
    expect(
      resolveModuleAccess({ role: "member", active, grants: { items: "read", recipes: "write" } }).recipes,
    ).toBe("write");
    expect(() => parseActiveModules("recipes")).toThrow(/needs "items"/);
  });

  it("applies explicit grants, capping guests at read", () => {
    expect(resolveModuleAccess({ role: "member", active, grants: { docs: "none" } }).docs).toBe("none");
    expect(resolveModuleAccess({ role: "member", active, grants: { docs: "manage" } }).docs).toBe("manage");
    expect(resolveModuleAccess({ role: "guest", active, grants: { docs: "write" } }).docs).toBe("read");
  });

  it("closes a module when one it depends on is closed", () => {
    const access = resolveModuleAccess({ role: "member", active, grants: { tasks: "none" } });
    expect(access.time).toBe("none");
    expect(resolveModuleAccess({ role: "member", active, grants: { stock: "write" } }).stock).toBe("none");
    expect(resolveModuleAccess({ role: "member", active, grants: { demand: "write" } }).demand).toBe("none");
    expect(
      resolveModuleAccess({ role: "member", active, grants: { items: "read", demand: "write" } }).demand,
    ).toBe("write");
  });

  it("leaves a module open when only a soft dependency is closed", () => {
    const access = resolveModuleAccess({
      role: "member",
      active,
      grants: {
        quality: "write",
        haccp: "write",
        assets: "read",
        items: "read",
        recipes: "read",
        stock: "read",
        production: "read",
      },
    });
    expect(access.quality).toBe("write");
    expect(access.haccp).toBe("write");
    expect(access.production).toBe("read");
    // Demand is a soft dependency of production: closed demand leaves production open.
    expect(access.demand).toBe("none");
    // Items closed: quality and haccp stay open (soft), production closes (hard, through recipes).
    const noItems = resolveModuleAccess({
      role: "member",
      active,
      grants: { quality: "write", haccp: "write", assets: "read", production: "write" },
    });
    expect(noItems.quality).toBe("write");
    expect(noItems.haccp).toBe("write");
    expect(noItems.production).toBe("none");
  });

  it("lets a token allowlist take modules away, even from an owner", () => {
    const access = resolveModuleAccess({ role: "owner", active, grants: {}, allow: ["docs", "time"] });
    expect(access).toEqual({
      tasks: "none",
      docs: "manage",
      time: "none",
      calendar: "none",
      assets: "none",
      maintenance: "none",
      checklists: "none",
      items: "none",
      food_items: "none",
      recipes: "none",
      sops: "none",
      stock: "none",
      waste: "none",
      pos_import: "none",
      customers: "none",
      despatch: "none",
      sales: "none",
      demand: "none",
      production: "none",
      routings: "none",
      haccp: "none",
      people: "none",
      training: "none",
      attendance: "none",
      quality: "none",
      purchasing: "none",
      costing: "none",
      site: "none",
      labels: "none",
      specifications: "none",
      testing: "none",
      npd: "none",
      defence: "none",
      governance: "none",
      hse: "none",
      hse_incidents: "none",
      assistant: "none",
      accounting: "none",
      workforce: "none",
      workforce_hr: "none",
      bi: "none",
      purchase_requests: "none",
      client_services: "none",
      crm: "none",
      invoicing: "none",
      automation: "none",
      intake: "none",
      risk: "none",
      service_desk: "none",
      contracts: "none",
      expenses: "none",
      field_service: "none",
      roadmap: "none",
      cycles: "none",
      food_diary: "none",
      menus: "none",
      bookings: "none",
      recruitment: "none",
    });
  });

  it("leaves inactive modules out", () => {
    const access = resolveModuleAccess({ role: "owner", active: ["docs"], grants: {} });
    expect(access).toEqual({ docs: "manage" });
    expect(summarizeModules(access).map((m) => m.id)).toEqual(["docs"]);
  });

  it("summarises each module's hard and soft dependencies", () => {
    const [quality] = summarizeModules({ quality: "read" });
    expect(quality).toMatchObject({ id: "quality", dependsOn: [], access: "read" });
    expect(quality!.enhancedBy).toEqual(modules.quality.enhancedBy);
  });
});
