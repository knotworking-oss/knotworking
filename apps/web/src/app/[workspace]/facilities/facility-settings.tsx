"use client";

import {
  facilityKindLabels,
  facilityKinds,
  facilityNounLabel,
  facilityNouns,
  isSupportedTimeZone,
  type FacilityCreateInput,
  type FacilityKind,
  type FacilityNoun,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import type { getFacilities, getFacilityAssignments, getMemberFacilityAccess, getMembers } from "@/lib/api";

type Facility = Awaited<ReturnType<typeof getFacilities>>["facilities"][number];
type Member = Awaited<ReturnType<typeof getMembers>>["members"][number];
type Assignments = Awaited<ReturnType<typeof getFacilityAssignments>>;
type Access = Awaited<ReturnType<typeof getMemberFacilityAccess>>["members"][number];

const selectClass = "max-w-full rounded-md border bg-background px-2 py-1 text-sm";

export function FacilitySettings({
  slug,
  facilities,
  site,
  assignments,
  members,
  access,
  primaryFacilityId,
  facilityNoun,
  timeZones,
}: {
  slug: string;
  facilities: Facility[];
  site?: Facility;
  assignments: Assignments | null;
  members: Member[];
  access: Access[];
  /** Null only for a viewer who can't see it (never an admin, who manages this page). */
  primaryFacilityId: string | null;
  facilityNoun: FacilityNoun | null;
  timeZones: string[];
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const workspaceApi = browserApi().v1.workspaces[":slug"];
  const api = workspaceApi.facilities;
  const accessOf = (userId: string) => access.find((entry) => entry.userId === userId);
  // Sees this facility: all facilities, or selected with this one among them.
  const sees = (userId: string) => {
    const entry = accessOf(userId);
    return !!entry && (entry.scope === "all" || entry.facilities.some((f) => f.facilityId === site?.id));
  };
  // Adds or removes this facility. Removing it from an all-facilities member selects every other one.
  const setSees = (userId: string, allowed: boolean) => {
    const entry = accessOf(userId);
    if (!site || !entry) return Promise.resolve();
    const current =
      entry.scope === "all"
        ? facilities.map((f) => ({ facilityId: f.id, cap: "full" as const }))
        : entry.facilities;
    const others = current.filter((f) => f.facilityId !== site.id);
    const next = allowed ? [...others, { facilityId: site.id, cap: "full" as const }] : others;
    const defaultFacilityId = next.some((f) => f.facilityId === entry.defaultFacilityId)
      ? entry.defaultFacilityId
      : null;
    return unwrap(
      workspaceApi.members[":userId"]["facility-access"].$put({
        param: { slug, userId },
        json: { scope: "selected", facilities: next, defaultFacilityId },
      }),
    );
  };
  const save = (request: () => Promise<unknown>, then?: () => void) => {
    setError("");
    start(async () => {
      try {
        await request();
        then?.();
        router.refresh();
      } catch (err) {
        setError(errorMessage(err));
      }
    });
  };

  return (
    <div className="space-y-6">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <FacilityForm
        key={site?.id ?? "new"}
        site={site}
        pending={pending}
        // The time zone stays hidden until there is a second facility (docs/plans/multi-site.md, 12.4).
        showTimeZone={facilities.length >= 2 || !!site?.timeZone}
        timeZones={timeZones}
        onSubmit={(json, form) =>
          save(
            () =>
              site
                ? unwrap(api[":id"].$patch({ param: { slug, id: site.id }, json }))
                : unwrap(api.$post({ param: { slug }, json })),
            () => {
              if (!site) form.reset();
            },
          )
        }
      />
      {site && (
        <section className="space-y-2" aria-labelledby="facility-status-heading">
          <h2 id="facility-status-heading" className="font-medium">
            Status
          </h2>
          {site.status === "archived" ? (
            <p className="text-sm text-muted-foreground">
              Archived: it accepts no new records and is left out of the switcher. Its history stays readable.
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              {site.id === primaryFacilityId
                ? "This is the primary facility, where new records go when none is chosen. Choose another primary facility before archiving it."
                : "Archiving stops new records here and removes it from the switcher. Nothing is deleted."}
            </p>
          )}
          <Button
            variant="outline"
            disabled={pending || (site.status === "active" && site.id === primaryFacilityId)}
            onClick={() =>
              save(() =>
                unwrap(
                  api[":id"].$patch({
                    param: { slug, id: site.id },
                    json: { status: site.status === "archived" ? "active" : "archived" },
                  }),
                ),
              )
            }
          >
            {site.status === "archived" ? "Restore facility" : "Archive facility"}
          </Button>
        </section>
      )}
      {!site && (
        <WorkspaceFacilitySettings
          facilities={facilities}
          primaryFacilityId={primaryFacilityId}
          facilityNoun={facilityNoun}
          pending={pending}
          onSave={(json) => save(() => unwrap(api.settings.$patch({ param: { slug }, json })))}
        />
      )}
      {site && (
        <section className="space-y-2">
          <h2 className="font-medium">Facility access</h2>
          <p className="text-sm text-muted-foreground">
            Owners and admins see all facilities. Members who can see this facility can read its reports when
            they also have access to the corresponding workspace module. Workspace module permissions still
            govern access in Stock, Production and linked tools.
          </p>
          <ul className="divide-y">
            {members
              .filter((member) => member.role !== "owner" && member.role !== "admin")
              .filter((member) => !member.deactivatedAt || sees(member.userId))
              .map((member) => (
                <li
                  key={member.userId}
                  className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm"
                >
                  <span>
                    {member.name} ({member.email}){member.deactivatedAt ? " · Inactive" : ""}
                  </span>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={sees(member.userId)}
                      disabled={pending}
                      onChange={(event) => {
                        const allowed = event.target.checked;
                        save(() => setSees(member.userId, allowed));
                      }}
                    />
                    Can see
                  </label>
                </li>
              ))}
          </ul>
        </section>
      )}
      {assignments && facilities.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-medium">Location and line assignments</h2>
          <p className="text-sm text-muted-foreground">
            Unassigned production lines are excluded from facility reports. Changing an assignment changes
            where the current balances or plans appear.
          </p>
          {(
            [
              {
                title: "Stock locations",
                kind: "stock",
                rows: assignments.locations,
                canAssign: assignments.canAssignStock,
              },
              {
                title: "Production lines",
                kind: "production",
                rows: assignments.lines,
                canAssign: assignments.canAssignProduction,
              },
            ] as const
          )
            .filter(({ canAssign }) => canAssign)
            .map(({ title, kind, rows }) => (
              <div key={kind}>
                <h3 className="text-sm font-medium">{title}</h3>
                {rows.length === 0 && (
                  <p className="py-2 text-sm text-muted-foreground">No records to assign.</p>
                )}
                <ul className="divide-y">
                  {rows.map((row) => (
                    <li key={row.id} className="py-2">
                      <label className="flex flex-wrap items-center justify-between gap-3 text-sm">
                        {row.name}
                        {"defaulted" in row && row.defaulted === true ? " (assigned during migration)" : ""}
                        <select
                          className={selectClass}
                          value={row.facilityId ?? ""}
                          disabled={pending}
                          onChange={(event) => {
                            const facilityId = event.target.value || null;
                            save(() =>
                              unwrap(
                                api.assignments[kind][":id"].$put({
                                  param: { slug, id: row.id },
                                  json: { facilityId },
                                }),
                              ),
                            );
                          }}
                        >
                          {kind === "production" && <option value="">Unassigned</option>}
                          {facilities
                            .filter(
                              (f) => kind !== "stock" || f.status === "active" || f.id === row.facilityId,
                            )
                            .map((facility) => (
                              <option key={facility.id} value={facility.id}>
                                {facility.name} ({facility.code})
                              </option>
                            ))}
                        </select>
                        {kind === "stock" &&
                          "defaulted" in row &&
                          row.defaulted === true &&
                          row.facilityId && (
                            <button
                              type="button"
                              disabled={pending}
                              className="underline"
                              onClick={() =>
                                save(() =>
                                  unwrap(
                                    api.assignments.stock[":id"].$put({
                                      param: { slug, id: row.id },
                                      json: { facilityId: row.facilityId },
                                    }),
                                  ),
                                )
                              }
                            >
                              Confirm assignment
                            </button>
                          )}
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
        </section>
      )}
    </div>
  );
}

/**
 * A facility's details: code and name, kind (icons and defaults only, never access), region (a
 * label the switcher and the access editor group by), address and phone (printed on documents),
 * and its own time zone, shown once the workspace has a second facility. Empty fields clear.
 */
export function FacilityForm({
  site,
  pending,
  showTimeZone,
  timeZones,
  onSubmit,
}: {
  site?: Pick<Facility, "code" | "name" | "kind" | "region" | "address" | "phone" | "timeZone">;
  pending: boolean;
  showTimeZone: boolean;
  timeZones: string[];
  onSubmit: (json: FacilityCreateInput, form: HTMLFormElement) => void;
}) {
  const [zone, setZone] = useState(site?.timeZone ?? "");
  const zoneValid = zone.trim() === "" || isSupportedTimeZone(zone.trim());
  return (
    <form
      aria-label={site ? "Facility details" : "Add a facility"}
      className="grid gap-3 sm:grid-cols-2"
      // The zone is controlled, so `form.reset()` (after adding a facility) doesn't clear it alone.
      onReset={() => setZone(site?.timeZone ?? "")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!zoneValid) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        const text = (key: string) => String(fields.get(key) ?? "");
        onSubmit(
          {
            name: text("name"),
            code: text("code"),
            kind: text("kind") as FacilityKind,
            region: text("region"),
            address: text("address"),
            phone: text("phone"),
            ...(showTimeZone ? { timeZone: zone.trim() || null } : {}),
          } as FacilityCreateInput,
          form,
        );
      }}
    >
      <label className="grid gap-1 text-sm">
        Facility code
        <Input
          name="code"
          defaultValue={site?.code}
          required
          maxLength={24}
          pattern="[A-Za-z0-9][A-Za-z0-9\-]*"
        />
      </label>
      <label className="grid gap-1 text-sm">
        Facility name
        <Input name="name" defaultValue={site?.name} required maxLength={120} />
      </label>
      <label className="grid gap-1 text-sm">
        Kind
        <select name="kind" defaultValue={site?.kind ?? "other"} className={`${selectClass} h-9`}>
          {facilityKinds.map((kind) => (
            <option key={kind} value={kind}>
              {facilityKindLabels[kind]}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-sm">
        Region
        <Input name="region" defaultValue={site?.region ?? ""} maxLength={80} placeholder="e.g. North" />
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        Address
        <Textarea name="address" defaultValue={site?.address ?? ""} maxLength={1000} rows={2} />
      </label>
      <label className="grid gap-1 text-sm">
        Phone
        <Input name="phone" type="tel" defaultValue={site?.phone ?? ""} maxLength={40} />
      </label>
      {showTimeZone && (
        <div className="grid gap-1 text-sm">
          <label htmlFor="facility-tz">Time zone</label>
          <Input
            id="facility-tz"
            name="timeZone"
            list="facility-tz-options"
            value={zone}
            onChange={(event) => setZone(event.target.value)}
            placeholder="The workspace's"
            aria-invalid={!zoneValid}
            aria-describedby="facility-tz-help"
          />
          <datalist id="facility-tz-options">
            {timeZones.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
          <span id="facility-tz-help" className="text-xs text-muted-foreground">
            {zoneValid
              ? "Empty follows the workspace's zone. Modules use it for this facility's dates as they adopt facilities."
              : "Use an IANA name such as Europe/London."}
          </span>
        </div>
      )}
      <div className="sm:col-span-2">
        <Button disabled={pending || !zoneValid}>{site ? "Save facility" : "Add facility"}</Button>
      </div>
    </form>
  );
}

/** The workspace's facility settings: the primary facility (new records default to it) and the UI noun. */
function WorkspaceFacilitySettings({
  facilities,
  primaryFacilityId,
  facilityNoun,
  pending,
  onSave,
}: {
  facilities: Facility[];
  /** Null only for a viewer who can't see it (never an admin, who manages this page). */
  primaryFacilityId: string | null;
  facilityNoun: FacilityNoun | null;
  pending: boolean;
  onSave: (json: { primaryFacilityId?: string; facilityNoun?: FacilityNoun | null }) => void;
}) {
  return (
    <section className="space-y-3" aria-labelledby="facility-workspace-heading">
      <h2 id="facility-workspace-heading" className="font-medium">
        Workspace settings
      </h2>
      <div className="flex flex-wrap gap-4">
        <label className="grid gap-1 text-sm">
          Primary facility
          <select
            className={`${selectClass} h-9`}
            value={primaryFacilityId ?? ""}
            disabled={pending}
            onChange={(event) => onSave({ primaryFacilityId: event.target.value })}
          >
            {facilities
              .filter((f) => f.status === "active" || f.id === primaryFacilityId)
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} ({f.code})
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Call them
          <select
            className={`${selectClass} h-9`}
            value={facilityNoun ?? "facility"}
            disabled={pending}
            onChange={(event) => onSave({ facilityNoun: event.target.value as FacilityNoun })}
          >
            {facilityNouns.map((noun) => (
              <option key={noun} value={noun}>
                {facilityNounLabel(noun, { plural: true })}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="text-sm text-muted-foreground">
        New records go to the primary facility when none is chosen. The word is what the app shows; the API
        always says facility.
      </p>
    </section>
  );
}
