import { z } from "zod";
import type { WorkspaceRole } from "./enums";
import { hasModuleLevel, moduleList, moduleOfEntity, type ModuleAccessLevel, type ModuleId } from "./modules";
import type { SyncEntityType } from "./sync";
import { effectiveTimeZone, timeZoneSchema } from "./time-zone";

/**
 * Facilities
 * ----------
 * A facility is one place a workspace operates: a factory, outlet, warehouse, kitchen or office.
 * Every workspace has at least one, and a primary one new records default to. Records that happen
 * in one place belong to a facility, and members can be limited to the facilities they work at.
 * See docs/plans/multi-site.md (the design) and docs/facilities.md.
 *
 * This file is what every client and the server share: the attributes and their schemas, a
 * member's facility scope (`resolveFacilityAccess`), the effective level for a record at a
 * facility, the facility's time zone, and each sync entity's scoping class.
 */

/** Used for icons and defaults only, never for access. */
export const facilityKinds = [
  "factory",
  "warehouse",
  "outlet",
  "store",
  "kitchen",
  "office",
  "other",
] as const;
export type FacilityKind = (typeof facilityKinds)[number];

/** An archived facility accepts no new records, keeps its history readable and leaves the switcher. */
export const facilityStatuses = ["active", "archived"] as const;
export type FacilityStatus = (typeof facilityStatuses)[number];

/**
 * The word the UI uses for a facility, chosen per workspace from a fixed list so it can be
 * translated and pluralised. Code and the API always say `facility`. Null means "Facility".
 */
export const facilityNouns = ["facility", "site", "outlet", "store", "branch", "kitchen", "factory"] as const;
export type FacilityNoun = (typeof facilityNouns)[number];
export const DEFAULT_FACILITY_NOUN: FacilityNoun = "facility";

/** `all`: every facility, including ones added later. `selected`: only those in `member_facility_access`. */
export const facilityScopes = ["all", "selected"] as const;
export type FacilityScope = (typeof facilityScopes)[number];

/** What a `selected` member may do at one facility: `full` keeps their module level, `read` caps it. */
export const facilityCaps = ["full", "read"] as const;
export type FacilityCap = (typeof facilityCaps)[number];

/** The most facilities one member grant or token allowlist may name. */
export const MAX_FACILITIES_PER_GRANT = 500;

const facilityCode = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .regex(/^[a-z0-9][a-z0-9-]*$/i, "Use letters, digits and hyphens")
  .toUpperCase();
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable();

/** Create a facility (`POST /facilities`). The code is unique per workspace and stored in uppercase. */
export const facilityCreateSchema = z.object({
  code: facilityCode,
  name: z.string().trim().min(1).max(120),
  kind: z.enum(facilityKinds).optional(),
  region: optionalText(80).optional(),
  address: optionalText(1_000).optional(),
  phone: optionalText(40).optional(),
  /** Null: the workspace's zone (and it follows the workspace's when that changes). */
  timeZone: timeZoneSchema.nullable().optional(),
});
export type FacilityCreateInput = z.infer<typeof facilityCreateSchema>;

/** Change a facility (`PATCH /facilities/:id`): any attribute, and `status` to archive or restore it. */
export const facilityUpdateSchema = facilityCreateSchema.partial().extend({
  status: z.enum(facilityStatuses).optional(),
});
export type FacilityUpdateInput = z.infer<typeof facilityUpdateSchema>;

/** The workspace's facility settings (`PATCH /facilities/settings`, admins). */
export const facilitySettingsUpdateSchema = z
  .object({
    primaryFacilityId: z.uuid().optional(),
    facilityNoun: z.enum(facilityNouns).nullable().optional(),
  })
  .refine((v) => v.primaryFacilityId !== undefined || v.facilityNoun !== undefined, {
    message: "Send primaryFacilityId or facilityNoun",
  });
export type FacilitySettingsUpdateInput = z.infer<typeof facilitySettingsUpdateSchema>;

