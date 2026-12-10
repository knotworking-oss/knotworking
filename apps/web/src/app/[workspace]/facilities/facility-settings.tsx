"use client";

import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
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
}: {
  slug: string;
  facilities: Facility[];
  site?: Facility;
  assignments: Assignments | null;
  members: Member[];
  access: Access[];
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
      <form
        key={site?.id ?? "new"}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const fields = new FormData(form);
          const json = { name: String(fields.get("name")), code: String(fields.get("code")) };
          save(
            () =>
              site
                ? unwrap(api[":id"].$patch({ param: { slug, id: site.id }, json }))
                : unwrap(api.$post({ param: { slug }, json })),
            () => {
              if (!site) form.reset();
            },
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
        <Button disabled={pending}>{site ? "Save facility" : "Add facility"}</Button>
      </form>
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
            Unassigned records are excluded from facility reports. Changing an assignment changes where the
            current balances or plans appear.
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
                          <option value="">Unassigned</option>
                          {facilities.map((facility) => (
                            <option key={facility.id} value={facility.id}>
                              {facility.name} ({facility.code})
                            </option>
                          ))}
                        </select>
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
