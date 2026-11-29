"use client";

import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import type { getFacilities, getFacilityAssignments, getMembers } from "@/lib/api";

type Facility = Awaited<ReturnType<typeof getFacilities>>["facilities"][number];
type Member = Awaited<ReturnType<typeof getMembers>>["members"][number];
type Assignments = Awaited<ReturnType<typeof getFacilityAssignments>>;

const selectClass = "max-w-full rounded-md border bg-background px-2 py-1 text-sm";

export function FacilitySettings({
  slug,
  facilities,
  site,
  assignments,
  members,
  grants,
}: {
  slug: string;
  facilities: Facility[];
  site?: Facility;
  assignments: Assignments | null;
  members: Member[];
  grants: string[];
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const api = browserApi().v1.workspaces[":slug"].facilities;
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
          <h2 className="font-medium">Report access</h2>
          <p className="text-sm text-muted-foreground">
            Owners and admins can view all facilities. Grants apply to these reports and require access to the
            corresponding workspace module. Workspace module permissions still govern access in Stock,
            Production and linked tools.
          </p>
          <ul className="divide-y">
            {members
              .filter((member) => member.role !== "owner" && member.role !== "admin")
              .filter((member) => !member.deactivatedAt || grants.includes(member.userId))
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
                      checked={grants.includes(member.userId)}
                      disabled={pending}
                      onChange={(event) => {
                        const allowed = event.target.checked;
                        save(() =>
                          unwrap(
                            api[":id"].access[":userId"].$put({
                              param: { slug, id: site.id, userId: member.userId },
                              json: { allowed },
                            }),
                          ),
                        );
                      }}
                    />
                    Allow reports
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