/** One facility of a `selected` member, with its cap. */
export const facilityGrantSchema = z.object({
  facilityId: z.uuid(),
  cap: z.enum(facilityCaps).default("full"),
});
export type FacilityGrant = z.infer<typeof facilityGrantSchema>;

/**
 * An admin sets one member's facility scope (`PUT /members/:userId/facility-access`). With
 * `all` the list must be empty (it is the whole workspace). `defaultFacilityId` starts the
 * member's switcher; omitted keeps it, null clears it.
 */
export const memberFacilityAccessUpdateSchema = z
  .object({
    scope: z.enum(facilityScopes),
    facilities: z
      .array(facilityGrantSchema)
      .max(MAX_FACILITIES_PER_GRANT)
      .default([])
      .refine((list) => new Set(list.map((g) => g.facilityId)).size === list.length, {
        message: "Name each facility once",
      }),
    defaultFacilityId: z.uuid().nullable().optional(),
  })
  .refine((v) => v.scope === "selected" || v.facilities.length === 0, {
    message: "A member with every facility has no list",
    path: ["facilities"],
  });
export type MemberFacilityAccessUpdateInput = z.infer<typeof memberFacilityAccessUpdateSchema>;

/**
 * An API token's facility allowlist (`facilities` on `POST` and `PATCH /v1/me/api-tokens`). Null
 * or omitted: every facility its owner can see. A list can only take facilities away.
 */
export const apiTokenFacilitiesSchema = z
  .array(z.uuid())
  .max(MAX_FACILITIES_PER_GRANT)
  .transform((ids) => [...new Set(ids)])
  .nullable();

// ─── Access ────────────────────────────────────────────────────────────────────

/**
 * Which facilities a member (or a token acting for one) can see: `all`, or a set with a cap per
 * facility. Resolved once per request (`c.var.facilities` on the server).
 */
export type FacilityAccess =
  { all: true } | { all: false; ids: ReadonlySet<string>; caps: ReadonlyMap<string, FacilityCap> };

export const ALL_FACILITIES: FacilityAccess = Object.freeze({ all: true });

/**
 * A member's facility scope:
 *  1. owners and admins always see every facility, whatever is stored;
 *  2. `all` sees every facility, including new ones;
 *  3. `selected` sees only the facilities in `grants`, each with its cap;
 *  4. guests follow the same rules (new guests start `selected` with none, set at invitation);
 *  5. an API token's allowlist (`allow`) can only take facilities away, admins included: an
 *     all-facilities owner's token narrowed to A sees A with `full`.
 */
export function resolveFacilityAccess(input: {
  role: WorkspaceRole;
  scope: FacilityScope;
  grants: readonly { facilityId: string; cap: FacilityCap }[];
  /** An API token's facility allowlist; `null` or absent: no restriction. */
  allow?: readonly string[] | null | undefined;
}): FacilityAccess {
  const everything = input.role === "owner" || input.role === "admin" || input.scope === "all";
  if (everything && !input.allow) return ALL_FACILITIES;
  const caps = new Map<string, FacilityCap>();
  if (everything) {
    for (const id of input.allow!) caps.set(id, "full");
  } else {
    const allow = input.allow ? new Set(input.allow) : null;
    for (const grant of input.grants) {
      if (allow && !allow.has(grant.facilityId)) continue;
      // Two rows for one facility can't exist (unique index); keep the lower cap if they ever do.
      caps.set(grant.facilityId, caps.get(grant.facilityId) === "read" ? "read" : grant.cap);
    }
  }
  return { all: false, ids: new Set(caps.keys()), caps };
}

/** Whether a facility is visible. `null` (a group record or an unscoped one) is always visible. */
export const canSeeFacility = (access: FacilityAccess, facilityId: string | null | undefined) =>
  facilityId == null || access.all || access.ids.has(facilityId);

/** The cap at a facility: `full` for all-facilities access, `null` when it isn't visible. */
export function facilityCap(access: FacilityAccess, facilityId: string): FacilityCap | null {
  if (access.all) return "full";
  return access.caps.get(facilityId) ?? null;
}

