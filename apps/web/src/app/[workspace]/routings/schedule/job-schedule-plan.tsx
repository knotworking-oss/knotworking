"use client";

import { addDays, formatUkDate } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { FacilityChip, FacilityPicker } from "@/components/facilities";
import { useCanActAt, useWritableFacilities } from "@/lib/facilities";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

const planApi = () => browserApi().v1.workspaces[":slug"].routings.schedule.plan;
type Plan = Awaited<ReturnType<ReturnType<typeof planApi>["$get"]>>;
type Preview = Awaited<ReturnType<Plan["json"]>>;

export function JobSchedulePlan({
  slug,
  today,
  facilityIds,
}: {
  slug: string;
  today: string;
  facilityIds?: string;
}) {
  const router = useRouter();
  const { facilities, facilityNoun } = useWorkspace();
  const canActAt = useCanActAt();
  const selected = facilityIds?.split(",");
  const writable = useWritableFacilities("routings").filter(
    (site) => !selected || selected.includes(site.id),
  );
  const [target, setTarget] = useState<string | null>(null);
  const planFacilityIds = target ?? facilityIds;
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(addDays(today, 6));
  const [plan, setPlan] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPlan(undefined);
    setError(undefined);
    setBusy(true);
    try {
      setPlan(
        await unwrap(planApi().$get({ param: { slug }, query: { from, to, facilityIds: planFacilityIds } })),
      );
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!canApply || !plan) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await unwrap(
        planApi().$post({
          param: { slug },
          json: { from, to, facilityIds: planFacilityIds, revision: plan.revision },
        }),
      );
      toast.success(`Scheduled ${result.applied} job cards`);
      router.refresh();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setPlan(undefined);
      setBusy(false);
    }
  }

  const canApply =
    !!plan?.proposals.length && plan.proposals.every((row) => canActAt("routings", "write", row.facilityId));
  const rows = plan && [
    ...plan.proposals
      .toSorted((a, b) => a.day.localeCompare(b.day))
      .map((row) => ({
        ...row,
        detail: "Proposed",
      })),
    ...plan.issues.map((row) => ({
      ...row,
      detail: row.reason,
    })),
  ];

  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h2 className="font-medium">Plan job cards</h2>
      <p className="text-sm text-muted-foreground">
        Preview up to 31 days of work. Earlier planned batches go first and unfinished operations are placed
        in order on separate days. Applying fills in dates for the proposed cards.
      </p>
      <form onSubmit={preview} className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-sm">
          <span>From</span>
          <Input
            type="date"
            min={today}
            required
            value={from}
            disabled={busy}
            onChange={(event) => {
              setFrom(event.target.value);
              setPlan(undefined);
            }}
          />
        </label>
        <label className="space-y-1 text-sm">
          <span>Through</span>
          <Input
            type="date"
            min={from || today}
            max={from ? addDays(from, 30) : undefined}
            required
            value={to}
            disabled={busy}
            onChange={(event) => {
              setTo(event.target.value);
              setPlan(undefined);
            }}
          />
        </label>
        <FacilityPicker
          id="job-plan-facility"
          label="Plan at"
          mode="optional"
          groupLabel="Facilities in view"
          noun={facilityNoun}
          facilities={writable}
          value={target}
          disabled={busy}
          onChange={(id) => {
            setTarget(id);
            setPlan(undefined);
          }}
        />
        <Button type="submit" variant="outline" disabled={busy}>
          Preview plan
        </Button>
        {canApply && plan && (
          <Button type="button" disabled={busy} onClick={apply}>
            Apply {plan.proposals.length} dates
          </Button>
        )}
      </form>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {plan && (
        <div className="space-y-2">
          <p role="status" className="text-sm text-muted-foreground">
            {plan.proposals.length} proposed · {plan.issues.length} issues
          </p>
          {!!rows?.length && (
            <div className="max-h-[32rem] overflow-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-muted">
                  <tr>
                    <th className="p-2">Job card</th>
                    <th className="p-2">Work centre</th>
                    <th className="p-2">Date</th>
                    <th className="p-2">Minutes</th>
                    <th className="p-2">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={`${row.id}-${index}`} className="border-t align-top">
                      <td className="p-2">
                        <Link className="underline" href={`/${slug}/routings/job-cards/${row.id}`}>
                          {row.name}
                        </Link>
                        <span className="block text-xs text-muted-foreground">{row.batchCode}</span>
                      </td>
                      <td className="p-2">
                        {row.centreCode} <FacilityChip facilityId={row.facilityId} facilities={facilities} />
                      </td>
                      <td className="p-2 whitespace-nowrap">
                        {row.day ? formatUkDate(row.day) : "Unscheduled"}
                      </td>
                      <td className="p-2 tabular-nums">{row.minutes}</td>
                      <td className="p-2">{row.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
