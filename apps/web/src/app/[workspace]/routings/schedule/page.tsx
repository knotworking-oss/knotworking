import { workCentreScheduleQuerySchema } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getWorkCentreSchedule, getWorkspaceToday } from "@/lib/api";
import { JobSchedulePlan } from "./job-schedule-plan";

export const metadata = { title: "Work-centre schedule" };

export default async function SchedulePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ day?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const today = await getWorkspaceToday(slug);
  const day = workCentreScheduleQuerySchema.safeParse(search).data?.day ?? today;
  const { centres, dayOff } = await getWorkCentreSchedule(slug, day);
  const cards = `/${slug}/routings/job-cards`;
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Work-centre schedule</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <form className="flex flex-wrap items-end gap-2">
            <label className="space-y-1 text-sm">
              <span>Schedule day</span>
              <Input type="date" name="day" defaultValue={day} required />
            </label>
            <Button type="submit">Show day</Button>
            <Button variant="outline" asChild>
              <Link href={`${cards}?scheduledOn=unscheduled`}>Unscheduled job cards</Link>
            </Button>
          </form>
          {dayOff && <p className="text-sm">Workspace day off{dayOff.reason ? ` · ${dayOff.reason}` : ""}</p>}
          {centres.length === 0 ? (
            <p className="text-sm text-muted-foreground">No work centres to schedule.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-left">
                  <tr>
                    <th className="p-2">Work centre</th>
                    <th className="p-2">Capacity (min)</th>
                    <th className="p-2">Planned (min)</th>
                    <th className="p-2">Scheduled work</th>
                    <th className="p-2">Unscheduled work</th>
                  </tr>
                </thead>
                <tbody>
                  {centres.map((centre) => (
                    <tr key={centre.id} className="border-t align-top">
                      <td className="p-2">
                        {centre.code} · {centre.name}
                        <span className="block text-xs text-muted-foreground">
                          {centre.status === "archived" ? "Archived" : `${centre.stations} stations`}
                        </span>
                      </td>
                      <td className="p-2 tabular-nums">{centre.capacityMinutes}</td>
                      <td className="p-2 tabular-nums">
                        {centre.plannedMinutes}
                        {centre.overloadMinutes > 0 && (
                          <span className="block text-destructive">
                            {centre.overloadMinutes} min over capacity
                          </span>
                        )}
                      </td>
                      <td className="p-2">
                        <Link
                          className="underline"
                          href={`${cards}?scheduledOn=${day}&workCentreId=${centre.id}`}
                        >
                          {centre.scheduled} scheduled
                        </Link>
                        <ScheduleWarnings duration={centre.withoutDuration} rate={centre.withoutRate} />
                      </td>
                      <td className="p-2">
                        <Link
                          className="underline"
                          href={`${cards}?scheduledOn=unscheduled&workCentreId=${centre.id}`}
                        >
                          {centre.unscheduled} unscheduled
                        </Link>
                        <ScheduleWarnings
                          duration={centre.unscheduledWithoutDuration}
                          rate={centre.unscheduledWithoutRate}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <JobSchedulePlan slug={slug} today={today} />
        </div>
      </div>
    </>
  );
}

function ScheduleWarnings({ duration, rate }: { duration: number; rate: number }) {
  return (
    <div className="text-xs text-muted-foreground">
      {duration > 0 && <p>{duration} without a planned duration</p>}
      {rate > 0 && <p>{rate} with a zero hourly rate</p>}
    </div>
  );
}
