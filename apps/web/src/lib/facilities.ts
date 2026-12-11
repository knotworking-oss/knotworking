"use client";

import {
  defaultFacility,
  filterByFacilitySelection,
  formatFacilityParam,
  normalizeFacilitySelection,
  parseFacilityParam,
  tagColors,
  type FacilitySelection,
  type ModuleAccessLevel,
  type ModuleId,
  type TagColorName,
} from "@knotworking/core";
import { useSearchParams } from "next/navigation";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { Bootstrap } from "./api";
import { useWorkspace } from "./workspace-store";

/**
 * Facilities in the browser (docs/facilities.md, "Facilities in the app").
 *
 * The **switcher** is a filter over the member's snapshot, never a server parameter: the bootstrap
 * already holds only the facilities (and, as modules adopt scope, the records) the member may see.
 * Its selection is remembered per member and device (localStorage), starts from the member's
 * default facility, and a page's `?facility=` (codes) overrides it, so links can be shared.
 * It is hidden while the member is offered one active facility or fewer.
 */

export type FacilityRow = Bootstrap["facilities"][number];

/** A facility chip's colour: stable per facility, from the label palette. */
export function facilityColor(id: string): TagColorName {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return tagColors[hash % tagColors.length]!;
}

/** The facilities the switcher and pickers offer: visible and active, in code order. */
export const offeredFacilities = (facilities: readonly FacilityRow[]) =>
  facilities.filter((f) => f.status === "active");

/** The switcher shows only when there is a choice to make. */
export const showsFacilitySwitcher = (facilities: readonly FacilityRow[]) =>
  offeredFacilities(facilities).length > 1;

/** Facilities grouped by region (no region last), for the switcher and the access editor. */
export function groupByRegion<T extends { region?: string | null }>(facilities: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const f of facilities) {
    const key = f.region?.trim() ?? "";
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)))
    .map(([region, items]) => ({ region: region || null, facilities: items }));
}

// ── the remembered selection ──

const storageKey = (userId: string, slug: string) => `knw:facility-selection:${userId}:${slug}`;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
};

function readRaw(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** What is stored: "all", or a list of facility ids. Anything else reads as nothing stored. */
export function parseStoredSelection(raw: string | null): FacilitySelection | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value === "all") return "all";
    if (Array.isArray(value)) return value.filter((x): x is string => typeof x === "string");
  } catch {
    // fall through
  }
  return null;
}

export function writeStoredSelection(userId: string, slug: string, selection: FacilitySelection) {
  try {
    window.localStorage.setItem(storageKey(userId, slug), JSON.stringify(selection));
  } catch {
    return; // storage blocked: the selection lasts until the page reloads
  }
  notify();
}

/**
 * The switcher's selection for this member on this device: what they chose, else their default
 * facility (when it is offered), else every facility. Always kept to the offered facilities, and
 * "all" whenever the switcher is hidden. `param` is a list page's `?facility=`, which wins.
 */
export function resolveFacilitySelection(options: {
  stored: FacilitySelection | null;
  param?: string | null;
  facilities: readonly FacilityRow[];
  defaultFacilityId: string | null;
}): FacilitySelection {
  const offered = offeredFacilities(options.facilities);
  if (offered.length <= 1) return "all";
  const fromUrl = parseFacilityParam(options.param, offered);
  if (fromUrl) return fromUrl;
  if (options.stored) return normalizeFacilitySelection(options.stored, offered);
  const start = defaultFacility(offered, options.defaultFacilityId);
  return start && options.defaultFacilityId === start.id ? [start.id] : "all";
}

/** The page's `?facility=`, or null. */
export function useFacilityParam() {
  return useSearchParams()?.get("facility") ?? null;
}

/**
 * The switcher's selection and a setter. The page's `?facility=` wins over what is stored, so a
 * shared link shows what its sender saw, and the switcher, the sidebar and list pages all follow
 * it; a value naming nothing the member is offered (an unknown or invisible facility) is ignored.
 * `param` overrides the URL (tests, and pages that hold the value elsewhere).
 */
export function useFacilitySelection(param?: string | null) {
  const urlParam = useFacilityParam();
  const link = param === undefined ? urlParam : param;
  const { slug, viewer, facilities, defaultFacilityId } = useWorkspace();
  const key = storageKey(viewer.id, slug);
  const raw = useSyncExternalStore(
    subscribe,
    () => readRaw(key),
    () => null,
  );
  const selection = useMemo(
    () =>
      resolveFacilitySelection({
        stored: parseStoredSelection(raw),
        param: link,
        facilities,
        defaultFacilityId,
      }),
    [raw, link, facilities, defaultFacilityId],
  );
  const offered = useMemo(() => offeredFacilities(facilities), [facilities]);
  const setSelection = useCallback(
    (next: FacilitySelection) =>
      writeStoredSelection(viewer.id, slug, normalizeFacilitySelection(next, offered)),
    [viewer.id, slug, offered],
  );
  return { selection, setSelection, offered, visible: offered.length > 1 };
}

/** `search` with `?facility=` set to the selection (codes), for the switcher on list pages. */
export function withFacilityParam(
  search: string,
  selection: FacilitySelection,
  offered: readonly { id: string; code: string }[],
) {
  const params = new URLSearchParams(search);
  params.set("facility", formatFacilityParam(selection, offered));
  return params.toString();
}

/**
 * The switcher as a filter for a list: `filter(rows, facilityOf, kind)` keeps what the selection
 * shows. A `scoped` row (Required, Optional, Derived) at a facility the member can't see is never
 * kept, whatever the selection; a `label` row (a team's facility) only follows the selection. Every
 * list of scoped records in the app goes through this, so the snapshot can't show another site's.
 */
export function useFacilityFilter(param?: string | null) {
  const { facilityAccess } = useWorkspace();
  const { selection } = useFacilitySelection(param);
  const filter = useCallback(
    <T>(
      rows: readonly T[],
      facilityOf: (row: T) => string | null | undefined,
      kind: "scoped" | "label" = "scoped",
    ) => filterByFacilitySelection(rows, facilityOf, selection, facilityAccess, kind),
    [selection, facilityAccess],
  );
  return { filter, selection };
}

/**
 * `canInFacility` limited to active facilities: whether the member can act on a record there, or
 * create one there. Pickers offer only lines and locations this allows (an archived facility takes
 * no new records, and the API refuses writes where the member's cap is read-only or none).
 */
export function useCanActAt() {
  const { canInFacility, facilities } = useWorkspace();
  const active = useMemo(
    () => new Set(facilities.filter((f) => f.status === "active").map((f) => f.id)),
    [facilities],
  );
  return useCallback(
    (moduleId: ModuleId, level: ModuleAccessLevel, facilityId: string) =>
      active.has(facilityId) && canInFacility(moduleId, level, facilityId),
    [active, canInFacility],
  );
}

/** Active facilities where the member can create a module's records (production lines, batches). */
export function useWritableFacilities(moduleId: ModuleId, level: ModuleAccessLevel = "write") {
  const { facilities } = useWorkspace();
  const canActAt = useCanActAt();
  return useMemo(
    () => facilities.filter((f) => canActAt(moduleId, level, f.id)),
    [facilities, canActAt, moduleId, level],
  );
}
