import { defaultFacility, facilityNounLabel, findFacilityRef } from "@knotworking/core";
import { z } from "zod";
import { ToolError, type Api } from "../api";
import { READ, type ToolContext } from "./shared";

/** `GET /facilities`: the facilities the caller can see, their default, and the workspace's noun. */
export function fetchFacilities(api: Api, slug: string) {
  return api.memo(`facilities:${slug}`, () =>
    api.call(api.client.v1.workspaces[":slug"].facilities.$get({ param: { slug } })),
  );
}
export type FacilitiesResponse = Awaited<ReturnType<typeof fetchFacilities>>;
type VisibleFacility = FacilitiesResponse["facilities"][number];

/**
 * The `facility` parameter convention (docs/mcp.md): every tool that lists or writes facility-scoped
 * records takes `facility`, a code (e.g. "LEEDS") or id from list_facilities. On a list, leaving it
 * out means every facility the caller can see. On a write, leaving it out means the caller's default
 * facility, or the only one they can see; when that is ambiguous the tool refuses and names the
 * choices rather than guessing (resolveFacility).
 */
export const facilityParam = z
  .string()
  .min(1)
  .optional()
  .describe(
    "A facility code (e.g. LEEDS) or id from list_facilities. On a list, omit it for every facility you can see; on a write, omit it for your default facility.",
  );

/** A facility as the tools show it: what an agent needs to name it and know what it can do there. */
export function facilityView(f: VisibleFacility) {
  return {
    id: f.id,
    code: f.code,
    name: f.name,
    kind: f.kind,
    status: f.status,
    region: f.region ?? null,
    address: f.address ?? null,
    phone: f.phone ?? null,
    // Null: the workspace's time zone applies.
    timeZone: f.timeZone ?? null,
    // The most the caller can do there (each module's own level still applies).
    cap: f.cap,
  };
}

const choices = (facilities: readonly VisibleFacility[]) =>
  facilities
    .filter((f) => f.status === "active")
    .map((f) => `${f.code} (${f.name})`)
    .join(", ");

/**
 * Resolves a tool's `facility` argument to one facility the caller can see. A named facility must be
 * visible (an invisible one is "not found", exactly as the API answers). `mode: "write"` falls back to
 * the caller's default (or only) active facility and refuses an archived one; `mode: "filter"`
 * returns `null` for "every facility" when nothing is named.
 */
export async function resolveFacility(
  api: Api,
  slug: string,
  ref: string | undefined,
  mode: "write" | "filter",
): Promise<VisibleFacility | null> {
  const data = await fetchFacilities(api, slug);
  const noun = facilityNounLabel(data.facilityNoun, { lower: true });
  if (ref) {
    const found = findFacilityRef(ref, data.facilities);
    if (!found)
      throw new ToolError(
        "not_found",
        `No ${noun} "${ref}" that you can see. Use a code from list_facilities: ${choices(data.facilities) || "none"}.`,
      );
    if (mode === "write" && found.status !== "active")
      throw new ToolError(
        "facility_archived",
        `${found.code} is archived; new records can't be added there.`,
      );
    return found;
  }
  if (mode === "filter") return null;
  const fallback = defaultFacility(data.facilities, data.defaultFacilityId);
  if (!fallback)
    throw new ToolError(
      "invalid_input",
      data.facilities.some((f) => f.status === "active")
        ? `Say which ${noun}: pass facility as one of ${choices(data.facilities)}.`
        : `You can't see any active ${facilityNounLabel(data.facilityNoun, { plural: true, lower: true })}, so there is nowhere to add this.`,
    );
  return fallback;
}

/**
 * Facilities: the sites, warehouses, offices and other places a workspace works from
 * (docs/facilities.md). Every member reads the ones they can see; editing them is an admin task in
 * the app, so there are no write tools.
 */
export function registerFacilityTools({ define, slugOf, workspaceParam }: ToolContext) {
  define(
    "list_facilities",
    {
      module: "platform",
      resource: { name: "facilities", op: "list" },
      title: "List facilities",
      description:
        "The facilities (sites, warehouses, offices…) you can see, by code: kind, status (active or archived), region, address, phone, time zone (null: the workspace's) and cap, the most you can do there. Also defaultFacility, the code tools use when you pass no facility on a write, and noun, what this workspace calls a facility. Pass status to include archived ones. The facility parameter on other tools takes these codes.",
      annotations: READ,
      input: {
        workspace: workspaceParam,
        status: z
          .enum(["active", "archived", "all"])
          .optional()
          .describe("active (default), archived or all."),
      },
    },
    async ({ workspace, status = "active" }, api) => {
      const slug = await slugOf(api, workspace);
      const data = await fetchFacilities(api, slug);
      const fallback = defaultFacility(data.facilities, data.defaultFacilityId);
      return {
        facilities: data.facilities.filter((f) => status === "all" || f.status === status).map(facilityView),
        defaultFacility: fallback?.code ?? null,
        noun: data.facilityNoun,
        // True: you see every facility, including ones added later.
        allFacilities: data.allFacilities,
      };
    },
  );

  define(
    "get_facility",
    {
      module: "platform",
      resource: { name: "facilities", op: "get" },
      title: "Read a facility",
      description:
        "One facility you can see, by code (e.g. LEEDS) or id: kind, status, region, address, phone, time zone and your cap there. A facility you can't see is reported as not found.",
      annotations: READ,
      input: {
        workspace: workspaceParam,
        facility: z.string().min(1).describe("The facility's code (e.g. LEEDS) or id, from list_facilities."),
      },
    },
    async ({ workspace, facility }, api) => {
      const slug = await slugOf(api, workspace);
      return facilityView((await resolveFacility(api, slug, facility, "filter"))!);
    },
  );
}
