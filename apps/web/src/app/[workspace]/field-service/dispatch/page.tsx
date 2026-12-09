import { addDaysToIsoDate, fieldWallClock } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { cn } from "@knotworking/ui/lib/utils";
import type { Metadata } from "next";
import Link from "next/link";
import { FieldJobPriorityBadge, FieldJobStatusBadge } from "@/components/field-job-status";
import { PageHeader } from "@/components/page-header";
import { getFieldDispatch, getFieldJobTypes, getWorkspaceToday, type FieldDispatch } from "@/lib/api";
import { formatLongDate } from "@/lib/format";
import { clockTime, formatWindow } from "../field-format";
import { ScheduleButton } from "../job-controls";

export const metadata: Metadata = { title: "Dispatch" };

type Job = FieldDispatch["jobs"][number];
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const weekday = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });

/** Minutes after midnight of `day` (workspace wall clock), clamped to the day. */
function minutesInto(at: string | Date, day: string, zone: string) {
  const { date, time } = fieldWallClock(at, zone);
  if (date < day) return 0;
  if (date > day) return 24 * 60;
  const [h, m] = time.split(":").map(Number);
  return h! * 60 + m!;
}

/**
 * Who is where, when: a timeline per technician for a day, or a week of days. Jobs a technician is
 * double-booked on are outlined in red. Unscheduled jobs wait on the right, ready to schedule.
 */
