/**
 * How each workspace route treats facility scope (docs/plans/multi-site.md, section 5), by method
 * and path below `/v1/workspaces/:slug`, beside the module table in `routes.ts`:
 *
 *  - `scoped`: the route filters what it returns (`facilityFilter`) and checks every facility it
 *    touches (`assertFacility`), so a member restricted to some facilities may use it;
 *  - `unscoped`: nothing it reads or writes belongs to a facility (Never and Label data, or
 *    configuration only admins, who always see every facility, can reach);
 *  - `all_facilities`: it needs every facility (trace, recall, impact, workspace-wide exports,
 *    moving anchors between facilities). `facilityGuard` refuses it to restricted members with
 *    `403 facility_scope_required` before the handler runs.
 *
 * Every route of a module that declares scoped entities (`facilityScope` in core), and every
 * facility route of the platform, must be classified here: `route-classification.test.ts` fails
 * otherwise. The first matching rule wins. Works on concrete paths and route patterns.
 */
export type RouteFacilityScope = "scoped" | "unscoped" | "all_facilities";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";

export const FACILITY_ROUTE_RULES: readonly [Method, RegExp, RouteFacilityScope][] = [
  ["GET", /^\/(stock\/retail-counts|waste|pos-import)$/, "scoped"],
  ["POST", /^\/(stock\/retail-counts|waste|pos-import)\/(preview|apply|[^/]+\/reverse)$/, "scoped"],
  ["GET", /^\/stock\/(locations|levels|lots|movements)$/, "scoped"],
  ["GET", /^\/stock\/(lots\/[^/]+|items\/[^/]+\/pick)$/, "scoped"],
  ["PATCH", /^\/stock\/locations\/[^/]+$/, "scoped"],
  ["POST", /^\/stock\/(locations|receipts|transfers|adjustments|stocktakes|waste)$/, "scoped"],
  ["*", /^\/stock\/release-rules(?:\/[^/]+)?$/, "unscoped"],
  [
    "*",
    /^\/stock\/lots\/[^/]+\/(status|release-check|releases|release-exceptions(?:\/[^/]+\/(?:approve|reject))?)$/,
    "all_facilities",
  ],
  ["POST", /^\/stock\/movements\/[^/]+\/reverse$/, "scoped"],
  [
    "GET",
    /^\/(production\/lots\/[^/]+\/trace|despatch\/lots\/[^/]+\/impact(?:\.csv)?|specifications\/[^/]+\/impact|costing\/export\.csv)$/,
    "all_facilities",
  ],
  ["*", /^\/quality\/(recall-impact|recall-tests)(?:\/|$)/, "all_facilities"],
  ["GET", /^\/bi\/(snapshots|packs)\/[^/]+$/, "all_facilities"],
  // One rule per route, never a wildcard: a new facility route stays unclassified (and fails
  // `route-classification.test.ts`) until someone decides how it treats facility scope.
  // The register: each member sees the facilities in their scope, with their cap.
  ["GET", /^\/facilities$/, "scoped"],
  // The facility reports: one visible facility, or `all` of the visible ones together.
  ["GET", /^\/facilities\/[^/]+\/(stock|production)$/, "scoped"],
  // Reassigning a stock location or line moves its history to another facility: an admin action
  // that needs every facility (section 4, "Moving an anchor is an admin action").
  ["GET", /^\/facilities\/assignments$/, "all_facilities"],
  ["PUT", /^\/facilities\/assignments\/(stock|production)\/[^/]+$/, "all_facilities"],
  ["GET", /^\/facilities\/[^/]+$/, "scoped"],
  // Creating and changing facilities and the facility settings: admins only.
  ["POST", /^\/facilities$/, "unscoped"],
  ["PATCH", /^\/facilities\/settings$/, "unscoped"],
  ["PATCH", /^\/facilities\/[^/]+$/, "unscoped"],
  // Member facility access: admins only.
  ["GET", /^\/members\/facility-access$/, "unscoped"],
  ["GET", /^\/members\/[^/]+\/facility-access$/, "unscoped"],
  ["PUT", /^\/members\/[^/]+\/facility-access$/, "unscoped"],
];

export function facilityScopeOfRoute(method: string, subPath: string): RouteFacilityScope | undefined {
  const verb = method.toUpperCase();
  return FACILITY_ROUTE_RULES.find(([m, pattern]) => (m === "*" || m === verb) && pattern.test(subPath))?.[2];
}

/** Platform routes about facilities themselves, which need a classification whatever modules do. */
const PLATFORM_FACILITY_ROUTE = /^\/(facilities(\/|$)|members\/(facility-access|[^/]+\/facility-access)$)/;

/**
 * Of `routes` ("METHOD /v1/workspaces/:slug/…" keys), those that need a facility scope
 * classification and lack one: every route owned by a module in `scopedModules`, and the platform's
 * facility routes.
 */
export function unclassifiedFacilityRoutes(
  routes: readonly string[],
  scopedModules: ReadonlySet<string>,
  ownerOf: (subPath: string) => string | undefined,
): string[] {
  return routes.filter((key) => {
    const [method, path] = key.split(" ") as [string, string];
    const sub = /^\/v1\/workspaces\/[^/]+(\/.*)$/.exec(path)?.[1];
    if (!sub) return false;
    const owner = ownerOf(sub);
    const needs = PLATFORM_FACILITY_ROUTE.test(sub) || (owner !== undefined && scopedModules.has(owner));
    return needs && !facilityScopeOfRoute(method, sub);
  });
}