/** The visible facilities out of a list (all of them for all-facilities access). */
export const visibleFacilityIds = (access: FacilityAccess, ids: readonly string[]) =>
  access.all ? [...ids] : ids.filter((id) => access.ids.has(id));

/**
 * The effective level for a record at `facilityId`: `min(module level, cap)`. A record at an
 * invisible facility is `none`. Group records (`null`) and records of Never entities follow the
 * module level alone. There are no per-facility module levels: the module level stays per workspace.
 */
export function effectiveFacilityLevel(
  moduleLevel: ModuleAccessLevel | undefined,
  access: FacilityAccess,
  facilityId: string | null | undefined,
): ModuleAccessLevel {
  const level = moduleLevel ?? "none";
  if (facilityId == null) return level;
  const cap = facilityCap(access, facilityId);
  if (cap === null) return "none";
  if (cap === "read" && hasModuleLevel(level, "write")) return "read";
  return level;
}

/**
 * A facility's time zone: its own, or the workspace's when it has none (or a stored value the
 * schema refuses). Business dates at a facility ("today" for its checks, its kitchen day, its rota)
 * use this; workspace-wide figures stay in the workspace's zone.
 */
export function facilityTimeZone(
  facility: { timeZone?: string | null } | null | undefined,
  workspaceTimeZone: string,
): string {
  const own = facility?.timeZone;
  if (own) {
    const { timeZone, invalid } = effectiveTimeZone(own);
    if (!invalid) return timeZone;
  }
  return effectiveTimeZone(workspaceTimeZone).timeZone;
}

// ─── Labels, references and the switcher ────────────────────────────────────────

const NOUN_FORMS: Record<FacilityNoun, readonly [string, string]> = {
  facility: ["Facility", "Facilities"],
  site: ["Site", "Sites"],
  outlet: ["Outlet", "Outlets"],
  store: ["Store", "Stores"],
  branch: ["Branch", "Branches"],
  kitchen: ["Kitchen", "Kitchens"],
  factory: ["Factory", "Factories"],
};

/** The workspace's word for a facility, as the UI shows it ("Outlet", "outlets"). Null is "Facility". */
export function facilityNounLabel(
  noun: FacilityNoun | null | undefined,
  options: { plural?: boolean; lower?: boolean } = {},
): string {
  const forms = NOUN_FORMS[noun && noun in NOUN_FORMS ? noun : DEFAULT_FACILITY_NOUN];
  const word = forms[options.plural ? 1 : 0];
  return options.lower ? word.toLowerCase() : word;
}

export const facilityKindLabels: Readonly<Record<FacilityKind, string>> = {
  factory: "Factory",
  warehouse: "Warehouse",
  outlet: "Outlet",
  store: "Store",
  kitchen: "Kitchen",
  office: "Office",
  other: "Other",
};

/**
 * A facility named by its id or its code (codes match whatever their case). Used for the `facility`
 * parameter of MCP tools and the `?facility=` query of list pages, against the caller's visible
 * facilities only, so an invisible facility reads exactly like an unknown one.
 */
export function findFacilityRef<T extends { id: string; code: string }>(
  ref: string,
  facilities: readonly T[],
): T | undefined {
  const wanted = ref.trim();
  if (!wanted) return undefined;
  const upper = wanted.toUpperCase();
  return facilities.find((f) => f.id === wanted) ?? facilities.find((f) => f.code.toUpperCase() === upper);
}

/**
 * The facility a new record defaults to when the caller names none (create forms, and the MCP
 * `facility` parameter convention): the member's default facility when it is visible and active,
 * else the only visible active facility, else `null`: ambiguous, so the caller has to choose.
 */
export function defaultFacility<T extends { id: string; status: FacilityStatus }>(
  visible: readonly T[],
  defaultFacilityId: string | null | undefined,
): T | null {
  const active = visible.filter((f) => f.status === "active");
  const preferred = defaultFacilityId ? active.find((f) => f.id === defaultFacilityId) : undefined;
  if (preferred) return preferred;
  return active.length === 1 ? active[0]! : null;
}

