import { fieldJobPriorityLabels } from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getFieldJobTypes, getFieldSchedules } from "@/lib/api";
import { formatLongDate } from "@/lib/format";
import { contractOptions } from "../field-options";
import { ScheduleActions, ScheduleEditor } from "../setup-controls";

export const metadata: Metadata = { title: "Recurring jobs" };

const unitWords = { day: ["day", "days"], week: ["week", "weeks"], month: ["month", "months"] } as const;
const every = (n: number, unit: keyof typeof unitWords) =>
  n === 1 ? `Every ${unitWords[unit][0]}` : `Every ${n} ${unitWords[unit][1]}`;

/** Recurring jobs: maintenance visits created ahead of each date, from a schedule or a contract. */
export default async function SchedulesPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const [{ schedules }, { types }, contracts] = await Promise.all([
    getFieldSchedules(slug, "all"),
    getFieldJobTypes(slug),
    contractOptions(slug),
  ]);
  const base = `/${slug}/field-service`;
  return (
    <>
      <PageHeader actions={<ScheduleEditor types={types} contracts={contracts} />}>
        <h1 className="font-medium">Recurring jobs</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <p className="max-w-2xl text-sm text-muted-foreground">
            Each date&rsquo;s job is created unscheduled, the lead time ahead, ready to dispatch. A schedule
            tied to a maintenance contract stops when the contract (and any renewal) is no longer in force.
          </p>
          {schedules.length ? (
            <ul className="divide-y rounded-lg border">
              {schedules.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
                  <span className="min-w-0">
                    <Link
                      className="block font-medium break-words hover:underline"
                      href={`${base}?scheduleId=${s.id}&status=all`}
                    >
                      {s.title}
                    </Link>
                    <span className="text-muted-foreground">
                      {s.customer.name} · {s.type.name} · {every(s.every, s.unit)}
                      {s.priority !== "normal" ? ` · ${fieldJobPriorityLabels[s.priority]}` : ""}
                      {s.contract ? ` · ${s.contract.reference}` : ""}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    {s.status === "active" && <span>Next {formatLongDate(s.nextDueOn)}</span>}
                    {s.endsOn && <span>Ends {formatLongDate(s.endsOn)}</span>}
                    <Badge variant={s.status === "active" ? "secondary" : "outline"}>
                      {s.status === "active" ? "Active" : s.status === "paused" ? "Paused" : "Ended"}
                    </Badge>
                    {s.status !== "ended" && (
                      <ScheduleEditor schedule={s} types={types} contracts={contracts} />
                    )}
                    <ScheduleActions schedule={s} />
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No recurring jobs yet.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
