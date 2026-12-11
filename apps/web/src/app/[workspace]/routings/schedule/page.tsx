import { parseFacilityParam, workCentreScheduleQuerySchema } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { FacilityChip, SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import { getFacilities, getWorkCentreSchedule, getWorkspaceToday } from "@/lib/api";
import { JobSchedulePlan } from "./job-schedule-plan";

export const metadata = { title: "Work-centre schedule" };

export default async function SchedulePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string; day?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const { facilities } = await getFacilities(slug);
  const selected =
    parseFacilityParam(
      search.facility,
      facilities.filter((f) => f.status === "active"),
    ) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const today = await getWorkspaceToday(slug);
  const day = workCentreScheduleQuerySchema.safeParse(search).data?.day ?? today;
  const { centres, dayOff } = await getWorkCentreSchedule(slug, day, facilityIds);
  const cards = `/${slug}/routings/job-cards`;
  const cardList = (scheduledOn: string, workCentreId?: string) => {
    const query = new URLSearchParams({ scheduledOn });
    if (search.facility) query.set("facility", search.facility);
    if (workCentreId) query.set("workCentreId", workCentreId);
    return `${cards}?${query}`;
  };
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Work-centre schedule</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <form className="flex flex-wrap items-end gap-2">
            {search.facility && <input type="hidden" name="facility" value={search.facility} />}
            <label className="space-y-1 text-sm">
              <span>Schedule day</span>
              <Input type="date" name="day" defaultValue={day} required />
            </label>
            <Button type="submit">Show day</Button>
            <Button variant="outline" asChild>
              <Link href={cardList("unscheduled")}>Unscheduled job cards</Link>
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
                        {centre.code} · {centre.name}{" "}
                        <FacilityChip facilityId={centre.facilityId} facilities={facilities} />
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
                        <Link className="underline" href={cardList(day, centre.id)}>
                          {centre.scheduled} scheduled
                        </Link>
                        <ScheduleWarnings duration={centre.withoutDuration} rate={centre.withoutRate} />
                      </td>
                      <td className="p-2">
                        <Link className="underline" href={cardList("unscheduled", centre.id)}>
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
          <JobSchedulePlan key={facilityIds ?? "all"} slug={slug} today={today} facilityIds={facilityIds} />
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