/**
 * The facility access a client can work out from its snapshot: `all`, or the visible facilities
 * with the caller's cap at each (the bootstrap's `facilities`). The server stays the authority.
 */
export function facilityAccessFromSnapshot(
  all: boolean,
  visible: readonly { id: string; cap: FacilityCap }[],
): FacilityAccess {
  if (all) return ALL_FACILITIES;
  const caps = new Map(visible.map((f) => [f.id, f.cap] as const));
  return { all: false, ids: new Set(caps.keys()), caps };
}

/**
 * The facility switcher's selection (docs/plans/multi-site.md, section 6): every visible facility
 * (`all`), or some of them by id. It is a filter over the member's scoped snapshot, never a server
 * parameter: the server has already left out what the member can't see.
 */
export type FacilitySelection = "all" | readonly string[];

/**
 * Whether a record at `facilityId` passes the switcher. Group records and unscoped ones (null)
 * always do. A scoped record (`required`, `optional`, `derived`) at a facility the viewer can't see
 * never does, whatever the selection: the snapshot should not hold one, and if it ever does the
 * UI still doesn't show it. A `label` only filters, and one naming a facility the viewer can't see
 * reads as unlabelled (always listed), because a label never restricts access and the switcher
 * mustn't hint that the facility exists (the server sends such a label as null anyway).
 */
export function matchesFacilitySelection(
  facilityId: string | null | undefined,
  selection: FacilitySelection,
  access: FacilityAccess,
  kind: "scoped" | "label" = "scoped",
): boolean {
  if (facilityId == null) return true;
  if (!canSeeFacility(access, facilityId)) return kind === "label";
  return selection === "all" || selection.includes(facilityId);
}

/** The rows that pass the switcher (`matchesFacilitySelection`), in their order. */
export function filterByFacilitySelection<T>(
  rows: readonly T[],
  facilityOf: (row: T) => string | null | undefined,
  selection: FacilitySelection,
  access: FacilityAccess,
  kind: "scoped" | "label" = "scoped",
): T[] {
  return rows.filter((row) => matchesFacilitySelection(facilityOf(row), selection, access, kind));
}

/**
 * A selection kept to the facilities the switcher offers (visible and active): ids that are no
 * longer offered are dropped, and a selection left empty, or naming every offered facility, is "all".
 */
export function normalizeFacilitySelection(
  selection: FacilitySelection | null | undefined,
  offered: readonly { id: string }[],
): FacilitySelection {
  if (!selection || selection === "all") return "all";
  const known = new Set(offered.map((f) => f.id));
  const kept = [...new Set(selection)].filter((id) => known.has(id));
  if (kept.length === 0 || kept.length === known.size) return "all";
  return kept;
}

/**
 * `?facility=` on list pages: one or several codes (or ids), comma-separated. Returns null when the
 * parameter is absent or names nothing the viewer is offered, so the stored selection applies.
 */
export function parseFacilityParam(
  param: string | null | undefined,
  offered: readonly { id: string; code: string }[],
): FacilitySelection | null {
  if (!param) return null;
  if (param.trim().toLowerCase() === "all") return "all";
  const ids = param
    .split(",")
    .map((ref) => findFacilityRef(ref, offered)?.id)
    .filter((id): id is string => !!id);
  return ids.length ? normalizeFacilitySelection(ids, offered) : null;
}

/** The `?facility=` value for a selection: codes, comma-separated, in the offered order; "all" is `all`. */
export function formatFacilityParam(
  selection: FacilitySelection,
  offered: readonly { id: string; code: string }[],
): string {
  if (selection === "all") return "all";
  return offered
    .filter((f) => selection.includes(f.id))
    .map((f) => f.code)
    .join(",");
}

// ─── Scoping classes ───────────────────────────────────────────────────────────

