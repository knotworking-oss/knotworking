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
  ["*", /^\/sops\/[^/]+\/targets$/, "scoped"],
  ["DELETE", /^\/sops\/[^/]+$/, "scoped"],
  ["*", /^\/sops(?:\/.*)?$/, "unscoped"],
  ["*", /^\/people\/(staff-number|staff(?:\/[^/]+(?:\/(pin|unlock))?)?|job-roles(?:\/[^/]+)?)$/, "scoped"],
  [
    "*",
    /^\/training\/(matrix|due|staff\/[^/]+|records(?:\/sign-off|\/[^/]+\/void)?|courses(?:\/[^/]+(?:\/(requirements|backfill))?)?)$/,
    "scoped",
  ],
  ["*", /^\/attendance\/badges(?:\/[^/]+)?$/, "scoped"],
  [
    "*",
    /^\/attendance\/(me|on-site|shifts|events(?:\/[^/]+\/void)?|roll-calls(?:\/[^/]+(?:\/end|\/entries\/[^/]+)?)?)$/,
    "scoped",
  ],
  [
    "*",
    /^\/attendance\/(visits(?:\/[^/]+(?:\/sign-out)?)?|devices(?:\/[^/]+(?:\/pairing-code)?)?|kiosk-rejections(?:\/[^/]+\/dismiss)?)$/,
    "scoped",
  ],
  // Payroll combines hours and absences across the whole employer.
  ["*", /^\/attendance\/payroll(?:\.csv)?$/, "all_facilities"],
  [
    "*",
    /^\/workforce\/hr\/payroll-runs(?:\/[^/]+(?:\/(approve|correct|export|withdraw))?)?$/,
    "all_facilities",
  ],
  // Food safety and site operations. Keep legacy maintenance paths under the same rules.
  ["*", /^\/assets(?:\/[^/]+(?:\/(archive|restore))?)?$/, "scoped"],
  ["*", /^\/(?:site\/)?maintenance\/(areas|calibration-instruments|(?:assets|tasks)(?:\/[^/]+)?)$/, "scoped"],
  [
    "*",
    /^\/(?:site\/)?maintenance\/(records|work-orders)(?:\/[^/]+(?:\/(clearance|correct|cancel|complete))?)?$/,
    "scoped",
  ],
  ["*", /^\/(?:site\/)?checklists\/(templates|checks)(?:\/[^/]+(?:\/(correct|sign-off))?)?$/, "scoped"],
  ["*", /^\/checklists\/(due|actions(?:\/[^/]+\/resolve)?)$/, "scoped"],
  [
    "*",
    /^\/site\/(areas|calibration-instruments|checklists\/allergen-risk|due|actions(?:\/[^/]+(?:\/close)?)?)$/,
    "scoped",
  ],
  ["*", /^\/site\/pest\/(trends|devices(?:\/[^/]+)?|visits(?:\/[^/]+(?:\/correct)?)?)$/, "scoped"],
  ["*", /^\/site\/glass\/(items|checks|breakages)(?:\/[^/]+(?:\/(release|correct))?)?$/, "scoped"],
  ["*", /^\/site\/storage\/(units|readings)(?:\/[^/]+(?:\/(review|correct))?)?$/, "scoped"],
  ["*", /^\/food-diary(?:\/[^/]+\/(checks|probes|reviews(?:\/[^/]+)?))?$/, "scoped"],
  ["*", /^\/menus(?:\/[^/]+)?$/, "scoped"],
  ["*", /^\/haccp\/(library|templates)(?:\/[^/]+)?$/, "unscoped"],
  ["*", /^\/haccp\/(due|deviations|batches\/[^/]+|signoffs(?:\/bulk)?|assets(?:\/[^/]+)?)$/, "scoped"],
  [
    "*",
    /^\/haccp\/plans(?:\/[^/]+(?:\/(draft(?:\/approve)?|hazard-review|facility-signoffs|status|versions\/[^/]+))?)?$/,
    "scoped",
  ],
  [
    "*",
    /^\/haccp\/(calibration|cleaning|corrective-actions|logs)(?:\/[^/]+(?:\/(close|correct|review|verify))?)?$/,
    "scoped",
  ],
  [
    "*",
    /^\/hse\/(reports|registers(?:\/[^/]+(?:\/(approve|archive|draft|entries(?:\/[^/]+\/void)?|history|review))?)?)$/,
    "scoped",
  ],
  ["*", /^\/hse\/permits(?:\/[^/]+(?:\/(cancel|close|history|issue|resume|suspend))?)?$/, "scoped"],
  [
    "*",
    /^\/hse\/incidents(?:\/[^/]+(?:\/(actions(?:\/[^/]+\/complete)?|close|history|injuries))?)?$/,
    "scoped",
  ],
  ["*", /^\/testing\/laboratories(?:\/[^/]+)?$/, "unscoped"],
  ["*", /^\/testing\/(analytes|trends|(?:plans|points)(?:\/[^/]+)?)$/, "scoped"],
  ["*", /^\/testing\/samples(?:\/[^/]+(?:\/(cancel|results|investigation\/close))?)?$/, "scoped"],
  [
    "*",
    /^\/defence\/(overview|exercises|checks(?:\/[^/]+\/resolve)?|controls(?:\/[^/]+(?:\/checks)?)?)$/,
    "scoped",
  ],
  ["*", /^\/defence\/assessments(?:\/[^/]+(?:\/(draft(?:\/approve)?|review))?)?$/, "scoped"],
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
    /^\/(production\/lots\/[^/]+\/trace|despatch\/lots\/[^/]+\/(?:impact(?:\.csv)?|recipients)|specifications\/[^/]+\/impact)$/,
    "all_facilities",
  ],
  // The costing CSVs: valuation, adjustments and batches filter to the visible facilities like
  // their JSON reports; the journal (the default kind) refuses a restricted caller in the handler.
  ["GET", /^\/costing\/export\.csv$/, "scoped"],
  // Costing period closes are workspace-wide accounting sign-offs and frozen snapshots.
  ["*", /^\/costing\/closes(?:\/[^/]+(?:\/reopen)?)?$/, "all_facilities"],
  // Production: lines and batches carry a facility; their records follow them. Lists and reports
  // filter to the visible facilities, a record at another facility is 404, and writes check every
  // facility they touch (the batch's, and the location of stock consumed or produced).
  [
    "GET",
    /^\/production\/(batches|lines|schedule|schedule\/day|daily-demand|performance|downtime|devices|calendar|reservations|availability|requirements|plan-from-demand)$/,
    "scoped",
  ],
  [
    "GET",
    /^\/production\/(batches\/[^/]+(?:\/(?:readiness|pick|packing|performance|scan))?|devices\/[^/]+\/readings|lots\/[^/]+\/packing)$/,
    "scoped",
  ],
  ["POST", /^\/production\/(batches|plan-from-demand|calendar|downtime|devices|lines)$/, "scoped"],
  [
    "POST",
    /^\/production\/batches\/[^/]+\/(reservations|rejects|labour|packing|start|consumption|output|cancel|complete|records\/[^/]+\/reverse)$/,
    "scoped",
  ],
  [
    "POST",
    /^\/production\/(reservations\/[^/]+\/release|packing\/[^/]+\/(?:checks|checks\/weight-from-device|close)|packing\/checks\/[^/]+\/void|(?:downtime|rejects|labour)\/[^/]+\/void|devices\/[^/]+\/readings)$/,
    "scoped",
  ],
  ["PATCH", /^\/production\/(batches|reservations|devices|lines)\/[^/]+$/, "scoped"],
  [
    "PUT",
    /^\/production\/(schedule\/sequence|lines\/[^/]+\/(?:shifts|changeovers|recipes\/[^/]+))$/,
    "scoped",
  ],
  ["DELETE", /^\/production\/(calendar\/[^/]+|lines\/[^/]+\/recipes\/[^/]+)$/, "scoped"],
  // Purchasing: orders and supplier invoices carry a facility; lines, receipts, emails and credit
  // notes follow them. Settings affect the whole workspace (all_facilities to write); supplier
  // price lists are shared master data (unscoped).
  ["GET", /^\/purchasing\/(orders|orders\/[^/]+|suggestions|supplier-performance)$/, "scoped"],
  ["POST", /^\/purchasing\/(orders|suggestions)$/, "scoped"],
  [
    "POST",
    /^\/purchasing\/orders\/[^/]+\/(receipts|approve|send|email|close|cancel|receipts\/[^/]+\/void)$/,
    "scoped",
  ],
  ["PATCH", /^\/purchasing\/orders\/[^/]+$/, "scoped"],
  ["DELETE", /^\/purchasing\/orders\/[^/]+$/, "scoped"],
  ["GET", /^\/purchasing\/(settings|invoice-settings|prices)$/, "unscoped"],
  ["PUT", /^\/purchasing\/(settings|invoice-settings)$/, "all_facilities"],
  ["POST", /^\/purchasing\/prices$/, "unscoped"],
  ["PATCH", /^\/purchasing\/prices\/[^/]+$/, "unscoped"],
  ["DELETE", /^\/purchasing\/prices\/[^/]+$/, "unscoped"],
  ["GET", /^\/purchasing\/(invoices|invoices\/[^/]+|credit-notes|credit-notes\/[^/]+)$/, "scoped"],
  ["POST", /^\/purchasing\/(invoices|credit-notes)$/, "scoped"],
  [
    "POST",
    /^\/purchasing\/(invoices\/[^/]+\/(?:revise|approve)|credit-notes\/[^/]+\/(?:approve|void))$/,
    "scoped",
  ],
  ["PATCH", /^\/purchasing\/(invoices|credit-notes)\/[^/]+$/, "scoped"],
  ["DELETE", /^\/purchasing\/(invoices|credit-notes)\/[^/]+$/, "scoped"],
  // Routings are shared recipes for the work. Work centres and job cards are site records.
  [
    "GET",
    /^\/routings\/(?:schedule(?:\/plan)?|work-centres(?:\/[^/]+)?|job-cards(?:\/[^/]+)?|batches\/[^/]+\/job-cards)$/,
    "scoped",
  ],
  ["POST", /^\/routings\/(?:work-centres|schedule\/plan|batches\/[^/]+\/job-cards)$/, "scoped"],
  ["PATCH", /^\/routings\/work-centres\/[^/]+$/, "scoped"],
  ["DELETE", /^\/routings\/batches\/[^/]+\/job-cards$/, "scoped"],
  ["PUT", /^\/routings\/job-cards\/[^/]+\/schedule$/, "scoped"],
  [
    "POST",
    /^\/routings\/job-cards\/[^/]+\/(?:timer\/(?:start|stop)|time(?:\/[^/]+\/void)?|quantities(?:\/[^/]+\/void)?|exceptions(?:\/[^/]+\/resolve)?|complete|consumption|output)$/,
    "scoped",
  ],
  ["GET", /^\/routings(?:\/[^/]+)?$/, "unscoped"],
  ["POST", /^\/routings$/, "all_facilities"],
  ["PATCH", /^\/routings\/[^/]+$/, "all_facilities"],
  ["DELETE", /^\/routings\/[^/]+(?:\/draft)?$/, "all_facilities"],
  ["PUT", /^\/routings\/[^/]+\/draft$/, "all_facilities"],
  ["POST", /^\/routings\/[^/]+\/draft\/approve$/, "all_facilities"],
  // Despatch: every despatch belongs to its ship-from facility and its lines' locations must match.
  // Forward impact and recipient reports remain all_facilities above.
  ["GET", /^\/despatch(?:\/[^/]+(?:\/operations)?)?$/, "scoped"],
  ["POST", /^\/despatch$/, "scoped"],
  ["PUT", /^\/despatch\/[^/]+$/, "scoped"],
  [
    "POST",
    /^\/despatch\/[^/]+\/(?:confirm|void|allocate|unallocate|pack|load-check|proof|returns|returns\/[^/]+\/void)$/,
    "scoped",
  ],
  // Demand lines carry an optional facility label (never restricting row visibility); material
  // planning, conversions, coverage and capacity apply facility scope to stock, batches and POs.
  ["GET", /^\/demand\/(material-plan|material-conversions|coverage|capacity)$/, "scoped"],
  ["POST", /^\/demand\/material-conversions$/, "scoped"],
  ["GET", /^\/demand\/(summary|forecast|pack-units|lines|lines\/[^/]+\/history|imports)$/, "unscoped"],
  ["POST", /^\/demand\/(forecast\/apply|imports)$/, "unscoped"],
  ["PUT", /^\/demand\/(pack-units|lines)$/, "unscoped"],
  ["DELETE", /^\/demand\/(pack-units|lines)\/[^/]+$/, "unscoped"],
  ["*", /^\/quality\/(recall-impact|recall-tests|incidents)(?:\/|$)/, "all_facilities"],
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