export default async function DispatchPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ from?: string; view?: string }>;
}) {
  const [{ workspace: slug }, query] = await Promise.all([params, searchParams]);
  const today = await getWorkspaceToday(slug);
  const from = query.from && isoDate.test(query.from) ? query.from : today;
  const week = query.view === "week";
  const days = week ? 7 : 1;
  const [board, { types }] = await Promise.all([getFieldDispatch(slug, from, days), getFieldJobTypes(slug)]);
  const zone = board.timeZone;
  const base = `/${slug}/field-service`;
  const link = (date: string, view = week ? "week" : "day") => `${base}/dispatch?from=${date}&view=${view}`;
  const clashes = new Set(
    board.doubleBookings.flatMap((d) => d.jobIds.map((id) => `${d.technicianId}:${id}`)),
  );
  const clashCount = new Set(board.doubleBookings.flatMap((d) => d.jobIds)).size;
  const jobsOf = (technicianId: string) => board.jobs.filter((j) => j.technicianIds.includes(technicianId));
  const unassigned = board.jobs.filter((j) => !j.technicianIds.length);
  const durationOf = (typeId: string) => types.find((t) => t.id === typeId)?.defaultDurationMinutes ?? 60;
  const dayList = Array.from({ length: days }, (_, i) => addDaysToIsoDate(from, i));

  // The day view's hours: 07:00–19:00, widened to fit the day's jobs.
  let startHour = 7;
  let endHour = 19;
  if (!week)
    for (const j of board.jobs) {
      if (!j.scheduledStart || !j.scheduledEnd) continue;
      startHour = Math.min(startHour, Math.floor(minutesInto(j.scheduledStart, from, zone) / 60));
      endHour = Math.max(endHour, Math.ceil(minutesInto(j.scheduledEnd, from, zone) / 60));
    }
  const span = (endHour - startHour) * 60;
  const hours = Array.from({ length: endHour - startHour }, (_, i) => startHour + i);

  const chip = (j: Job, technicianId: string | null, style?: React.CSSProperties) => (
    <Link
      key={`${technicianId}-${j.id}`}
      href={`${base}/jobs/${j.id}`}
      style={style}
      title={`${j.reference} ${j.title} · ${formatWindow(j.scheduledStart, j.scheduledEnd, zone)}`}
      className={cn(
        "block overflow-hidden rounded-md border bg-background px-2 py-1 text-xs hover:bg-muted",
        j.status === "on_site" && "border-primary",
        (j.status === "completed" || j.status === "signed_off") && "opacity-60",
        technicianId &&
          clashes.has(`${technicianId}:${j.id}`) &&
          "border-2 border-destructive bg-destructive/5",
        style && "absolute top-1 bottom-1",
      )}
    >
      <span className="block truncate font-medium">
        {clockTime(j.scheduledStart, zone)} {j.title}
      </span>
      <span className="block truncate text-muted-foreground">
        {j.customer?.name ?? ""} · {j.siteName}
      </span>
    </Link>
  );

  return (
    <>
      <PageHeader
        actions={
          <span className="flex flex-wrap items-center gap-1">
            <Button asChild size="sm" variant="outline">
              <Link href={link(addDaysToIsoDate(from, -days))} aria-label="Previous">
                ←
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href={link(today)}>Today</Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href={link(addDaysToIsoDate(from, days))} aria-label="Next">
                →
              </Link>
            </Button>
            <Button asChild size="sm" variant={week ? "ghost" : "secondary"}>
              <Link href={link(from, "day")}>Day</Link>
            </Button>
            <Button asChild size="sm" variant={week ? "secondary" : "ghost"}>
              <Link href={link(from, "week")}>Week</Link>
            </Button>
          </span>
        }
      >
        <h1 className="font-medium">
          Dispatch ·{" "}
          {week
            ? `${formatLongDate(from)} – ${formatLongDate(addDaysToIsoDate(from, 6))}`
            : `${weekday(from)} ${formatLongDate(from)}`}
        </h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content grid gap-4 py-4 md:py-6 xl:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="min-w-0 space-y-3">
            {clashCount > 0 && (
              <p
                role="alert"
                className="rounded-lg border border-destructive/50 bg-destructive/5 p-3 text-sm"
              >
                <span className="font-medium text-destructive">Double bookings:</span> {clashCount} job
                {clashCount === 1 ? "" : "s"} overlap another job of the same technician (outlined in red).
              </p>
            )}
            <p className="text-xs text-muted-foreground">Times in {zone}.</p>
            <div className="overflow-x-auto rounded-lg border">
              {week ? (
                <table className="w-full min-w-[56rem] table-fixed text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="w-36 p-2 text-left font-medium">Technician</th>
                      {dayList.map((d) => (
                        <th key={d} className={cn("p-2 text-left font-medium", d === today && "bg-muted/60")}>
                          <Link className="hover:underline" href={link(d, "day")}>
                            {weekday(d)} {formatLongDate(d)}
                          </Link>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {board.technicians.map((t) => (
                      <tr key={t.id} className="border-b align-top last:border-0">
                        <th scope="row" className="p-2 text-left font-normal">
                          {t.name}
                        </th>
                        {dayList.map((d) => (
                          <td key={d} className={cn("space-y-1 p-1", d === today && "bg-muted/30")}>
                            {jobsOf(t.id)
                              .filter(
                                (j) =>
                                  j.scheduledStart &&
                                  j.scheduledEnd &&
                                  fieldWallClock(j.scheduledStart, zone).date <= d &&
                                  minutesInto(j.scheduledEnd, d, zone) > 0,
                              )
                              .map((j) => chip(j, t.id))}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="min-w-[48rem] text-sm">
                  <div className="flex border-b">
                    <div className="w-36 shrink-0 p-2 font-medium">Technician</div>
                    <div className="relative flex flex-1">
                      {hours.map((h) => (
                        <div key={h} className="flex-1 border-l p-2 text-xs text-muted-foreground">
                          {String(h).padStart(2, "0")}:00
                        </div>
                      ))}
                    </div>
                  </div>
                  {board.technicians.map((t) => (
                    <div key={t.id} className="flex border-b last:border-0">
                      <div className="w-36 shrink-0 p-2">{t.name}</div>
                      <div className="relative h-16 flex-1">
                        <div className="absolute inset-0 flex" aria-hidden>
                          {hours.map((h) => (
                            <div key={h} className="flex-1 border-l" />
                          ))}
                        </div>
                        {jobsOf(t.id).map((j) => {
                          if (!j.scheduledStart || !j.scheduledEnd) return null;
                          const left = (minutesInto(j.scheduledStart, from, zone) - startHour * 60) / span;
                          const right = (minutesInto(j.scheduledEnd, from, zone) - startHour * 60) / span;
                          return chip(j, t.id, {
                            left: `${Math.max(0, left) * 100}%`,
                            width: `max(${Math.max(0.01, Math.min(1, right) - Math.max(0, left)) * 100}%, 3rem)`,
                          });
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {!board.technicians.length && (
                <p className="p-6 text-center text-sm text-muted-foreground">
                  No technicians yet: give people write access to Field service.
                </p>
              )}
            </div>
            {unassigned.length > 0 && (
              <div className="space-y-2">
                <h2 className="text-sm font-semibold">Scheduled without a technician</h2>
                <div className="grid gap-2 sm:grid-cols-2">{unassigned.map((j) => chip(j, null))}</div>
              </div>
            )}
          </div>
          <aside className="space-y-2">
            <h2 className="text-sm font-semibold">Unscheduled ({board.unscheduled.length})</h2>
            {board.unscheduled.length ? (
              <ul className="space-y-2">
                {board.unscheduled.map((j) => (
                  <li key={j.id} className="space-y-2 rounded-lg border p-3 text-sm">
                    <Link className="block font-medium hover:underline" href={`${base}/jobs/${j.id}`}>
                      {j.reference} {j.title}
                    </Link>
                    <p className="text-muted-foreground">
                      {j.customer?.name ?? ""} · {j.siteName}
                      {j.dueOn ? ` · due ${formatLongDate(j.dueOn)}` : ""}
                    </p>
                    <span className="flex items-center gap-2">
                      <ScheduleButton
                        job={j}
                        technicians={board.technicians}
                        timeZone={zone}
                        defaultDurationMinutes={durationOf(j.typeId)}
                      />
                      <FieldJobPriorityBadge priority={j.priority} />
                      <FieldJobStatusBadge status={j.status} />
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">Nothing waiting.</p>
            )}
          </aside>
        </div>
      </div>
    </>
  );
}