/**
 * How one entity relates to facilities (docs/plans/multi-site.md, section 4):
 *  - `required`: it happens at one facility (`facility_id not null`);
 *  - `optional`: one facility or the whole group (`facility_id null` means group);
 *  - `derived:<anchor>`: it belongs to a scoped parent entity and takes its facility;
 *  - `never`: shared master data or collaboration content, never filtered by facility;
 *  - `label`: a facility shown for filtering and reporting that never restricts access.
 */
export type FacilityScopeClass = "required" | "optional" | "never" | "label" | `derived:${SyncEntityType}`;

/** Every class but `derived`. */
export const facilityScopeClasses = ["required", "optional", "never", "label", "derived"] as const;

/**
 * Platform entities that carry a facility. A facility change is stamped with the facility itself,
 * so a member who can't see a facility never receives it through `/sync`; so is a `facility_scope`
 * change about one; an attachment change carries the facility of the record the file hangs on, if any.
 */
export const platformFacilityScope: Readonly<Partial<Record<SyncEntityType, FacilityScopeClass>>> = {
  facility: "required",
  // A change in scope goes to the viewers of the facility it is about: an archived or restored
  // facility is stamped with that facility; an anchor moved from F to G records one change stamped
  // F and one stamped G (null for a group-level side, which every viewer sees), so both sides
  // re-bootstrap and members who see neither never learn of it.
  facility_scope: "optional",
  // A file follows the record it hangs on: stamped with that record's facility when it has one.
  attachment: "optional",
  // A team's facility is a label: it filters the team list and never restricts who sees the team
  // or its tasks (docs/plans/multi-site.md, section 12, question 3), so team changes carry no stamp.
  team: "label",
};

/**
 * The class of a sync entity. A module that declares `facilityScope` classifies every one of its
 * entities there; a module that doesn't (it hasn't adopted facilities yet) is `never` throughout,
 * and so is every platform entity not in `platformFacilityScope`.
 */
export function facilityScopeOf(entity: SyncEntityType): FacilityScopeClass {
  const owner = moduleOfEntity(entity);
  if (!owner) return platformFacilityScope[entity] ?? "never";
  return moduleFacilityScope(owner)[entity] ?? "never";
}

const moduleScopes = new Map(moduleList.map((m) => [m.id, m.facilityScope ?? {}]));

/** A module's declared classes (empty when it hasn't adopted facility scope). */
export const moduleFacilityScope = (
  id: ModuleId,
): Readonly<Partial<Record<SyncEntityType, FacilityScopeClass>>> => moduleScopes.get(id) ?? {};

/** Whether the class restricts who sees a record (`required`, `optional` or `derived`). */
export const isScopedClass = (cls: FacilityScopeClass) =>
  cls === "required" || cls === "optional" || cls.startsWith("derived:");

/** The anchor entity of a `derived:<anchor>` class, or null. */
export const derivedAnchor = (cls: FacilityScopeClass): SyncEntityType | null =>
  cls.startsWith("derived:") ? (cls.slice("derived:".length) as SyncEntityType) : null;

/**
 * The class at the root of a `derived` chain: follows each `derived:<anchor>` to its anchor's class
 * until it reaches one that isn't derived. A chain that loops (a broken manifest, which
 * `facilityScopeManifestProblems` reports) resolves to `required`, so the stamp check fails loudly
 * rather than letting an unstamped change through.
 */
export function rootFacilityScopeClass(
  cls: FacilityScopeClass,
  classOf: (entity: SyncEntityType) => FacilityScopeClass = facilityScopeOf,
): Exclude<FacilityScopeClass, `derived:${string}`> {
  const seen = new Set<SyncEntityType>();
  let current = cls;
  for (let anchor = derivedAnchor(current); anchor; anchor = derivedAnchor(current)) {
    if (seen.has(anchor)) return "required";
    seen.add(anchor);
    current = classOf(anchor);
  }
  return current as Exclude<FacilityScopeClass, `derived:${string}`>;
}

/**
 * Entities whose sync changes must carry a facility: `required`, and `derived` whose anchor chain
 * ends at a `required` class. A chain ending at an `optional` anchor may be unstamped: a group-level
 * anchor (null facility) is visible to everyone, and so are the changes that hang on it.
 */
