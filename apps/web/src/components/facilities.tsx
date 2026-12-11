"use client";

import { facilityNounLabel, formatFacilityParam, type FacilityNoun } from "@knotworking/core";
import { LabelBadge } from "@knotworking/ui/components/label-badge";
import { cn } from "@knotworking/ui/lib/utils";
import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { facilityColor, useFacilitySelection } from "@/lib/facilities";

/**
 * Carries the sidebar facility switcher's selection into `?facility=` on server-rendered pages
 * opened without a `?facility=` parameter, so changing the switcher reloads the server view.
 */
export function SyncFacilityUrl({ facility }: { facility?: string | undefined }) {
  const router = useRouter();
  const pathname = usePathname();
  const { selection, offered } = useFacilitySelection();
  const selected = formatFacilityParam(selection, offered);
  useEffect(() => {
    if (!facility && selected !== "all") {
      const params = new URLSearchParams(window.location.search);
      params.set("facility", selected);
      router.replace(`${pathname}?${params}`);
    }
  }, [facility, selected, pathname, router]);
  return null;
}

/** What the chip and picker need of a facility (bootstrap rows, `GET /facilities` rows, demo data). */
export interface FacilityOption {
  id: string;
  code: string;
  name: string;
  region?: string | null;
  status?: "active" | "archived";
}

/**
 * A record's facility, as a chip coloured from the facility. Lists show it while the switcher shows
 * all or several facilities. `facilityId` null is a group record (shown only with `showGroup`); an id the
 * viewer can't see (not in `facilities`) shows nothing, so another site's name never leaks.
 */
export function FacilityChip({
  facilityId,
  facilities,
  showGroup = false,
  className,
}: {
  facilityId: string | null | undefined;
  facilities: readonly FacilityOption[];
  showGroup?: boolean;
  className?: string;
}) {
  if (facilityId == null) {
    return showGroup ? (
      <LabelBadge color="gray" className={className}>
        Group
      </LabelBadge>
    ) : null;
  }
  const facility = facilities.find((f) => f.id === facilityId);
  if (!facility) return null;
  return (
    <span title={facility.name} className={cn("inline-flex", className)}>
      <LabelBadge color={facilityColor(facility.id)}>
        <span className="sr-only">{facility.name}, </span>
        {facility.code}
        {facility.status === "archived" && <span className="text-muted-foreground"> (archived)</span>}
      </LabelBadge>
    </span>
  );
}

/** The value the picker uses for "Group (all facilities)". */
export const GROUP_FACILITY = "";

/**
 * Chooses a record's facility on a form. It shows only when there is a choice: more than one
 * active facility the member can see (otherwise the server defaults it to the primary or only one).
 * An archived facility is listed only while it is the current value.
 * `required` (Required classes) offers the facilities; `optional` adds "Group (all facilities)",
 * which is `null`. A native select, so it is keyboard and screen-reader friendly everywhere.
 */
export function FacilityPicker({
  id,
  facilities,
  value,
  onChange,
  mode = "required",
  groupLabel,
  noun,
  label,
  name,
  disabled,
  className,
}: {
  id: string;
  facilities: readonly FacilityOption[];
  value: string | null;
  onChange: (facilityId: string | null) => void;
  mode?: "required" | "optional";
  groupLabel?: string;
  noun?: FacilityNoun | null;
  /** The field's label; the workspace noun by default. */
  label?: string;
  name?: string;
  disabled?: boolean;
  className?: string;
}) {
  const active = facilities.filter((f) => f.status !== "archived" || f.id === value);
  if (active.length <= 1) return null;
  const word = facilityNounLabel(noun);
  return (
    <label htmlFor={id} className={cn("grid gap-1 text-sm", className)}>
      {label ?? word}
      <select
        id={id}
        name={name}
        value={value ?? GROUP_FACILITY}
        required={mode === "required"}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value === GROUP_FACILITY ? null : event.target.value)}
        className="h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      >
        {mode === "optional" ? (
          <option value={GROUP_FACILITY}>
            {groupLabel ?? `Group (all ${facilityNounLabel(noun, { plural: true, lower: true })})`}
          </option>
        ) : (
          value === null && (
            <option value={GROUP_FACILITY} disabled>
              Choose a {word.toLowerCase()}
            </option>
          )
        )}
        {active.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name} ({f.code}){f.region ? ` · ${f.region}` : ""}
            {f.status === "archived" ? " (archived)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}
