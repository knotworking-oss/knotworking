import { newId, type FacilityCap, type FacilityKind, type FacilityStatus } from "@knotworking/core";
import type { Hono } from "hono";

export interface FakeFacility {
  id: string;
  code: string;
  name: string;
  kind: FacilityKind;
  status: FacilityStatus;
  region: string | null;
  address: string | null;
  phone: string | null;
  timeZone: string | null;
  revision: number;
}

const err = (code: string, message: string) => ({ error: { code, message } });

/**
 * In-memory facility register for the MCP tools, scoped like apps/server/src/routes/facilities.ts:
 * the caller sees every facility (`all`) or only the ones in `restrict`, each with their cap, and an
 * invisible facility is a 404 exactly like a missing one. The bootstrap reads `visible()` too.
 */
export function mountFakeFacilities(app: Hono, ws: string) {
  const facility = (code: string, name: string, extra: Partial<FakeFacility> = {}): FakeFacility => ({
    id: newId(),
    code,
    name,
    kind: "factory",
    status: "active",
    region: null,
    address: null,
    phone: null,
    timeZone: null,
    revision: 1,
    ...extra,
  });
  const rows: FakeFacility[] = [facility("MAIN", "Main site")];
  const state = {
    rows,
    /** The caller's scope: `null` for every facility, else facility id → cap. Tests edit this. */
    scope: null as Map<string, FacilityCap> | null,
    defaultFacilityId: null as string | null,
    primaryFacilityId: rows[0]!.id,
    noun: "facility",
  };
  const visible = () =>
    state.rows
      .filter((f) => !state.scope || state.scope.has(f.id))
      .map((f) => ({ ...f, cap: state.scope?.get(f.id) ?? "full" }));
  const visibleDefault = () =>
    visible().some((f) => f.id === state.defaultFacilityId) ? state.defaultFacilityId : null;

  app.get(`${ws}/facilities`, (c) =>
    c.json({
      facilities: visible(),
      primaryFacilityId: state.primaryFacilityId,
      facilityNoun: state.noun,
      defaultFacilityId: visibleDefault(),
      allFacilities: state.scope === null,
      canManage: false,
      stock: false,
      production: false,
    }),
  );
  app.get(`${ws}/facilities/:id`, (c) => {
    const row = visible().find((f) => f.id === c.req.param("id"));
    return row ? c.json(row) : c.json(err("not_found", "Facility not found"), 404);
  });

  return {
    state,
    visible,
    visibleDefault,
    /** Adds a facility (visible to an `all` caller; add it to `scope` for a restricted one). */
    add(code: string, name: string, extra: Partial<FakeFacility> = {}) {
      const row = facility(code, name, extra);
      state.rows.push(row);
      return row;
    },
    /** Restricts the caller to these facilities (read cap unless given), or `null` for all. */
    restrict(ids: readonly string[] | null, cap: FacilityCap = "read") {
      state.scope = ids ? new Map(ids.map((id) => [id, cap])) : null;
    },
    setDefault(id: string | null) {
      state.defaultFacilityId = id;
    },
  };
}

export type FakeFacilities = ReturnType<typeof mountFakeFacilities>;