export const mustStampFacility = (
  cls: FacilityScopeClass,
  classOf: (entity: SyncEntityType) => FacilityScopeClass = facilityScopeOf,
) => rootFacilityScopeClass(cls, classOf) === "required";

/**
 * Entities whose sync changes must never carry one: `never`, and `label`, which never restricts
 * access (a stamp would hide the change from members who can't see that facility). `optional` may.
 */
export const mustNotStampFacility = (cls: FacilityScopeClass) => cls === "never" || cls === "label";

/** Every module entity declared as scoped (`required`, `optional`, `derived`), by module. */
export function facilityScopedEntities(): {
  module: ModuleId;
  entity: SyncEntityType;
  cls: FacilityScopeClass;
}[] {
  return moduleList.flatMap((m) =>
    Object.entries(m.facilityScope ?? {})
      .filter(([, cls]) => isScopedClass(cls))
      .map(([entity, cls]) => ({ module: m.id, entity: entity as SyncEntityType, cls })),
  );
}

/**
 * Checks a stamp against an entity's class: `required` (and `derived` from a required root) need
 * one, `never` and `label` must have none. Returns the problem in words, or null. `recordChanges`
 * throws with it outside production. `classOf` is for tests.
 */
export function facilityStampProblem(
  entity: SyncEntityType,
  facilityId: string | null | undefined,
  classOf: (entity: SyncEntityType) => FacilityScopeClass = facilityScopeOf,
) {
  const cls = classOf(entity);
  if (mustStampFacility(cls, classOf) && !facilityId)
    return `${entity} is ${cls} for facility scope, so its sync change needs a facilityId`;
  if (mustNotStampFacility(cls) && facilityId)
    return `${entity} is ${cls} for facility scope, so its sync change must not carry a facilityId`;
  return null;
}

/**
 * What's wrong with modules' `facilityScope` declarations, in words (empty when nothing is):
 * a module that declares it must classify every entity it owns and nothing else, and a derived
 * entity's anchor must itself be scoped (`required`, `optional` or derived). `modules.test.ts`
 * runs it over the manifest.
 */
export function facilityScopeManifestProblems(
  definitions: readonly {
    id: string;
    syncEntities: readonly SyncEntityType[];
    facilityScope?: ModuleFacilityScope;
  }[],
): string[] {
  const problems: string[] = [];
  const classOf = new Map<string, FacilityScopeClass>();
  for (const m of definitions) {
    for (const [entity, cls] of Object.entries(m.facilityScope ?? {})) classOf.set(entity, cls!);
  }
  for (const [entity, cls] of Object.entries(platformFacilityScope)) classOf.set(entity, cls!);
  for (const m of definitions) {
    if (!m.facilityScope) continue;
    const declared = Object.keys(m.facilityScope);
    for (const entity of m.syncEntities) {
      if (!declared.includes(entity)) problems.push(`${m.id}: ${entity} has no facility scope class`);
    }
    for (const entity of declared) {
      if (!m.syncEntities.includes(entity as SyncEntityType))
        problems.push(`${m.id}: classifies ${entity}, which it doesn't own`);
      const cls = m.facilityScope[entity as SyncEntityType]!;
      const anchor = derivedAnchor(cls);
      if (
        cls.startsWith("derived:") &&
        (!anchor || !classOf.has(anchor) || !isScopedClass(classOf.get(anchor)!))
      )
        problems.push(`${m.id}: ${entity} derives its facility from ${anchor}, which isn't scoped`);
      if (anchor === entity) problems.push(`${m.id}: ${entity} derives its facility from itself`);
      if (!cls.startsWith("derived:") && !(facilityScopeClasses as readonly string[]).includes(cls))
        problems.push(`${m.id}: ${entity} has an unknown class ${cls}`);
    }
  }
  return problems;
}

type ModuleFacilityScope = Readonly<Partial<Record<SyncEntityType, FacilityScopeClass>>>;
